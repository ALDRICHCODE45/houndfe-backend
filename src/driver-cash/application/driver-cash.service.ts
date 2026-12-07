/**
 * APPLICATION SERVICE: DriverCashService — audit-decisions-r2 / T7 (S9, L4).
 *
 * «Efectivo del repartidor sin caja: queda en manos del repartidor (saldo
 * visible por repartidor) hasta que lo entrega a un cajero con caja abierta →
 * entra a esa caja y al corte.»
 *
 * Custody ledger (`DriverCashCustody`):
 *   - `recordStopCollection` runs INSIDE the stop-payment transaction: every
 *     CASH SalePayment of a stop collected without a cash session becomes one
 *     IN_HANDS row. Card / transfer / voucher / other never enter custody.
 *     The stop path rejects overpayment (PAYMENT_EXCEEDS_DEBT), so there is
 *     never change to give back: the row holds the net cash kept. The unique
 *     `salePaymentId` + `skipDuplicates` make an Idempotency-Key replay a
 *     no-op.
 *   - Refund rule: a refund or cancellation of a driver-collected sale NEVER
 *     reduces custody — the driver still holds the bills and must hand them
 *     all over; the customer refund is its own obligation, settled from a
 *     register (REFUND_SETTLEMENT). The reads flag the entry (`flagged`,
 *     `saleStatus`, `refundedCents`) so the manager sees it. Nothing is lost
 *     silently and nothing is blocked.
 *
 * Handover (`DriverCashHandover`), the auditable shape:
 *   - the driver hands over ALL his unclaimed IN_HANDS entries at once
 *     (`expectedCents` = their sum, rows locked FOR UPDATE) and declares the
 *     amount he counted (`declaredCents`);
 *   - a cashier with an OPEN own session records what he counted
 *     (`receivedCents`; notes required whenever it differs from the
 *     declaration OR from the expected custody total — verify MEDIUM-1).
 *     Lock order follows the cash register: session (ledger lock) → handover
 *     row FOR UPDATE → PENDING→RECEIVED compare-and-set → entries
 *     HANDED_OVER → one CASH `DRIVER_HANDOVER` movement of exactly
 *     `receivedCents` into the session (source = handover id, unique per
 *     tenant; a surplus over the expected total enters the session as
 *     received, a zero receipt writes no movement).
 *   - Shortfall (owner L21, «El faltante sigue en manos del repartidor»):
 *     when received < expected, the uncovered part is re-opened as IN_HANDS
 *     `SHORTFALL` custody rows. The received cents cover the claimed entries
 *     oldest first; each entry left (partly) uncovered gets ONE remainder row
 *     with its driver/route/stop/sale and original `collectedAt`, linked to
 *     the handover (`originHandoverId`) and to the entry (`sourceEntryId`).
 *     Why this model: the claimed entries keep one immutable story (taken by
 *     exactly one handover), the debt stays visible through the SAME IN_HANDS
 *     reads (driver balance, manager list, route `pendingCashCents`) with no
 *     read-side arithmetic, a later handover takes it like any other entry,
 *     and every receipt balances: received + Σ its shortfall = expected.
 *     Declare 0 / receive 0 is allowed (the cashier documents that the driver
 *     came without the cash): it needs notes, writes the RECEIVED record, no
 *     movement, and the WHOLE amount goes back to custody as SHORTFALL rows —
 *     it can never silently clear custody.
 *   - Both writes take an `Idempotency-Key`, stored in the cash command log
 *     (`cash_commands`, namespaced `driver-cash:`) under a transaction-scoped
 *     advisory lock — the repo pattern for cash operations: exact replay
 *     returns the stored response, another body under the key is 409.
 *
 * L4 (owner): custody never blocks closing a route or a cash session; the
 * route read/close responses carry `pendingCashCents` and the manager list is
 * always available.
 */
