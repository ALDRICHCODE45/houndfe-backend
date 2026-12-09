/**
 * customer-credit / T1 (S2, S3, S5) — the ONE definition of a customer's
 * effective credit: the customer override when set, otherwise the branch
 * default (`TenantPosSettings`, or its defaults when the branch has no row).
 *
 * Pure: shared by the customer reads (`credit` block), the POS charge check
 * and the due-date resolution of POS and bot sales.
 */
import {
  CREDIT_DAYS_MAX,
  CREDIT_DAYS_MIN,
  CREDIT_LIMIT_CENTS_MAX,
  DEFAULT_CREDIT_DAYS,
  type CreditOverduePolicy,
  type CreditOverLimitPolicy,
} from '../../pos-settings/domain/pos-settings';

export {
  CREDIT_DAYS_MAX,
  CREDIT_DAYS_MIN,
  CREDIT_LIMIT_CENTS_MAX,
  DEFAULT_CREDIT_DAYS,
};

/** The customer columns of the override (null = follow the branch). */
export interface CustomerCreditFields {
  creditEnabled: boolean | null;
  creditLimitCents: number | null;
  creditDays: number | null;
  creditNote: string | null;
}

/** The branch columns of `TenantPosSettings` (null row = defaults). */
export interface BranchCreditSettings {
  defaultCreditDays: number;
  defaultCreditLimitCents: number | null;
  creditOverLimitPolicy: CreditOverLimitPolicy;
  creditOverduePolicy: CreditOverduePolicy;
}

export const DEFAULT_BRANCH_CREDIT: BranchCreditSettings = {
  defaultCreditDays: DEFAULT_CREDIT_DAYS,
  defaultCreditLimitCents: null,
  creditOverLimitPolicy: 'WARN',
  creditOverduePolicy: 'OFF',
};

/** Select clause of the four branch columns. */
export const BRANCH_CREDIT_SELECT = {
  defaultCreditDays: true,
  defaultCreditLimitCents: true,
  creditOverLimitPolicy: true,
  creditOverduePolicy: true,
} as const;

/** Select clause of the four customer columns. */
export const CUSTOMER_CREDIT_SELECT = {
  creditEnabled: true,
  creditLimitCents: true,
  creditDays: true,
  creditNote: true,
} as const;

/** `source`: where the effective LIMIT comes from. */
export type CreditSource = 'CUSTOMER' | 'BRANCH';

export interface EffectiveCredit {
  /** `creditEnabled ?? true`: the branch has no switch, credit is allowed. */
  enabled: boolean;
  /** null = no limit. */
  limitCents: number | null;
  days: number;
  note: string | null;
  source: CreditSource;
}

export function effectiveCredit(
  customer: CustomerCreditFields,
  branch: BranchCreditSettings | null,
): EffectiveCredit {
  const settings = branch ?? DEFAULT_BRANCH_CREDIT;
  const fromCustomer = customer.creditLimitCents !== null;
  return {
    enabled: customer.creditEnabled ?? true,
    limitCents: fromCustomer
      ? customer.creditLimitCents
      : settings.defaultCreditLimitCents,
    days: customer.creditDays ?? settings.defaultCreditDays,
    note: customer.creditNote,
    source: fromCustomer ? 'CUSTOMER' : 'BRANCH',
  };
}

/** S3 — the `credit` block of `GET /customers/:id` and the listing rows. */
export interface CustomerCreditBlock {
  enabled: boolean;
  limitCents: number | null;
  days: number;
  note: string | null;
  openDebtCents: number;
  overdueDebtCents: number;
  /** null = no limit; 0 when credit is disabled or the limit is used up. */
  availableCents: number | null;
  source: CreditSource;
}

export function toCreditBlock(
  credit: EffectiveCredit,
  debt: { openDebtCents: number; overdueDebtCents: number },
): CustomerCreditBlock {
  return {
    enabled: credit.enabled,
    limitCents: credit.limitCents,
    days: credit.days,
    note: credit.note,
    openDebtCents: debt.openDebtCents,
    overdueDebtCents: debt.overdueDebtCents,
    availableCents: !credit.enabled
      ? 0
      : credit.limitCents === null
        ? null
        : Math.max(0, credit.limitCents - debt.openDebtCents),
    source: credit.source,
  };
}

/** S5 — the default due date: `confirmedAt + days` (calendar days). */
export function creditDueDate(confirmedAt: Date, days: number): Date {
  const due = new Date(confirmedAt);
  due.setDate(due.getDate() + days);
  return due;
}

/** A valid IANA zone, else `fallback` (a bad config never breaks a read). */
export function safeTimeZone(
  value: string | undefined | null,
  fallback: string,
): string {
  if (!value) return fallback;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return fallback;
  }
}
