/**
 * quotation-sale-conversion / T1 — pure line mapping between a POS DRAFT
 * sale and a quotation, in both directions. No I/O: catalog facts and
 * promotion titles are resolved by the application service and passed in.
 *
 * Sale DRAFT → quotation (S2: "precio vigente"):
 *   - plain list line (`default` / `price_list`) → `PRICE_LIST` line at its
 *     pre-discount base, keeping a per-item `appliedPriceListId` override.
 *     The quotation recompute then re-resolves the current list/tier price
 *     and re-evaluates promotions (engine context `QUOTATION`).
 *   - cashier custom price → `CUSTOM` (sticky) at the same unit price.
 *   - manual free-form discount (line or global) → `CUSTOM` at the
 *     DISCOUNTED unit price. Quotations cannot carry a manual discount
 *     breakdown, so the net price is preserved, the breakdown is not.
 *   - promotion per-unit discount → pre-discount base; the promotion is
 *     re-evaluated on the quotation (opt-ins / vetoes are copied by the
 *     service). If it does not re-apply it is reported as dropped.
 *   - BUY_X_GET_Y / ADVANCED whole-line reward and the sale-level ORDER
 *     promotion → re-evaluated on the quotation like every promotion
 *     (audit D16: quotations apply them like the POS); reported as dropped
 *     only when the quotation did not reproduce them.
 *
 * Quotation → sale DRAFT (S5: quoted prices and discounts kept):
 *   - every line becomes a sticky `custom` sale line priced at the quoted
 *     gross unit price (`unitPriceCents + discountAmountCents`, or the
 *     full `unitPriceCents` of a whole-line reward line).
 *   - a quoted per-unit discount becomes a MANUAL sale discount
 *     (`promotionId = null`) with the exact quoted cents, so the sale
 *     recompute never strips or re-prices it.
 *   - audit D16 — a quoted whole-line reward (`rewardKind` set) is mapped
 *     the same way as its FALLBACK: a manual per-unit discount
 *     `floor(R / quantity)` (exact whenever R divides by the quantity). The
 *     sale opening first tries to keep the reward as the promotion's own
 *     application (`openDraftFromQuotation`), which is exact.
 */
import type { SaleItemProps } from '../../sales/domain/sale-item.entity';
import {
  bulkLineSnapshot,
  scaledLineDiscountCents,
  type BulkLineColumns,
  type BulkLineSnapshot,
} from '../../products/domain/bulk-line';

/** The sale line fields the mapping reads (a `SaleItem` satisfies it). */
export interface SaleLineSnapshot {
  id: string;
  productId: string;
  variantId: string | null;
  quantity: number;
  unitPriceCents: number;
  prePriceCentsBeforeDiscount: number | null;
  priceSource: 'default' | 'price_list' | 'custom';
  appliedPriceListId: string | null;
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;
  discountAmountCents: number | null;
  discountTitle: string | null;
  promotionId: string | null;
  rewardKind: 'buy_x_get_y' | 'advanced' | null;
  /** bulk-selling / T2 — scale / presentation / amount snapshot. */
  bulkColumns?: BulkLineColumns;
}

/** Quotation line seed produced from a sale line (ids added by the caller). */
export interface QuotationLineDraft {
  productId: string;
  variantId: string | null;
  quantity: number;
  unitPriceCents: number;
  priceSource: 'PRICE_LIST' | 'CUSTOM';
  appliedPriceListId: string | null;
  customPriceCents: number | null;
  /**
   * bulk-selling / T2 — copied verbatim (grams stay grams, packs packs);
   * absent on an ordinary line.
   */
  bulk?: BulkLineSnapshot;
}

/** An adjustment present on the sale that the quotation does not carry. */
export interface DroppedSaleAdjustment {
  kind: 'ORDER_PROMOTION' | 'REWARD_PROMOTION' | 'LINE_PROMOTION';
  saleItemId: string | null;
  productId: string | null;
  variantId: string | null;
  promotionId: string | null;
  title: string | null;
  /** Total cents the customer no longer saves because of this drop. */
  discountCents: number;
}

