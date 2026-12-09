/**
 * bulk-selling / T3 (S7) — bulk («granel») quantities on transfer lines.
 *
 * A line snapshots its source product's `quantityScale`: at 1000 the line's
 * `quantity`, its lots, the units sent and `receivedQuantity` are grams /
 * millilitres, while the wire takes kg / l with up to 3 decimals (the
 * contract already refused a 4th decimal). Every other line keeps whole
 * units only.
 */
import { multiplyDecimals } from '../procurement/purchase-orders/po-decimal';
import { MAX_TRANSFER_INT, TransferContractError } from './transfer-contract';

/**
 * A parsed wire quantity in base units: grams / millilitres at scale 1000
 * (exact decimal maths), the same whole number at scale 1, where a fraction
 * is TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED. 0 stays 0 (nothing arrived).
 */
export function baseQuantity(value: number, scale: number): number {
  if (scale === 1) {
    if (!Number.isInteger(value))
      throw new TransferContractError('TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED');
    return value;
  }
  if (value === 0) return 0;
  const base = Number(multiplyDecimals(String(value), String(scale)));
  if (!Number.isSafeInteger(base) || base < 1 || base > MAX_TRANSFER_INT)
    throw new TransferContractError('MALFORMED');
  return base;
}

/**
 * Units a line counts for in totals and notices: its quantity on an ordinary
 * line, 1 on a bulk line (grams are never added to units; the doc-73 §9.5
 * precedent counts a by-weight line as one unit).
 */
export function lineUnits(quantity: number, scale: number): number {
  return scale === 1 ? quantity : quantity > 0 ? 1 : 0;
}
