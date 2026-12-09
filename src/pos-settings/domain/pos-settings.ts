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

/**
 * reserved-stock / T1 (S2) — when a sale takes its units out of stock:
 * `AT_SALE` (default, historic) charges SALE at the charge; `AT_DELIVERY`
 * reserves at the charge of a sale delivered later and converts at delivery.
 */
export const STOCK_DEDUCTION_MODES = ['AT_SALE', 'AT_DELIVERY'] as const;
export type StockDeductionMode = (typeof STOCK_DEDUCTION_MODES)[number];

/**
 * reserved-stock (S6) — selling units held by deferred sales: `BLOCK`
 * (default) or `ALLOW_WITH_PIN`. Stored and exposed in T1, enforced in T2.
 */
export const RESERVED_STOCK_POLICIES = ['BLOCK', 'ALLOW_WITH_PIN'] as const;
export type ReservedStockPolicy = (typeof RESERVED_STOCK_POLICIES)[number];

export interface PosSettingsInput {
  manualPriceManagerApprovalPercent: number | null;
  /** Omitted = keep the stored value (default AT_SALE). */
  stockDeductionMode?: StockDeductionMode;
  /** Omitted = keep the stored value (default BLOCK). */
  reservedStockPolicy?: ReservedStockPolicy;
}

export interface PosSettingsResponse {
  manualPriceManagerApprovalPercent: number | null;
  stockDeductionMode: StockDeductionMode;
  reservedStockPolicy: ReservedStockPolicy;
  /** ISO timestamp of the last PUT; null while the defaults apply. */
  updatedAt: string | null;
}

export const DEFAULT_POS_SETTINGS: PosSettingsResponse = {
  manualPriceManagerApprovalPercent: null,
  stockDeductionMode: 'AT_SALE',
  reservedStockPolicy: 'BLOCK',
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
  if (
    input.stockDeductionMode !== undefined &&
    !(STOCK_DEDUCTION_MODES as readonly string[]).includes(
      input.stockDeductionMode,
    )
  ) {
    throw new BusinessRuleViolationError(
      'POS_SETTINGS_INVALID',
      'POS_SETTINGS_INVALID',
      { field: 'stockDeductionMode' },
    );
  }
  if (
    input.reservedStockPolicy !== undefined &&
    !(RESERVED_STOCK_POLICIES as readonly string[]).includes(
      input.reservedStockPolicy,
    )
  ) {
    throw new BusinessRuleViolationError(
      'POS_SETTINGS_INVALID',
      'POS_SETTINGS_INVALID',
      { field: 'reservedStockPolicy' },
    );
  }
}
