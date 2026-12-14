/**
 * pos-manager-approval / T1 (S1) — per-sucursal POS settings.
 *
 * `manualPriceManagerApprovalPercent`: a manual price (custom override) or a
 * manual line discount that lowers the line MORE than this percent below the
 * current list price needs a manager approval. Integer 1–99, or null = never
 * (default when the sucursal has no settings row).
 */
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import {
  DEFAULT_REFUND_DEDUCTION_POLICY,
  REFUND_DEDUCTION_POLICY_TYPES,
  isValidDeductionPercent,
  type RefundDeductionPolicy,
} from '../../sales/domain/refund-deductions';

/**
 * bot-sale-cancel / T2 (S9; doc 74 §2) — when a PAID bot cancellation needs a
 * staff approval (a CANCELLATION chatbot request): never (INSTANT, default =
 * as before), when what was paid is ≥ the threshold, or always. Unpaid sales
 * and staff cancellations never need it.
 */
export const BOT_CANCEL_MODES = [
  'INSTANT',
  'APPROVAL_ABOVE_THRESHOLD',
  'ALWAYS_APPROVAL',
] as const;
export type BotCancelMode = (typeof BOT_CANCEL_MODES)[number];
/** Hours between approval reminders (L5, L6: repeated every X hours). */
export const BOT_CANCEL_REMINDER_HOURS_MIN = 1;
export const BOT_CANCEL_REMINDER_HOURS_MAX = 168;
export const DEFAULT_BOT_CANCEL_REMINDER_HOURS = 24;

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

/**
 * customer-credit / T1 (S1, S4) — what a charge does when it pushes the
 * customer's open debt past the effective limit (default WARN), and when the
 * customer already has overdue debt (default OFF = not checked).
 */
export const CREDIT_OVER_LIMIT_POLICIES = [
  'ALLOW',
  'WARN',
  'ALLOW_WITH_PIN',
  'BLOCK',
] as const;
export type CreditOverLimitPolicy = (typeof CREDIT_OVER_LIMIT_POLICIES)[number];
export const CREDIT_OVERDUE_POLICIES = [
  'OFF',
  'WARN',
  'ALLOW_WITH_PIN',
  'BLOCK',
] as const;
export type CreditOverduePolicy = (typeof CREDIT_OVERDUE_POLICIES)[number];

/** customer-credit (S1, S2) — credit term range in days (branch and customer). */
export const CREDIT_DAYS_MIN = 1;
export const CREDIT_DAYS_MAX = 365;
export const DEFAULT_CREDIT_DAYS = 15;
/** Largest limit a signed 32-bit cents column holds. */
export const CREDIT_LIMIT_CENTS_MAX = 2_147_483_647;

/**
 * customer-credit / T2 (S8) — customer debt reminders: the switch (OFF by
 * default: sending needs a Meta template) and the offsets in days relative to
 * the due day (negative = before). Integers -30..90, unique, at most 5;
 * stored sorted. An empty list sends nothing.
 */
export const CREDIT_REMINDER_OFFSET_MIN = -30;
export const CREDIT_REMINDER_OFFSET_MAX = 90;
export const CREDIT_REMINDER_OFFSETS_MAX = 5;
export const DEFAULT_CREDIT_REMINDER_OFFSETS: readonly number[] = [-3, 0, 7];

export function isValidCreditReminderOffsets(
  value: unknown,
): value is number[] {
  return (
    Array.isArray(value) &&
    value.length <= CREDIT_REMINDER_OFFSETS_MAX &&
    new Set(value).size === value.length &&
    value.every(
      (offset) =>
        typeof offset === 'number' &&
        Number.isInteger(offset) &&
        offset >= CREDIT_REMINDER_OFFSET_MIN &&
        offset <= CREDIT_REMINDER_OFFSET_MAX,
    )
  );
}

/** The stored form: ascending. */
export const normalizeCreditReminderOffsets = (offsets: readonly number[]) =>
  [...offsets].sort((a, b) => a - b);