/** The quoted line fields the mapping reads (a `QuotationItem` satisfies it). */
export interface QuotedLineSnapshot {
  productId: string;
  variantId: string | null;
  quantity: number;
  /** NET quoted unit price (after the per-unit discount). */
  unitPriceCents: number;
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;
  /** Per-unit discount in cents (0 when none); whole-line on a reward line. */
  discountAmountCents: number;
  promotionId: string | null;
  /** audit D16 / D18 — set on a whole-line reward line (unit price FULL). */
  rewardKind?: 'BUY_X_GET_Y' | 'ADVANCED' | 'CAPPED_DISCOUNT' | null;
  /** audit D16 — units that got the reward (R = discountValue × units). */
  rewardUnitCount?: number | null;
  /** bulk-selling / T2 — scale / presentation / amount snapshot. */
  bulkColumns?: BulkLineColumns;
}

/** Fallback title for a quoted discount whose promotion no longer exists. */
export const QUOTED_DISCOUNT_FALLBACK_TITLE = 'Descuento cotizado';

/**
 * bulk-selling / T2 — the bulk columns of a by-weight / presentation line;
 * `{}` for an ordinary line (its rows keep the column defaults).
 */
function bulkFieldsOf(
  columns: BulkLineColumns | null | undefined,
): Partial<BulkLineSnapshot> {
  const snap = bulkLineSnapshot(columns);
  const ordinary =
    snap.quantityScale === 1 &&
    snap.presentationBaseQuantity === null &&
    snap.quantityUnit === null;
  return ordinary ? {} : snap;
}

/** Whole-line BXGY / ADVANCED reward (mirrors `SaleItem.isBuyXGetYReward`). */
export function isRewardLine(line: SaleLineSnapshot): boolean {
  if (line.rewardKind !== null) return true;
  return (
    line.promotionId !== null &&
    line.prePriceCentsBeforeDiscount !== null &&
    line.prePriceCentsBeforeDiscount === line.unitPriceCents &&
    (line.discountAmountCents ?? 0) > 0
  );
}

/** Manual free-form discount (line or global): discount without promotion. */
export function hasManualDiscount(line: SaleLineSnapshot): boolean {
  return line.discountType !== null && line.promotionId === null;
}

export function mapSaleLineToQuotationLine(
  line: SaleLineSnapshot,
): QuotationLineDraft {
  const identity = {
    productId: line.productId,
    variantId: line.variantId,
    quantity: line.quantity,
    ...(Object.keys(bulkFieldsOf(line.bulkColumns)).length > 0
      ? { bulk: bulkLineSnapshot(line.bulkColumns) }
      : {}),
  };

  if (hasManualDiscount(line)) {
    return {
      ...identity,
      unitPriceCents: line.unitPriceCents,
      priceSource: 'CUSTOM',
      appliedPriceListId: null,
      customPriceCents: line.unitPriceCents,
    };
  }

  // Reward lines keep `unitPriceCents` FULL (prePrice === unitPrice), so
  // the base below is the full unit price for them too.
  const baseCents = line.prePriceCentsBeforeDiscount ?? line.unitPriceCents;
  if (line.priceSource === 'custom') {
    return {
      ...identity,
      unitPriceCents: baseCents,
      priceSource: 'CUSTOM',
      appliedPriceListId: null,
      customPriceCents: baseCents,
    };
  }
  return {
    ...identity,
    unitPriceCents: baseCents,
    priceSource: 'PRICE_LIST',
    appliedPriceListId: line.appliedPriceListId,
    customPriceCents: null,
  };
}

/**
 * Everything the sale had that the resulting quotation does not: the
 * sale-level ORDER promotion, whole-line rewards, and per-unit promotions
 * the quotation engine did not re-apply to the same product/variant.
 */
