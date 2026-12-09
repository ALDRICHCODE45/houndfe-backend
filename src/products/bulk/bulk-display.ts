/**
 * bulk-selling / T1 (S6) — additive display fields of the product, variant,
 * POS catalog and inventory reads.
 *
 * Every quantity keeps its integer value in base units (grams / millilitres
 * for a bulk product, units otherwise). Next to it the reads add:
 *   - `soldInBulk`, `quantityScale` (1 | 1000) and `displayUnit` ("kg" /
 *     "l" / null) once per product;
 *   - a `<field>Display` string per quantity field present: `quantityDisplay`,
 *     `minQuantityDisplay`, `stockOnHandDisplay`, `availableToSellDisplay`,
 *     `reservedTotalDisplay` (from `reserved.total`), `variantStockTotalDisplay`,
 *     `sellableDisplay`. Scale 1000 → "0.400"; scale 1 → `String(qty)`, so
 *     integer products read exactly as before plus the strings.
 */
import {
  displayUnitFor,
  quantityDisplay,
  type BulkDisplayUnit,
} from '../domain/bulk-quantity';

export interface BulkProductFlags {
  soldInBulk?: boolean | null;
  quantityScale?: number | null;
  unit?: string | null;
}

export interface BulkFields {
  soldInBulk: boolean;
  quantityScale: number;
  displayUnit: BulkDisplayUnit | null;
}

/** Product-level flags; rows predating the columns read as integer products. */
export function bulkFields(product: BulkProductFlags): BulkFields {
  const soldInBulk = product.soldInBulk === true;
  return {
    soldInBulk,
    quantityScale: product.quantityScale ?? 1,
    displayUnit: displayUnitFor(product.unit ?? '', soldInBulk),
  };
}

const DISPLAYED = [
  'quantity',
  'minQuantity',
  'stockOnHand',
  'availableToSell',
  'variantStockTotal',
  'sellable',
] as const;

type Displayed = (typeof DISPLAYED)[number];

export type QuantityDisplays = Partial<
  Record<`${Displayed}Display` | 'reservedTotalDisplay', string>
>;

/**
 * `<field>Display` for each numeric quantity field of `source` (and
 * `reservedTotalDisplay` from `reserved.total`). Absent / null fields are
 * skipped, so the shape only grows where the number already exists.
 */
export function quantityDisplays(
  source: Partial<Record<Displayed, number | null>> & {
    reserved?: { total?: number } | null;
  },
  scale: number | null | undefined,
): QuantityDisplays {
  const out: QuantityDisplays = {};
  for (const key of DISPLAYED) {
    const value = source[key];
    if (typeof value === 'number' && Number.isInteger(value)) {
      out[`${key}Display`] = quantityDisplay(value, scale);
    }
  }
  const total = source.reserved?.total;
  if (typeof total === 'number' && Number.isInteger(total)) {
    out.reservedTotalDisplay = quantityDisplay(total, scale);
  }
  return out;
}

/** `{...row, ...quantityDisplays(row)}` — the usual call shape. */
export function withQuantityDisplays<T extends object>(
  row: T,
  scale: number | null | undefined,
): T & QuantityDisplays {
  return {
    ...row,
    ...quantityDisplays(
      row as Partial<Record<Displayed, number | null>> & {
        reserved?: { total?: number } | null;
      },
      scale,
    ),
  };
}