export interface PosSettingsInput {
  manualPriceManagerApprovalPercent: number | null;
  /** Omitted = keep the stored value (default AT_SALE). */
  stockDeductionMode?: StockDeductionMode;
  /** Omitted = keep the stored value (default BLOCK). */
  reservedStockPolicy?: ReservedStockPolicy;
  /** customer-credit (S1) — omitted = keep the stored value (default 15). */
  defaultCreditDays?: number;
  /** Omitted = keep; null = no limit (default). */
  defaultCreditLimitCents?: number | null;
  /** Omitted = keep the stored value (default WARN). */
  creditOverLimitPolicy?: CreditOverLimitPolicy;
  /** Omitted = keep the stored value (default OFF). */
  creditOverduePolicy?: CreditOverduePolicy;
  /** customer-credit / T2 (S8) — omitted = keep (default false). */
  creditRemindersEnabled?: boolean;
  /** Omitted = keep (default [-3, 0, 7]). */
  creditReminderOffsetsDays?: number[];
  /**
   * bot-sale-cancel / T2 — omitted = keep. Raw JSON values: the service
   * validates them (`validateBotCancelSettings`) against the stored row.
   */
  botCancelMode?: unknown;
  botCancelApprovalThresholdCents?: unknown;
  botCancelApprovalReminderHours?: unknown;
  refundDeductionPolicy?: unknown;
  /**
   * move-sale / T4 (L23) — days after a till's cut a sale may still be moved
   * out of it (post-close correction). Omitted = keep; null = no limit.
   */
  saleMoveClosedTillCorrectionMaxDays?: number | null;
}

export interface PosSettingsResponse {
  manualPriceManagerApprovalPercent: number | null;
  stockDeductionMode: StockDeductionMode;
  reservedStockPolicy: ReservedStockPolicy;
  defaultCreditDays: number;
  defaultCreditLimitCents: number | null;
  creditOverLimitPolicy: CreditOverLimitPolicy;
  creditOverduePolicy: CreditOverduePolicy;
  creditRemindersEnabled: boolean;
  creditReminderOffsetsDays: number[];
  /** bot-sale-cancel / T2 (S9, S12; doc 74 §2). */
  botCancelMode: BotCancelMode;
  botCancelApprovalThresholdCents: number | null;
  botCancelApprovalReminderHours: number;
  refundDeductionPolicy: RefundDeductionPolicy;
  /** move-sale / T4 (L23) — default 30; null = no limit. */
  saleMoveClosedTillCorrectionMaxDays: number | null;
  /** ISO timestamp of the last PUT; null while the defaults apply. */
  updatedAt: string | null;
}

/** move-sale / T4 (L23) — the owner's default and the bounds (CHECK). */
export const DEFAULT_SALE_MOVE_CLOSED_TILL_CORRECTION_MAX_DAYS = 30;
export const SALE_MOVE_CLOSED_TILL_DAYS_MIN = 0;
export const SALE_MOVE_CLOSED_TILL_DAYS_MAX = 3650;

export const isValidSaleMoveClosedTillDays = (value: unknown): boolean =>
  value === null ||
  (Number.isInteger(value) &&
    (value as number) >= SALE_MOVE_CLOSED_TILL_DAYS_MIN &&
    (value as number) <= SALE_MOVE_CLOSED_TILL_DAYS_MAX);

export const DEFAULT_POS_SETTINGS: PosSettingsResponse = {
  manualPriceManagerApprovalPercent: null,
  stockDeductionMode: 'AT_SALE',
  reservedStockPolicy: 'BLOCK',
  defaultCreditDays: DEFAULT_CREDIT_DAYS,
  defaultCreditLimitCents: null,
  creditOverLimitPolicy: 'WARN',
  creditOverduePolicy: 'OFF',
  creditRemindersEnabled: false,
  creditReminderOffsetsDays: [...DEFAULT_CREDIT_REMINDER_OFFSETS],
  botCancelMode: 'INSTANT',
  botCancelApprovalThresholdCents: null,
  botCancelApprovalReminderHours: DEFAULT_BOT_CANCEL_REMINDER_HOURS,
  refundDeductionPolicy: { ...DEFAULT_REFUND_DEDUCTION_POLICY },
  saleMoveClosedTillCorrectionMaxDays:
    DEFAULT_SALE_MOVE_CLOSED_TILL_CORRECTION_MAX_DAYS,
  updatedAt: null,
};

