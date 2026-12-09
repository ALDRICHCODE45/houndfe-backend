/**
 * customer-credit / T1 (S4, S5) — the pure decision of the charge credit
 * check and of the due-date warning.
 */
import {
  DEFAULT_BRANCH_CREDIT,
  effectiveCredit,
  type BranchCreditSettings,
} from '../../customers/credit/customer-credit';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import {
  botSaleCreditReasons,
  creditPinRequired,
  dueDateWarning,
  evaluateCreditCharge,
  type CreditCheckInput,
} from './sale-credit-check';

const customer = {
  creditEnabled: null,
  creditLimitCents: null,
  creditDays: null,
  creditNote: null,
};

function input(
  overrides: Partial<Omit<CreditCheckInput, 'branch' | 'credit'>> & {
    branch?: Partial<BranchCreditSettings>;
    limitCents?: number | null;
    enabled?: boolean | null;
  } = {},
): CreditCheckInput {
  const branch = { ...DEFAULT_BRANCH_CREDIT, ...overrides.branch };
  return {
    credit: effectiveCredit(
      {
        ...customer,
        creditEnabled: overrides.enabled ?? null,
        creditLimitCents: overrides.limitCents ?? null,
      },
      branch,
    ),
    branch,
    openDebtCents: overrides.openDebtCents ?? 0,
    overdueDebtCents: overrides.overdueDebtCents ?? 0,
    requestedCents: overrides.requestedCents ?? 1000,
  };
}

const thrown = (fn: () => unknown): BusinessRuleViolationError => {
  try {
    fn();
  } catch (error) {
    return error as BusinessRuleViolationError;
  }
  throw new Error('expected a throw');
};

