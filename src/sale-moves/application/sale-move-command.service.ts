/**
 * move-sale / T2 (doc 79 §4-§6; S2-S6) — POST /sales/:id/move: everything in
 * ONE database transaction spanning the origin and the target sucursal
 * (MoveTenantScope: the target-tenant writes of the reused services join the
 * same transaction through a nested CLS scope). Any failure → nothing changes
 * on either side.
 *
 * Lock order, as the code takes them (verify L2):
 *   1. advisory `sale-move:<origin>:<sale>` (one move of a sale at a time;
 *      a concurrent replay waits here and then finds the recorded move),
 *      then the POS / bot cancel key `sale-cancel:<origin>:<sale>` (a cancel
 *      and a move of the same sale serialize);
 *   2. the origin sale FOR UPDATE (cancel, abono and receipts take it after
 *      their own keys / sessions; a fully paid, unfulfilled sale has no
 *      other writer);
 *   3. the origin cash session(s), then the target session, FOR UPDATE (the
 *      POS ledger locks a session before a sale; the only writer that could
 *      hold the origin session and want THIS sale is an abono of it, refused
 *      anyway for a paid sale). START_COUNT and CLOSE lock the same session
 *      row (requireSessionLocked) and take no sale lock, so they serialize
 *      with a move without inversion (T3);
 *   4. the customer rows FOR KEY SHARE, sorted by (tenant, id);
 *   5. the stock rows through the journal (products → lots → variants),
 *      tenant by tenant in tenant-id order, all taken BEFORE any stock
 *      write; then, while writing: the product-link advisory keys and
 *      product rows of a LINK_EXISTING (doc 75 link store), the rows of the
 *      product / customer copies, the folio counter, the sessions again
 *      (ledger, already held) and the backorder rows of the origin's
 *      allocator (after the stock, journal order).
 * Known inversions (PostgreSQL detects the deadlock and aborts one side;
 * both sides answer 409 CONCURRENT_UPDATE_CONFLICT, retryable):
 *   - customer DELETE takes the customer row FOR UPDATE and then, through
 *     `sales.customerId ON DELETE SET NULL`, the sale rows: the opposite of
 *     steps 2 → 4. The POS cancel takes the customer FOR NO KEY UPDATE
 *     before the sale, which never conflicts with the FOR KEY SHARE of 4.
 * Reads under the locks (verify L1): the sale, its facts, links, tills,
 * catalog and folio peek are read on the MOVE's transaction client
 * (SaleMoveReader through MoveTenantScope.runUnscoped). The membership /
 * permission checks (BranchAuthority + the CASL factory) and the customer
 * duplicate check (DuplicateCheck) read through their own root client (a
 * separate pool connection): they live outside this module and take no
 * client; their answers only gate the move (membership and grants are not
 * locked by any writer of a move either).
 * Then, under the locks: membership + `move:Sale` in both branches and every
 * blocker of doc 79 §2 (SaleMovePreview.current → 422 MOVE_BLOCKED), the
 * token (409 CONFLICT with the changed sections), the resolutions (400).
 * Deadlocks, serialization failures, lock / transaction timeouts and a
 * connection-pool timeout (P2024) → 409 CONCURRENT_UPDATE_CONFLICT (retry).
 * The same Idempotency-Key recorded at the same time for another sale
 * (unique (originTenantId, idempotencyKey)) → 409 IDEMPOTENCY_KEY_REUSED.
 *
 * Writes (doc 79 §4-§6):
 *   - resolutions: product COPY / LINK_EXISTING, customer COPY /
 *     LINK_EXISTING (MoveResolutions, same transaction);
 *   - origin stock back as SALE_MOVE_RETURN (journal.reverseSale semantics,
 *     backorder allocation included; a sale that itself arrived by a move
 *     returns its SALE_MOVE_SALE rows, verify H2), then the low-stock edge
 *     of that branch (verify M2);
 *   - the target folio, the new CONFIRMED sale (same lines, prices,
 *     discounts, totals, change and confirmedAt; payments on the chosen
 *     target methods), its stock out as SALE_MOVE_SALE (may go negative:
 *     the journal's only negative path) → warning NEGATIVE_STOCK, then the
 *     low-stock edge of the target (verify M2);
 *   - the money: SALE_MOVED_OUT per payment out of the origin session that
 *     holds it — an OPEN one as a normal row; one already counted / closed
 *     (T3, doc 79 §6) as a post-close correction (`afterClose`: its cut and
 *     expected cash never change; each payment's row goes where its money
 *     is, so a sale over an open and a closed till gets one of each),
 *     SALE_MOVED_IN per target payment into the chosen OPEN target session
 *     of the actor; only for money that was in a till (a sale without till
 *     movements moves no till money). A sale that arrived by a move takes
 *     its money out of the till it entered (its SALE_MOVED_IN rows, per
 *     payment, already net of the change: verify H2);
 *   - the origin sale MOVED; the SaleMove row (sessions, resolutions,
 *     idempotency key, the response for replays).
 * The same Idempotency-Key after a success returns the same 201 body.
 */
