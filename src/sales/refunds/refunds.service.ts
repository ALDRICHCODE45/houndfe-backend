/**
 * bot-sale-cancel / T3 (S10, S13; doc 74 §5.2, §5.3, §5.5) — the refunds API
 * of the POS «Reembolsos pendientes» screen:
 *
 *   list     `GET /sales/refunds`: filters (status, destination, canceledVia,
 *            q = folio / customer name / phone digits; T4: store credit
 *            payouts included, no sale, `canceledVia` never matches them),
 *            oldest first, and
 *            `counts` of the whole sucursal (no filters, no page).
 *   detail   `GET /sales/refunds/:id`: the refund object + `history`
 *            (newest first; never the full CLABE).
 *   reveal   `POST /sales/refunds/:id/bank-details/reveal`: the full CLABE
 *            (read:RefundBankDetails, route gate). Audited: a
 *            BANK_DETAILS_REVEALED history row with the actor (the refund's
 *            history is the audit trail; there is no general staff audit
 *            table) plus a log line without the CLABE. Not a change: the
 *            version stays.
 *   destination `PATCH /sales/refunds/:id/destination`: expectedVersion
 *            (409 VERSION_CONFLICT {currentVersion}), reason (DTO, 1–500),
 *            BANK_TRANSFER (422 CLABE_INVALID) or STORE_CREDIT (T4: the whole
 *            remainder is credited to the customer's store credit at once —
 *            an automatic `store_credit` settlement, a REFUND_CREDIT
 *            movement, a STORE_CREDITED history row — and the bot gets
 *            `refund.settled` for a bot sale; no customer → 422
 *            STORE_CREDIT_CUSTOMER_REQUIRED); a settled refund (something
 *            paid and nothing left) → 409 REFUND_ALREADY_SETTLED. Locks the
 *            customer (T4, FOR NO KEY UPDATE: order customer → refund) and
 *            the refund row (`FOR UPDATE`, like a settlement), writes the
 *            columns, version + 1 and a DESTINATION_CHANGED history row.
 *
 * Errors are the code-only staff envelope with every detail under `details`
 * (`refundHttpError`). Tenant isolation: every query pins `tenantId`.
 */
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PermissionCheck } from '../../chatbot-requests/domain/resolve-permissions';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { bankNameOfClabe } from '../domain/clabe';
import {
  destinationColumns,
  historyDestination,
  normalizeRefundDestination,
  type RefundDestinationInput,
} from '../domain/refund-destination';
import { lockStoreCreditBalance } from '../../customers/store-credit/store-credit-ledger';
import {
  creditRefundToStoreCredit,
  storeCreditedHistoryAfter,
} from './refund-store-credit';
import { enqueueRefundSettledIfBotSale } from './refund-settled-feed';
import type { ListRefundsQueryDto } from '../dto/list-refunds-query.dto';
import { refundHttpError } from './cancel-refund-policy';
import {
  loadRefundView,
  REFUND_VIEW_SELECT,
  toRefundView,
  type RefundView,
} from './refund-view';

export interface RefundHistoryEntry {
  at: string;
  byUser: { id: string; name: string } | null;
  action: string;
  reason: string | null;
  before: unknown;
  after: unknown;
}

