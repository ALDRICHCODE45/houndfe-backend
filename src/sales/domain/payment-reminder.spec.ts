/**
 * payment-reminders / T1 (S1, S3, S4) — the pure rules of the payment
 * reminder sweep: which reminder (if any) one unpaid bot sale gets now.
 */
import {
  AFTER_ORDER_DELAY_MS,
  BEFORE_DUE_LEAD_MS,
  PAYMENT_REMINDER_STAGE,
  paymentDueAtFor,
  planPaymentReminder,
  type PaymentReminderFacts,
} from './payment-reminder';

const HOUR = 3_600_000;
const confirmedAt = new Date('2026-12-10T15:00:00.000Z');
const at = (hours: number) => new Date(confirmedAt.getTime() + hours * HOUR);

/** A 48 h deadline sale, every candidate rule satisfied, stage 0. */
const facts = (
  overrides: Partial<PaymentReminderFacts> = {},
): PaymentReminderFacts => ({
  enabled: true,
  channel: 'ONLINE',
  status: 'CONFIRMED',
  paymentStatus: 'CREDIT',
  paidCents: 0,
  pendingReceipt: false,
  paymentIntent: null,
  holdExpiresAt: null,
  customerId: 'customer-1',
  confirmedAt,
  paymentDueAt: at(48),
  stage: PAYMENT_REMINDER_STAGE.NONE,
  ...overrides,
});

describe('payment reminder timing constants', () => {
  it('AFTER_ORDER is 3 h after the order; BEFORE_DUE is 24 h before the deadline', () => {
    expect(AFTER_ORDER_DELAY_MS).toBe(3 * HOUR);
    expect(BEFORE_DUE_LEAD_MS).toBe(24 * HOUR);
  });
});

describe('paymentDueAtFor (S1)', () => {
  it('is confirmedAt + paymentDeadlineHours', () => {
    expect(paymentDueAtFor(confirmedAt, 48)).toEqual(at(48));
    expect(paymentDueAtFor(confirmedAt, 1)).toEqual(at(1));
  });
});

