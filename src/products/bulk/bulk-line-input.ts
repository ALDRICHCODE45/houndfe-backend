/**
 * bulk-selling / T2 (S4, S5, S9) — how a POS / quotation add-item or quantity
 * change says «how much», shared by sales and quotations:
 *
 *   - `quantity`     integer: units (ordinary product), grams / millilitres
 *                    (bulk product) or packs (presentation line);
 *   - `quantityKg`   decimal kg / l text, up to 3 decimals ("0.4" → 400 g);
 *   - `amountCents`  «$20 de croqueta»: the caller turns it into grams with
 *                    `gramsForAmount` (floor) at the line's price per kg.
 *
 * Exactly one is required. `quantityKg` / `amountCents` only make sense for a
 * bulk product by weight (400 PRODUCT_NOT_BULK / PRESENTATION_QUANTITY_INVALID
 * otherwise). Errors use the doc-73 envelope `{ statusCode, code, message }`.
 */
import {
  BulkQuantityError,
  gramsForAmount,
  parseKg,
} from '../domain/bulk-quantity';
import { badRequest, unprocessable } from './bulk-http-errors';

export interface LineQuantityInput {
  quantity?: number | null;
  quantityKg?: string | null;
  amountCents?: number | null;
}

export type ResolvedLineQuantity =
  /** Whole units of an ordinary product, or packs of a presentation. */
  | { kind: 'units'; quantity: number }
  /** Grams / millilitres of a bulk product. */
  | { kind: 'grams'; quantity: number }
  /** An amount: grams are computed at the line's price per kg / l. */
  | { kind: 'amount'; amountCents: number };

const present = <T>(value: T | null | undefined): value is T =>
  value !== undefined && value !== null;

/**
 * `target`: `bulk` = by-weight line of a bulk product, `units` = ordinary
 * product, `packs` = presentation line.
 */
export function resolveLineQuantity(
  input: LineQuantityInput,
  target: 'bulk' | 'units' | 'packs',
): ResolvedLineQuantity {
  const given = [input.quantity, input.quantityKg, input.amountCents].filter(
    present,
  ).length;
  if (given === 0) {
    throw badRequest(
      'QUANTITY_REQUIRED',
      'Send quantity, quantityKg or amountCents',
    );
  }
  if (given > 1) {
    throw badRequest(
      'QUANTITY_AMBIGUOUS',
      'Send only one of quantity, quantityKg or amountCents',
    );
  }
  const byWeight = present(input.quantityKg) || present(input.amountCents);
  if (byWeight && target === 'units') {
    throw badRequest(
      'PRODUCT_NOT_BULK',
      'quantityKg and amountCents are only accepted for bulk products',
    );
  }
  if (byWeight && target === 'packs') {
    throw badRequest(
      'PRESENTATION_QUANTITY_INVALID',
      'A presentation line takes a whole number of packs in quantity',
    );
  }
  if (present(input.quantity)) {
    if (!Number.isSafeInteger(input.quantity) || input.quantity < 1) {
      throw badRequest(
        'QUANTITY_INVALID',
        'quantity must be a whole number of at least 1',
      );
    }
    return target === 'bulk'
      ? { kind: 'grams', quantity: input.quantity }
      : { kind: 'units', quantity: input.quantity };
  }
  if (present(input.quantityKg)) {
    let grams: number;
    try {
      grams = parseKg(input.quantityKg);
    } catch (error) {
      if (error instanceof BulkQuantityError) {
        throw badRequest('BULK_QUANTITY_INVALID', error.message);
      }
      throw error;
    }
    if (grams < 1) {
      throw badRequest(
        'BULK_QUANTITY_INVALID',
        'quantityKg must be greater than 0',
      );
    }
    return { kind: 'grams', quantity: grams };
  }
  const amountCents = input.amountCents!;
  if (!Number.isSafeInteger(amountCents) || amountCents < 1) {
    throw badRequest(
      'BULK_QUANTITY_INVALID',
      'amountCents must be a whole number of at least 1',
    );
  }
  return { kind: 'amount', amountCents };
}

/**
 * S4 — grams for «$X» at `pricePerKgCents` (floor). 422 BULK_AMOUNT_UNPRICED
 * when the line has no price; 422 BULK_AMOUNT_TOO_SMALL when the amount does
 * not reach one gram.
 */
export function gramsForRequestedAmount(
  amountCents: number,
  pricePerKgCents: number,
): number {
  if (!Number.isSafeInteger(pricePerKgCents) || pricePerKgCents <= 0) {
    throw unprocessable(
      'BULK_AMOUNT_UNPRICED',
      'The product has no price per kg / l to sell it by amount',
    );
  }
  const grams = gramsForAmount(amountCents, pricePerKgCents);
  if (grams < 1) {
    throw unprocessable(
      'BULK_AMOUNT_TOO_SMALL',
      'The amount does not reach one gram / millilitre at the current price',
      { amountCents, pricePerKgCents },
    );
  }
  return grams;
}
