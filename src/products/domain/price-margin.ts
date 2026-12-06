/**
 * D7 / PRODUCTOS-02 — «Margen y ganancia: calcularlos sin IVA».
 * S6 (audit-decisions-r2) — «IEPS fuera del margen del servidor, igual que el IVA».
 *
 * Sale prices are captured WITH taxes; the purchase cost used for margins
 * is the NET cost (before taxes). To compare like with like the taxes are
 * taken out of the price first, with the same additive stacking the
 * PurchaseCost value object uses (gross = net × (1 + IVA + IEPS)):
 *
 *   netPrice = round(price / (1 + IVA rate + IEPS rate))
 *   amount   = netPrice − netCost
 *   percent  = round(amount / netPrice × 100)   (0 when netPrice ≤ 0)
 *
 * Products without IEPS (NO_APLICA / IEPS_0) keep the IVA-only figures.
 */
import type { Product } from './product.entity';

export interface PriceMargin {
  amountCents: number;
  amountDecimal: number;
  percent: number;
}

/**
 * Tax multiplier included in the product's captured prices: IVA rate + IEPS
 * rate, or 0 when the product does not charge taxes
 * (`chargeProductTaxes = false`). IVA_0 / IVA_EXENTO / NO_APLICA / IEPS_0
 * contribute 0.
 */
export function priceTaxMultiplier(
  product: Pick<Product, 'chargeProductTaxes' | 'ivaRate' | 'iepsRate'>,
): number {
  return product.chargeProductTaxes
    ? product.ivaRate.multiplier + product.iepsRate.multiplier
    : 0;
}

export function computeNetPriceMargin(
  priceCents: number,
  netCostCents: number,
  taxMultiplier: number,
): PriceMargin {
  const netPriceCents = Math.round(priceCents / (1 + taxMultiplier));
  const amountCents = netPriceCents - netCostCents;
  return {
    amountCents,
    amountDecimal: amountCents / 100,
    percent:
      netPriceCents > 0 ? Math.round((amountCents / netPriceCents) * 100) : 0,
  };
}