describe('planPaymentReminder (S4)', () => {
  it('waits before AFTER_ORDER is due', () => {
    expect(planPaymentReminder(facts(), at(2.99))).toEqual({ kind: 'wait' });
  });

  it('AFTER_ORDER due: sends AFTER_ORDER, stage 0 -> 1', () => {
    expect(planPaymentReminder(facts(), at(3))).toEqual({
      kind: 'send',
      reminder: 'AFTER_ORDER',
      nextStage: PAYMENT_REMINDER_STAGE.AFTER_ORDER,
    });
  });

  it('after AFTER_ORDER was sent, waits until BEFORE_DUE', () => {
    const sent = facts({ stage: PAYMENT_REMINDER_STAGE.AFTER_ORDER });
    expect(planPaymentReminder(sent, at(23.99))).toEqual({ kind: 'wait' });
  });

  it('BEFORE_DUE due: sends BEFORE_DUE, stage 1 -> 2', () => {
    const sent = facts({ stage: PAYMENT_REMINDER_STAGE.AFTER_ORDER });
    expect(planPaymentReminder(sent, at(24))).toEqual({
      kind: 'send',
      reminder: 'BEFORE_DUE',
      nextStage: PAYMENT_REMINDER_STAGE.DONE,
    });
  });

  it('both due (AFTER_ORDER never sent): only BEFORE_DUE, stage 0 -> 2', () => {
    expect(planPaymentReminder(facts(), at(30))).toEqual({
      kind: 'send',
      reminder: 'BEFORE_DUE',
      nextStage: PAYMENT_REMINDER_STAGE.DONE,
    });
  });

  it('deadline <= 24 h: no BEFORE_DUE, only AFTER_ORDER', () => {
    const short = facts({ paymentDueAt: at(24) });
    expect(planPaymentReminder(short, at(3))).toEqual({
      kind: 'send',
      reminder: 'AFTER_ORDER',
      nextStage: PAYMENT_REMINDER_STAGE.AFTER_ORDER,
    });
    const afterFirst = { ...short, stage: PAYMENT_REMINDER_STAGE.AFTER_ORDER };
    expect(planPaymentReminder(afterFirst, at(10))).toEqual({ kind: 'wait' });
    // A 12 h deadline: BEFORE_DUE would fall before the order; never sent.
    const twelve = facts({
      paymentDueAt: at(12),
      stage: PAYMENT_REMINDER_STAGE.AFTER_ORDER,
    });
    expect(planPaymentReminder(twelve, at(11))).toEqual({ kind: 'wait' });
  });

  describe('R3-001: deadline over 24 h but at most 27 h (BEFORE_DUE would precede AFTER_ORDER)', () => {
    it.each([25, 26, 27])(
      'a %p h deadline: nothing before +3 h, then ONE BEFORE_DUE at +3 h that closes (stage 2)',
      (hours) => {
        const short = facts({ paymentDueAt: at(hours) });
        expect(planPaymentReminder(short, at(1))).toEqual({ kind: 'wait' });
        expect(planPaymentReminder(short, at(2.99))).toEqual({
          kind: 'wait',
        });
        expect(planPaymentReminder(short, at(3))).toEqual({
          kind: 'send',
          reminder: 'BEFORE_DUE',
          nextStage: PAYMENT_REMINDER_STAGE.DONE,
        });
      },
    );

    it('a 28 h deadline keeps both: AFTER_ORDER at +3 h, BEFORE_DUE at +4 h', () => {
      const d28 = facts({ paymentDueAt: at(28) });
      expect(planPaymentReminder(d28, at(3))).toMatchObject({
        reminder: 'AFTER_ORDER',
      });
      const sent = { ...d28, stage: PAYMENT_REMINDER_STAGE.AFTER_ORDER };
      expect(planPaymentReminder(sent, at(3.99))).toEqual({ kind: 'wait' });
      expect(planPaymentReminder(sent, at(4))).toMatchObject({
        reminder: 'BEFORE_DUE',
      });
    });

    it('a 48 h deadline is unchanged: nothing at +1 h, AFTER_ORDER at +3 h, BEFORE_DUE at +24 h', () => {
      expect(planPaymentReminder(facts(), at(1))).toEqual({ kind: 'wait' });
      expect(planPaymentReminder(facts(), at(3))).toMatchObject({
        reminder: 'AFTER_ORDER',
      });
      const sent = facts({ stage: PAYMENT_REMINDER_STAGE.AFTER_ORDER });
      expect(planPaymentReminder(sent, at(24))).toMatchObject({
        reminder: 'BEFORE_DUE',
      });
    });

    it('no reminder of any kind is ever planned before +3 h', () => {
      for (const hours of [1, 2, 4, 24, 25, 26, 27, 28, 48, 720]) {
        for (const t of [0, 1, 2, 2.99]) {
          // A 1-2 h deadline may already be closed; it never sends.
          expect(
            planPaymentReminder(facts({ paymentDueAt: at(hours) }), at(t)).kind,
          ).not.toBe('send');
        }
      }
    });
  });

  it('deadline passed: no reminder, the row is closed (stage 2)', () => {
    expect(planPaymentReminder(facts(), at(48))).toEqual({ kind: 'close' });
    const sent = facts({ stage: PAYMENT_REMINDER_STAGE.AFTER_ORDER });
    expect(planPaymentReminder(sent, at(60))).toEqual({ kind: 'close' });
  });

  it('stage 2: nothing more', () => {
    const done = facts({ stage: PAYMENT_REMINDER_STAGE.DONE });
    expect(planPaymentReminder(done, at(30))).toEqual({ kind: 'wait' });
    expect(planPaymentReminder(done, at(60))).toEqual({ kind: 'wait' });
  });

  describe('nothing for a sale that is not a candidate (no write either)', () => {
    it.each<[string, Partial<PaymentReminderFacts>]>([
      ['paid', { paymentStatus: 'PAID', paidCents: 100 }],
      ['partially paid', { paymentStatus: 'PARTIAL', paidCents: 50 }],
      ['paid cents without a status change', { paidCents: 1 }],
      ['cancelled', { status: 'CANCELED' }],
      ['receipt pending', { pendingReceipt: true }],
      ['pay-in-store (intent)', { paymentIntent: 'IN_STORE' }],
      ['pay-in-store (hold deadline)', { holdExpiresAt: at(20) }],
      ['no customer', { customerId: null }],
      ['not ONLINE', { channel: 'POS' }],
      ['no paymentDueAt (sold before the release, D3)', { paymentDueAt: null }],
      ['no confirmedAt', { confirmedAt: null }],
    ])('%s', (_name, overrides) => {
      for (const hours of [3, 30, 60]) {
        expect(planPaymentReminder(facts(overrides), at(hours))).toEqual({
          kind: 'wait',
        });
      }
    });
  });

  describe('switch off (S2): nothing, and the stage does not advance', () => {
    it('due reminders and a passed deadline all wait while off', () => {
      const off = facts({ enabled: false });
      for (const hours of [3, 30, 60]) {
        expect(planPaymentReminder(off, at(hours))).toEqual({ kind: 'wait' });
      }
    });

    it('turned on later: what is due from then is sent (BEFORE_DUE only once its time passed)', () => {
      // Off at +3 h: nothing; on at +5 h: AFTER_ORDER is still due.
      expect(planPaymentReminder(facts({ enabled: false }), at(3))).toEqual({
        kind: 'wait',
      });
      expect(planPaymentReminder(facts(), at(5))).toMatchObject({
        reminder: 'AFTER_ORDER',
      });
      // On only at +30 h: one BEFORE_DUE, never a burst of two.
      expect(planPaymentReminder(facts(), at(30))).toEqual({
        kind: 'send',
        reminder: 'BEFORE_DUE',
        nextStage: PAYMENT_REMINDER_STAGE.DONE,
      });
    });
  });
});