import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type SaleStatus } from '@prisma/client';
import { createHash } from 'node:crypto';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  CASH_LEDGER,
  type ICashLedger,
} from '../../cash-register/cash-ledger.port';
import {
  DRIVER_CASH_CODES,
  driverCashError,
} from '../domain/driver-cash.errors';
import type {
  CreateDriverCashHandoverInput,
  DriverCashBalanceDto,
  DriverCashCustodyItemDto,
  DriverCashCustodyListDto,
  DriverCashEntryDto,
  DriverCashHandoverDto,
  DriverCashHandoverListDto,
  ReceiveDriverCashHandoverInput,
  RecordStopCollectionInput,
} from './driver-cash.types';

const IDEMPOTENCY_KEY_MAX_LENGTH = 200;
const IDEMPOTENCY_NAMESPACE = 'driver-cash:';
const HANDOVER_LIST_LIMIT = 200;

type Client = ReturnType<TenantPrismaService['getClient']>;

interface CustodyRow {
  id: string;
  kind: 'COLLECTION' | 'SHORTFALL';
  driverUserId: string;
  routeId: string;
  stopId: string;
  saleId: string;
  salePaymentId: string | null;
  originHandoverId: string | null;
  amountCents: number;
  handoverId: string | null;
  collectedAt: Date;
}

const iso = (value: Date | null): string | null =>
  value === null ? null : value.toISOString();

