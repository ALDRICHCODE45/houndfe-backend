/**
 * payment-reminders / T1 (S1, S3, S4) — what the payment reminder sweep does
 * with ONE unpaid bot sale, decided from the row as it is under the sweep's
 * lock. Pure: the store reads the facts and applies the plan.
 *
 * Candidates (S4): ONLINE, CONFIRMED, CREDIT, nothing paid, no PENDING
 * receipt, not pay-in-store (no `paymentIntent`, no `holdExpiresAt`), a
 * customer, a `paymentDueAt` (D3: only sales confirmed after the release
 * have one) and the tenant's `paymentRemindersEnabled` switch on.
 *
 *   - `send AFTER_ORDER` stage 0 and `confirmedAt + 3 h` reached -> stage 1.
 *   - `send BEFORE_DUE`  stage < 2, the sale's own deadline is longer than
 *                        24 h and `max(paymentDueAt - 24 h, confirmedAt + 3 h)`
 *                        reached -> stage 2. No reminder is ever sent before
 *                        +3 h: with a deadline of more than 24 h and at most
 *                        27 h, the single reminder is BEFORE_DUE at +3 h
 *                        (R3-001).
 *                        When both are due (AFTER_ORDER's time passed
 *                        unsent, e.g. the switch was off), ONLY BEFORE_DUE
 *                        is sent: never more than two, never a burst.
 *   - `close`            the deadline itself passed with no reminder left to
 *                        send: stage 2, so the row leaves the due index and a
 *                        «your deadline is near» message never arrives late.
 *   - `wait`             nothing to do now. Also every non-candidate (paid,
 *                        partially paid, cancelled, receipt pending,
 *                        pay-in-store, no customer, no deadline) and the
 *                        switch OFF: no feed item AND no stage write, so a
 *                        receipt that is later rejected, or a switch turned
 *                        on later, still gets what is due from then on.
 *
 * «Deadline longer than 24 h» is read from the sale itself
 * (`paymentDueAt - confirmedAt`), i.e. the `paymentDeadlineHours` that was in
 * force when the sale was confirmed: a later settings edit never changes the
 * reminders of sales already confirmed.
 */

/** `Sale.paymentReminderStage`: 0 none, 1 AFTER_ORDER sent, 2 done. */
export const PAYMENT_REMINDER_STAGE = {
  NONE: 0,
  AFTER_ORDER: 1,
  /** BEFORE_DUE sent, or closed at the deadline: no more reminders. */
  DONE: 2,
} as const;

export type PaymentReminderKind = 'AFTER_ORDER' | 'BEFORE_DUE';

const HOUR_MS = 3_600_000;
/** AFTER_ORDER is due 3 h after the confirmation. */
export const AFTER_ORDER_DELAY_MS = 3 * HOUR_MS;
/** BEFORE_DUE is due 24 h before `paymentDueAt` (deadlines over 24 h only). */
export const BEFORE_DUE_LEAD_MS = 24 * HOUR_MS;

/** S1: the payment deadline stored on a bot sale at confirm time. */
export function paymentDueAtFor(
  confirmedAt: Date,
  paymentDeadlineHours: number,
): Date {
  return new Date(confirmedAt.getTime() + paymentDeadlineHours * HOUR_MS);
}

export interface PaymentReminderFacts {
  /** The tenant's `paymentRemindersEnabled`. */
  enabled: boolean;
  channel: string;
  status: string;
  paymentStatus: string | null;
  paidCents: number;
  /** A `receipt_evidences` row of the sale is PENDING. */
  pendingReceipt: boolean;
  paymentIntent: string | null;
  holdExpiresAt: Date | null;
  customerId: string | null;
  confirmedAt: Date | null;
  paymentDueAt: Date | null;
  stage: number;
}

export type PaymentReminderPlan =
  | { kind: 'send'; reminder: PaymentReminderKind; nextStage: number }
  | { kind: 'close' }
  | { kind: 'wait' };

const WAIT: PaymentReminderPlan = { kind: 'wait' };

/** Every S4 candidate rule except the switch and the timing. */
export function isPaymentReminderCandidate(
  facts: PaymentReminderFacts,
): boolean {
  return (
    facts.channel === 'ONLINE' &&
    facts.status === 'CONFIRMED' &&
    facts.paymentStatus === 'CREDIT' &&
    facts.paidCents === 0 &&
    !facts.pendingReceipt &&
    facts.paymentIntent === null &&
    facts.holdExpiresAt === null &&
    facts.customerId !== null &&
    facts.confirmedAt !== null &&
    facts.paymentDueAt !== null
  );
}

export function planPaymentReminder(
  facts: PaymentReminderFacts,
  now: Date,
): PaymentReminderPlan {
  if (facts.stage >= PAYMENT_REMINDER_STAGE.DONE) return WAIT;
  // Switch OFF: nothing at all, the stage stays where it is.
  if (!facts.enabled) return WAIT;
  if (!isPaymentReminderCandidate(facts)) return WAIT;
  const confirmedAt = (facts.confirmedAt as Date).getTime();
  const dueAt = (facts.paymentDueAt as Date).getTime();
  const t = now.getTime();

  if (t >= dueAt) return { kind: 'close' };

  const afterOrderAt = confirmedAt + AFTER_ORDER_DELAY_MS;
  const beforeDueApplies = dueAt - confirmedAt > BEFORE_DUE_LEAD_MS;
  // R3-001: never earlier than AFTER_ORDER's time. A deadline over 24 h but
  // at most 27 h puts `dueAt - 24 h` at or before `confirmedAt + 3 h`: then
  // the ONE reminder is BEFORE_DUE, sent at +3 h, and AFTER_ORDER never goes.
  const beforeDueAt = Math.max(dueAt - BEFORE_DUE_LEAD_MS, afterOrderAt);
  if (beforeDueApplies && t >= beforeDueAt) {
    return {
      kind: 'send',
      reminder: 'BEFORE_DUE',
      nextStage: PAYMENT_REMINDER_STAGE.DONE,
    };
  }
  if (facts.stage === PAYMENT_REMINDER_STAGE.NONE && t >= afterOrderAt) {
    return {
      kind: 'send',
      reminder: 'AFTER_ORDER',
      nextStage: PAYMENT_REMINDER_STAGE.AFTER_ORDER,
    };
  }
  return WAIT;
}
