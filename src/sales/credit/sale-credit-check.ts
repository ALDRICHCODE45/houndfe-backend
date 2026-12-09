/**
 * customer-credit / T1 (S4, S5) — the pure decision of the POS charge credit
 * check and of the due-date warning. The caller (SalesService.chargeDraft)
 * locks the customer row, reads the open / overdue debt and the branch
 * settings, and applies the decision:
 *
 *   - `creditEnabled = false` → 422 CREDIT_DISABLED (any debt);
 *   - over the limit (`openDebt + requested > limit`) → creditOverLimitPolicy;
 *   - any overdue debt → creditOverduePolicy;
 *   - BLOCK → 422 CREDIT_LIMIT_EXCEEDED / CREDIT_OVERDUE, pinOverrideAllowed
 *     false (a BLOCK wins over every other policy);
 *   - ALLOW_WITH_PIN → the same 422 with pinOverrideAllowed true unless the
 *     charge carries a valid `creditApproval` (then an audit row);
 *   - WARN → the charge goes through with `creditWarning`;
 *   - ALLOW / OFF → nothing.
 */
import type {
  BranchCreditSettings,
  EffectiveCredit,
} from '../../customers/credit/customer-credit';
import { creditDueDate } from '../../customers/credit/customer-credit';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';

export type CreditReason = 'OVER_LIMIT' | 'OVERDUE';

/** Charge response key when a WARN policy let the charge through. */
export interface CreditWarning {
  /** The first reason (OVER_LIMIT before OVERDUE). */
  reason: CreditReason;
  reasons: CreditReason[];
  limitCents: number | null;
  openDebtCents: number;
  requestedCents: number;
  overdueDebtCents: number;
}

export interface CreditCheckInput {
  credit: EffectiveCredit;
  branch: BranchCreditSettings;
  openDebtCents: number;
  overdueDebtCents: number;
  requestedCents: number;
}

export interface CreditDecision {
  /** Reasons under WARN (the charge goes through with `creditWarning`). */
  warning: CreditWarning | null;
  /** Reasons under ALLOW_WITH_PIN: a valid `creditApproval` is required. */
  pinReasons: CreditReason[];
}

const CODE: Record<CreditReason, string> = {
  OVER_LIMIT: 'CREDIT_LIMIT_EXCEEDED',
  OVERDUE: 'CREDIT_OVERDUE',
};

/** The numbers every credit refusal / warning carries. */
function figures(input: CreditCheckInput) {
  const limitCents = input.credit.limitCents;
  return {
    limitCents,
    openDebtCents: input.openDebtCents,
    requestedCents: input.requestedCents,
    overdueDebtCents: input.overdueDebtCents,
    availableCents:
      limitCents === null
        ? null
        : Math.max(0, limitCents - input.openDebtCents),
  };
}

function refusal(
  reasons: CreditReason[],
  input: CreditCheckInput,
  pinOverrideAllowed: boolean,
): BusinessRuleViolationError {
  const code = CODE[reasons[0]];
  return new BusinessRuleViolationError(code, code, {
    reason: reasons[0],
    reasons,
    ...figures(input),
    pinOverrideAllowed,
  });
}

/**
 * Throws the refusal (CREDIT_DISABLED, a BLOCK) or returns what the caller
 * must still do. `requestedCents` must be > 0 (the check only runs with debt).
 */
export function evaluateCreditCharge(input: CreditCheckInput): CreditDecision {
  if (!input.credit.enabled) {
    throw new BusinessRuleViolationError('CREDIT_DISABLED', 'CREDIT_DISABLED', {
      requestedCents: input.requestedCents,
    });
  }
  const limit = input.credit.limitCents;
  const violations: Array<{
    reason: CreditReason;
    policy: 'WARN' | 'ALLOW_WITH_PIN' | 'BLOCK';
  }> = [];
  if (limit !== null && input.openDebtCents + input.requestedCents > limit) {
    const policy = input.branch.creditOverLimitPolicy;
    if (policy !== 'ALLOW') violations.push({ reason: 'OVER_LIMIT', policy });
  }
  if (input.overdueDebtCents > 0) {
    const policy = input.branch.creditOverduePolicy;
    if (policy !== 'OFF') violations.push({ reason: 'OVERDUE', policy });
  }

  const of = (policy: string) =>
    violations.filter((v) => v.policy === policy).map((v) => v.reason);
  const blocked = of('BLOCK');
  if (blocked.length > 0) throw refusal(blocked, input, false);

  const warned = of('WARN');
  return {
    pinReasons: of('ALLOW_WITH_PIN'),
    warning:
      warned.length > 0
        ? {
            reason: warned[0],
            reasons: warned,
            limitCents: limit,
            openDebtCents: input.openDebtCents,
            requestedCents: input.requestedCents,
            overdueDebtCents: input.overdueDebtCents,
          }
        : null,
  };
}

/** 422 asking for the manager PIN (ALLOW_WITH_PIN without `creditApproval`). */
export function creditPinRequired(
  reasons: CreditReason[],
  input: CreditCheckInput,
): BusinessRuleViolationError {
  return refusal(reasons, input, true);
}

/** S5 — charge response key when an explicit due date passes the term. */
export interface DueDateWarning {
  reason: 'BEYOND_CREDIT_TERM';
  creditDays: number;
  requestedDueDate: string;
  /** confirmedAt + creditDays, ISO instant. */
  maxDueDate: string;
}

/**
 * S5 — the cashier may pick any due date; when its calendar day (UTC, the due
 * day of `GET /sales`) is after the effective term's, the response warns.
 */
export function dueDateWarning(
  requested: Date,
  confirmedAt: Date,
  creditDays: number,
): DueDateWarning | null {
  const max = creditDueDate(confirmedAt, creditDays);
  const day = (date: Date) => date.toISOString().slice(0, 10);
  if (day(requested) <= day(max)) return null;
  return {
    reason: 'BEYOND_CREDIT_TERM',
    creditDays,
    requestedDueDate: requested.toISOString(),
    maxDueDate: max.toISOString(),
  };
}

/** customer-credit / T2 (S6) — why a bot sale is reported to staff. */
export type BotSaleCreditReason = CreditReason | 'CREDIT_DISABLED';

/**
 * customer-credit / T2 (S6) — a bot sale is NEVER refused (the customer
 * already confirmed on WhatsApp), but staff are told when the POS would have
 * said something: the same rules as `evaluateCreditCharge` with any policy
 * that is not ALLOW / OFF (WARN, ALLOW_WITH_PIN and BLOCK all report), plus
 * `CREDIT_DISABLED` for a customer without credit. With the default settings
 * (no limit, overdue OFF) nothing is reported. Never throws.
 */
export function botSaleCreditReasons(
  input: CreditCheckInput,
): BotSaleCreditReason[] {
  if (!input.credit.enabled) return ['CREDIT_DISABLED'];
  const reasons: BotSaleCreditReason[] = [];
  const limit = input.credit.limitCents;
  if (
    limit !== null &&
    input.openDebtCents + input.requestedCents > limit &&
    input.branch.creditOverLimitPolicy !== 'ALLOW'
  ) {
    reasons.push('OVER_LIMIT');
  }
  if (
    input.overdueDebtCents > 0 &&
    input.branch.creditOverduePolicy !== 'OFF'
  ) {
    reasons.push('OVERDUE');
  }
  return reasons;
}
