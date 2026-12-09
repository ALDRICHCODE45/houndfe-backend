import { scaledLineDiscountCents } from '../../products/domain/bulk-line';
import type { Sale } from './sale.entity';

/**
 * audit-fixes D18 — whole-line saving of each promotion applied to the
 * draft lines (per-unit discounts × quantity; reward / capped lines carry
 * the whole-line cents already). bulk-selling / T4: on a by-weight line the
 * per-unit discount is per kg / l, so the saving is the scaled difference.
 */
export function promotionLineSavings(sale: Sale): Map<string, number> {
  const savings = new Map<string, number>();
  for (const item of sale.items) {
    if (!item.promotionId) continue;
    const cents = item.isBuyXGetYReward()
      ? (item.discountAmountCents ?? 0)
      : scaledLineDiscountCents(
          item.unitPriceCents,
          item.discountAmountCents ?? 0,
          item.quantity,
          item.quantityScale,
        );
    savings.set(item.promotionId, (savings.get(item.promotionId) ?? 0) + cents);
  }
  return savings;
}
