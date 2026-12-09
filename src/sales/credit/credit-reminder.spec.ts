/**
 * customer-credit / T2 (S8) — the per-customer credit reminder planner: one
 * reminder per customer listing every open debt, triggered by the due day of
 * its sales and the branch offsets, each stage (due day + offset) once.
 */
import {
  CREDIT_REMINDER_GRACE_DAYS,
  creditReminderKey,
  planCreditReminder,
  type CreditDebt,
  type CreditReminderFacts,
} from './credit-reminder';

const TZ = 'America/Mexico_City';
/** 2026-12-10 12:00 local (18:00Z). */
const NOON = (day: string) => new Date(`${day}T18:00:00.000Z`);

const debt = (over: Partial<CreditDebt> = {}): CreditDebt => ({
  saleId: 's1',
  folio: 'A-1',
  openDebtCents: 1000,
  // Charged 2026-11-27 with a 15-day term: due day 2026-12-12.
  confirmedAt: new Date('2026-11-27T18:00:00.000Z'),
  dueDate: new Date('2026-12-12T18:00:00.000Z'),
  ...over,
});

const facts = (
  over: Partial<CreditReminderFacts> = {},
): CreditReminderFacts => ({
  enabled: true,
  offsetsDays: [-3, 0, 7],
  debts: [debt()],
  sentStages: [],
  ...over,
});

