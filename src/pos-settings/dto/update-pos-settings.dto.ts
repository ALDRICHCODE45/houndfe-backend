/**
 * pos-manager-approval / T1 (S1) — PUT /tenants/:tenantId/pos-settings.
 * Full replace: `manualPriceManagerApprovalPercent` must be present, an
 * integer 1–99 or null (never require approval). reserved-stock / T1 adds
 * the optional `stockDeductionMode` and `reservedStockPolicy` (omitted =
 * unchanged).
 */
import {
  Allow,
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  CREDIT_DAYS_MAX,
  CREDIT_DAYS_MIN,
  CREDIT_LIMIT_CENTS_MAX,
  CREDIT_OVERDUE_POLICIES,
  CREDIT_OVER_LIMIT_POLICIES,
  CREDIT_REMINDER_OFFSETS_MAX,
  CREDIT_REMINDER_OFFSET_MAX,
  CREDIT_REMINDER_OFFSET_MIN,
  MANUAL_PRICE_APPROVAL_PERCENT_MAX,
  MANUAL_PRICE_APPROVAL_PERCENT_MIN,
  RESERVED_STOCK_POLICIES,
  SALE_MOVE_CLOSED_TILL_DAYS_MAX,
  SALE_MOVE_CLOSED_TILL_DAYS_MIN,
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
  // customer-credit / T3 (verify N2) — the enum fields validate whenever the
  // key is present, so `null` is 400 (`@IsOptional` let it through to the
  // database, a 422/500).
  @ValidateIf((_o: UpdatePosSettingsDto, value: unknown) => value !== undefined)
  @IsIn(STOCK_DEDUCTION_MODES)
  stockDeductionMode?: StockDeductionMode;

  @ValidateIf((_o: UpdatePosSettingsDto, value: unknown) => value !== undefined)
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

  @ValidateIf((_o: UpdatePosSettingsDto, value: unknown) => value !== undefined)
  @IsIn(CREDIT_OVER_LIMIT_POLICIES)
  creditOverLimitPolicy?: CreditOverLimitPolicy;

  @ValidateIf((_o: UpdatePosSettingsDto, value: unknown) => value !== undefined)
  @IsIn(CREDIT_OVERDUE_POLICIES)
  creditOverduePolicy?: CreditOverduePolicy;

  // customer-credit / T2 (S8) — optional, omitted = unchanged; null is 400.
  @ValidateIf((_o: UpdatePosSettingsDto, value: unknown) => value !== undefined)
  @IsBoolean()
  creditRemindersEnabled?: boolean;

  // Integers -30..90, unique, at most 5 (stored sorted; [] = none).
  @ValidateIf((_o: UpdatePosSettingsDto, value: unknown) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(CREDIT_REMINDER_OFFSETS_MAX)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(CREDIT_REMINDER_OFFSET_MIN, { each: true })
  @Max(CREDIT_REMINDER_OFFSET_MAX, { each: true })
  creditReminderOffsetsDays?: number[];

  // bot-sale-cancel / T2 (S9, S12; doc 74 §2) — optional, omitted = unchanged.
  // `@Allow` only admits the keys past the whitelist: the service validates
  // them against the stored row and answers 400 {error: 'VALIDATION',
  // fields: {<field>: <CODE>}} (`validateBotCancelSettings`).
  @Allow()
  botCancelMode?: unknown;

  @Allow()
  botCancelApprovalThresholdCents?: unknown;

  @Allow()
  botCancelApprovalReminderHours?: unknown;

  @Allow()
  refundDeductionPolicy?: unknown;

  // move-sale / T4 (L23) — days after a till's cut a sale may still be moved
  // out of it: integer 0–3650, null = no limit; omitted = unchanged.
  @ValidateIf(
    (_o: UpdatePosSettingsDto, value: unknown) =>
      value !== undefined && value !== null,
  )
  @IsInt()
  @Min(SALE_MOVE_CLOSED_TILL_DAYS_MIN)
  @Max(SALE_MOVE_CLOSED_TILL_DAYS_MAX)
  saleMoveClosedTillCorrectionMaxDays?: number | null;
}