export function computeDroppedSaleAdjustments(input: {
  saleLines: ReadonlyArray<SaleLineSnapshot>;
  appliedOrderPromotion: {
    promotionId: string | null;
    discountAmountCents: number;
    discountTitle: string | null;
  } | null;
  quotationLines: ReadonlyArray<{
    productId: string;
    variantId: string | null;
    promotionId: string | null;
  }>;
  /** audit D16 — the ORDER promotion the quotation applies (null = none). */
  quotationOrderPromotionId?: string | null;
}): DroppedSaleAdjustment[] {
  const dropped: DroppedSaleAdjustment[] = [];

  if (
    input.appliedOrderPromotion &&
    input.appliedOrderPromotion.discountAmountCents > 0 &&
    !(
      input.quotationOrderPromotionId != null &&
      input.quotationOrderPromotionId ===
        input.appliedOrderPromotion.promotionId
    )
  ) {
    dropped.push({
      kind: 'ORDER_PROMOTION',
      saleItemId: null,
      productId: null,
      variantId: null,
      promotionId: input.appliedOrderPromotion.promotionId,
      title: input.appliedOrderPromotion.discountTitle,
      discountCents: input.appliedOrderPromotion.discountAmountCents,
    });
  }

  for (const line of input.saleLines) {
    if (line.promotionId === null || (line.discountAmountCents ?? 0) <= 0) {
      continue;
    }
    const base = {
      saleItemId: line.id,
      productId: line.productId,
      variantId: line.variantId,
      promotionId: line.promotionId,
      title: line.discountTitle,
    };
    const reapplied = input.quotationLines.some(
      (q) =>
        q.productId === line.productId &&
        q.variantId === line.variantId &&
        q.promotionId === line.promotionId,
    );
    if (isRewardLine(line)) {
      // audit D16 — the quotation applies rewards too; dropped only when it
      // did not reproduce this one.
      if (!reapplied) {
        dropped.push({
          kind: 'REWARD_PROMOTION',
          ...base,
          // Whole-line reward R rides `discountAmountCents` verbatim.
          discountCents: line.discountAmountCents ?? 0,
        });
      }
      continue;
    }
    if (!reapplied) {
      dropped.push({
        kind: 'LINE_PROMOTION',
        ...base,
        // bulk-selling / T4 — per kg / l on a by-weight line: scaled saving.
        discountCents: scaledLineDiscountCents(
          line.unitPriceCents,
          line.discountAmountCents ?? 0,
          line.quantity,
          line.bulkColumns?.quantityScale,
        ),
      });
    }
  }

  return dropped;
}

export type ConvertedSaleLine = Omit<SaleItemProps, 'id' | 'saleId'>;

export function mapQuotationLineToSaleLine(
  line: QuotedLineSnapshot,
  ctx: {
    productName: string;
    variantName: string | null;
    imageUrl: string | null;
    /** Title of `line.promotionId` when it still exists. */
    promotionTitle: string | null;
    now: Date;
  },
): ConvertedSaleLine {
  // audit D16 — a whole-line reward keeps the unit price FULL; its manual
  // fallback is the per-unit share of R (exact when R divides).
  const isReward = (line.rewardKind ?? null) !== null;
  const discountCents = isReward
    ? Math.floor(Math.max(0, line.discountAmountCents) / line.quantity)
    : Math.max(0, line.discountAmountCents);
  const grossCents = isReward
    ? line.unitPriceCents
    : line.unitPriceCents + discountCents;
  const netUnitCents = grossCents - discountCents;
  const hasDiscount = discountCents > 0;

  return {
    ...bulkFieldsOf(line.bulkColumns),
    productId: line.productId,
    variantId: line.variantId,
    productName: ctx.productName,
    variantName: ctx.variantName,
    imageUrl: ctx.imageUrl,
    quantity: line.quantity,
    unitPriceCents: netUnitCents,
    unitPriceCurrency: 'MXN',
    // Sticky: the sale reprice step never touches `custom` lines (S5).
    priceSource: 'custom',
    customPriceCents: grossCents,
    appliedPriceListId: null,
    originalPriceCents: null,
    discountType: hasDiscount
      ? isReward
        ? 'amount'
        : (line.discountType ?? 'amount')
      : null,
    discountValue: hasDiscount
      ? isReward
        ? discountCents
        : (line.discountValue ?? discountCents)
      : null,
    discountAmountCents: hasDiscount ? discountCents : null,
    prePriceCentsBeforeDiscount: hasDiscount ? grossCents : null,
    discountTitle: hasDiscount
      ? (ctx.promotionTitle ?? QUOTED_DISCOUNT_FALLBACK_TITLE)
      : null,
    discountedAt: hasDiscount ? ctx.now : null,
    // Manual on the sale: the engine skips it and the clear step keeps it.
    promotionId: null,
  };
}

