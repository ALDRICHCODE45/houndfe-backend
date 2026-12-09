/**
 * bulk-selling / T2 (S3, S4, S5, S6) — pure helpers for sale / quotation
 * LINES of bulk («granel») products, shared by the POS, quotations, the
 * promotion engine, receipts and PDFs.
 *
 * A line stores `quantity` as an integer with a `quantityScale` snapshot:
 *
 *   - scale 1    → whole units (ordinary product) or packs (presentation
 *                  line); line amount = unit price × quantity;
 *   - scale 1000 → grams / millilitres of a bulk product whose unit price is
 *                  «per kg / l»; line amount = round(price × g / 1000)
 *                  half-up (`lineTotal`).
 *
 * A presentation line draws `quantity × presentationBaseQuantity` base units
 * from the parent product's stock.
 */
import {
  BULK_SCALE,
  lineTotal,
  quantityDisplay,
  type BulkDisplayUnit,
} from './bulk-quantity';

/** Columns every bulk-aware line carries (all optional on legacy rows). */
export interface BulkLineColumns {
  quantityScale?: number | null;
  /** "kg" / "l" (`BulkDisplayUnit`); other text (a raw DB row) reads as null. */
  quantityUnit?: string | null;
  presentationId?: string | null;
  presentationName?: string | null;
  presentationBaseQuantity?: number | null;
  requestedAmountCents?: number | null;
}

/** Normalized bulk columns (missing values read as an ordinary line). */
export interface BulkLineSnapshot {
  quantityScale: number;
  quantityUnit: BulkDisplayUnit | null;
  presentationId: string | null;
  presentationName: string | null;
  presentationBaseQuantity: number | null;
  requestedAmountCents: number | null;
}

export function bulkLineSnapshot(
  columns: BulkLineColumns | null | undefined,
): BulkLineSnapshot {
  const unit = columns?.quantityUnit ?? null;
  return {
    quantityScale: columns?.quantityScale ?? 1,
    quantityUnit: unit === 'kg' || unit === 'l' ? unit : null,
    presentationId: columns?.presentationId ?? null,
    presentationName: columns?.presentationName ?? null,
    presentationBaseQuantity: columns?.presentationBaseQuantity ?? null,
    requestedAmountCents: columns?.requestedAmountCents ?? null,
  };
}

/**
 * Line amount of `quantity` at `unitPriceCents`: `unit × qty` at scale 1,
 * round(unit × qty / 1000) half-up at scale 1000. Every price × quantity of
 * a line goes through here.
 */
export function scaledLineCents(
  unitPriceCents: number,
  quantity: number,
  quantityScale: number | null | undefined,
): number {
  if ((quantityScale ?? 1) === 1) return unitPriceCents * quantity;
  return lineTotal(Math.max(0, unitPriceCents), Math.max(0, quantity));
}

/**
 * bulk-selling / T4 — whole-line saving of a PER-UNIT discount: `discount ×
 * qty` at scale 1 (ordinary lines, unchanged); on a by-weight line the
 * discount is per kg / l, so the saving is the difference of the two rounded
 * line amounts (gross − net), never discount × grams.
 */
export function scaledLineDiscountCents(
  netUnitPriceCents: number,
  perUnitDiscountCents: number,
  quantity: number,
  quantityScale: number | null | undefined,
): number {
  if ((quantityScale ?? 1) === 1) return perUnitDiscountCents * quantity;
  return (
    scaledLineCents(
      netUnitPriceCents + perUnitDiscountCents,
      quantity,
      quantityScale,
    ) - scaledLineCents(netUnitPriceCents, quantity, quantityScale)
  );
}

/** Base units a line draws from stock (packs × base on presentation lines). */
export function stockQuantityOf(
  quantity: number,
  columns: Pick<BulkLineColumns, 'presentationBaseQuantity'>,
): number {
  const base = columns.presentationBaseQuantity ?? null;
  return base !== null ? quantity * base : quantity;
}

/** True when `quantity` is in grams / millilitres (a by-weight line). */
export function isScaledLine(
  columns: Pick<BulkLineColumns, 'quantityScale'>,
): boolean {
  return (columns.quantityScale ?? 1) === BULK_SCALE;
}

/** True when the line is a bulk line (by weight or presentation). */
export function isBulkLine(columns: BulkLineColumns): boolean {
  return (
    isScaledLine(columns) || (columns.presentationBaseQuantity ?? null) !== null
  );
}

/**
 * bulk-read-gaps — display text of a quantity of the line in BASE units
 * (`stockQuantity`, `reservedQuantity`, `stockShortageQuantity`): grams /
 * millilitres with 3 decimals on by-weight and presentation lines (packs ×
 * base are grams), the plain integer on ordinary lines.
 */
export function lineStockDisplay(
  baseQuantity: number,
  columns: BulkLineColumns | null | undefined,
): string {
  const snap = bulkLineSnapshot(columns);
  const bulk =
    snap.quantityScale === BULK_SCALE || snap.presentationBaseQuantity !== null;
  return quantityDisplay(baseQuantity, bulk ? BULK_SCALE : 1);
}

/** Wire view of a presentation line's presentation (null otherwise). */
export interface LinePresentationView {
  id: string | null;
  name: string;
  baseQuantity: number;
  baseQuantityDisplay: string;
  displayUnit: BulkDisplayUnit | null;
}

/**
 * S6 — the bulk fields added to every sale / quotation line response:
 *   - `quantityScale`, `displayUnit` ('kg' / 'l' on by-weight lines, null
 *     otherwise) and `quantityDisplay` ("0.400"; "2" for units / packs);
 *   - `requestedAmountCents` on amount-based lines;
 *   - `presentation` on presentation lines, plus `stockQuantity` /
 *     `stockQuantityDisplay` (base units drawn from the parent).
 */
export function bulkLineView(
  quantity: number,
  columns: BulkLineColumns | null | undefined,
) {
  const snap = bulkLineSnapshot(columns);
  const scaled = snap.quantityScale === BULK_SCALE;
  const stockQuantity = stockQuantityOf(quantity, snap);
  const presentation: LinePresentationView | null =
    snap.presentationBaseQuantity !== null
      ? {
          id: snap.presentationId,
          name: snap.presentationName ?? '',
          baseQuantity: snap.presentationBaseQuantity,
          baseQuantityDisplay: quantityDisplay(
            snap.presentationBaseQuantity,
            BULK_SCALE,
          ),
          displayUnit: snap.quantityUnit,
        }
      : null;
  return {
    quantityScale: snap.quantityScale,
    displayUnit: scaled ? snap.quantityUnit : null,
    quantityDisplay: quantityDisplay(quantity, snap.quantityScale),
    requestedAmountCents: snap.requestedAmountCents,
    presentation,
    stockQuantity,
    stockQuantityDisplay: lineStockDisplay(stockQuantity, snap),
  };
}

/**
 * Printed quantity of a line for tickets / PDFs: «0.400 kg» on by-weight
 * lines, the plain integer otherwise (packs / units).
 */
export function printedLineQuantity(
  quantity: number,
  columns: BulkLineColumns | null | undefined,
): string {
  const snap = bulkLineSnapshot(columns);
  if (snap.quantityScale !== BULK_SCALE) return String(quantity);
  const text = quantityDisplay(quantity, BULK_SCALE);
  return snap.quantityUnit ? `${text} ${snap.quantityUnit}` : text;
}

/** Product name printed on a line: «Croqueta · Bolsa 400 g» on presentations. */
export function linePresentationLabel(
  columns: BulkLineColumns | null | undefined,
): string | null {
  return columns?.presentationName ?? null;
}
