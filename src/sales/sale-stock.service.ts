import { Inject, Injectable, Logger } from '@nestjs/common';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import {
  InsufficientStockError,
  StockBucketNotFoundError,
} from '../inventory/domain/stock-journal.errors';
import type {
  AppliedStockMovement,
  SaleReversalOutcome,
  StockActor,
  StockChargeItem,
} from '../inventory/domain/stock-journal.types';
import { BusinessRuleViolationError } from '../shared/domain/domain-error';
import { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import {
  STOCK_ALERT_STATE_REPOSITORY,
  type IStockAlertStateRepository,
} from '../stock-alerts/domain/stock-alert-state.repository';
import { LowStockCrossing } from '../stock-alerts/infrastructure/low-stock-crossing.service';
import { loadReservedStock } from '../inventory/infrastructure/backorder-reserved-stock';
import { StockReservedForBackorderError } from './stock-reserved-for-backorder.error';
import { StockReservedForDeferredSaleError } from './stock-reserved-for-deferred-sale.error';
import {
  SaleStockShortageError,
  type SaleStockShortageDetail,
} from './sale-stock-shortage.error';

/** Journal actor name for bot-originated sale movements. */
export const BOT_STOCK_ACTOR_NAME = 'Bot';

/**
 * Journal actor name for system movements (pay-in-store-pickup / T2: the hold
 * sweep releasing an expired hold). No user id.
 */
export const SYSTEM_STOCK_ACTOR_NAME = 'Sistema';

/** Fallback when the acting user row cannot be read (should not happen). */
const UNKNOWN_USER_NAME = 'Usuario';

/**
 * Who moves the stock: the authenticated POS user, the bot on their behalf, or
 * the system (no person; `userId` is not recorded).
 */
export interface SaleStockActor {
  kind: 'user' | 'bot' | 'system';
  userId: string;
}

export const STOCK_INSUFFICIENT_AT_CONFIRM = 'STOCK_INSUFFICIENT_AT_CONFIRM';

/**
 * reserved-stock / T2 (S6) — a manager approval to sell units deferred sales
 * hold (branch policy ALLOW_WITH_PIN). `donorSaleIds` are the candidate
 * deferred sales the caller already locked (`lockOverrideDonors`, before the
 * stock locks); `verify` checks the approval (PIN) and runs only when the
 * charge really needs the deferred units.
 */
export interface ReservedStockOverride {
  donorSaleIds: string[];
  actorUserId: string;
  approverUserId: string;
  verify: () => Promise<void>;
}

/** One line taken from a deferred sale by an approved override. */
export interface ReservedStockTake {
  donorSaleId: string;
  productId: string;
  variantId: string | null;
  quantity: number;
}

/** reserved-stock / T1 (S2, S8) — the stock mode a charge applied. */
export type SaleStockMode = 'AT_SALE' | 'AT_DELIVERY';

/**
 * The stock mode a charge applied, read from what it wrote: AT_DELIVERY when
 * it reserved (`SALE_RESERVE`), else AT_SALE (also when nothing tracked stock).
 */
export function stockModeOf(
  movements: readonly AppliedStockMovement[],
): SaleStockMode {
  return movements.some((m) => m.type === 'SALE_RESERVE')
    ? 'AT_DELIVERY'
    : 'AT_SALE';
}

/**
 * Sale-side facade over the O1 stock journal (T4): FEFO charge on confirm,
 * exact reversal on cancel, each followed by the shared low-stock edge
 * (`LowStockCrossing`). Must run inside the sale's ambient `TenantPrismaService.runInTransaction`.
 */
@Injectable()
export class SaleStockService {
  private readonly logger = new Logger(SaleStockService.name);
  private readonly crossing: LowStockCrossing;

  constructor(
    private readonly journal: StockJournalWriter,
    private readonly tenantPrisma: TenantPrismaService,
    outbox: OutboxWriterService,
    @Inject(STOCK_ALERT_STATE_REPOSITORY)
    alertState: IStockAlertStateRepository,
  ) {
    this.crossing = new LowStockCrossing(tenantPrisma, outbox, alertState);
  }

  /**
   * Takes the journal locks of these products (products, lots, variants; id
   * order) without writing. A confirmation calls this BEFORE it writes the sale
   * lines (their foreign keys take `FOR KEY SHARE` on the product / variant
   * rows) and before it claims promotion capacity: two confirmations of one
   * product would otherwise both hold KEY SHARE and both wait for the charge's
   * `FOR UPDATE` (deadlock, 40P01). Global order: stock → sale lines →
   * promotion capacity → backorder rows.
   */
  async lockStock(productIds: string[]): Promise<void> {
    await this.journal.lockStock(productIds);
  }

  /**
   * Charges the sale lines through the journal. Insufficient (or missing)
   * stock keeps the sales contract: 409 `STOCK_INSUFFICIENT_AT_CONFIRM`.
   *
   * `reservedAware` (the counter charge only, never a bot checkout): when the
   * shortage of the failing line is covered by units held for RESERVED
   * backorders (`sellable + reserved ≥ requested`) the answer is
   * `STOCK_RESERVED_FOR_BACKORDER {available, reserved}` instead (restock-
   * backorder / T5b, contract v1 §4).
   */
  async charge(input: {
    saleId: string;
    items: StockChargeItem[];
    actor: SaleStockActor;
    now?: Date;
    reservedAware?: boolean;
    /**
     * reserved-stock / T1 (S2) — the sale is delivered later (deliveryStatus
     * PENDING): under an AT_DELIVERY branch the FEFO buckets are reserved
     * (`SALE_RESERVE`) instead of consumed (`SALE`). See `stockModeOf`.
     */
    deferred?: boolean;
    /**
     * reserved-stock / T2 (S6) — a manager approval under ALLOW_WITH_PIN:
     * when the sellable stock falls short and deferred-sale holds of the
     * locked donors cover it, those units are taken (see `takeFromDeferredSales`).
     */
    override?: ReservedStockOverride | null;
  }): Promise<AppliedStockMovement[]> {
    const actor = await this.resolveActor(input.actor);
    const reserve = await this.reservesAtCharge(input.deferred === true);
    const context = {
      saleId: input.saleId,
      actor,
      ...(reserve ? { reserve: true } : {}),
    };
    let movements: AppliedStockMovement[];
    try {
      movements = await this.journal.charge(input.items, context, input.now);
    } catch (error) {
      // The journal writes nothing before it refuses a line, so the charge
      // may be retried in this transaction once the units are freed.
      if (input.override && error instanceof InsufficientStockError) {
        const taken = await this.takeFromDeferredSales(
          input.saleId,
          input.items,
          input.override,
          actor,
          input.now,
        );
        if (taken) {
          const charged = await this.retryCharge(
            input.items,
            context,
            taken.chargeAt,
          );
          const all = [...taken.released, ...charged];
          await this.crossing.record(all);
          return charged;
        }
      }
      if (input.reservedAware && error instanceof InsufficientStockError) {
        await this.throwIfCoveredByReservations(input.items, input.now);
      }
      if (
        error instanceof InsufficientStockError ||
        error instanceof StockBucketNotFoundError
      ) {
        throw new BusinessRuleViolationError(
          STOCK_INSUFFICIENT_AT_CONFIRM,
          STOCK_INSUFFICIENT_AT_CONFIRM,
        );
      }
      throw error;
    }
    await this.crossing.record(movements);
    return movements;
  }

  /**
   * restock-backorder / T3 — charges a cart in which some lines confirm RESERVED
   * backorders (contract v1 §7.4). The units a backorder holds go back to the
   * buckets they came from (`BACKORDER_RELEASE`) and the normal charge of the
   * whole cart follows in the same transaction. The release runs WITHOUT the
   * stock-increase listeners (`allocate: false`): the released units must not be
   * offered to another waiting backorder between the release and the sale.
   * Callers hold the product locks already (`lockStock` of every product of the
   * cart), so nobody else can take the released units either. The low-stock edge
   * sees the release and the sale rows together, i.e. the real net change.
   */
  async chargeConsumingBackorders(input: {
    saleId: string;
    items: StockChargeItem[];
    actor: SaleStockActor;
    backorderIds: string[];
    now?: Date;
    /** reserved-stock / T1 — delivered later: see `charge`. */
    deferred?: boolean;
  }): Promise<AppliedStockMovement[]> {
    const actor = await this.resolveActor(input.actor);
    const reserve = await this.reservesAtCharge(input.deferred === true);
    const releaseAt = input.now ?? new Date();
    const released: AppliedStockMovement[] = [];
    for (const backorderId of input.backorderIds) {
      released.push(
        ...(await this.journal.releaseBackorder(
          { backorderId, actor, allocate: false },
          releaseAt,
        )),
      );
    }
    // The sale rows are stamped after the release rows (the kardex orders by createdAt).
    const chargeAt = new Date(Math.max(Date.now(), releaseAt.getTime() + 1));
    let charged: AppliedStockMovement[];
    try {
      charged = await this.journal.charge(
        input.items,
        {
          saleId: input.saleId,
          actor,
          ...(reserve ? { reserve: true } : {}),
        },
        chargeAt,
      );
    } catch (error) {
      if (
        error instanceof InsufficientStockError ||
        error instanceof StockBucketNotFoundError
      ) {
        throw new BusinessRuleViolationError(
          STOCK_INSUFFICIENT_AT_CONFIRM,
          STOCK_INSUFFICIENT_AT_CONFIRM,
        );
      }
      throw error;
    }
    const movements = [...released, ...charged];
    await this.crossing.record(movements);
    return movements;
  }

  /** Second charge attempt after an override freed units (same contract). */
  private async retryCharge(
    items: StockChargeItem[],
    context: { saleId: string; actor: StockActor; reserve?: boolean },
    now: Date,
  ): Promise<AppliedStockMovement[]> {
    try {
      return await this.journal.charge(items, context, now);
    } catch (error) {
      if (
        error instanceof InsufficientStockError ||
        error instanceof StockBucketNotFoundError
      ) {
        throw new BusinessRuleViolationError(
          STOCK_INSUFFICIENT_AT_CONFIRM,
          STOCK_INSUFFICIENT_AT_CONFIRM,
        );
      }
      throw error;
    }
  }

  /**
   * reserved-stock / T2 (S6) — candidate donors of an override: CONFIRMED
   * AT_DELIVERY sales (not `excludeSaleId`) that still hold units of these
   * products, locked `FOR UPDATE` in id order. Must run BEFORE the stock
   * locks (global order: sale rows → products → lots → variants → backorder
   * rows); the selling sale row is already locked by the charge. A deferred
   * sale that starts holding after this read is simply not a donor.
   */
  async lockOverrideDonors(
    excludeSaleId: string,
    productIds: string[],
  ): Promise<string[]> {
    const tenantId = this.tenantPrisma.getTenantId();
    const db = this.tenantPrisma.getClient();
    const holds = await db.stockMovement.groupBy({
      by: ['groupId'],
      where: {
        tenantId,
        groupType: 'SALE',
        productId: { in: [...new Set(productIds)] },
        type: { in: ['SALE_RESERVE', 'SALE_RELEASE'] },
        groupId: { not: excludeSaleId },
      },
      _sum: { delta: true },
    });
    const ids = holds
      .filter((row) => (row._sum.delta ?? 0) < 0)
      .map((row) => row.groupId)
      .sort();
    const locked: string[] = [];
    for (const id of ids) {
      const rows = await db.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "sales"
        WHERE "id" = ${id} AND "tenantId" = ${tenantId}
          AND "status" = 'CONFIRMED' AND "stockMode" = 'AT_DELIVERY'
        FOR UPDATE`;
      if (rows.length > 0) locked.push(id);
    }
    return locked;
  }

  /**
   * reserved-stock / T2 (S6) — frees, from deferred-sale holds only (never
   * backorders), the units the charge is missing. Per line (product /
   * variant, demand summed over the cart): missing = demand − sellable; the
   * donors are taken NEWEST first (latest `confirmedAt`, then id desc): the
   * oldest commitments are protected. Returns null — nothing written, the
   * approval not verified — when no line is short or the donors cannot cover
   * every short line (the caller answers the usual 409). Otherwise verifies
   * the approval, writes `SALE_RELEASE` on each donor, adds the donor's
   * shortage and one audit row per donor + line, all in this transaction.
   */
  private async takeFromDeferredSales(
    sellingSaleId: string,
    items: StockChargeItem[],
    override: ReservedStockOverride,
    actor: StockActor,
    now: Date = new Date(),
  ): Promise<{ released: AppliedStockMovement[]; chargeAt: Date } | null> {
    if (override.donorSaleIds.length === 0) return null;
    const tenantId = this.tenantPrisma.getTenantId();
    const db = this.tenantPrisma.getClient();

    const demand = new Map<
      string,
      { productId: string; variantId: string | null; quantity: number }
    >();
    for (const item of items) {
      const variantId = item.variantId ?? null;
      const key = `${item.productId}:${variantId ?? ''}`;
      const entry = demand.get(key);
      if (entry) entry.quantity += item.quantity;
      else
        demand.set(key, {
          productId: item.productId,
          variantId,
          quantity: item.quantity,
        });
    }

    const donors = await db.sale.findMany({
      where: { tenantId, id: { in: override.donorSaleIds } },
      select: { id: true, confirmedAt: true },
    });
    donors.sort(
      (a, b) =>
        (b.confirmedAt?.getTime() ?? 0) - (a.confirmedAt?.getTime() ?? 0) ||
        b.id.localeCompare(a.id),
    );

    const takes: ReservedStockTake[] = [];
    for (const line of demand.values()) {
      const sellable = await this.journal.lockSellable(
        line.productId,
        line.variantId,
        now,
      );
      if (sellable === null || sellable >= line.quantity) continue;
      let missing = line.quantity - sellable;
      for (const donor of donors) {
        if (missing <= 0) break;
        const held = await this.journal.saleHeldSellable(
          {
            saleId: donor.id,
            productId: line.productId,
            variantId: line.variantId,
          },
          now,
        );
        const take = Math.min(held, missing);
        if (take <= 0) continue;
        takes.push({
          donorSaleId: donor.id,
          productId: line.productId,
          variantId: line.variantId,
          quantity: take,
        });
        missing -= take;
      }
      if (missing > 0) return null;
    }
    if (takes.length === 0) return null;

    await override.verify();

    const released: AppliedStockMovement[] = [];
    let at = now.getTime();
    for (const take of takes) {
      const rows = await this.journal.releaseSaleHoldUnits(
        { ...take, saleId: take.donorSaleId, actor },
        new Date(at),
      );
      released.push(...rows);
      at += Math.max(rows.length, 1);
      await this.addShortage(take);
    }
    await db.saleReservedStockOverride.createMany({
      data: takes.map((take) => ({
        tenantId,
        saleId: sellingSaleId,
        donorSaleId: take.donorSaleId,
        productId: take.productId,
        variantId: take.variantId,
        quantity: take.quantity,
        actorUserId: override.actorUserId,
        approverUserId: override.approverUserId,
      })),
    });
    // The sale rows are stamped after the release rows (kardex order).
    return { released, chargeAt: new Date(Math.max(Date.now(), at + 1)) };
  }

  /** Adds `quantity` to the donor's shortage of one line (donor row locked). */
  private async addShortage(take: ReservedStockTake): Promise<void> {
    const tenantId = this.tenantPrisma.getTenantId();
    const db = this.tenantPrisma.getClient();
    const existing = await db.saleStockShortage.findFirst({
      where: {
        tenantId,
        saleId: take.donorSaleId,
        productId: take.productId,
        variantId: take.variantId,
      },
      select: { id: true },
    });
    if (existing) {
      await db.saleStockShortage.update({
        where: { id: existing.id },
        data: { quantity: { increment: take.quantity } },
      });
    } else {
      await db.saleStockShortage.create({
        data: {
          tenantId,
          saleId: take.donorSaleId,
          productId: take.productId,
          variantId: take.variantId,
          quantity: take.quantity,
        },
      });
    }
  }

  /** reserved-stock / T2 (S7) — the sale's shortage lines (empty = none). */
  async shortageOf(
    saleId: string,
  ): Promise<
    Array<{ productId: string; variantId: string | null; quantity: number }>
  > {
    return this.tenantPrisma.getClient().saleStockShortage.findMany({
      where: { tenantId: this.tenantPrisma.getTenantId(), saleId },
      select: { productId: true, variantId: true, quantity: true },
      orderBy: [{ productId: 'asc' }, { variantId: 'asc' }],
    });
  }

  /**
   * reserved-stock / T2 (S7) — re-reserves from the AVAILABLE stock (FEFO,
   * `SALE_RESERVE` on the sale) every unit the sale is missing and clears its
   * shortage. All or nothing: when the available stock cannot cover every
   * line, throws 409 `SALE_STOCK_SHORTAGE` with one detail per shortage line
   * and writes nothing. No shortage → returns [] without writing. Must run in
   * the caller's transaction after the sale row is locked (then the stock).
   */
  async reReserveShortage(input: {
    saleId: string;
    actor: SaleStockActor;
    now?: Date;
  }): Promise<
    Array<{ productId: string; variantId: string | null; quantity: number }>
  > {
    const shortage = await this.shortageOf(input.saleId);
    if (shortage.length === 0) return [];
    // reserved-stock / T3 (S7) — the re-reserve locks the shortage products
    // and the conversion that usually follows locks the held ones: take both
    // in ONE ascending pass now (products → lots → variants), so a held
    // product with a lower id is never locked after a shortage product.
    const held = await this.journal.saleHeldProductIds(input.saleId);
    await this.journal.lockStock(
      [...new Set([...held, ...shortage.map((line) => line.productId)])].sort(),
    );
    const actor = await this.resolveActor(input.actor);
    let movements: AppliedStockMovement[];
    try {
      movements = await this.journal.charge(
        shortage,
        { saleId: input.saleId, actor, reserve: true },
        input.now,
      );
    } catch (error) {
      if (
        error instanceof InsufficientStockError ||
        error instanceof StockBucketNotFoundError
      ) {
        throw new SaleStockShortageError(
          await this.shortageDetails(shortage, input.now),
        );
      }
      throw error;
    }
    await this.clearShortage(input.saleId);
    await this.crossing.record(movements);
    return shortage;
  }

  private async shortageDetails(
    shortage: Array<{
      productId: string;
      variantId: string | null;
      quantity: number;
    }>,
    now?: Date,
  ): Promise<SaleStockShortageDetail[]> {
    const details: SaleStockShortageDetail[] = [];
    for (const line of shortage) {
      const sellable = await this.journal.lockSellable(
        line.productId,
        line.variantId,
        now,
      );
      details.push({
        productId: line.productId,
        variantId: line.variantId,
        missing: line.quantity,
        available: Math.max(sellable ?? 0, 0),
      });
    }
    return details;
  }

  private async clearShortage(saleId: string): Promise<void> {
    await this.tenantPrisma.getClient().saleStockShortage.deleteMany({
      where: { tenantId: this.tenantPrisma.getTenantId(), saleId },
    });
  }

  /**
   * reserved-stock / T1 (S2, S8) — whether a charge reserves: only when the
   * branch opted in to AT_DELIVERY AND the sale is delivered later
   * (`deliveryStatus` PENDING); a sale delivered at once always consumes.
   * Read inside the charge transaction; the caller captures the applied mode
   * on the sale (`stockModeOf`), so a later settings change never alters it.
   */
  private async reservesAtCharge(deliveredLater: boolean): Promise<boolean> {
    if (!deliveredLater) return false;
    const row = await this.tenantPrisma
      .getClient()
      .tenantPosSettings.findUnique({
        where: { tenantId: this.tenantPrisma.getTenantId() },
        select: { stockDeductionMode: true },
      });
    return row?.stockDeductionMode === 'AT_DELIVERY';
  }

  /**
   * reserved-stock / T1 (S4) — the delivery of a deferred sale: what it holds
   * becomes a definitive sale (`SALE_RELEASE` + `SALE`, same buckets, no
   * backorder allocation in between). No-op (no rows, no locks beyond one
   * read) for a sale that holds nothing — AT_SALE sales, or one already
   * converted / cancelled — so every delivery point may call it. Must run in
   * the delivery's transaction AFTER the sale row is locked or written (lock
   * order sale row → products → lots → variants).
   */
  async convertReservation(input: {
    saleId: string;
    actor: SaleStockActor;
    now?: Date;
    /**
     * reserved-stock / T2 (S7) — a sale with a shortage first re-reserves
     * the missing units from the available stock. `throw` (default: counter
     * handover, route check-in, bot dispatch): when that is not possible, 409
     * `SALE_STOCK_SHORTAGE` and nothing changes. `keep` (carrier tracking:
     * the parcel already left, a carrier fact cannot be refused): converts
     * what is held and keeps the shortage flagged for staff.
     */
    onShortage?: 'throw' | 'keep';
  }): Promise<AppliedStockMovement[]> {
    try {
      await this.reReserveShortage(input);
    } catch (error) {
      if (!(error instanceof SaleStockShortageError)) throw error;
      if (input.onShortage !== 'keep') throw error;
      this.logger.warn(
        `Sale ${input.saleId} left with a stock shortage (carrier event); converting what it holds`,
      );
    }
    const actor = await this.resolveActor(input.actor);
    const movements = await this.journal.convertSaleReservation(
      { saleId: input.saleId, actor },
      input.now,
    );
    if (movements.length > 0) await this.crossing.record(movements);
    return movements;
  }

  /**
   * Restores exactly what the sale consumed. A sale confirmed before the
   * journal (no `SALE` rows) is restored from its `lines` through the journal
   * as well; a post-journal sale without `SALE` rows restores nothing.
   * reserved-stock / T1 (S5) — a deferred sale's hold is released first
   * (`SALE_RELEASE`); the allocator then serves waiting backorders.
   */
  async reverse(input: {
    saleId: string;
    actor: SaleStockActor;
    lines?: StockChargeItem[];
    confirmedAt?: Date | null;
    now?: Date;
  }): Promise<SaleReversalOutcome> {
    const actor = await this.resolveActor(input.actor);
    const outcome = await this.journal.reverseSale(
      {
        saleId: input.saleId,
        actor,
        lines: input.lines,
        confirmedAt: input.confirmedAt,
      },
      input.now,
    );
    if (outcome.status === 'REVERSED')
      await this.crossing.record(outcome.movements);
    // reserved-stock / T2 (S7) — a cancelled sale is missing nothing.
    await this.clearShortage(input.saleId);
    return outcome;
  }

  /**
   * After an insufficient-stock charge: finds the FIRST cart line the sellable
   * stock cannot cover and, when the units reserved for backorders would cover
   * it, throws `STOCK_RESERVED_FOR_BACKORDER`; otherwise returns so the caller
   * raises the plain `STOCK_INSUFFICIENT_AT_CONFIRM`. Runs inside the charge
   * transaction (the journal already holds the stock locks), one batched read
   * of the reserved units for the whole cart.
   */
  private async throwIfCoveredByReservations(
    items: StockChargeItem[],
    now?: Date,
  ): Promise<void> {
    const reserved = await loadReservedStock(
      this.tenantPrisma,
      items.map((item) => item.productId),
    );
    for (const item of items) {
      const variantId = item.variantId ?? null;
      const sellable = await this.journal.lockSellable(
        item.productId,
        variantId,
        now,
      );
      if (sellable === null || sellable >= item.quantity) continue;
      // reserved-stock / T2 (S6) — deferred-sale holds first: the only
      // reservation a manager approval can release (ALLOW_WITH_PIN).
      const deferred = reserved.deferredForLine(item.productId, variantId);
      if (deferred > 0 && sellable + deferred >= item.quantity) {
        throw new StockReservedForDeferredSaleError(
          sellable,
          deferred,
          (await this.reservedStockPolicy()) === 'ALLOW_WITH_PIN',
        );
      }
      const held = reserved.forLine(item.productId, variantId);
      if (held > 0 && sellable + held >= item.quantity) {
        throw new StockReservedForBackorderError(sellable, held);
      }
      return;
    }
  }

  /** reserved-stock / T2 (S6) — the branch policy for reserved stock. */
  async reservedStockPolicy(): Promise<'BLOCK' | 'ALLOW_WITH_PIN'> {
    const row = await this.tenantPrisma
      .getClient()
      .tenantPosSettings.findUnique({
        where: { tenantId: this.tenantPrisma.getTenantId() },
        select: { reservedStockPolicy: true },
      });
    return row?.reservedStockPolicy ?? 'BLOCK';
  }

  private async resolveActor(actor: SaleStockActor): Promise<StockActor> {
    if (actor.kind === 'system') {
      return { id: null, displayName: SYSTEM_STOCK_ACTOR_NAME };
    }
    if (actor.kind === 'bot') {
      return { id: actor.userId, displayName: BOT_STOCK_ACTOR_NAME };
    }
    const user = await this.tenantPrisma
      .getClient()
      .user.findUnique({ where: { id: actor.userId }, select: { name: true } });
    return { id: actor.userId, displayName: user?.name ?? UNKNOWN_USER_NAME };
  }
}
