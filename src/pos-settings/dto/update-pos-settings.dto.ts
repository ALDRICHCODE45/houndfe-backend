/**
 * pos-manager-approval / T1 (S1) — PUT /tenants/:tenantId/pos-settings.
 * Full replace: `manualPriceManagerApprovalPercent` must be present, an
 * integer 1–99 or null (never require approval). reserved-stock / T1 adds
 * the optional `stockDeductionMode` and `reservedStockPolicy` (omitted =
 * unchanged).
 */
import { IsIn, IsInt, IsOptional, Max, Min, ValidateIf } from 'class-validator';
import {
  CREDIT_DAYS_MAX,
  CREDIT_DAYS_MIN,
  CREDIT_LIMIT_CENTS_MAX,
  CREDIT_OVERDUE_POLICIES,
  CREDIT_OVER_LIMIT_POLICIES,
  MANUAL_PRICE_APPROVAL_PERCENT_MAX,
  MANUAL_PRICE_APPROVAL_PERCENT_MIN,
  RESERVED_STOCK_POLICIES,
  STOCK_DEDUCTION_MODES,
  type CreditOverduePolicy,
  type CreditOverLimitPolicy,
  type ReservedStockPolicy,
  type StockDeductionMode,
} from '../domain/pos-settings';

export class UpdatePosSettingsDto {
  // null is a valid value («nunca»); undefined (missing key) still validates
  // and fails IsInt, so a forgotten field never silently resets the setting.
  @ValidateIf(
    (o: UpdatePosSettingsDto) => o.manualPriceManagerApprovalPercent !== null,
  )
  @IsInt()
  @Min(MANUAL_PRICE_APPROVAL_PERCENT_MIN)
  @Max(MANUAL_PRICE_APPROVAL_PERCENT_MAX)
  manualPriceManagerApprovalPercent!: number | null;

  // reserved-stock / T1 (S2, S6) — optional: an omitted key keeps the stored
  // value, so clients that only know the approval threshold keep working.
  @IsOptional()
  @IsIn(STOCK_DEDUCTION_MODES)
  stockDeductionMode?: StockDeductionMode;

  @IsOptional()
  @IsIn(RESERVED_STOCK_POLICIES)
  reservedStockPolicy?: ReservedStockPolicy;

  // customer-credit / T1 (S1) — optional, omitted = unchanged. Days 1–365
  // (null is rejected: the term always exists); the limit is ≥ 0 cents or
  // null = no limit.
  @ValidateIf((_o: UpdatePosSettingsDto, value: unknown) => value !== undefined)
  @IsInt()
  @Min(CREDIT_DAYS_MIN)
  @Max(CREDIT_DAYS_MAX)
  defaultCreditDays?: number;

  @ValidateIf(
    (_o: UpdatePosSettingsDto, value: unknown) =>
      value !== undefined && value !== null,
  )
  @IsInt()
  @Min(0)
  @Max(CREDIT_LIMIT_CENTS_MAX)
  defaultCreditLimitCents?: number | null;

  @IsOptional()
  @IsIn(CREDIT_OVER_LIMIT_POLICIES)
  creditOverLimitPolicy?: CreditOverLimitPolicy;

  @IsOptional()
  @IsIn(CREDIT_OVERDUE_POLICIES)
  creditOverduePolicy?: CreditOverduePolicy;
}
