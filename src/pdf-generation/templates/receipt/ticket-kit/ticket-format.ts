/**
 * Ticket kit — text helpers. Money and dates come from the A4 kit
 * (`formatA4Money`, `formatA4DateTime`, `formatA4Time`); only ticket-specific
 * wording lives here.
 */

import { scaledLineCents } from '../../../../products/domain/bulk-line';
import { quantityDisplay } from '../../../../products/domain/bulk-quantity';

/** Spanish long form of the base payment-method codes. */
const METHOD_LABELS: Readonly<Record<string, string>> = {
  CASH: 'Efectivo',
  CARD: 'Tarjeta',
  TRANSFER: 'Transferencia',
  CHECK: 'Cheque',
  CREDIT: 'Crédito',
  // D31 — non-cash tenders «Vales» and «Otro».
  VOUCHER: 'Vales',
  OTHER: 'Otro',
  // bot-sale-cancel / T4 follow-up D2 — the fixed store credit tender.
  STORE_CREDIT: 'Saldo a favor',
};

/** Humanize a payment-method code; unknown codes are printed as-is. */
export function formatTicketMethod(method: string): string {
  return METHOD_LABELS[method.toUpperCase()] ?? method;
}

/** bulk-selling / T2 (S6) — the scale snapshot of a printed line. */
export interface TicketLineScale {
  /** 1000 = `quantity` in grams / millilitres; 1 / absent = units or packs. */
  quantityScale?: number | null;
  /** "kg" / "l" of a by-weight line. */
  displayUnit?: string | null;
}

const isScaled = (scale?: TicketLineScale | null): boolean =>
  (scale?.quantityScale ?? 1) !== 1;

/**
 * Quantity as a trimmed string: `2`, `2.5`, `1.5` (never `2.00`).
 * bulk-selling / T2 (S6) — a by-weight line (scale 1000, integer grams)
 * prints 3 decimals and its unit: «0.400 kg».
 */
export function formatTicketQuantity(
  quantity: number,
  scale?: TicketLineScale | null,
): string {
  if (isScaled(scale) && Number.isSafeInteger(quantity)) {
    const text = quantityDisplay(quantity, scale!.quantityScale);
    return scale!.displayUnit ? `${text} ${scale!.displayUnit}` : text;
  }
  if (Number.isInteger(quantity)) {
    return quantity.toString();
  }
  return quantity.toFixed(2).replace(/\.?0+$/, '');
}

/**
 * bulk-selling / T2 (S3) — gross line amount of `unitCents`: `unit × qty`,
 * or round(price per kg × g / 1000) half-up on a by-weight line.
 */
export function ticketLineGrossCents(
  unitCents: number,
  quantity: number,
  quantityScale: number | null | undefined,
): number {
  if ((quantityScale ?? 1) === 1) return Math.round(unitCents * quantity);
  return scaledLineCents(unitCents, quantity, quantityScale);
}

/** bulk-selling / T2 — «/kg» after the price of a by-weight line. */
export function perUnitSuffix(scale?: TicketLineScale | null): string {
  return isScaled(scale) && scale?.displayUnit ? `/${scale.displayUnit}` : '';
}

/**
 * bulk-selling / T2 (S5) — the sub line of a product: the variant and / or
 * the presentation name («Pollo · Bolsa 400 g»).
 */
export function ticketLineVariant(
  variantName: string | null | undefined,
  presentationName: string | null | undefined,
): string | null {
  const parts = [variantName?.trim(), presentationName?.trim()].filter(
    (part): part is string => Boolean(part),
  );
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Chunk size between break points inside a long unbroken token
 * (12 × ~6 pt bold ≈ 72 pt, so a 203 pt line always has several).
 */
const MAX_UNBROKEN_RUN = 12;
const SOFT_HYPHEN = '\u00AD';

/**
 * Give react-pdf a legal break point inside absurdly long unbroken tokens
 * (a 40+ character SKU, a hyphen-joined code or repeated letters has no
 * syllable to hyphenate at and would overflow into the amount column). Soft
 * hyphens are invisible unless the line actually breaks there; ordinary words
 * (under 18 characters) are returned unchanged.
 */
export function softBreakLongTokens(value: string): string {
  return value.replace(/[^\s\u00AD]{18,}/g, (token) => {
    const parts: string[] = [];
    for (let i = 0; i < token.length; i += MAX_UNBROKEN_RUN) {
      parts.push(token.slice(i, i + MAX_UNBROKEN_RUN));
    }
    return parts.join(SOFT_HYPHEN);
  });
}
