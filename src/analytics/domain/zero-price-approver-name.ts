import { SELLER_REPORT_APPROVER_NAME_FALLBACK } from './analytics.constants';

/**
 * zero-price-lines / review R3-001 — the approver name of a gift / approved
 * unpriced line: the stored snapshot, or the fallback when it is blank or
 * missing (older rows), so one line never fails the whole seller report.
 */
export function approverNameOrFallback(value: unknown): string {
  return typeof value === 'string' && value.trim() !== ''
    ? value
    : SELLER_REPORT_APPROVER_NAME_FALLBACK;
}
