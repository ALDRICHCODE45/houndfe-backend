/**
 * payment-reminders / T1 — the hold sweep's clock also drives the payment
 * reminder sweep. `tick` stays the hold sweep only (previous behavior); a
 * failure of one sweep never stops the other.
 */
import { SaleHoldSweepScheduler } from './sale-hold-sweep.scheduler';
import type { SaleHoldSweepStore } from './sale-hold-sweep.store';
import { emptyHoldResult } from './sale-hold-sweep.store';
import {
  emptyPaymentReminderResult,
  type PaymentReminderSweepStore,
} from './payment-reminder-sweep.store';
import type { CustomerCreditSweepStore } from './credit/customer-credit-sweep.store';

describe('SaleHoldSweepScheduler (hold + payment reminder clock)', () => {
  const build = () => {
    const holdStore = {
      batchSize: 100,
      runBatch: jest
        .fn()
        .mockResolvedValue({ ...emptyHoldResult(), last: null }),
    };
    const reminders = {
      tick: jest.fn().mockResolvedValue(emptyPaymentReminderResult()),
    };
    const scheduler = new SaleHoldSweepScheduler(
      holdStore as unknown as SaleHoldSweepStore,
      reminders as unknown as PaymentReminderSweepStore,
    );
    return { scheduler, holdStore, reminders };
  };

  it('tick runs the hold sweep only (unchanged)', async () => {
    const { scheduler, holdStore, reminders } = build();
    const now = new Date('2026-12-10T10:00:00.000Z');
    await expect(scheduler.tick(now)).resolves.toEqual(emptyHoldResult());
    expect(holdStore.runBatch).toHaveBeenCalledWith(now, null);
    expect(reminders.tick).not.toHaveBeenCalled();
  });

  it('poll runs the hold sweep, then the payment reminder sweep', async () => {
    const { scheduler, holdStore, reminders } = build();
    await scheduler.poll();
    expect(holdStore.runBatch).toHaveBeenCalledTimes(1);
    expect(reminders.tick).toHaveBeenCalledTimes(1);
  });

  it('a failing hold sweep does not stop the payment reminders, and vice versa', async () => {
    const { scheduler, holdStore, reminders } = build();
    holdStore.runBatch.mockRejectedValueOnce(new Error('boom'));
    await expect(scheduler.poll()).resolves.toBeUndefined();
    expect(reminders.tick).toHaveBeenCalledTimes(1);

    reminders.tick.mockRejectedValueOnce(new Error('boom'));
    await expect(scheduler.poll()).resolves.toBeUndefined();
    // The guard was released: a third poll runs both again.
    await scheduler.poll();
    expect(holdStore.runBatch).toHaveBeenCalledTimes(3);
    expect(reminders.tick).toHaveBeenCalledTimes(3);
  });
});

describe('SaleHoldSweepScheduler (customer-credit T2 clock)', () => {
  it('poll also drives the customer credit sweeps, isolated from the others', async () => {
    const holdStore = {
      batchSize: 100,
      runBatch: jest
        .fn()
        .mockResolvedValue({ ...emptyHoldResult(), last: null }),
    };
    const reminders = {
      tick: jest.fn().mockRejectedValue(new Error('boom')),
    };
    const credit = {
      tickIfDue: jest.fn().mockResolvedValue(null),
    };
    const scheduler = new SaleHoldSweepScheduler(
      holdStore as unknown as SaleHoldSweepStore,
      reminders as unknown as PaymentReminderSweepStore,
      credit as unknown as CustomerCreditSweepStore,
    );
    await expect(scheduler.poll()).resolves.toBeUndefined();
    expect(credit.tickIfDue).toHaveBeenCalledTimes(1);

    credit.tickIfDue.mockRejectedValueOnce(new Error('boom'));
    await expect(scheduler.poll()).resolves.toBeUndefined();
    await scheduler.poll();
    expect(holdStore.runBatch).toHaveBeenCalledTimes(3);
    expect(credit.tickIfDue).toHaveBeenCalledTimes(3);
  });
});