/**
 * audit D16 (verify D2) — the EXACT manual fallback of a quoted line. A
 * plain / per-unit line maps to one line (`mapQuotationLineToSaleLine`). A
 * whole-line reward R cannot be a uniform per-unit discount unless R
 * divides by the quantity, so it maps to (at most) two sticky manual lines
 * of the same product whose amounts add up to the quoted NET line exactly:
 *   - `rewardUnitCount` units at `discountValue` off + the rest at full
 *     price, when `discountValue × rewardUnitCount === R` (always true for
 *     engine rewards — what the cashier saw on the quote);
 *   - otherwise `R mod q` units at `floor(R/q) + 1` off + the rest at
 *     `floor(R/q)` off.
 * Discounted parts carry the promotion title; a part with no discount is a
 * plain sticky line at the full unit price.
 */
export function mapQuotationLineToSaleLines(
  line: QuotedLineSnapshot,
  ctx: Parameters<typeof mapQuotationLineToSaleLine>[1],
): ConvertedSaleLine[] {
  if ((line.rewardKind ?? null) === null) {
    return [mapQuotationLineToSaleLine(line, ctx)];
  }
  const bulk = bulkLineSnapshot(line.bulkColumns);
  if (bulk.quantityScale !== 1) {
    // bulk-selling / T2 — grams cannot be split per unit: one line with the
    // whole-line saving turned into a per-kg discount (round(R × 1000 / g),
    // kept below the price per kg). Rewards never apply to by-weight lines;
    // only a folded ORDER share reaches here.
    const perKg = Math.min(
      Math.max(0, line.unitPriceCents - 1),
      Math.round(
        (Math.max(0, line.discountAmountCents) * bulk.quantityScale) /
          Math.max(1, line.quantity),
      ),
    );
    return [
      mapQuotationLineToSaleLine(
        {
          ...line,
          unitPriceCents: line.unitPriceCents - perKg,
          discountType: perKg > 0 ? 'amount' : null,
          discountValue: perKg > 0 ? perKg : null,
          discountAmountCents: perKg,
          rewardKind: null,
          rewardUnitCount: null,
        },
        ctx,
      ),
    ];
  }
  const gross = line.unitPriceCents;
  const reward = Math.min(
    Math.max(0, line.discountAmountCents),
    gross * line.quantity,
  );
  const perUnit = line.discountValue ?? 0;
  const units = line.rewardUnitCount ?? 0;

  let parts: Array<{ quantity: number; discount: number }>;
  if (
    perUnit > 0 &&
    units > 0 &&
    units <= line.quantity &&
    perUnit <= gross &&
    perUnit * units === reward
  ) {
    parts = [
      { quantity: units, discount: perUnit },
      { quantity: line.quantity - units, discount: 0 },
    ];
  } else {
    const base = Math.floor(reward / line.quantity);
    const remainder = reward - base * line.quantity;
    parts = [
      { quantity: remainder, discount: base + 1 },
      { quantity: line.quantity - remainder, discount: base },
    ];
  }

  return parts
    .filter((part) => part.quantity > 0)
    .map((part) => {
      const hasDiscount = part.discount > 0;
      return {
        ...bulkFieldsOf(bulk),
        productId: line.productId,
        variantId: line.variantId,
        productName: ctx.productName,
        variantName: ctx.variantName,
        imageUrl: ctx.imageUrl,
        quantity: part.quantity,
        unitPriceCents: gross - part.discount,
        unitPriceCurrency: 'MXN',
        priceSource: 'custom' as const,
        customPriceCents: gross,
        appliedPriceListId: null,
        originalPriceCents: null,
        discountType: hasDiscount ? ('amount' as const) : null,
        discountValue: hasDiscount ? part.discount : null,
        discountAmountCents: hasDiscount ? part.discount : null,
        prePriceCentsBeforeDiscount: hasDiscount ? gross : null,
        discountTitle: hasDiscount
          ? (ctx.promotionTitle ?? QUOTED_DISCOUNT_FALLBACK_TITLE)
          : null,
        discountedAt: hasDiscount ? ctx.now : null,
        promotionId: null,
      };
    });
}