import { movedNotices } from '../domain/move-notices';
import {
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Prisma, type SalePaymentMethod } from '@prisma/client';
import {
  CASH_LEDGER,
  type CashPaymentMethod,
  type ICashLedger,
} from '../../cash-register/cash-ledger.port';
import { StockJournalWriter } from '../../inventory/infrastructure/stock-journal.writer';
import { LowStockCrossing } from '../../stock-alerts/infrastructure/low-stock-crossing.service';
import type { StockActor } from '../../inventory/domain/stock-journal.types';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  computeTargetBlockers,
  isWritableTillFor,
} from '../domain/move-blockers';
import { tillStatus } from '../domain/move-preview';
import {
  MoveRuleError,
  moveRequestHash,
  normalizeMoveReason,
  planMoveResolutions,
  tillAmounts,
  type MoveCurrentState,
  type MoveRequest,
  type PlannedLine,
} from '../domain/move-command';
import { MoveTokenSigner } from '../domain/move-token';
import {
  MoveResolutions,
  resolutionInvalid,
} from '../infrastructure/move-resolutions';
import { MoveTenantScope } from '../infrastructure/move-tenant-scope';
import { SaleMoveStore } from '../infrastructure/sale-move.store';
import { SaleMoveReader } from '../infrastructure/sale-move.reader';
import { saleNotFound } from './sale-move-eligibility.service';
import {
  SaleMovePreview,
  moveBlocked,
  type MovePreviewState,
} from './sale-move-preview.service';

export type MoveWarning = 'NEGATIVE_STOCK' | 'IMAGES_NOT_COPIED';

export interface MoveResult {
  originSaleId: string;
  targetSaleId: string;
  targetFolio: string;
  warnings: MoveWarning[];
}

export const MAX_IDEMPOTENCY_KEY = 200;

const LEDGER_METHOD: Partial<Record<SalePaymentMethod, CashPaymentMethod>> = {
  CASH: 'cash',
  CARD_CREDIT: 'card_credit',
  CARD_DEBIT: 'card_debit',
  TRANSFER: 'transfer',
  VOUCHER: 'voucher',
  OTHER: 'other',
};

const ledgerMethod = (method: SalePaymentMethod): CashPaymentMethod => {
  const m = LEDGER_METHOD[method];
  // CREDIT / STORE_CREDIT never reach a move (NOT_FULLY_PAID /
  // STORE_CREDIT_PAID block it).
  if (!m) throw new Error(`A ${method} payment cannot be moved`);
  return m;
};

/** Reward line of a BUY_X_GET_Y / ADVANCED promotion (amount needs it). */
const isRewardLine = (item: {
  promotionId: string | null;
  discountAmountCents: number | null;
  prePriceCentsBeforeDiscount: number | null;
  unitPriceCents: number;
}) =>
  item.promotionId !== null &&
  (item.discountAmountCents ?? 0) > 0 &&
  item.prePriceCentsBeforeDiscount === item.unitPriceCents;

/**
 * verify L2 — a unique violation of (originTenantId, idempotencyKey): the
 * same key recorded at the same time for ANOTHER sale (the same sale waits
 * on lock 1 and replays instead).
 */
function isIdempotencyKeyRace(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code !== 'P2002') return false;
  const meta = JSON.stringify(error.meta ?? {});
  return /idempotencyKey/.test(meta) && /sale_moves|SaleMove/.test(meta);
}

function isConcurrencyFailure(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    // P2024: no pool connection in time (verify L1).
    if (['P2034', 'P2028', 'P2024'].includes(error.code)) return true;
    if (
      error.code === 'P2002' &&
      /sale_moves|SaleMove/.test(JSON.stringify(error.meta ?? {}))
    )
      return true;
  }
  const text = error instanceof Error ? error.message : String(error);
  return /40P01|40001|55P03|deadlock detected|could not serialize|lock timeout|Transaction already closed|expired transaction/i.test(
    text,
  );
}