@Injectable()
export class DriverCashService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    @Inject(CASH_LEDGER) private readonly cashLedger: ICashLedger,
  ) {}

  // ── Custody creation (inside the stop-payment transaction) ──────────

  async recordStopCollection(input: RecordStopCollectionInput): Promise<void> {
    if (input.paymentIds.length === 0) return;
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const payments = await client.salePayment.findMany({
      where: {
        tenantId,
        saleId: input.saleId,
        id: { in: [...input.paymentIds] },
        method: 'CASH',
        amountCents: { gt: 0 },
      },
      select: { id: true, amountCents: true, userId: true },
    });
    if (payments.length === 0) return;
    await client.driverCashCustody.createMany({
      data: payments.map((payment) => ({
        tenantId,
        driverUserId: payment.userId ?? input.collectorUserId,
        routeId: input.routeId,
        stopId: input.stopId,
        saleId: input.saleId,
        salePaymentId: payment.id,
        // Net cash kept: the stop path never gives change (overpayment is
        // rejected before any payment row exists).
        amountCents: payment.amountCents,
      })),
      skipDuplicates: true,
    });
  }

  // ── Reads ────────────────────────────────────────────────────────────

  async getMyBalance(driverUserId: string): Promise<DriverCashBalanceDto> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const rows: CustodyRow[] = await client.driverCashCustody.findMany({
      where: { tenantId, driverUserId, status: 'IN_HANDS' },
      orderBy: [{ collectedAt: 'asc' }, { id: 'asc' }],
      select: CUSTODY_SELECT,
    });
    const flags = await this.saleFlags(
      client,
      tenantId,
      rows.map((row) => row.saleId),
    );
    const entries: DriverCashEntryDto[] = rows.map((row) => {
      const sale = flags.get(row.saleId);
      const saleStatus: SaleStatus = sale?.status ?? 'CONFIRMED';
      const refundedCents = sale?.refundedCents ?? 0;
      return {
        id: row.id,
        kind: row.kind,
        routeId: row.routeId,
        stopId: row.stopId,
        saleId: row.saleId,
        saleFolio: sale?.folio ?? null,
        salePaymentId: row.salePaymentId,
        originHandoverId: row.originHandoverId,
        amountCents: row.amountCents,
        collectedAt: row.collectedAt.toISOString(),
        handoverId: row.handoverId,
        saleStatus,
        refundedCents,
        flagged: saleStatus === 'CANCELED' || refundedCents > 0,
      };
    });
    const pendingCents = sum(rows.map((row) => row.amountCents));
    const inPendingHandoverCents = sum(
      rows.filter((row) => row.handoverId !== null).map((r) => r.amountCents),
    );
    const handovers = await client.driverCashHandover.findMany({
      where: { tenantId, driverUserId, status: 'PENDING' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    return {
      driverUserId,
      pendingCents,
      availableCents: pendingCents - inPendingHandoverCents,
      inPendingHandoverCents,
      since: rows.length > 0 ? rows[0].collectedAt.toISOString() : null,
      entries,
      pendingHandovers: await this.handoverDocs(
        client,
        tenantId,
        handovers.map((handover) => handover.id),
      ),
    };
  }

  /** Manager list: who holds pending cash, how much, since when, per route;
   *  tenant-scoped, largest amount first. */
  async listCustody(): Promise<DriverCashCustodyListDto> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const rows: CustodyRow[] = await client.driverCashCustody.findMany({
      where: { tenantId, status: 'IN_HANDS' },
      orderBy: [{ collectedAt: 'asc' }, { id: 'asc' }],
      select: CUSTODY_SELECT,
    });
    if (rows.length === 0) return { totalPendingCents: 0, items: [] };
    const flags = await this.saleFlags(
      client,
      tenantId,
      rows.map((row) => row.saleId),
    );
    const names = await this.userNames(
      client,
      rows.map((row) => row.driverUserId),
    );
    const byDriver = new Map<string, DriverCashCustodyItemDto>();
    for (const row of rows) {
      const item = byDriver.get(row.driverUserId) ?? {
        driver: {
          id: row.driverUserId,
          name: names.get(row.driverUserId) ?? null,
        },
        pendingCents: 0,
        inPendingHandoverCents: 0,
        entryCount: 0,
        // Rows are oldest first: the first one seen is the oldest.
        since: row.collectedAt.toISOString(),
        flaggedEntries: 0,
        routes: [],
      };
      item.pendingCents += row.amountCents;
      if (row.handoverId !== null) {
        item.inPendingHandoverCents += row.amountCents;
      }
      item.entryCount += 1;
      const sale = flags.get(row.saleId);
      if (sale && (sale.status === 'CANCELED' || sale.refundedCents > 0)) {
        item.flaggedEntries += 1;
      }
      let route = item.routes.find((r) => r.routeId === row.routeId);
      if (!route) {
        route = {
          routeId: row.routeId,
          pendingCents: 0,
          entryCount: 0,
          since: row.collectedAt.toISOString(),
        };
        item.routes.push(route);
      }
      route.pendingCents += row.amountCents;
      route.entryCount += 1;
      byDriver.set(row.driverUserId, item);
    }
    const items = [...byDriver.values()].sort(
      (left, right) =>
        right.pendingCents - left.pendingCents ||
        left.since.localeCompare(right.since) ||
        left.driver.id.localeCompare(right.driver.id),
    );
    for (const item of items) {
      item.routes.sort(
        (left, right) =>
          right.pendingCents - left.pendingCents ||
          left.since.localeCompare(right.since),
      );
    }
    return {
      totalPendingCents: sum(items.map((item) => item.pendingCents)),
      items,
    };
  }

  /** Handovers to receive (PENDING, oldest first) or already RECEIVED
   *  (newest first). Tenant-wide: any cashier with an open session. */
  async listHandovers(
    status: 'PENDING' | 'RECEIVED',
  ): Promise<DriverCashHandoverListDto> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const rows = await client.driverCashHandover.findMany({
      where: { tenantId, status },
      orderBy:
        status === 'PENDING'
          ? [{ createdAt: 'asc' }, { id: 'asc' }]
          : [{ receivedAt: 'desc' }, { id: 'desc' }],
      take: HANDOVER_LIST_LIMIT,
      select: { id: true },
    });
    return {
      items: await this.handoverDocs(
        client,
        tenantId,
        rows.map((row) => row.id),
      ),
    };
  }

  // ── Handover ─────────────────────────────────────────────────────────

  async createHandover(
    driverUserId: string,
    input: CreateDriverCashHandoverInput,
    idempotencyKey: string,
  ): Promise<DriverCashHandoverDto> {
    assertCents(input.declaredCents, 'declaredCents');
    const notes = normalizeNotes(input.notes);
    return this.runIdempotent(
      idempotencyKey,
      driverUserId,
      {
        kind: 'CREATE_DRIVER_CASH_HANDOVER',
        declaredCents: input.declaredCents,
        notes,
      },
      async (client, tenantId) => {
        // Lock every unclaimed IN_HANDS row of the driver; a stop collected
        // concurrently simply stays for the next handover.
        const locked = await client.$queryRaw<
          Array<{ id: string; amountCents: number }>
        >(
          Prisma.sql`SELECT "id", "amountCents" FROM "driver_cash_custody"
            WHERE "tenantId" = ${tenantId}
              AND "driverUserId" = ${driverUserId}
              AND "status" = 'IN_HANDS'
              AND "handoverId" IS NULL
            ORDER BY "id"
            FOR UPDATE`,
        );
        if (locked.length === 0) {
          throw driverCashError(
            DRIVER_CASH_CODES.NOTHING_TO_HAND_OVER,
            'There is no cash in hands to hand over',
          );
        }
        const handover = await client.driverCashHandover.create({
          data: {
            tenantId,
            driverUserId,
            expectedCents: sum(locked.map((row) => row.amountCents)),
            declaredCents: input.declaredCents,
            notes,
          },
          select: { id: true },
        });
        const claimed = await client.driverCashCustody.updateMany({
          where: {
            tenantId,
            id: { in: locked.map((row) => row.id) },
            status: 'IN_HANDS',
            handoverId: null,
          },
          data: { handoverId: handover.id },
        });
        if (claimed.count !== locked.length) {
          // Unreachable under the row locks; fail closed (rolls back).
          throw driverCashError(
            DRIVER_CASH_CODES.NOTHING_TO_HAND_OVER,
            'The cash in hands changed while handing it over; retry',
          );
        }
        const [doc] = await this.handoverDocs(client, tenantId, [handover.id]);
        return doc;
      },
    );
  }

  async receiveHandover(
    cashierUserId: string,
    handoverId: string,
    input: ReceiveDriverCashHandoverInput,
    idempotencyKey: string,
  ): Promise<DriverCashHandoverDto> {
    assertCents(input.receivedCents, 'receivedCents');
    const notes = normalizeNotes(input.notes);
    return this.runIdempotent(
      idempotencyKey,
      cashierUserId,
      {
        kind: 'RECEIVE_DRIVER_CASH_HANDOVER',
        handoverId,
        cashSessionId: input.cashSessionId,
        receivedCents: input.receivedCents,
        notes,
      },
      async (client, tenantId) => {
        // Lock order (cash register): session first — tenant, active member,
        // owner and OPEN — then the handover row.
        await this.cashLedger.assertOpenSession(
          input.cashSessionId,
          cashierUserId,
        );
        const [handover] = await client.$queryRaw<
          Array<{
            id: string;
            driverUserId: string;
            status: 'PENDING' | 'RECEIVED';
            expectedCents: number;
            declaredCents: number;
          }>
        >(
          Prisma.sql`SELECT "id", "driverUserId", "status"::text AS "status",
              "expectedCents", "declaredCents"
            FROM "driver_cash_handovers"
            WHERE "id" = ${handoverId} AND "tenantId" = ${tenantId}
            FOR UPDATE`,
        );
        if (!handover) {
          throw driverCashError(
            DRIVER_CASH_CODES.HANDOVER_NOT_FOUND,
            'Driver cash handover not found',
            { handoverId },
          );
        }
        if (handover.status !== 'PENDING') {
          throw driverCashError(
            DRIVER_CASH_CODES.HANDOVER_ALREADY_RECEIVED,
            'This driver cash handover was already received',
            { handoverId },
          );
        }
        if (handover.driverUserId === cashierUserId) {
          throw driverCashError(
            DRIVER_CASH_CODES.SELF_RECEIPT,
            'A driver cannot receive his own cash handover',
            { handoverId },
          );
        }
        // Verify MEDIUM-1: ANY difference needs an explanation — against the
        // driver's declaration AND against the custody total (expected).
        if (
          notes === null &&
          (input.receivedCents !== handover.declaredCents ||
            input.receivedCents !== handover.expectedCents)
        ) {
          throw driverCashError(
            DRIVER_CASH_CODES.RECEIPT_NOTES_REQUIRED,
            'Explain the difference between the expected, declared and received cash',
            {
              expectedCents: handover.expectedCents,
              declaredCents: handover.declaredCents,
              receivedCents: input.receivedCents,
            },
          );
        }
        const now = new Date();
        const moved = await client.driverCashHandover.updateMany({
          where: { tenantId, id: handoverId, status: 'PENDING' },
          data: {
            status: 'RECEIVED',
            receivedCents: input.receivedCents,
            cashSessionId: input.cashSessionId,
            receivedByUserId: cashierUserId,
            receiptNotes: notes,
            receivedAt: now,
          },
        });
        if (moved.count !== 1) {
          throw driverCashError(
            DRIVER_CASH_CODES.HANDOVER_ALREADY_RECEIVED,
            'This driver cash handover was already received',
            { handoverId },
          );
        }
        const entries = await client.driverCashCustody.findMany({
          where: { tenantId, handoverId, status: 'IN_HANDS' },
          orderBy: [{ collectedAt: 'asc' }, { id: 'asc' }],
          select: CUSTODY_SELECT,
        });
        await client.driverCashCustody.updateMany({
          where: { tenantId, handoverId, status: 'IN_HANDS' },
          data: { status: 'HANDED_OVER', handedOverAt: now },
        });
        // Owner L21 — the shortfall stays in the driver's hands.
        const remainders = planShortfall(entries, input.receivedCents);
        if (remainders.length > 0) {
          await client.driverCashCustody.createMany({
            data: remainders.map(({ entry, amountCents }) => ({
              tenantId,
              driverUserId: entry.driverUserId,
              routeId: entry.routeId,
              stopId: entry.stopId,
              saleId: entry.saleId,
              kind: 'SHORTFALL' as const,
              salePaymentId: null,
              originHandoverId: handoverId,
              sourceEntryId: entry.id,
              amountCents,
              collectedAt: entry.collectedAt,
            })),
          });
        }
        await this.cashLedger.recordDriverHandover({
          sessionId: input.cashSessionId,
          actorId: cashierUserId,
          handoverId,
          receivedCents: input.receivedCents,
          occurredAt: now,
        });
        const [doc] = await this.handoverDocs(client, tenantId, [handoverId]);
        return doc;
      },
    );
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * The cash-command idempotency pattern: one transaction holding a
   * tenant+key advisory lock; an exact replay returns the stored response,
   * another request under the same key is 409.
   */
  private async runIdempotent<T extends object>(
    rawKey: string,
    actorUserId: string,
    command: Record<string, unknown>,
    work: (client: Client, tenantId: string) => Promise<T>,
  ): Promise<T> {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (key.length === 0 || key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
      throw driverCashError(
        DRIVER_CASH_CODES.IDEMPOTENCY_KEY_REQUIRED,
        'An Idempotency-Key header of 1 to 200 characters is required',
      );
    }
    const storedKey = `${IDEMPOTENCY_NAMESPACE}${key}`;
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ actorUserId, command }))
      .digest('hex');
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.runInTransaction(async () => {
      const client = this.tenantPrisma.getClient();
      await client.$queryRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${storedKey}))::text`,
      );
      const existing = await client.cashCommand.findFirst({
        where: { tenantId, key: storedKey },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw driverCashError(
            DRIVER_CASH_CODES.IDEMPOTENCY_KEY_CONFLICT,
            'Idempotency key was already used with a different request',
          );
        }
        // SAFETY: the stored response was written by this same method from
        // a `T` value (plain JSON: strings, numbers, booleans, null).
        return existing.responseJson as unknown as T;
      }
      const result = await work(client, tenantId);
      await client.cashCommand.create({
        data: {
          tenantId,
          key: storedKey,
          requestHash,
          // SAFETY: every DTO here is plain JSON (ISO strings, integers).
          responseJson: result as unknown as Prisma.InputJsonValue,
        },
      });
      return result;
    });
  }

  private async handoverDocs(
    client: Client,
    tenantId: string,
    ids: readonly string[],
  ): Promise<DriverCashHandoverDto[]> {
    if (ids.length === 0) return [];
    const rows = await client.driverCashHandover.findMany({
      where: { tenantId, id: { in: [...ids] } },
      include: { _count: { select: { entries: true } } },
    });
    const names = await this.userNames(
      client,
      rows.flatMap((row) =>
        row.receivedByUserId === null
          ? [row.driverUserId]
          : [row.driverUserId, row.receivedByUserId],
      ),
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      if (!row) return [];
      const received = row.receivedCents;
      return [
        {
          id: row.id,
          status: row.status,
          driver: {
            id: row.driverUserId,
            name: names.get(row.driverUserId) ?? null,
          },
          expectedCents: row.expectedCents,
          declaredCents: row.declaredCents,
          receivedCents: received,
          differenceCents:
            received === null ? null : received - row.declaredCents,
          expectedDifferenceCents:
            received === null ? null : received - row.expectedCents,
          shortfallCents:
            received === null
              ? null
              : Math.max(row.expectedCents - received, 0),
          entryCount: row._count.entries,
          cashSessionId: row.cashSessionId,
          receivedBy:
            row.receivedByUserId === null
              ? null
              : {
                  id: row.receivedByUserId,
                  name: names.get(row.receivedByUserId) ?? null,
                },
          notes: row.notes,
          receiptNotes: row.receiptNotes,
          createdAt: row.createdAt.toISOString(),
          receivedAt: iso(row.receivedAt),
        },
      ];
    });
  }

  /** Refund rule flags: sale status, folio and Σ registered refunds. */
  private async saleFlags(
    client: Client,
    tenantId: string,
    saleIds: readonly string[],
  ): Promise<
    Map<
      string,
      { status: SaleStatus; folio: string | null; refundedCents: number }
    >
  > {
    const unique = [...new Set(saleIds)];
    if (unique.length === 0) return new Map();
    const sales = await client.sale.findMany({
      where: { tenantId, id: { in: unique } },
      select: { id: true, status: true, folio: true },
    });
    const refunds = await client.saleRefund.groupBy({
      by: ['saleId'],
      where: { tenantId, saleId: { in: unique } },
      _sum: { amountCents: true },
    });
    const refunded = new Map(
      refunds.map((row) => [row.saleId, row._sum.amountCents ?? 0]),
    );
    return new Map(
      sales.map((sale) => [
        sale.id,
        {
          status: sale.status,
          folio: sale.folio,
          refundedCents: refunded.get(sale.id) ?? 0,
        },
      ]),
    );
  }

  private async userNames(
    client: Client,
    ids: readonly string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const users = await client.user.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true },
    });
    return new Map(users.map((user) => [user.id, user.name]));
  }
}

const CUSTODY_SELECT = {
  id: true,
  kind: true,
  driverUserId: true,
  routeId: true,
  stopId: true,
  saleId: true,
  salePaymentId: true,
  originHandoverId: true,
  amountCents: true,
  handoverId: true,
  collectedAt: true,
} as const;

/**
 * Owner L21 — what stays in the driver's hands after a receipt. The received
 * cents cover the entries oldest first (they arrive ordered by collectedAt,
 * id); every entry left fully or partly uncovered yields one remainder.
 * Σ remainders = max(expected − received, 0). A surplus yields nothing.
 */
export function planShortfall<T extends { amountCents: number }>(
  entries: readonly T[],
  receivedCents: number,
): Array<{ entry: T; amountCents: number }> {
  let cover = receivedCents;
  const remainders: Array<{ entry: T; amountCents: number }> = [];
  for (const entry of entries) {
    const covered = Math.min(cover, entry.amountCents);
    cover -= covered;
    const left = entry.amountCents - covered;
    if (left > 0) remainders.push({ entry, amountCents: left });
  }
  return remainders;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function normalizeNotes(notes: string | undefined): string | null {
  const trimmed = notes?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

function assertCents(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw driverCashError(
      DRIVER_CASH_CODES.INVALID_AMOUNT,
      `${field} must be a non-negative integer amount of cents`,
      { field },
    );
  }
}
