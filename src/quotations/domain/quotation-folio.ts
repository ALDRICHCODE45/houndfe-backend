/**
 * global-search T1 (S5) — quotation folio `C-YYYYMM-NNNNNN`.
 *
 * Owner decision (2026-12-04): «Sí, folio propio (p. ej. C-202612-000045)…
 * Numeración por sucursal y mes, como las ventas». It mirrors the sale folio
 * (`A-YYYYMM-000123`, `PrismaSaleRepository.allocateNextFolio`):
 *
 *   - period = the UTC calendar month of the creation instant (the sale
 *     folio reads `getUTCFullYear` / `getUTCMonth`; the migration backfill
 *     uses `to_char("createdAt", 'YYYYMM')` on the UTC-stored timestamp);
 *   - number = per-tenant (sucursal), per-period sequence from
 *     `quotation_folio_counters`, zero-padded to six digits (never
 *     truncated past 999999).
 *
 * Assigned once, at creation (every quotation — DRAFT included — is
 * findable by folio), and never rewritten.
 */
export const QUOTATION_FOLIO_PREFIX = 'C';
export const QUOTATION_FOLIO_SEQUENCE_DIGITS = 6;

/** `YYYYMM` of `at` in UTC — the same clock the sale folio uses. */
export function quotationFolioPeriod(at: Date): string {
  const year = at.getUTCFullYear();
  const month = String(at.getUTCMonth() + 1).padStart(2, '0');
  return `${year}${month}`;
}

export function formatQuotationFolio(period: string, sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new RangeError(
      `Quotation folio sequence must be a positive integer, got ${sequence}`,
    );
  }
  return `${QUOTATION_FOLIO_PREFIX}-${period}-${String(sequence).padStart(
    QUOTATION_FOLIO_SEQUENCE_DIGITS,
    '0',
  )}`;
}

/**
 * List search helper (mirrors `listSales`): a purely numeric query targets
 * the sequence suffix (`45` → `000045`, matched with `endsWith`) so it never
 * false-positives on the year/month digits. Any other query → `null` (the
 * caller falls back to a case-insensitive `contains`).
 */
export function quotationFolioSearchSuffix(query: string): string | null {
  const trimmed = query.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  // Drop extra leading zeros first so «0000045» (7 digits) still matches
  // «-000045»; folios past 999999 keep their full digits.
  const digits = trimmed.replace(/^0+(?=\d)/, '');
  return digits.padStart(QUOTATION_FOLIO_SEQUENCE_DIGITS, '0');
}
