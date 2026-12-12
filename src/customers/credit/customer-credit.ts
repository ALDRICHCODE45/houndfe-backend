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
  /**
   * linked-customers / T12 (doc 76 §9.6) — only on GET /customers/:id (and
   * the POST / PATCH detail responses), only with `sharedCredit` on and a
   * real link group. Absent otherwise (the listing never has it).
   */
  shared?: SharedCreditBlock;
}

/** One row of `credit.shared.branches` (tenantId null = «Otras sucursales»). */
export interface SharedCreditBranch {
  tenantId: string | null;
  name: string;
  openDebtCents: number;
  overdueDebtCents: number;
}

/** linked-customers / T12 (§9.6) — the debt of the whole link group. */
export interface SharedCreditBlock {
  /** Every member's open debt (this sucursal included). */
  openDebtCents: number;
  overdueDebtCents: number;
  /** This sucursal's limit − the group debt (same rules as the block). */
  availableCents: number | null;
  /** The OTHER sucursales of the group (this one is the block itself). */
  branches: SharedCreditBranch[];
}

export const OTHER_BRANCHES_NAME = 'Otras sucursales';

/** §9.6 — totals always; `availableCents` against THIS sucursal's limit. */
export function toSharedCreditBlock(
  credit: Pick<EffectiveCredit, 'enabled' | 'limitCents'>,
  totals: { openDebtCents: number; overdueDebtCents: number },
  branches: SharedCreditBranch[],
): SharedCreditBlock {
  return {
    openDebtCents: totals.openDebtCents,
    overdueDebtCents: totals.overdueDebtCents,
    availableCents: !credit.enabled
      ? 0
      : credit.limitCents === null
        ? null
        : Math.max(0, credit.limitCents - totals.openDebtCents),
    branches,
  };
}

/**
 * §9.6 privacy — the sucursales the person may read (read:CustomerCredit or
 * read:Sale there) by name (then id); every other one summed into ONE
 * `{ tenantId: null, name: 'Otras sucursales' }` row (absent when none).
 */
export function sharedCreditBranches(
  others: Array<SharedCreditBranch & { tenantId: string; readable: boolean }>,
): SharedCreditBranch[] {
  const visible = others
    .filter((b) => b.readable)
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.tenantId.localeCompare(b.tenantId),
    )
    .map(({ tenantId, name, openDebtCents, overdueDebtCents }) => ({
      tenantId,
      name,
      openDebtCents,
      overdueDebtCents,
    }));
  const hidden = others.filter((b) => !b.readable);
  if (hidden.length === 0) return visible;
  return [
    ...visible,
    {
      tenantId: null,
      name: OTHER_BRANCHES_NAME,
      openDebtCents: hidden.reduce((sum, b) => sum + b.openDebtCents, 0),
      overdueDebtCents: hidden.reduce((sum, b) => sum + b.overdueDebtCents, 0),
    },
  ];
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
