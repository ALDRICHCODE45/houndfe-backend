/**
 * barcode-assignment / T1 (S2) — the ONE barcode format rule of
 * PATCH /products/:id/barcode and PATCH /products/:id/variants/:variantId/barcode.
 *
 * 1. Surrounding whitespace is trimmed (`String.prototype.trim`, the same
 *    normalization the product edit path applies before storing a barcode).
 * 2. Empty after trimming → `EMPTY` (send `null` to remove the code).
 * 3. More than 48 characters → `TOO_LONG`.
 * 4. Any control character (C0, DEL, C1) inside → `CONTROL_CHARACTER`.
 * 5. Anything outside printable ASCII (0x20–0x7E) → `NON_ASCII`.
 * 6. Digits only with length 8 / 12 / 13 / 14 → EAN-8 / UPC-A / EAN-13 /
 *    GTIN-14; the GS1 check digit (last digit) must match → else `CHECKSUM`.
 *    An 8-digit code that fails the EAN-8 check is tried as UPC-E (number
 *    system 0 or 1): expanded to its UPC-A, whose check digit must match →
 *    `UPC_E`, else `CHECKSUM`. A code valid as both stays `EAN_8` (every
 *    UPC-E ending in 5–9 is: the expanded weights equal the EAN-8 ones).
 * 7. Everything else → `FREE` («libre», Code128 style): letters, digits of
 *    other lengths (internal codes), spaces and ASCII punctuation.
 *
 * Pure; no I/O.
 */
import { createHash } from 'node:crypto';
import { barcodeCandidates } from '../../search/domain/search-text';

export const BARCODE_MAX_LENGTH = 48;

export type BarcodeFormat =
  | 'EAN_8'
  | 'UPC_E'
  | 'UPC_A'
  | 'EAN_13'
  | 'GTIN_14'
  | 'FREE';

export type BarcodeRejection =
  | 'EMPTY'
  | 'TOO_LONG'
  | 'CONTROL_CHARACTER'
  | 'NON_ASCII'
  | 'CHECKSUM';

export type ParsedBarcode =
  | { ok: true; value: string; format: BarcodeFormat }
  | { ok: false; reason: BarcodeRejection };

const GS1_FORMATS: Readonly<Record<number, BarcodeFormat>> = {
  8: 'EAN_8',
  12: 'UPC_A',
  13: 'EAN_13',
  14: 'GTIN_14',
};

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const PRINTABLE_ASCII = /^[ -~]+$/;

/** GS1 mod-10: weights 3,1,3,… from the digit left of the check digit. */
export function hasValidGs1CheckDigit(digits: string): boolean {
  let sum = 0;
  for (let i = digits.length - 2, w = 3; i >= 0; i -= 1, w = 4 - w) {
    sum += Number(digits[i]) * w;
  }
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}

/**
 * The UPC-A a UPC-E (`[01]` + 6 digits + check) stands for, or null when it
 * is not a UPC-E shape. Manufacturer / product split by the 6th digit:
 * 0–2 → d1 d2 d6 00 / 00 d3 d4 d5; 3 → d1 d2 d3 00 / 000 d4 d5;
 * 4 → d1 d2 d3 d4 0 / 0000 d5; 5–9 → d1..d5 / 0000 d6.
 */
export function expandUpcE(code: string): string | null {
  if (!/^[01]\d{7}$/.test(code)) return null;
  const [d1, d2, d3, d4, d5, d6] = code.slice(1, 7);
  let body: string;
  if (d6 <= '2') body = `${d1}${d2}${d6}0000${d3}${d4}${d5}`;
  else if (d6 === '3') body = `${d1}${d2}${d3}00000${d4}${d5}`;
  else if (d6 === '4') body = `${d1}${d2}${d3}${d4}00000${d5}`;
  else body = `${d1}${d2}${d3}${d4}${d5}0000${d6}`;
  return `${code[0]}${body}${code[7]}`;
}

export function parseBarcode(raw: string): ParsedBarcode {
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: 'EMPTY' };
  if (value.length > BARCODE_MAX_LENGTH)
    return { ok: false, reason: 'TOO_LONG' };
  if (CONTROL.test(value)) return { ok: false, reason: 'CONTROL_CHARACTER' };
  if (!PRINTABLE_ASCII.test(value)) return { ok: false, reason: 'NON_ASCII' };
  const gs1 = /^\d+$/.test(value) ? GS1_FORMATS[value.length] : undefined;
  if (gs1) {
    if (hasValidGs1CheckDigit(value)) return { ok: true, value, format: gs1 };
    const upcA = gs1 === 'EAN_8' ? expandUpcE(value) : null;
    return upcA && hasValidGs1CheckDigit(upcA)
      ? { ok: true, value, format: 'UPC_E' }
      : { ok: false, reason: 'CHECKSUM' };
  }
  return { ok: true, value, format: 'FREE' };
}

/**
 * The stored values that `GET /search` exact treats as the same code: a
 * 12-digit UPC-A and the 13-digit EAN-13 with one leading zero (the search's
 * own `barcodeCandidates`, so both stay consistent). A UPC-E is NOT a twin of
 * its expanded UPC-A: `GET /search` exact does not expand UPC-E (scanning
 * the 8 digits finds only the 8-digit code), so uniqueness follows search.
 */
export function barcodeTwins(code: string): string[] {
  return barcodeCandidates(code);
}

/**
 * Advisory-lock key of a code in a tenant: twins share it (canonical form =
 * the 13-digit one), so two concurrent assignments of the same code — even
 * one to a product and one to a variant (no single unique index spans both
 * tables) — serialize. Computed from the trimmed value, like barcodeTwins,
 * so a padded code locks with its stored (trimmed) twin.
 */
export function barcodeLockKey(tenantId: string, raw: string): string {
  const code = raw.trim();
  const canonical = /^\d{12}$/.test(code) ? `0${code}` : code;
  const digest = createHash('sha256')
    .update(`${tenantId}\u0000${canonical}`)
    .digest('hex');
  return `product-barcode:${digest}`;
}
