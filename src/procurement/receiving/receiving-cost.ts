/**
 * po-receiving / T1 (S6, doc 69 §4) — pure cost arithmetic. Exact BigInt
 * math with half-up rounding to cents; no I/O.
 *
 * Taxes are expressed in tenths of a percent (IVA 16 % → 160, IEPS 26.5 % →
 * 265) so INCLUDES_TAX → net is exact: `net = gross / (1 + iva + ieps)`, the
 * same additive multiplier as the product PurchaseCost value object.
 */
import { multiplyDecimals } from '../purchase-orders/po-decimal';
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

/** `"1.25"` → 12500000 (ten-millionths); at most 7 decimals. */
function toTenMillionths(value: string): bigint {
  const [integer, fraction = ''] = value.split('.');
  if (fraction.length > 7) throw new RangeError('Too many decimals');
  return BigInt(integer + fraction.padEnd(7, '0'));
}

/**
 * Unit net cost and the line subtotal/tax (T3 M2). The line works on the
 * exact `amount × quantity` and rounds once, half up, to cents; only the
 * stored per-unit net cost (used for product cost updates) is rounded per
 * unit. EXCLUDES_TAX: tax is computed on the exact net line. INCLUDES_TAX:
 * the net line is the exact gross line without IVA + IEPS, and
 * `tax = rounded gross - rounded net` (never negative), so the line total
 * equals the invoiced gross.
 *
 * bulk-selling / T3 (S7): `quantity` is the line quantity in the unit the
 * cost is quoted in — whole units, or kg / l with up to 3 decimals for a
 * bulk product (the amount is then «per kg / l»). The exact product keeps at
 * most 4 + 3 = 7 decimals, so it is carried in ten-millionths.
 */
export function receiptLineAmounts(
  amount: string,
  taxBasis: ReceiptTaxBasis,
  tenths: bigint,
  quantity: number | string,
): ReceiptLineAmounts {
  const e4 = amountToTenThousandths(amount);
  const lineE7 = toTenMillionths(multiplyDecimals(amount, String(quantity)));
  const E5 = BigInt(100_000);
  if (taxBasis === 'EXCLUDES_TAX') {
    return {
      unitCostNetCents: roundHalfUp(e4, BigInt(100)),
      subtotalCents: roundHalfUp(lineE7, E5),
      taxCents: roundHalfUp(lineE7 * tenths, BigInt(100_000_000)),
    };
  }
  const divisor = BigInt(1000) + tenths;
  const subtotalCents = roundHalfUp(lineE7, BigInt(100) * divisor);
  const gross = roundHalfUp(lineE7, E5);
  return {
    unitCostNetCents: roundHalfUp(e4 * TEN, divisor),
    subtotalCents,
    taxCents: gross > subtotalCents ? gross - subtotalCents : ZERO,
  };
}

/**
 * New net cost of the bucket (doc 69 §4). WEIGHTED_AVERAGE uses the on-hand
 * quantity read under the stock locks; with no stock or no previous cost
 * (0 = unknown, like the PO current-cost prefill) it equals LAST_COST.
 *
 * bulk-selling / T3 (S7): `onHand` and `quantity` must be in the SAME unit
 * (base units: grams / millilitres for a bulk product) while both costs are
 * per kg / l — the weights cancel, so the average stays a cost per kg / l.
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