export function moveHttpError(error: MoveRuleError): HttpException {
  return new HttpException(
    {
      statusCode: error.status,
      error: error.code,
      code: error.code,
      message: error.message,
      ...error.details,
    },
    error.status,
  );
}

@Injectable()
export class SaleMoveCommand {
  private readonly logger = new Logger(SaleMoveCommand.name);

  constructor(
    private readonly scope: MoveTenantScope,
    private readonly store: SaleMoveStore,
    private readonly preview: SaleMovePreview,
    private readonly signer: MoveTokenSigner,
    private readonly resolutions: MoveResolutions,
    private readonly journal: StockJournalWriter,
    @Inject(CASH_LEDGER) private readonly ledger: ICashLedger,
    private readonly reader: SaleMoveReader,
    private readonly prisma: PrismaService,
    private readonly authority: BranchAuthority,
    private readonly crossing: LowStockCrossing,
  ) {}

  async move(
    input: {
      userId: string;
      originTenantId: string;
      saleId: string;
      idempotencyKey: string | undefined;
      body: MoveRequest;
    },
    now: Date = new Date(),
  ): Promise<MoveResult> {
    try {
      const key = (input.idempotencyKey ?? '').trim();
      if (!key)
        throw new MoveRuleError(
          400,
          'IDEMPOTENCY_KEY_REQUIRED',
          'The Idempotency-Key header is required',
        );
      if (key.length > MAX_IDEMPOTENCY_KEY)
        throw new MoveRuleError(
          400,
          'IDEMPOTENCY_KEY_TOO_LONG',
          `Idempotency-Key: at most ${MAX_IDEMPOTENCY_KEY} characters`,
        );
      const reason = normalizeMoveReason(input.body.reason);
      const requestHash = moveRequestHash(input.saleId, input.body);
      return await this.scope.transaction(() =>
        this.run({ ...input, key, reason, requestHash }, now),
      );
    } catch (error) {
      if (error instanceof MoveRuleError) throw moveHttpError(error);
      if (error instanceof HttpException) throw error;
      if (isIdempotencyKeyRace(error))
        throw moveHttpError(idempotencyKeyReused());
      if (isConcurrencyFailure(error)) {
        this.logger.warn(
          `Move of sale ${input.saleId} hit a concurrent update: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw new ConflictException({
          statusCode: 409,
          error: 'CONCURRENT_UPDATE_CONFLICT',
          code: 'CONCURRENT_UPDATE_CONFLICT',
          message: 'The sale changed at the same time; try again',
        });
      }
      throw error;
    }
  }

  private async run(
    input: {
      userId: string;
      originTenantId: string;
      saleId: string;
      key: string;
      reason: string;
      requestHash: string;
      body: MoveRequest;
    },
    now: Date,
  ): Promise<MoveResult> {
    const { userId, originTenantId, saleId, body } = input;
    const targetTenantId = body.targetTenantId;
    const parties = { actorId: userId, originTenantId, targetTenantId };
    const inOrigin = <T>(fn: () => Promise<T>) =>
      this.scope.run(originTenantId, userId, fn);
    const inTarget = <T>(fn: () => Promise<T>) =>
      this.scope.run(targetTenantId, userId, fn);

    // 1. One move of this sale at a time (and never with its cancel).
    await this.store.lockMove(originTenantId, saleId);
    const recorded = await this.store.findByKey(originTenantId, input.key);
    if (recorded) return this.replay(recorded, input);

    // 2. The origin sale.
    const locked = await this.store.lockSale(originTenantId, saleId);
    if (!locked) throw saleNotFound();
    if (locked.status === 'MOVED' || locked.moved)
      throw new MoveRuleError(
        409,
        'ALREADY_MOVED',
        'The sale was already moved to another branch',
      );
    // A branch the person cannot act in is never touched (not even locked).
    const access =
      targetTenantId === originTenantId
        ? null
        : await this.authority.accessIn(userId, targetTenantId);
    if (access?.kind !== 'OK')
      throw moveBlocked(
        computeTargetBlockers({
          originTenantId,
          targetTenantId,
          access:
            access === null
              ? 'OK'
              : access.kind === 'NOT_A_MEMBER'
                ? 'NOT_A_MEMBER'
                : 'TARGET_INACTIVE',
          canMoveInTarget: false,
          writableTillCount: 0,
        }),
      );
    // The reader runs on the move's transaction client, unscoped (L1).
    const read = <T>(fn: () => Promise<T>) => this.scope.runUnscoped(fn);
    const sale = await read(() => this.reader.loadSale(originTenantId, saleId));
    if (!sale) throw saleNotFound();

    // 3. The tills: origin session(s) of the sale's money, then the target.
    const movements = await this.store.originMovements(
      originTenantId,
      saleId,
      sale.payments.map((p) => p.id),
    );
    // T3 — a session already counted / closed is not refused (the former
    // 409 ORIGIN_TILL_CLOSED_NOT_YET_SUPPORTED is gone): the ledger books
    // the money out of it as a post-close correction. Its lock is the one
    // START_COUNT / CLOSE take: a move and a close serialize, and the
    // second one sees the final state.
    const originSessions = await this.store.lockSessions(
      originTenantId,
      movements.map((m) => m.sessionId),
    );
    const postCloseSessionIds = originSessions
      .filter((s) => tillStatus(s) === 'CLOSED')
      .map((s) => s.id);
    const [targetSession] = await this.store.lockSessions(targetTenantId, [
      body.targetCashSessionId,
    ]);
    if (!targetSession || !isWritableTillFor(targetSession, userId))
      throw new MoveRuleError(
        409,
        'TARGET_TILL_CLOSED',
        'The chosen till of the target branch is not open for you anymore',
      );

    // 4. Customers (pinned: they cannot disappear under the move).
    const linkedCustomer = sale.customerId
      ? await read(() =>
          this.reader.linkedCustomer(
            originTenantId,
            sale.customerId as string,
            targetTenantId,
          ),
        )
      : null;
    const chosenCustomer =
      body.customerResolution?.mode === 'LINK_EXISTING'
        ? this.resolutions.resolveCustomerChoice(parties, {
            targetCustomerId: body.customerResolution.targetCustomerId ?? null,
            matchToken: body.customerResolution.matchToken ?? null,
          })
        : null;
    await this.store.lockCustomers([
      ...(sale.customerId
        ? [{ tenantId: originTenantId, customerId: sale.customerId }]
        : []),
      ...(linkedCustomer
        ? [{ tenantId: targetTenantId, customerId: linkedCustomer.customerId }]
        : []),
      ...(chosenCustomer
        ? [{ tenantId: targetTenantId, customerId: chosenCustomer }]
        : []),
    ]);

    // 5. Stock rows of both sides, tenant by tenant in (tenant, id) order.
    const links = await read(() => this.reader.lineLinks(sale, targetTenantId));
    const stockIds = new Map<string, string[]>([
      [originTenantId, sale.items.map((i) => i.productId)],
      [
        targetTenantId,
        [
          ...[...links.values()].flatMap((l) =>
            l.status === 'LINKED' ? [l.productId] : [],
          ),
          ...(body.productResolutions ?? []).flatMap((r) =>
            r.mode === 'LINK_EXISTING' && r.targetProductId
              ? [r.targetProductId]
              : [],
          ),
        ],
      ],
    ]);
    for (const tenantId of [...stockIds.keys()].sort()) {
      const ids = stockIds.get(tenantId) ?? [];
      if (ids.length)
        await this.scope.run(tenantId, userId, () =>
          this.journal.lockStock(ids),
        );
    }

    // Under the locks: permissions, blockers, token, resolutions.
    const current = await read(() =>
      this.preview.current(userId, originTenantId, saleId, targetTenantId, now),
    );
    const check = this.signer.verify(body.token, current.hashes, now);
    if (check.result === 'MALFORMED')
      throw new MoveRuleError(
        400,
        'MOVE_TOKEN_INVALID',
        'The preview token is not valid; preview again',
      );
    if (check.result === 'EXPIRED')
      throw new MoveRuleError(
        409,
        'MOVE_TOKEN_EXPIRED',
        'The preview expired; preview again',
      );
    if (check.result === 'MISMATCH')
      throw new MoveRuleError(
        409,
        'CONFLICT',
        'Something shown in the preview changed; preview again',
        { changed: check.changed },
      );
    const plan = planMoveResolutions(currentState(current), body);

    const actor = await this.actor(userId);
    const warnings = new Set<MoveWarning>();

    // Writes. a) Resolutions → the target product / variant of each line.
    const targetOf = await this.resolveLines(
      parties,
      current,
      plan.lines,
      warnings,
    );
    let targetCustomerId: string | null = null;
    switch (plan.customer.mode) {
      case 'LINKED':
        targetCustomerId = plan.customer.customerId;
        break;
      case 'COPY':
        targetCustomerId = await this.resolutions.copyCustomer(
          parties,
          sale.customerId as string,
        );
        break;
      case 'LINK_EXISTING':
        targetCustomerId = chosenCustomer as string;
        await this.resolutions.linkCustomer(
          parties,
          sale.customerId as string,
          targetCustomerId,
        );
        break;
      case 'NO_CUSTOMER':
        break;
    }

    // b) Origin stock back (SALE_MOVE_RETURN, backorders served after).
    const detail = await inOrigin(() =>
      this.store.originDetail(originTenantId, saleId),
    );
    if (!detail) throw saleNotFound();
    await inOrigin(async () => {
      const back = await this.journal.reverseSale(
        {
          saleId,
          actor,
          reversalType: 'SALE_MOVE_RETURN',
          confirmedAt: sale.confirmedAt,
          lines: detail.items.map((i) => ({
            productId: i.productId,
            variantId: i.variantId,
            quantity: i.quantity,
          })),
        },
        now,
      );
      // The low-stock edge of the origin (re-arm), like a cancellation (M2).
      if (back.status === 'REVERSED')
        await this.crossing.record(back.movements);
    });

    // c) The target sale with its folio.
    const folio = await inTarget(() =>
      this.store.allocateFolio(targetTenantId, now),
    );
    const methodOf = new Map(
      plan.payments.map((p) => [p.paymentId, p.targetMethod]),
    );
    const seller =
      detail.sellerUserId &&
      (await this.store.isMember(targetTenantId, detail.sellerUserId))
        ? detail.sellerUserId
        : null;
    const created = await inTarget(() =>
      this.store.createTargetSale({
        tenantId: targetTenantId,
        userId,
        sellerUserId: seller,
        customerId: targetCustomerId,
        register: targetSession.registerName,
        // The origin's channel (verify L3): an ONLINE sale stays ONLINE.
        channel: detail.channel,
        folio,
        confirmedAt: sale.confirmedAt,
        subtotalCents: sale.subtotalCents,
        discountCents: sale.discountCents,
        totalCents: sale.totalCents,
        paidCents: sale.paidCents,
        changeDueCents: sale.changeDueCents,
        items: detail.items.map((item) => {
          const target = targetOf.get(item.id);
          if (!target) throw new Error(`Line ${item.id} has no target`);
          return {
            productId: target.productId,
            variantId: target.variantId,
            productName: item.productName,
            variantName: item.variantName,
            imageUrl: item.imageUrl,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents,
            unitPriceCurrency: item.unitPriceCurrency,
            originalPriceCents: item.originalPriceCents,
            priceSource: item.priceSource,
            customPriceCents: item.customPriceCents,
            discountType: item.discountType,
            discountValue: item.discountValue,
            discountAmountCents: item.discountAmountCents,
            rewardDiscountPercent: item.rewardDiscountPercent,
            rewardKind: item.rewardKind,
            prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
            discountTitle: item.discountTitle,
            discountedAt: item.discountedAt,
            // A reward line's amount is read through its promotion (doc 79
            // §9.1: promotions as charged); any other line drops it.
            promotionId: isRewardLine(item) ? item.promotionId : null,
            zeroPriceKind: item.zeroPriceKind,
            zeroPriceApproverUserId: item.zeroPriceApproverUserId,
            zeroPriceApproverName: item.zeroPriceApproverName,
            zeroPriceReason: item.zeroPriceReason,
            quantityScale: item.quantityScale,
            quantityUnit: item.quantityUnit,
            requestedAmountCents: item.requestedAmountCents,
            createdAt: item.createdAt,
          };
        }),
        payments: detail.payments.map((p) => {
          const method = methodOf.get(p.id) ?? null;
          return {
            originPaymentId: p.id,
            method: p.method,
            amountCents: p.amountCents,
            reference: p.reference,
            // verify L3 — the origin metadata is kept; a card / transfer
            // takes the target catalog method chosen.
            metadataJson: targetPaymentMetadata(p.metadataJson, method),
          };
        }),
      }),
    );

    // d) Target stock out (SALE_MOVE_SALE; may go negative, S6).
    const out = await inTarget(async () => {
      const rows = await this.journal.chargeMovedSale(
        detail.items.map((item) => {
          const target = targetOf.get(item.id)!;
          return {
            productId: target.productId,
            variantId: target.variantId,
            quantity: item.quantity,
          };
        }),
        { saleId: created.saleId, actor },
        now,
      );
      // The low-stock edge of the target (flag), like a charge (M2).
      await this.crossing.record(rows);
      return rows;
    });
    if (out.some((row) => row.balanceAfter < 0)) warnings.add('NEGATIVE_STOCK');

    // e) The money (only what was in a till).
    const amounts = tillAmounts(
      detail.payments.map((p) => ({
        paymentId: p.id,
        method: p.method,
        amountCents: p.amountCents,
      })),
      detail.changeDueCents,
    );
    // A payment's till: its PAYMENT row, or — the sale arrived by a move
    // (verify H2) — its SALE_MOVED_IN row, whose amount is what entered
    // (already net of the change).
    const sessionOf = new Map(
      movements
        .filter((m) => m.sourceType === 'PAYMENT' || m.kind === 'SALE_MOVED_IN')
        .map((m) => [m.sourceId, m.sessionId]),
    );
    const movedIn = new Map<string, number>();
    for (const m of movements)
      if (m.kind === 'SALE_MOVED_IN')
        movedIn.set(m.sourceId, (movedIn.get(m.sourceId) ?? 0) + m.deltaCents);
    for (const [paymentId, cents] of movedIn) amounts.set(paymentId, cents);
    const tilled = detail.payments.filter((p) => sessionOf.has(p.id));
    for (const session of originSessions) {
      const payments = tilled.filter((p) => sessionOf.get(p.id) === session.id);
      if (!payments.length) continue;
      await inOrigin(() =>
        this.ledger.recordSaleMove({
          direction: 'OUT',
          sessionId: session.id,
          actorId: userId,
          reason: input.reason,
          occurredAt: now,
          payments: payments.map((p) => ({
            paymentId: p.id,
            method: ledgerMethod(p.method),
            amountCents: amounts.get(p.id) ?? 0,
            metadataJson: p.metadataJson,
          })),
        }),
      );
    }
    if (tilled.length) {
      await inTarget(() =>
        this.ledger.recordSaleMove({
          direction: 'IN',
          sessionId: targetSession.id,
          actorId: userId,
          reason: input.reason,
          occurredAt: now,
          payments: tilled.map((p) => {
            const method = methodOf.get(p.id) ?? null;
            return {
              paymentId: created.paymentIdOf.get(p.id) as string,
              method: ledgerMethod(p.method),
              amountCents: amounts.get(p.id) ?? 0,
              metadataJson: method
                ? {
                    catalog: {
                      paymentMethodId: method.paymentMethodId,
                      name: method.name,
                    },
                  }
                : null,
            };
          }),
        }),
      );
    }

    // f) The origin is MOVED; g) the record (with the replay answer).
    if (!(await inOrigin(() => this.store.markMoved(originTenantId, saleId))))
      throw new MoveRuleError(
        409,
        'CONCURRENT_UPDATE_CONFLICT',
        'The sale changed at the same time; try again',
      );
    // h) `sale.moved` in both outboxes (only if this commits).
    const event = {
      originTenantId,
      originSaleId: saleId,
      originFolio: sale.folio,
      targetTenantId,
      targetSaleId: created.saleId,
      targetFolio: folio,
      movedById: userId,
      movedByName: actor.displayName,
      reason: input.reason,
      movedAt: now.toISOString(),
    };
    await inOrigin(() =>
      this.store.publishMoved(originTenantId, saleId, event),
    );
    await inTarget(() =>
      this.store.publishMoved(targetTenantId, created.saleId, event),
    );
    // T4 (doc 79 §7) — the SALE_MOVED staff notice of each branch (durable
    // notice rows, same transaction): move:Sale holders there, plus the owner
    // of each origin till the money left (post-close flagged).
    const notices = movedNotices({
      originTenantId,
      originSaleId: saleId,
      originFolio: sale.folio,
      targetTenantId,
      targetSaleId: created.saleId,
      targetFolio: folio,
      movedByUserId: userId,
      movedByName: actor.displayName,
      reason: input.reason,
      originSessions,
      postCloseSessionIds,
    });
    await inOrigin(() =>
      this.store.enqueueMovedNotice(originTenantId, notices.origin),
    );
    await inTarget(() =>
      this.store.enqueueMovedNotice(targetTenantId, notices.target),
    );
    const result: MoveResult = {
      originSaleId: saleId,
      targetSaleId: created.saleId,
      targetFolio: folio,
      warnings: [...warnings].sort(),
    };
    await this.store.recordMove({
      originTenantId,
      originSaleId: saleId,
      targetTenantId,
      targetSaleId: created.saleId,
      reason: input.reason,
      movedById: userId,
      movedAt: now,
      originCashSessionId: originSessions[0]?.id ?? null,
      originSessionClosed: postCloseSessionIds.length > 0,
      targetCashSessionId: targetSession.id,
      idempotencyKey: input.key,
      resolutionsJson: {
        v: 1,
        requestHash: input.requestHash,
        lines: plan.lines.map((line) => ({
          ...line,
          target: targetOf.get(line.lineId) ?? null,
        })),
        customer: { ...plan.customer, targetCustomerId },
        payments: plan.payments.map((p) => ({
          ...p,
          targetPaymentId: created.paymentIdOf.get(p.paymentId) ?? null,
        })),
        originSessionIds: originSessions.map((s) => s.id),
        // T3 — the sessions the money left as a post-close correction.
        postCloseSessionIds,
        response: { ...result },
      } as unknown as Prisma.InputJsonValue,
    });
    return result;
  }

  /** The same Idempotency-Key again: the recorded answer, or 409. */
  private replay(
    recorded: {
      originSaleId: string;
      targetSaleId: string | null;
      movedById: string;
      resolutionsJson: unknown;
    },
    input: { userId: string; saleId: string; requestHash: string },
  ): MoveResult {
    const json = (recorded.resolutionsJson ?? {}) as {
      requestHash?: string;
      response?: MoveResult;
    };
    if (
      recorded.originSaleId !== input.saleId ||
      recorded.movedById !== input.userId ||
      json.requestHash !== input.requestHash ||
      !json.response
    )
      throw idempotencyKeyReused();
    return json.response;
  }

  private async actor(userId: string): Promise<StockActor> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    });
    return { id: userId, displayName: user?.name ?? 'Usuario' };
  }

  /**
   * The target product / variant of every line: the linked one, a copy
   * (once per origin product) or the existing product chosen (linked once
   * per origin product). A variant line needs its variant paired there.
   */
  private async resolveLines(
    parties: {
      actorId: string;
      originTenantId: string;
      targetTenantId: string;
    },
    current: MovePreviewState,
    lines: PlannedLine[],
    warnings: Set<MoveWarning>,
  ): Promise<Map<string, { productId: string; variantId: string | null }>> {
    const itemOf = new Map(current.sale.items.map((i) => [i.id, i]));
    const byProduct = new Map<
      string,
      { mode: string; target: string | null }
    >();
    const copies = new Map<
      string,
      { productId: string; variantOf: Map<string, string> }
    >();
    const out = new Map<
      string,
      { productId: string; variantId: string | null }
    >();
    // T4 — origin variant → the explicit target variant chosen (or null).
    const pickedVariant = new Map<string, string | null>();
    for (const line of lines) {
      const item = itemOf.get(line.lineId)!;
      if (line.mode === 'LINKED') {
        out.set(line.lineId, {
          productId: line.productId,
          variantId: line.variantId,
        });
        continue;
      }
      // One decision per origin product (two lines of it, two variants).
      const target =
        line.mode === 'LINK_EXISTING' ? line.targetProductId : null;
      // T4 — one explicit target variant per origin variant.
      if (line.mode === 'LINK_EXISTING' && item.variantId) {
        const chosen = line.targetVariantId ?? null;
        const before = pickedVariant.get(item.variantId);
        if (before !== undefined && before !== chosen)
          throw resolutionInvalid(
            'targetVariantId',
            'CONFLICTING',
            `lines of the same variant need the same targetVariantId (${line.lineId})`,
          );
        pickedVariant.set(item.variantId, chosen);
      }
      const seen = byProduct.get(item.productId);
      if (seen && (seen.mode !== line.mode || seen.target !== target))
        throw resolutionInvalid(
          'productResolutions',
          'CONFLICTING',
          `lines of the same product need the same resolution (${line.lineId})`,
        );
      byProduct.set(item.productId, { mode: line.mode, target });

      if (line.mode === 'COPY') {
        let copy = copies.get(item.productId);
        if (!copy) {
          copy = await this.resolutions.copyProduct(parties, item.productId);
          copies.set(item.productId, copy);
          const imaged = await this.store.hasImages(
            parties.originTenantId,
            item.productId,
          );
          if (imaged) warnings.add('IMAGES_NOT_COPIED');
        }
        const variantId = item.variantId
          ? (copy.variantOf.get(item.variantId) ?? null)
          : null;
        if (item.variantId && !variantId)
          throw resolutionInvalid(
            'productResolutions',
            'VARIANT_NOT_COPIED',
            `the variant of line ${line.lineId} has no copy`,
          );
        out.set(line.lineId, { productId: copy.productId, variantId });
        continue;
      }

      if (!seen)
        await this.resolutions.linkProduct(
          parties,
          item.productId,
          line.targetProductId,
        );
      const product = await this.scope.run(
        parties.targetTenantId,
        parties.actorId,
        () =>
          this.store.targetProduct(
            parties.targetTenantId,
            line.targetProductId,
          ),
      );
      let variantId: string | null = null;
      if (item.variantId && line.targetVariantId) {
        // T4 — pair it with the chosen variant (the PUT pairing rules).
        await this.resolutions.pairVariant(parties, {
          originProductId: item.productId,
          originVariantId: item.variantId,
          targetProductId: line.targetProductId,
          targetVariantId: line.targetVariantId,
        });
        variantId = line.targetVariantId;
      } else if (item.variantId) {
        variantId = await this.scope.run(
          parties.targetTenantId,
          parties.actorId,
          () =>
            this.store.linkedVariant(
              parties.originTenantId,
              item.variantId as string,
              parties.targetTenantId,
              line.targetProductId,
            ),
        );
        if (!variantId)
          throw resolutionInvalid(
            'productResolutions',
            'VARIANT_NOT_LINKED',
            `the variant of line ${line.lineId} has no pair in that product`,
          );
      } else if (product?.hasVariants) {
        throw resolutionInvalid(
          'productResolutions',
          'HAS_VARIANTS',
          `line ${line.lineId} has no variant but that product has variants`,
        );
      }
      out.set(line.lineId, { productId: line.targetProductId, variantId });
    }
    return out;
  }
}

const idempotencyKeyReused = () =>
  new MoveRuleError(
    409,
    'IDEMPOTENCY_KEY_REUSED',
    'This Idempotency-Key was already used for another move',
  );

/**
 * verify L3 — the target payment's metadata: the origin payment's keys kept,
 * with `catalog` replaced by the target method chosen (card / transfer).
 * Cash (no method) keeps the origin metadata as it was.
 */
export function targetPaymentMetadata(
  origin: Prisma.JsonValue | null,
  method: { paymentMethodId: string; name: string } | null,
): Prisma.InputJsonValue | null {
  const base =
    origin !== null && typeof origin === 'object' && !Array.isArray(origin)
      ? origin
      : null;
  if (!method) return (base ?? null) as Prisma.InputJsonValue | null;
  return {
    ...(base ?? {}),
    catalog: { paymentMethodId: method.paymentMethodId, name: method.name },
  } as Prisma.InputJsonValue;
}

/** The preview pieces the resolution rules read. */
function currentState(current: MovePreviewState): MoveCurrentState {
  const variantLines = new Set(
    current.sale.items.filter((i) => i.variantId !== null).map((i) => i.id),
  );
  return {
    lines: current.view.lines.map((line) => ({
      lineId: line.lineId,
      variantLine: variantLines.has(line.lineId),
      target:
        line.target.status === 'LINKED'
          ? {
              status: 'LINKED',
              productId: line.target.productId,
              variantId: line.target.variantId,
            }
          : { status: 'NOT_LINKED' },
    })),
    customer: {
      status: current.view.customer.status,
      targetCustomerId: current.view.customer.targetCustomerId,
    },
    payments: current.view.payments.map((p) => ({
      paymentId: p.paymentId,
      method: p.method,
      amountCents: p.amountCents,
      ...(p.targetMethodOptions
        ? {
            targetMethodOptions: p.targetMethodOptions.map((o) => ({
              paymentMethodId: o.paymentMethodId,
              name: o.name,
              type: o.type,
            })),
          }
        : {}),
    })),
  };
}
