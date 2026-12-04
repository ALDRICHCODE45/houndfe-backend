/**
 * pos-manager-approval / T1 (S1) — per-sucursal POS settings.
 *
 * `manualPriceManagerApprovalPercent`: a manual price (custom override) or a
 * manual line discount that lowers the line MORE than this percent below the
 * current list price needs a manager approval. Integer 1–99, or null = never
 * (default when the sucursal has no settings row).
 */
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';

export const MANUAL_PRICE_APPROVAL_PERCENT_MIN = 1;
export const MANUAL_PRICE_APPROVAL_PERCENT_MAX = 99;

export interface PosSettingsInput {
  manualPriceManagerApprovalPercent: number | null;
}

export interface PosSettingsResponse {
  manualPriceManagerApprovalPercent: number | null;
  /** ISO timestamp of the last PUT; null while the defaults apply. */
  updatedAt: string | null;
}

export const DEFAULT_POS_SETTINGS: PosSettingsResponse = {
  manualPriceManagerApprovalPercent: null,
  updatedAt: null,
};

export function isValidApprovalPercent(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= MANUAL_PRICE_APPROVAL_PERCENT_MIN &&
      value <= MANUAL_PRICE_APPROVAL_PERCENT_MAX)
  );
}

/** Domain guard behind the DTO (defence in depth for non-HTTP callers). */
export function assertValidPosSettings(input: PosSettingsInput): void {
  if (!isValidApprovalPercent(input.manualPriceManagerApprovalPercent)) {
    throw new BusinessRuleViolationError(
      'POS_SETTINGS_INVALID',
      'POS_SETTINGS_INVALID',
      { field: 'manualPriceManagerApprovalPercent' },
    );
  }
}
