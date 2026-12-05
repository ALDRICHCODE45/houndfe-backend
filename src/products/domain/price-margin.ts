/**
 * D7 / PRODUCTOS-02 — «Margen y ganancia: calcularlos sin IVA».
 *
 * Sale prices are captured WITH taxes; the purchase cost used for margins
 * is the NET cost (before taxes). To compare like with like the IVA is
 * taken out of the price first:
 *
 *   netPrice = round(price / (1 + IVA rate))
 *   amount   = netPrice − netCost
 *   percent  = round(amount / netPrice × 100)   (0 when netPrice ≤ 0)
 *
 * IEPS deliberately stays inside the price (pending owner decision), the
 * same rule the frontend applies.
 */
import type { Product } from './product.entity';

export interface PriceMargin {
  amountCents: number;
  amountDecimal: number;
  percent: number;
}

/**
 * IVA multiplier included in the product's captured prices: the product IVA
 * rate, or 0 when the product does not charge taxes
 * (`chargeProductTaxes = false`). IVA_0 / IVA_EXENTO are already 0.
 */
export function priceIvaMultiplier(
  product: Pick<Product, 'chargeProductTaxes' | 'ivaRate'>,
): number {
  return product.chargeProductTaxes ? product.ivaRate.multiplier : 0;
}

export function computeNetPriceMargin(
  priceCents: number,
  netCostCents: number,
  ivaMultiplier: number,
): PriceMargin {
  const netPriceCents = Math.round(priceCents / (1 + ivaMultiplier));
  const amountCents = netPriceCents - netCostCents;
  return {
    amountCents,
    amountDecimal: amountCents / 100,
    percent:
      netPriceCents > 0 ? Math.round((amountCents / netPriceCents) * 100) : 0,
  };
}