describe('evaluateCreditCharge', () => {
  it('defaults (WARN, no limit, overdue OFF) never warn nor refuse', () => {
    expect(
      evaluateCreditCharge(
        input({ overdueDebtCents: 5000, openDebtCents: 9e6 }),
      ),
    ).toEqual({ warning: null, pinReasons: [] });
  });

  it('creditEnabled=false refuses any debt with CREDIT_DISABLED', () => {
    const error = thrown(() => evaluateCreditCharge(input({ enabled: false })));
    expect(error.code).toBe('CREDIT_DISABLED');
  });

  it('exactly at the limit passes; one cent over applies the policy', () => {
    expect(
      evaluateCreditCharge(
        input({ limitCents: 3000, openDebtCents: 2000, requestedCents: 1000 }),
      ).warning,
    ).toBeNull();
    expect(
      evaluateCreditCharge(
        input({ limitCents: 3000, openDebtCents: 2001, requestedCents: 1000 }),
      ).warning,
    ).toEqual({
      reason: 'OVER_LIMIT',
      reasons: ['OVER_LIMIT'],
      limitCents: 3000,
      openDebtCents: 2001,
      requestedCents: 1000,
      overdueDebtCents: 0,
    });
  });

  it('ALLOW ignores the limit; ALLOW_WITH_PIN asks for the PIN', () => {
    expect(
      evaluateCreditCharge(
        input({ limitCents: 0, branch: { creditOverLimitPolicy: 'ALLOW' } }),
      ),
    ).toEqual({ warning: null, pinReasons: [] });
    expect(
      evaluateCreditCharge(
        input({
          limitCents: 0,
          branch: { creditOverLimitPolicy: 'ALLOW_WITH_PIN' },
        }),
      ).pinReasons,
    ).toEqual(['OVER_LIMIT']);
  });

  it('a BLOCK wins over WARN / ALLOW_WITH_PIN and carries the figures', () => {
    const error = thrown(() =>
      evaluateCreditCharge(
        input({
          limitCents: 500,
          openDebtCents: 200,
          overdueDebtCents: 200,
          branch: {
            creditOverLimitPolicy: 'ALLOW_WITH_PIN',
            creditOverduePolicy: 'BLOCK',
          },
        }),
      ),
    );
    expect(error.code).toBe('CREDIT_OVERDUE');
    expect(error.details).toEqual({
      reason: 'OVERDUE',
      reasons: ['OVERDUE'],
      limitCents: 500,
      openDebtCents: 200,
      requestedCents: 1000,
      overdueDebtCents: 200,
      availableCents: 300,
      pinOverrideAllowed: false,
    });
  });

  it('mixes WARN and ALLOW_WITH_PIN: warning for one, PIN for the other', () => {
    expect(
      evaluateCreditCharge(
        input({
          limitCents: 0,
          overdueDebtCents: 100,
          branch: {
            creditOverLimitPolicy: 'WARN',
            creditOverduePolicy: 'ALLOW_WITH_PIN',
          },
        }),
      ),
    ).toMatchObject({
      warning: { reason: 'OVER_LIMIT', reasons: ['OVER_LIMIT'] },
      pinReasons: ['OVERDUE'],
    });
  });

  it('creditPinRequired: 422 code of the first reason with pinOverrideAllowed', () => {
    const error = creditPinRequired(
      ['OVER_LIMIT', 'OVERDUE'],
      input({ limitCents: null }),
    );
    expect(error.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(error.details).toMatchObject({
      reasons: ['OVER_LIMIT', 'OVERDUE'],
      availableCents: null,
      pinOverrideAllowed: true,
    });
  });
});

describe('effectiveCredit', () => {
  it('customer values win; null follows the branch; source is the limit origin', () => {
    const branch = {
      ...DEFAULT_BRANCH_CREDIT,
      defaultCreditDays: 30,
      defaultCreditLimitCents: 9000,
    };
    expect(effectiveCredit(customer, branch)).toEqual({
      enabled: true,
      limitCents: 9000,
      days: 30,
      note: null,
      source: 'BRANCH',
    });
    expect(
      effectiveCredit(
        { ...customer, creditLimitCents: 0, creditDays: 7, creditNote: 'x' },
        branch,
      ),
    ).toEqual({
      enabled: true,
      limitCents: 0,
      days: 7,
      note: 'x',
      source: 'CUSTOMER',
    });
    expect(effectiveCredit(customer, null).days).toBe(15);
  });
});

describe('dueDateWarning', () => {
  const confirmedAt = new Date('2026-12-08T18:00:00.000Z');

  it('no warning up to the last day of the term (calendar day)', () => {
    expect(
      dueDateWarning(new Date('2026-12-18T23:00:00.000Z'), confirmedAt, 10),
    ).toBeNull();
  });

  it('warns past the term with the max due date', () => {
    expect(
      dueDateWarning(new Date('2026-12-19T00:00:00.000Z'), confirmedAt, 10),
    ).toEqual({
      reason: 'BEYOND_CREDIT_TERM',
      creditDays: 10,
      requestedDueDate: '2026-12-19T00:00:00.000Z',
      maxDueDate: expect.stringMatching(/^2026-12-18T/) as unknown as string,
    });
  });
});

describe('botSaleCreditReasons (S6: the bot sale is never refused, staff are told)', () => {
  it('defaults (no limit, overdue OFF) give no reason, even with overdue debt', () => {
    expect(
      botSaleCreditReasons(
        input({ overdueDebtCents: 5000, openDebtCents: 9e6 }),
      ),
    ).toEqual([]);
  });

  it('over the limit under WARN, ALLOW_WITH_PIN or BLOCK; never under ALLOW; equal passes', () => {
    for (const policy of ['WARN', 'ALLOW_WITH_PIN', 'BLOCK'] as const) {
      expect(
        botSaleCreditReasons(
          input({
            limitCents: 1000,
            openDebtCents: 500,
            requestedCents: 501,
            branch: { creditOverLimitPolicy: policy },
          }),
        ),
      ).toEqual(['OVER_LIMIT']);
    }
    expect(
      botSaleCreditReasons(
        input({
          limitCents: 1000,
          openDebtCents: 500,
          requestedCents: 501,
          branch: { creditOverLimitPolicy: 'ALLOW' },
        }),
      ),
    ).toEqual([]);
    expect(
      botSaleCreditReasons(
        input({ limitCents: 1000, openDebtCents: 500, requestedCents: 500 }),
      ),
    ).toEqual([]);
  });

  it('overdue debt unless the overdue policy is OFF; both reasons in order', () => {
    expect(
      botSaleCreditReasons(
        input({
          limitCents: 0,
          overdueDebtCents: 1,
          branch: { creditOverduePolicy: 'BLOCK' },
        }),
      ),
    ).toEqual(['OVER_LIMIT', 'OVERDUE']);
  });

  it('a customer without credit (creditEnabled=false) is a reason of its own, never a throw', () => {
    expect(botSaleCreditReasons(input({ enabled: false }))).toEqual([
      'CREDIT_DISABLED',
    ]);
  });
});
