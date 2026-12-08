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
 */
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import {
  emptyHoldResult,
  SaleHoldSweepStore,
  type HoldDueCursor,
  type HoldSweepResult,
} from './sale-hold-sweep.store';
import { PaymentReminderSweepStore } from './payment-reminder-sweep.store';

const HOLD_SWEEP_INTERVAL_MS = 30_000;
const MAX_BATCHES_PER_TICK = 5;

@Injectable()
export class SaleHoldSweepScheduler {
  private readonly logger = new Logger(SaleHoldSweepScheduler.name);
  private running = false;

  constructor(
    private readonly store: SaleHoldSweepStore,
    private readonly paymentReminders: PaymentReminderSweepStore,
  ) {}

  @Interval(HOLD_SWEEP_INTERVAL_MS)
  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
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
    } finally {
      this.running = false;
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