/**
 * bot-sale-cancel / T2 — the four new keys as they will be stored after a
 * PUT, or the field errors (doc 74 §2). The 400 body is
 * `{ statusCode: 400, error: 'VALIDATION', message: 'VALIDATION', fields:
 * { <field>: <CODE> } }`. Codes: INVALID (wrong type / null where not
 * allowed / unknown value), THRESHOLD_REQUIRED (APPROVAL_ABOVE_THRESHOLD
 * without a threshold left stored), REMINDER_HOURS_OUT_OF_RANGE (integer
 * outside 1..168), PERCENT_REQUIRED (PERCENT without `percent`),
 * PERCENT_OUT_OF_RANGE (not 0 < p ≤ 100 with at most 2 decimals) and
 * PERCENT_NOT_ALLOWED (`percent` with NONE / SHIPPING). The older keys keep
 * the class-validator 400 shape (the global pipe; changing it for every
 * field would break the screens of docs 70 / 72).
 */
export interface BotCancelSettings {
  botCancelMode: BotCancelMode;
  botCancelApprovalThresholdCents: number | null;
  botCancelApprovalReminderHours: number;
  refundDeductionPolicy: RefundDeductionPolicy;
}

export type BotCancelSettingsResult =
  | { ok: true; value: BotCancelSettings }
  | { ok: false; fields: Record<string, string> };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function validateBotCancelSettings(
  input: Pick<
    PosSettingsInput,
    | 'botCancelMode'
    | 'botCancelApprovalThresholdCents'
    | 'botCancelApprovalReminderHours'
    | 'refundDeductionPolicy'
  >,
  stored: BotCancelSettings,
): BotCancelSettingsResult {
  const fields: Record<string, string> = {};
  const next: BotCancelSettings = {
    ...stored,
    refundDeductionPolicy: { ...stored.refundDeductionPolicy },
  };

  if (input.botCancelMode !== undefined) {
    if (
      typeof input.botCancelMode === 'string' &&
      (BOT_CANCEL_MODES as readonly string[]).includes(input.botCancelMode)
    ) {
      next.botCancelMode = input.botCancelMode as BotCancelMode;
    } else {
      fields.botCancelMode = 'INVALID';
    }
  }
  const threshold = input.botCancelApprovalThresholdCents;
  if (threshold !== undefined) {
    if (threshold === null || isValidCreditLimitCents(threshold)) {
      next.botCancelApprovalThresholdCents = threshold;
    } else {
      fields.botCancelApprovalThresholdCents = 'INVALID';
    }
  }
  const hours = input.botCancelApprovalReminderHours;
  if (hours !== undefined) {
    if (typeof hours !== 'number' || !Number.isInteger(hours)) {
      fields.botCancelApprovalReminderHours = 'INVALID';
    } else if (
      hours < BOT_CANCEL_REMINDER_HOURS_MIN ||
      hours > BOT_CANCEL_REMINDER_HOURS_MAX
    ) {
      fields.botCancelApprovalReminderHours = 'REMINDER_HOURS_OUT_OF_RANGE';
    } else {
      next.botCancelApprovalReminderHours = hours;
    }
  }
  const policy = input.refundDeductionPolicy;
  if (policy !== undefined) {
    if (
      !isPlainObject(policy) ||
      Object.keys(policy).some((key) => key !== 'type' && key !== 'percent') ||
      typeof policy.type !== 'string' ||
      !(REFUND_DEDUCTION_POLICY_TYPES as readonly string[]).includes(
        policy.type,
      )
    ) {
      fields.refundDeductionPolicy = 'INVALID';
    } else if (policy.type === 'PERCENT') {
      if (policy.percent === undefined || policy.percent === null) {
        fields['refundDeductionPolicy.percent'] = 'PERCENT_REQUIRED';
      } else if (!isValidDeductionPercent(policy.percent)) {
        fields['refundDeductionPolicy.percent'] = 'PERCENT_OUT_OF_RANGE';
      } else {
        next.refundDeductionPolicy = {
          type: 'PERCENT',
          percent: policy.percent,
        };
      }
    } else if (policy.percent !== undefined && policy.percent !== null) {
      fields['refundDeductionPolicy.percent'] = 'PERCENT_NOT_ALLOWED';
    } else {
      next.refundDeductionPolicy = {
        type: policy.type as RefundDeductionPolicy['type'],
        percent: null,
      };
    }
  }
  if (
    fields.botCancelMode === undefined &&
    fields.botCancelApprovalThresholdCents === undefined &&
    next.botCancelMode === 'APPROVAL_ABOVE_THRESHOLD' &&
    next.botCancelApprovalThresholdCents === null
  ) {
    fields.botCancelApprovalThresholdCents = 'THRESHOLD_REQUIRED';
  }
  return Object.keys(fields).length > 0
    ? { ok: false, fields }
    : { ok: true, value: next };
}

