/**
 * SaleHoldSweepScheduler — the clock of pay-in-store holds (pay-in-store-pickup
 * / T2; S2, S3, S4): the customer reminder (`holdReminderAt`, 3 business hours
 * before the deadline) and, at the
 * deadline, the automatic cancellation of an unpaid hold (or a staff notice
 * when something was paid or a receipt is pending). Same pattern as the
 * schedule sweep: `@Interval`, bounded keyset-paged batches (due rows only,
 * oldest deadline first), SKIP LOCKED inside the store, no in-memory cursor,
 * never overlaps in a process and never rejects out of the interval. Gated in
 * tests by the scheduler gate.
 *
 * payment-reminders / T1 (S4): the same clock also drives the payment
 * reminder sweep of unpaid bot orders (`PaymentReminderSweepStore.tick`),
 * after the hold sweep and in its own try, so a failure of one never stops
 * the other. It reuses this interval instead of adding a timer: both are
 * 30 s sale-level bot reminder sweeps, the candidate sets are disjoint
 * (pay-in-store vs not) and every lifecycle guard that already knows this
 * scheduler covers both. `tick` stays the hold sweep only.
 *
 * customer-credit / T2 (S7, S8): the customer credit sweeps (daily overdue
 * alert, customer debt reminders) ride the same clock, in their own try, and
 * throttle themselves (`CustomerCreditSweepStore.tickIfDue`: a day-level unit
 * needs no 30 s cadence).
 *
 * bot-sale-cancel / T2 (L5, L6): the CANCELLATION approval reminders
 * (`CancelApprovalReminderSweepStore.tick`) ride the same clock too, in their
 * own try (hour-level due instants; a due-row index read per tick).
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import {
  emptyHoldResult,
  SaleHoldSweepStore,
  type HoldDueCursor,
  type HoldSweepResult,
} from './sale-hold-sweep.store';
import { PaymentReminderSweepStore } from './payment-reminder-sweep.store';
import { CustomerCreditSweepStore } from './credit/customer-credit-sweep.store';
import { CancelApprovalReminderSweepStore } from './cancel-approval-reminder-sweep.store';

const HOLD_SWEEP_INTERVAL_MS = 30_000;
const MAX_BATCHES_PER_TICK = 5;

@Injectable()
export class SaleHoldSweepScheduler {
  private readonly logger = new Logger(SaleHoldSweepScheduler.name);
  private running = false;

  constructor(
    private readonly store: SaleHoldSweepStore,
    private readonly paymentReminders: PaymentReminderSweepStore,
    // customer-credit / T2 — always provided by SalesModule; optional for
    // direct unit constructors.
    @Optional() private readonly creditSweeps?: CustomerCreditSweepStore,
    // bot-sale-cancel / T2 — always provided by SalesModule; optional for
    // direct unit constructors.
    @Optional()
    private readonly cancelApprovalReminders?: CancelApprovalReminderSweepStore,
  ) {}

  @Interval(HOLD_SWEEP_INTERVAL_MS)
  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    // T2 verifier follow-up — the reset wraps every block, so nothing (not
    // even a failing logger) can leave the sweep stuck "running".
    try {
      await this.pollOnce();
    } finally {
      this.running = false;
    }
  }

  /** The four sweeps of one poll; each failure is logged on its own. */
  private async pollOnce(): Promise<void> {
    try {
      const total = await this.tick();
      // Counts only, and only when something happened.
      if (
        total.reminders +
          total.expired +
          total.reviews +
          total.settled +
          total.failed >
        0
      ) {
        this.logger.log(
          `hold sweep: ${total.reminders} reminders, ${total.expired} expired, ${total.reviews} reviews, ${total.settled} settled, ${total.stale} stale, ${total.skipped} skipped, ${total.failed} failed`,
        );
      }
    } catch (error) {
      this.logger.error('hold sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await this.tickPaymentReminders();
    } catch (error) {
      this.logger.error('payment reminder sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await this.tickCreditSweeps();
    } catch (error) {
      this.logger.error('customer credit sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await this.tickCancelApprovalReminders();
    } catch (error) {
      this.logger.error('cancel approval reminder sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** bot-sale-cancel / T2: one bounded run of the approval reminders. */
  private async tickCancelApprovalReminders(): Promise<void> {
    if (!this.cancelApprovalReminders) return;
    const total = await this.cancelApprovalReminders.tick();
    // Counts only, and only when something happened.
    if (total.reminded + total.closed + total.failed > 0) {
      this.logger.log(
        `cancel approval reminders: ${total.reminded} reminded (${total.botNotified} to the bot), ${total.closed} closed, ${total.failed} failed`,
      );
    }
  }

  /** customer-credit / T2: the throttled credit sweeps. */
  private async tickCreditSweeps(): Promise<void> {
    if (!this.creditSweeps) return;
    const total = await this.creditSweeps.tickIfDue();
    if (!total) return;
    const { alerts, reminders } = total;
    // Counts only, and only when something happened.
    if (
      alerts.alerted +
        alerts.failed +
        reminders.sent +
        reminders.noPhone +
        reminders.failed >
      0
    ) {
      this.logger.log(
        `customer credit sweep: ${alerts.alerted} overdue alerts (${alerts.failed} failed), ${reminders.sent} reminders, ${reminders.noPhone} without phone (${reminders.failed} failed)`,
      );
    }
  }

  /** payment-reminders / T1: one bounded run of the payment reminder sweep. */
  private async tickPaymentReminders(): Promise<void> {
    const total = await this.paymentReminders.tick();
    // Counts only, and only when something happened.
    if (
      total.afterOrder +
        total.beforeDue +
        total.closed +
        total.expired +
        total.failed >
      0
    ) {
      this.logger.log(
        `payment reminder sweep: ${total.afterOrder} after-order, ${total.beforeDue} before-due, ${total.closed} closed, ${total.expired} expired, ${total.stale} stale, ${total.skipped} skipped, ${total.failed} failed`,
      );
    }
  }

  /** One bounded run: the seam of the specs. */
  async tick(now: Date = new Date()): Promise<HoldSweepResult> {
    const total = emptyHoldResult();
    let after: HoldDueCursor | null = null;
    let capped = false;
    for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
      const { last, ...result } = await this.store.runBatch(now, after);
      for (const key of Object.keys(total) as Array<keyof HoldSweepResult>) {
        total[key] += result[key];
      }
      if (result.candidates < this.store.batchSize || last === null) break;
      after = last;
      capped = batch === MAX_BATCHES_PER_TICK - 1;
    }
    if (capped) {
      this.logger.warn(
        `hold sweep: per-tick cap of ${MAX_BATCHES_PER_TICK} batches reached with more due rows; the rest continues next tick`,
      );
    }
    return total;
  }
}
