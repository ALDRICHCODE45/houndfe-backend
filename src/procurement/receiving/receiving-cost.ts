/**
 * po-receiving / T1 (S6, doc 69 §4) — pure cost arithmetic. Exact BigInt
 * math with half-up rounding to cents; no I/O.
 *
 * Taxes are expressed in tenths of a percent (IVA 16 % → 160, IEPS 26.5 % →
 * 265) so INCLUDES_TAX → net is exact: `net = gross / (1 + iva + ieps)`, the
 * same additive multiplier as the product PurchaseCost value object.
 */
import type { CostPolicy, ReceiptTaxBasis } from './receiving-contract';

const TEN = BigInt(10);
const TWO = BigInt(2);
const ZERO = BigInt(0);

function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (TWO * numerator + denominator) / (TWO * denominator);
}

/** `"125.5"` → 1255000 (ten-thousandths), for a validated decimal amount. */
export function amountToTenThousandths(amount: string): bigint {
  const [integer, fraction = ''] = amount.split('.');
  return BigInt(integer + fraction.padEnd(4, '0'));
}

/** Product IVA + IEPS percentages → tenths of a percent (16 + 8 → 240). */
export function taxTenths(ivaPercent: number, iepsPercent: number): bigint {
  return BigInt(Math.round(ivaPercent * 10) + Math.round(iepsPercent * 10));
}

export interface ReceiptLineAmounts {
  unitCostNetCents: bigint;
  subtotalCents: bigint;
  taxCents: bigint;
}

/**
 * Unit net cost and the line subtotal/tax. EXCLUDES_TAX: tax is computed on
 * the net subtotal. INCLUDES_TAX: the gross line amount is exact, so
 * `tax = gross - net subtotal` (never negative).
 */
export function receiptLineAmounts(
  amount: string,
  taxBasis: ReceiptTaxBasis,
  tenths: bigint,
  quantity: number,
): ReceiptLineAmounts {
  const e4 = amountToTenThousandths(amount);
  const qty = BigInt(quantity);
  if (taxBasis === 'EXCLUDES_TAX') {
    const unitCostNetCents = roundHalfUp(e4, BigInt(100));
    const subtotalCents = unitCostNetCents * qty;
    return {
      unitCostNetCents,
      subtotalCents,
      taxCents: roundHalfUp(subtotalCents * tenths, BigInt(1000)),
    };
  }
  const unitCostNetCents = roundHalfUp(e4 * TEN, BigInt(1000) + tenths);
  const subtotalCents = unitCostNetCents * qty;
  const gross = roundHalfUp(e4 * qty, BigInt(100));
  return {
    unitCostNetCents,
    subtotalCents,
    taxCents: gross > subtotalCents ? gross - subtotalCents : ZERO,
  };
}

/**
 * New net cost of the bucket (doc 69 §4). WEIGHTED_AVERAGE uses the on-hand
 * quantity read under the stock locks; with no stock or no previous cost
 * (0 = unknown, like the PO current-cost prefill) it equals LAST_COST.
 */
export function nextNetCost(
  policy: CostPolicy,
  previousCents: number,
  onHand: number,
  quantity: number,
  unitCents: number,
): number {
  if (policy === 'KEEP') return previousCents;
  if (policy === 'LAST_COST' || onHand <= 0 || previousCents <= 0)
    return unitCents;
  const stock = BigInt(onHand);
  const received = BigInt(quantity);
  return Number(
    roundHalfUp(
      stock * BigInt(previousCents) + received * BigInt(unitCents),
      stock + received,
    ),
  );
}
