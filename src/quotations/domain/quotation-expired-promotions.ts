/**
 * audit-decisions-r2 / T2 (S5) — quoted promotions that EXPIRED since the
 * quote, and the two ways a conversion resolves them. Pure: promotion facts
 * are read by the application service and passed in.
 *
 * "Expired" = the promotion's effective status today is ENDED, with the ONE
 * rule every read path uses (`derivePromotionEffectiveStatus`): manually
 * ended, or `endDate < now`. A promotion that no longer exists is not
 * reported (it keeps the previous manual fallback).
 *
 * Resolution of each quoted line (the conversion maps the result to sale
 * lines exactly like a normal quoted line):
 *   - honor (true): line discounts are kept as quoted (the sale's manual
 *     fallback keeps them exact). An expired ORDER promotion cannot be kept
 *     as the promotion (the engine no longer applies it), so its quoted cents
 *     are folded into the lines as a whole-line manual discount — each line
 *     takes its share (`Quotation.orderDiscountShares`, the same allocation
 *     the quote's IVA uses) and the sale totals the quote exactly.
 *   - drop (false): an expired line discount is removed (the line opens at
 *     its gross quoted price); an expired ORDER promotion is not carried.
 *     Non-expired discounts are kept as quoted.
 */
import { derivePromotionEffectiveStatus } from '../../promotions/domain/promotion-effective-status';
import type { ExpiredQuotedPromotion } from './quotation.errors';
import type { QuotedLineSnapshot } from './quotation-sale-conversion.mapper';

export interface PromotionExpiryFacts {
  id: string;
  title: string;
  manuallyEnded: boolean;
  startDate: Date | null;
  endDate: Date | null;
  updatedAt: Date;
}

/** The quoted facts this module reads (a `Quotation` satisfies it). */
export interface QuotedPromotionsSource {
  items: ReadonlyArray<{ promotionId: string | null; lineDiscountCents: number }>;
  appliedOrderPromotion: {
    promotionId: string | null;
    discountAmountCents: number;
  } | null;
}

/** Promotions the quote actually applied (discount > 0), in quote order. */
export function quotedPromotionIds(quote: QuotedPromotionsSource): string[] {
  const ids: string[] = [];
  for (const item of quote.items) {
    if (item.promotionId && item.lineDiscountCents > 0) ids.push(item.promotionId);
  }
  const order = quote.appliedOrderPromotion;
  if (order?.promotionId && order.discountAmountCents > 0) {
    ids.push(order.promotionId);
  }
  return [...new Set(ids)];
}

/** The applied promotions that are no longer in force at `now`. */
export function findExpiredQuotedPromotions(
  quote: QuotedPromotionsSource,
  facts: ReadonlyArray<PromotionExpiryFacts>,
  now: Date,
): ExpiredQuotedPromotion[] {
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const expired: ExpiredQuotedPromotion[] = [];
  for (const promotionId of quotedPromotionIds(quote)) {
    const fact = byId.get(promotionId);
    if (!fact) continue;
    if (derivePromotionEffectiveStatus(fact, now) !== 'ENDED') continue;
    const expiredAt =
      fact.endDate && fact.endDate < now ? fact.endDate : fact.updatedAt;
    expired.push({
      promotionId,
      title: fact.title,
      expiredAt: expiredAt.toISOString(),
    });
  }
  return expired;
}

/**
 * honor = false — the quoted line without its expired discount: gross
 * quoted unit price, no discount, no promotion. `line` must be a plain
 * snapshot (an entity's getters are not copied by the spread).
 */
export function withoutQuotedDiscount(
  line: QuotedLineSnapshot,
  grossUnitPriceCents: number,
): QuotedLineSnapshot {
  return {
    ...line,
    unitPriceCents: grossUnitPriceCents,
    discountType: null,
    discountValue: null,
    discountAmountCents: 0,
    promotionId: null,
    rewardKind: null,
    rewardUnitCount: null,
  };
}

/**
 * honor = true + expired ORDER promotion — the quoted line with its share of
 * the order discount folded in, as a whole-line manual discount on the gross
 * unit price (`lineDiscount + share`). The mapper's exact split
 * (`mapQuotationLineToSaleLines`) turns it into at most two sticky manual
 * lines whose amounts add up to the quoted net line minus the share.
 */
export function withFoldedOrderShare(
  line: QuotedLineSnapshot,
  input: {
    grossUnitPriceCents: number;
    lineDiscountCents: number;
    shareCents: number;
  },
): QuotedLineSnapshot {
  return {
    ...line,
    unitPriceCents: input.grossUnitPriceCents,
    discountType: 'amount',
    discountValue: null,
    discountAmountCents: input.lineDiscountCents + input.shareCents,
    // Manual on the sale: no kept promotion application for this line.
    promotionId: null,
    // Any non-null kind selects the whole-line split; the remainder split
    // is used because `rewardUnitCount` is null.
    rewardKind: 'CAPPED_DISCOUNT',
    rewardUnitCount: null,
  };
}