describe('planCreditReminder (S8)', () => {
  it('sends the -3 stage three days before the due day, then 0 on the day, then +7', () => {
    const before = planCreditReminder(facts(), NOON('2026-12-09'), TZ);
    expect(before).toMatchObject({
      kind: 'send',
      today: '2026-12-09',
      stages: [{ dueDate: '2026-12-12', offsetDays: -3 }],
    });
    expect(planCreditReminder(facts(), NOON('2026-12-12'), TZ)).toMatchObject({
      kind: 'send',
      stages: [{ dueDate: '2026-12-12', offsetDays: 0 }],
    });
    expect(planCreditReminder(facts(), NOON('2026-12-19'), TZ)).toMatchObject({
      kind: 'send',
      stages: [{ dueDate: '2026-12-12', offsetDays: 7 }],
    });
  });

  it('nothing before the first stage nor between stages once the stage was sent', () => {
    expect(planCreditReminder(facts(), NOON('2026-12-08'), TZ)).toEqual({
      kind: 'none',
    });
    const sent = [{ dueDate: '2026-12-12', offsetDays: -3 }];
    expect(
      planCreditReminder(facts({ sentStages: sent }), NOON('2026-12-10'), TZ),
    ).toEqual({ kind: 'none' });
  });

  it('each stage goes once: a sent stage is never planned again', () => {
    const sent = [{ dueDate: '2026-12-12', offsetDays: 0 }];
    expect(
      planCreditReminder(facts({ sentStages: sent }), NOON('2026-12-12'), TZ),
    ).toEqual({ kind: 'none' });
  });

  it('a missed stage is sent late only within the grace days, and only the latest one', () => {
    expect(CREDIT_REMINDER_GRACE_DAYS).toBe(2);
    // -3 missed on 12-09: on 12-11 it is still within grace.
    expect(planCreditReminder(facts(), NOON('2026-12-11'), TZ)).toMatchObject({
      kind: 'send',
      stages: [{ dueDate: '2026-12-12', offsetDays: -3 }],
    });
    // On the due day both -3 and 0 are reached: only 0 (never a burst).
    expect(planCreditReminder(facts(), NOON('2026-12-12'), TZ)).toMatchObject({
      stages: [{ offsetDays: 0 }],
    });
    // 3 days after +7 (12-19): past the grace, nothing.
    expect(planCreditReminder(facts(), NOON('2026-12-22'), TZ)).toEqual({
      kind: 'none',
    });
  });

  it('switch OFF or no offsets: nothing', () => {
    expect(
      planCreditReminder(facts({ enabled: false }), NOON('2026-12-12'), TZ),
    ).toEqual({ kind: 'none' });
    expect(
      planCreditReminder(facts({ offsetsDays: [] }), NOON('2026-12-12'), TZ),
    ).toEqual({ kind: 'none' });
  });

  it('one reminder lists ALL open debts of the customer, oldest due first, with totals', () => {
    const plan = planCreditReminder(
      facts({
        debts: [
          debt(),
          debt({
            saleId: 's2',
            folio: 'A-2',
            openDebtCents: 2500,
            confirmedAt: new Date('2026-11-01T18:00:00.000Z'),
            dueDate: new Date('2026-11-16T18:00:00.000Z'),
          }),
          debt({
            saleId: 's3',
            folio: null,
            openDebtCents: 400,
            confirmedAt: new Date('2026-12-01T18:00:00.000Z'),
            dueDate: null,
          }),
        ],
      }),
      NOON('2026-12-09'),
      TZ,
    );
    expect(plan).toEqual({
      kind: 'send',
      today: '2026-12-09',
      stages: [{ dueDate: '2026-12-12', offsetDays: -3 }],
      sales: [
        {
          saleId: 's2',
          folio: 'A-2',
          openDebtCents: 2500,
          dueDate: '2026-11-16',
          overdue: true,
        },
        {
          saleId: 's1',
          folio: 'A-1',
          openDebtCents: 1000,
          dueDate: '2026-12-12',
          overdue: false,
        },
        {
          saleId: 's3',
          folio: null,
          openDebtCents: 400,
          dueDate: null,
          overdue: false,
        },
      ],
      totalOpenDebtCents: 3900,
      overdueDebtCents: 2500,
    });
  });

  it('several sales due the same day share one stage; stages of several due days go together', () => {
    const plan = planCreditReminder(
      facts({
        debts: [
          debt(),
          debt({ saleId: 's2' }),
          debt({
            saleId: 's3',
            confirmedAt: new Date('2026-11-24T18:00:00.000Z'),
            dueDate: new Date('2026-12-09T18:00:00.000Z'),
          }),
        ],
      }),
      NOON('2026-12-09'),
      TZ,
    );
    expect(plan).toMatchObject({
      kind: 'send',
      stages: [
        { dueDate: '2026-12-09', offsetDays: 0 },
        { dueDate: '2026-12-12', offsetDays: -3 },
      ],
    });
    expect(plan.kind === 'send' && plan.sales).toHaveLength(3);
  });

  it('paid sales (no open debt) are neither listed nor trigger a stage', () => {
    expect(
      planCreditReminder(
        facts({ debts: [debt({ openDebtCents: 0 })] }),
        NOON('2026-12-12'),
        TZ,
      ),
    ).toEqual({ kind: 'none' });
    const plan = planCreditReminder(
      facts({
        debts: [
          debt(),
          debt({
            saleId: 'paid',
            openDebtCents: 0,
            dueDate: new Date('2026-12-09T18:00:00.000Z'),
          }),
        ],
      }),
      NOON('2026-12-09'),
      TZ,
    );
    expect(plan).toMatchObject({
      stages: [{ dueDate: '2026-12-12', offsetDays: -3 }],
      totalOpenDebtCents: 1000,
    });
    expect(
      plan.kind === 'send' && plan.sales.map((sale) => sale.saleId),
    ).toEqual(['s1']);
  });

  it('a sale without due date is listed but never triggers', () => {
    expect(
      planCreditReminder(
        facts({ debts: [debt({ dueDate: null })] }),
        NOON('2026-12-12'),
        TZ,
      ),
    ).toEqual({ kind: 'none' });
  });

  it('never reminds on or before the day of the sale (short terms skip the early stages)', () => {
    // Charged 12-10 with a 1-day term: due 12-11. -3 would be 12-08 (before the
    // sale) and is skipped; 0 goes on 12-11.
    const short = debt({
      confirmedAt: new Date('2026-12-10T18:00:00.000Z'),
      dueDate: new Date('2026-12-11T18:00:00.000Z'),
    });
    expect(
      planCreditReminder(facts({ debts: [short] }), NOON('2026-12-10'), TZ),
    ).toEqual({ kind: 'none' });
    expect(
      planCreditReminder(facts({ debts: [short] }), NOON('2026-12-11'), TZ),
    ).toMatchObject({ stages: [{ dueDate: '2026-12-11', offsetDays: 0 }] });
  });

  it('the day is the business-timezone day, not the UTC day', () => {
    // 2026-12-09 23:30 local = 2026-12-10 05:30Z: still the -3 day (12-09).
    const lateEvening = new Date('2026-12-10T05:30:00.000Z');
    expect(planCreditReminder(facts(), lateEvening, TZ)).toMatchObject({
      today: '2026-12-09',
      stages: [{ dueDate: '2026-12-12', offsetDays: -3 }],
    });
    // In UTC that instant is already 12-10.
    expect(planCreditReminder(facts(), lateEvening, 'UTC')).toMatchObject({
      today: '2026-12-10',
    });
    // 2026-12-08 23:59 local (12-09 05:59Z): not yet the -3 day.
    expect(
      planCreditReminder(facts(), new Date('2026-12-09T05:59:00.000Z'), TZ),
    ).toEqual({ kind: 'none' });
  });

  it('the reminder key names its stages in order (feed idempotency)', () => {
    expect(
      creditReminderKey([
        { dueDate: '2026-12-12', offsetDays: -3 },
        { dueDate: '2026-12-09', offsetDays: 0 },
      ]),
    ).toBe('2026-12-09:0|2026-12-12:-3');
  });
});