export interface RefundListResponse {
  data: RefundView[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  counts: { pending: number; partiallySettled: number; settled: number };
}

export interface PatchRefundDestinationInput {
  refundId: string;
  actorUserId: string;
  expectedVersion: number;
  reason: string;
  destination: RefundDestinationInput;
  ability: PermissionCheck;
}

/** `ILIKE` pattern of a literal text (escapes `\`, `%`, `_`). */
const containsPattern = (text: string) =>
  `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async list(
    query: ListRefundsQueryDto,
    ability: PermissionCheck,
  ): Promise<RefundListResponse> {
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = this.listWhere(tenantId, query);
    // T4 (doc 74 §8.3) — a store credit payout has no sale (LEFT JOIN) and
    // carries its customer itself, so `q` matches it by name / phone too.
    const from = Prisma.sql`
      FROM "sale_refunds" r
      LEFT JOIN "sales" s ON s."tenantId" = r."tenantId" AND s."id" = r."saleId"
      LEFT JOIN "customers" c ON c."id" = COALESCE(s."customerId", r."customerId") AND c."tenantId" = r."tenantId"`;
    const [idRows, [{ total }], [counts]] = await Promise.all([
      tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT r."id" ${from} WHERE ${where}
        ORDER BY r."createdAt" ASC, r."id" ASC
        LIMIT ${limit} OFFSET ${(page - 1) * limit}`),
      tx.$queryRaw<Array<{ total: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS "total" ${from} WHERE ${where}`),
      tx.$queryRaw<
        Array<{ pending: number; partiallySettled: number; settled: number }>
      >(Prisma.sql`
        SELECT
          (COUNT(*) FILTER (WHERE "settledCents" = 0 AND "amountCents" > 0))::int AS "pending",
          (COUNT(*) FILTER (WHERE "settledCents" > 0 AND "amountCents" > "settledCents"))::int AS "partiallySettled",
          (COUNT(*) FILTER (WHERE "amountCents" <= "settledCents"))::int AS "settled"
        FROM "sale_refunds" WHERE "tenantId" = ${tenantId}`),
    ]);
    const ids = idRows.map((row) => row.id);
    const rows =
      ids.length === 0
        ? []
        : await tx.saleRefund.findMany({
            where: { tenantId, id: { in: ids } },
            select: REFUND_VIEW_SELECT,
          });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
      data: ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [toRefundView(row, ability)] : [];
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      counts: {
        pending: counts.pending,
        partiallySettled: counts.partiallySettled,
        settled: counts.settled,
      },
    };
  }

  private listWhere(tenantId: string, query: ListRefundsQueryDto): Prisma.Sql {
    const parts: Prisma.Sql[] = [Prisma.sql`r."tenantId" = ${tenantId}`];
    switch (query.status ?? 'OPEN') {
      case 'OPEN':
        parts.push(Prisma.sql`r."amountCents" > r."settledCents"`);
        break;
      case 'PENDING':
        parts.push(Prisma.sql`r."settledCents" = 0 AND r."amountCents" > 0`);
        break;
      case 'PARTIALLY_SETTLED':
        parts.push(
          Prisma.sql`r."settledCents" > 0 AND r."amountCents" > r."settledCents"`,
        );
        break;
      case 'SETTLED':
        parts.push(Prisma.sql`r."amountCents" <= r."settledCents"`);
        break;
      case 'ALL':
        break;
    }
    if (query.destination === 'NONE') {
      parts.push(Prisma.sql`r."destinationType" IS NULL`);
    } else if (query.destination) {
      parts.push(
        Prisma.sql`r."destinationType" = ${query.destination}::"RefundDestinationType"`,
      );
    }
    if (query.canceledVia) {
      parts.push(
        Prisma.sql`s."canceledVia" = ${query.canceledVia}::"SaleCancelChannel"`,
      );
    }
    if (query.q) {
      const pattern = containsPattern(query.q);
      const digits = query.q.replace(/\D/g, '');
      const phone =
        digits.length > 0
          ? Prisma.sql`OR regexp_replace(COALESCE(c."phoneCountryCode", '') || COALESCE(c."phone", ''), '\\D', '', 'g') LIKE ${`%${digits}%`}`
          : Prisma.empty;
      parts.push(Prisma.sql`(
        s."folio" ILIKE ${pattern}
        OR (COALESCE(c."firstName", '') || ' ' || COALESCE(c."lastName", '')) ILIKE ${pattern}
        ${phone}
      )`);
    }
    return Prisma.join(parts, ' AND ');
  }

  async detail(
    refundId: string,
    ability: PermissionCheck,
  ): Promise<RefundView & { history: RefundHistoryEntry[] }> {
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const view = await loadRefundView(tx, tenantId, refundId, ability);
    if (!view) throw refundHttpError(HttpStatus.NOT_FOUND, 'REFUND_NOT_FOUND');
    const events = await tx.saleRefundEvent.findMany({
      where: { tenantId, saleRefundId: refundId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return {
      ...view,
      history: events.map((event) => ({
        at: event.createdAt.toISOString(),
        byUser: event.actorUserId
          ? { id: event.actorUserId, name: event.actorName ?? '' }
          : null,
        action: event.action,
        reason: event.reason,
        before: event.before ?? null,
        after:
          event.action === 'STORE_CREDITED'
            ? storeCreditedHistoryAfter(event.after ?? null)
            : (event.after ?? null),
      })),
    };
  }

  async revealBankDetails(
    refundId: string,
    actorUserId: string,
  ): Promise<{
    clabe: string;
    holderName: string | null;
    bankName: string | null;
  }> {
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const refund = await tx.saleRefund.findFirst({
      where: { tenantId, id: refundId },
      select: {
        id: true,
        destinationType: true,
        destinationClabe: true,
        destinationHolderName: true,
      },
    });
    if (!refund) {
      throw refundHttpError(HttpStatus.NOT_FOUND, 'REFUND_NOT_FOUND');
    }
    if (
      refund.destinationType !== 'BANK_TRANSFER' ||
      !refund.destinationClabe
    ) {
      throw refundHttpError(HttpStatus.NOT_FOUND, 'BANK_DETAILS_NOT_FOUND');
    }
    const actor = await tx.user.findUnique({
      where: { id: actorUserId },
      select: { name: true },
    });
    await tx.saleRefundEvent.create({
      data: {
        tenantId,
        saleRefundId: refund.id,
        action: 'BANK_DETAILS_REVEALED',
        actorUserId,
        actorName: actor?.name ?? null,
        after: { clabeLast4: refund.destinationClabe.slice(-4) },
      },
    });
    // Audit line (no bank data).
    this.logger.log(
      `refund bank details revealed tenant=${tenantId} refund=${refund.id} user=${actorUserId}`,
    );
    return {
      clabe: refund.destinationClabe,
      holderName: refund.destinationHolderName,
      bankName: bankNameOfClabe(refund.destinationClabe),
    };
  }

  async patchDestination(
    input: PatchRefundDestinationInput,
  ): Promise<RefundView> {
    // Refused before any lock (nothing to write): a bad CLABE.
    const next = normalizeRefundDestination(input.destination);
    const nextColumns = destinationColumns(next);
    const reason = input.reason.trim();
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      // T4 — STORE_CREDIT credits the customer: its row first (the ledger's
      // lock; order customer → refund, like the cancellation).
      let customerId: string | null = null;
      if (next.type === 'STORE_CREDIT') {
        const owner = await tx.saleRefund.findFirst({
          where: { tenantId, id: input.refundId },
          select: { origin: true, sale: { select: { customerId: true } } },
        });
        if (!owner) {
          throw refundHttpError(HttpStatus.NOT_FOUND, 'REFUND_NOT_FOUND');
        }
        // T4 (doc 74 §8.3) — a payout IS store credit turned into a
        // transfer: it stays BANK_TRANSFER (staff adjust the store credit
        // instead).
        if (owner.origin === 'STORE_CREDIT_PAYOUT') {
          throw refundHttpError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'REFUND_DESTINATION_NOT_ALLOWED',
          );
        }
        customerId = owner.sale?.customerId ?? null;
        if (
          customerId === null ||
          (await lockStoreCreditBalance(tx, tenantId, customerId)) === null
        ) {
          throw refundHttpError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'STORE_CREDIT_CUSTOMER_REQUIRED',
          );
        }
      }
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "sale_refunds"
        WHERE "tenantId" = ${tenantId} AND "id" = ${input.refundId}
        FOR UPDATE`);
      if (!locked) {
        throw refundHttpError(HttpStatus.NOT_FOUND, 'REFUND_NOT_FOUND');
      }
      const refund = await tx.saleRefund.findFirstOrThrow({
        where: { tenantId, id: input.refundId },
        select: {
          id: true,
          version: true,
          amountCents: true,
          settledCents: true,
          destinationType: true,
          destinationClabe: true,
          destinationHolderName: true,
          saleId: true,
          sale: { select: { customerId: true } },
        },
      });
      if (
        next.type === 'STORE_CREDIT' &&
        (refund.sale?.customerId ?? null) !== customerId
      ) {
        // The sale's customer changed between the unlocked read and the
        // locks: retryable, nothing written.
        throw refundHttpError(
          HttpStatus.CONFLICT,
          'CONCURRENT_UPDATE_CONFLICT',
        );
      }
      if (refund.version !== input.expectedVersion) {
        throw refundHttpError(HttpStatus.CONFLICT, 'VERSION_CONFLICT', {
          currentVersion: refund.version,
        });
      }
      if (
        refund.settledCents > 0 &&
        refund.settledCents >= refund.amountCents
      ) {
        throw refundHttpError(HttpStatus.CONFLICT, 'REFUND_ALREADY_SETTLED');
      }
      const actor = await tx.user.findUnique({
        where: { id: input.actorUserId },
        select: { name: true },
      });
      await tx.saleRefund.update({
        where: { id: refund.id, tenantId },
        data: {
          destinationType: nextColumns.type,
          destinationClabe: nextColumns.clabe,
          destinationHolderName: nextColumns.holderName,
          version: refund.version + 1,
        },
      });
      await tx.saleRefundEvent.create({
        data: {
          tenantId,
          saleRefundId: refund.id,
          action: 'DESTINATION_CHANGED',
          actorUserId: input.actorUserId,
          actorName: actor?.name ?? null,
          reason,
          before: {
            destination: historyDestination({
              type: refund.destinationType,
              clabe: refund.destinationClabe,
              holderName: refund.destinationHolderName,
            }),
          },
          after: { destination: historyDestination(nextColumns) },
        },
      });
      // T4 (doc 74 §5.5) — STORE_CREDIT: the whole remainder goes to the
      // customer's store credit now; the refund is SETTLED and, for a bot
      // sale, the bot tells the customer (`refund.settled`).
      const remainingCents = refund.amountCents - refund.settledCents;
      if (
        next.type === 'STORE_CREDIT' &&
        remainingCents > 0 &&
        customerId !== null
      ) {
        await creditRefundToStoreCredit(tx, tenantId, {
          refundId: refund.id,
          customerId,
          saleId: refund.saleId,
          amountCents: remainingCents,
          type: 'REFUND_CREDIT',
          actor: { id: input.actorUserId, name: actor?.name ?? null },
          atCreation: false,
          now: new Date(),
        });
        await enqueueRefundSettledIfBotSale(tx, tenantId, refund.id);
      }
      const view = await loadRefundView(tx, tenantId, refund.id, input.ability);
      if (!view) throw new Error('refund vanished under its row lock');
      return view;
    });
  }
}