/**
 * Does a paid bot cancellation of `paidCents` need approval under these
 * settings? Unpaid sales never do (doc 74 §2). The threshold is inclusive.
 */
export function botCancelNeedsApproval(
  settings: Pick<
    BotCancelSettings,
    'botCancelMode' | 'botCancelApprovalThresholdCents'
  >,
  paidCents: number,
): boolean {
  if (paidCents <= 0) return false;
  if (settings.botCancelMode === 'ALWAYS_APPROVAL') return true;
  if (settings.botCancelMode === 'APPROVAL_ABOVE_THRESHOLD') {
    return (
      settings.botCancelApprovalThresholdCents !== null &&
      paidCents >= settings.botCancelApprovalThresholdCents
    );
  }
  return false;
}

export function isValidCreditDays(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= CREDIT_DAYS_MIN &&
    value <= CREDIT_DAYS_MAX
  );
}

export function isValidCreditLimitCents(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= CREDIT_LIMIT_CENTS_MAX
  );
}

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
  const invalid = (field: string) =>
    new BusinessRuleViolationError(
      'POS_SETTINGS_INVALID',
      'POS_SETTINGS_INVALID',
      { field },
    );
  if (
    input.defaultCreditDays !== undefined &&
    !isValidCreditDays(input.defaultCreditDays)
  ) {
    throw invalid('defaultCreditDays');
  }
  if (
    input.defaultCreditLimitCents !== undefined &&
    input.defaultCreditLimitCents !== null &&
    !isValidCreditLimitCents(input.defaultCreditLimitCents)
  ) {
    throw invalid('defaultCreditLimitCents');
  }
  if (
    input.creditOverLimitPolicy !== undefined &&
    !(CREDIT_OVER_LIMIT_POLICIES as readonly string[]).includes(
      input.creditOverLimitPolicy,
    )
  ) {
    throw invalid('creditOverLimitPolicy');
  }
  if (
    input.creditOverduePolicy !== undefined &&
    !(CREDIT_OVERDUE_POLICIES as readonly string[]).includes(
      input.creditOverduePolicy,
    )
  ) {
    throw invalid('creditOverduePolicy');
  }
  if (
    input.creditRemindersEnabled !== undefined &&
    typeof input.creditRemindersEnabled !== 'boolean'
  ) {
    throw invalid('creditRemindersEnabled');
  }
  if (
    input.creditReminderOffsetsDays !== undefined &&
    !isValidCreditReminderOffsets(input.creditReminderOffsetsDays)
  ) {
    throw invalid('creditReminderOffsetsDays');
  }
  if (
    input.saleMoveClosedTillCorrectionMaxDays !== undefined &&
    !isValidSaleMoveClosedTillDays(input.saleMoveClosedTillCorrectionMaxDays)
  ) {
    throw invalid('saleMoveClosedTillCorrectionMaxDays');
  }
}
