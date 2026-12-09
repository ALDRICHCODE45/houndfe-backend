/**
 * bulk-selling / T1 (S1, S3, S6) — pure helpers for bulk («granel») products.
 *
 * A bulk product keeps every quantity column as an INTEGER in its base unit
 * (grams for KILOGRAMO, millilitres for LITRO) with `quantityScale` = 1000;
 * every other product keeps scale 1 and nothing changes for it. The scale
 * only matters where a quantity meets a price (S3) or a person (S6):
 *
 *   - `toDisplay(400, 1000)` → "0.400" (always 3 decimals at scale 1000);
 *   - `parseKg("0.4")` → 400 (at most 3 decimals, exact decimal maths from
 *     the purchase-order helpers, never floats);
 *   - prices of a bulk product mean «per 1 kg / 1 l»: `lineTotal(price, g)`
 *     = round(price × g / 1000) half-up;
 *   - «$20 de croqueta»: `gramsForAmount(2000, price)` = floor(cents × 1000 /
 *     price), rounding DOWN so stock is never over-promised and the line
 *     total never exceeds the amount asked.
 *
 * Money × quantity runs in BigInt so large values never drift.
 */
import { multiplyDecimals } from '../../procurement/purchase-orders/po-decimal';

/** Base units per display unit of a bulk product (g per kg, ml per l). */
export const BULK_SCALE = 1000;
/** The only `quantityScale` values the products table accepts (CHECK). */
export const QUANTITY_SCALES: ReadonlySet<number> = new Set([1, BULK_SCALE]);
/** Units that can be sold in bulk (S1); GRAMO products stay scale 1. */
export const BULK_UNITS: ReadonlySet<string> = new Set(['KILOGRAMO', 'LITRO']);
/** Upper bound of the PostgreSQL INTEGER quantity columns. */
export const MAX_INT_QUANTITY = 2_147_483_647;

export type BulkDisplayUnit = 'kg' | 'l';

export type BulkQuantityErrorCode =
  | 'MALFORMED'
  | 'TOO_MANY_DECIMALS'
  | 'OUT_OF_RANGE';

/** Invalid decimal kg/l text; callers map `code` to their own 400. */
export class BulkQuantityError extends Error {
  constructor(
    readonly code: BulkQuantityErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BulkQuantityError';
  }
}

export function isBulkUnit(unit: string): boolean {
  return BULK_UNITS.has(unit);
}

/** "kg" / "l" for a bulk product; null for every other product. */
export function displayUnitFor(
  unit: string,
  soldInBulk: boolean,
): BulkDisplayUnit | null {
  if (!soldInBulk) return null;
  if (unit === 'KILOGRAMO') return 'kg';
  if (unit === 'LITRO') return 'l';
  return null;
}

/**
 * Integer base units → display text. Scale 1 is the plain integer
 * (`String(qty)`); scale 1000 always carries 3 decimals ("0.400").
 */
export function toDisplay(qty: number, scale: number): string {
  if (!Number.isSafeInteger(qty)) {
    throw new RangeError('Quantity must be an integer');
  }
  if (!QUANTITY_SCALES.has(scale)) {
    throw new RangeError(`Unsupported quantity scale ${scale}`);
  }
  if (scale === 1) return String(qty);
  const sign = qty < 0 ? '-' : '';
  const abs = Math.abs(qty);
  const whole = Math.floor(abs / scale);
  const fraction = String(abs % scale).padStart(3, '0');
  return `${sign}${whole}.${fraction}`;
}

/** `toDisplay` with a missing scale read as 1 (rows predating the column). */
export function quantityDisplay(
  qty: number,
  scale: number | null | undefined,
): string {
  return toDisplay(qty, scale ?? 1);
}

/**
 * bulk-procurement-read-gaps — display fields of a stock shortage (receipt
 * reversal, transfer send) in base units at `scale`: kg / l with 3 decimals
 * for a bulk line; scale 1, no unit and plain integers otherwise.
 */
export function shortageDisplayFields(
  unit: string,
  scale: number,
  required: number,
  available: number,
): {
  quantityScale: number;
  displayUnit: BulkDisplayUnit | null;
  requiredDisplay: string;
  availableDisplay: string;
} {
  const quantityScale = scale === BULK_SCALE ? BULK_SCALE : 1;
  return {
    quantityScale,
    displayUnit: displayUnitFor(unit, quantityScale === BULK_SCALE),
    requiredDisplay: toDisplay(required, quantityScale),
    availableDisplay: toDisplay(available, quantityScale),
  };
}

const KG_PATTERN = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/**
 * Decimal kg / l text (up to 3 decimals) → integer base units. "0" parses
 * to 0; callers that need a positive quantity check it themselves.
 */
export function parseKg(value: string): number {
  if (typeof value !== 'string' || !KG_PATTERN.test(value)) {
    throw new BulkQuantityError(
      'MALFORMED',
      'Quantity must be a decimal number such as "0.4" or "1.250"',
    );
  }
  const fraction = value.split('.')[1] ?? '';
  if (fraction.length > 3) {
    throw new BulkQuantityError(
      'TOO_MANY_DECIMALS',
      'Quantity accepts at most 3 decimals',
    );
  }
  const base = multiplyDecimals(value, String(BULK_SCALE));
  const parsed = Number(base);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_INT_QUANTITY) {
    throw new BulkQuantityError('OUT_OF_RANGE', 'Quantity is too large');
  }
  return parsed;
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
}

/** S3 — round(pricePerKg × grams / 1000), half-up, exact. */
export function lineTotal(pricePerKgCents: number, grams: number): number {
  assertNonNegativeInteger(pricePerKgCents, 'pricePerKgCents');
  assertNonNegativeInteger(grams, 'grams');
  const scale = BigInt(BULK_SCALE);
  const product = BigInt(pricePerKgCents) * BigInt(grams);
  return Number((product + scale / BigInt(2)) / scale);
}

/** S4 — floor(cents × 1000 / pricePerKg): never more grams than paid for. */
export function gramsForAmount(cents: number, pricePerKgCents: number): number {
  assertNonNegativeInteger(cents, 'cents');
  if (!Number.isSafeInteger(pricePerKgCents) || pricePerKgCents <= 0) {
    throw new RangeError('pricePerKgCents must be a positive integer');
  }
  return Number((BigInt(cents) * BigInt(BULK_SCALE)) / BigInt(pricePerKgCents));
}
