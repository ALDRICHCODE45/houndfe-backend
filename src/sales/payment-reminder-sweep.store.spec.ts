/**
 * payment-reminders / T1 review (R3-003, R4-001) — the batching of the
 * payment reminder sweep without a database: a failing candidate does not
 * stop the others and is backed off for the window; the keyset cursor pages
 * past 100 candidates; a tick stops at 5 batches; and every tick first closes
 * the rows whose deadline passed (bulk, any switch state).
 *
 * `readCandidates`, `handle` and `closeExpired` are the store's overridable
 * seams; the SQL itself runs in `payment-reminders.integration.spec.ts`.
 */
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantRunnerService } from '../shared/tenant/tenant-runner.service';
import {
  PAYMENT_REMINDER_FAILURE_BACKOFF_MS,
  PaymentReminderSweepStore,
  type PaymentReminderCandidate,
  type PaymentReminderCursor,
} from './payment-reminder-sweep.store';

const NOW = new Date('2026-12-10T12:00:00.000Z');

const candidate = (i: number): PaymentReminderCandidate => ({
  id: `sale-${String(i).padStart(4, '0')}`,
  tenantId: 'tenant-1',
  paymentDueAt: new Date(NOW.getTime() + i * 60_000),
  stage: 0,
});

/** A store over an in-memory list of due candidates (sorted like the SQL). */
class FakeStore extends PaymentReminderSweepStore {
  readonly reads: Array<{
    after: PaymentReminderCursor | null;
    excluded: string[];
  }> = [];
  readonly handled: string[] = [];
  readonly failing = new Set<string>();
  closeExpiredCalls: Date[] = [];
  expiredToClose = 0;

  constructor(private readonly due: PaymentReminderCandidate[]) {
    super(
      {} as PrismaService,
      {
        runInTransaction: <T>(work: () => Promise<T>) => work(),
      } as unknown as TenantPrismaService,
      {
        runWithTenant: <T>(_tenantId: string, work: () => Promise<T>) => work(),
      } as unknown as TenantRunnerService,
    );
  }

  protected override readCandidates(
    _now: Date,
    after: PaymentReminderCursor | null,
    excluded: string[],
  ): Promise<PaymentReminderCandidate[]> {
    this.reads.push({ after, excluded: [...excluded] });
    const rows = this.due
      .filter(
        (c) =>
          !after ||
          c.paymentDueAt.getTime() > after.dueAt.getTime() ||
          (c.paymentDueAt.getTime() === after.dueAt.getTime() &&
            c.id > after.id),
      )
      .filter((c) => !excluded.includes(c.id))
      .slice(0, this.batchSize);
    return Promise.resolve(rows);
  }

  protected override handle(
    c: PaymentReminderCandidate,
  ): Promise<'afterOrder'> {
    this.handled.push(c.id);
    if (this.failing.has(c.id)) return Promise.reject(new Error('boom'));
    return Promise.resolve('afterOrder');
  }

  override closeExpired(now: Date): Promise<number> {
    this.closeExpiredCalls.push(now);
    return Promise.resolve(this.expiredToClose);
  }
}

describe('PaymentReminderSweepStore batching (R3-003)', () => {
  it('a failing candidate does not stop the others and is backed off for the window', async () => {
    const store = new FakeStore([candidate(1), candidate(2), candidate(3)]);
    store.failing.add('sale-0002');

    const first = await store.runBatch(NOW);
    expect(first).toMatchObject({ candidates: 3, afterOrder: 2, failed: 1 });
    expect(store.handled).toEqual(['sale-0001', 'sale-0002', 'sale-0003']);

    // Inside the window the failed sale is excluded from the read.
    await store.runBatch(
      new Date(NOW.getTime() + PAYMENT_REMINDER_FAILURE_BACKOFF_MS - 1),
    );
    expect(store.reads[1].excluded).toEqual(['sale-0002']);
    expect(store.handled.slice(3)).toEqual(['sale-0001', 'sale-0003']);

    // After the window it is read (and tried) again.
    store.failing.clear();
    const later = await store.runBatch(
      new Date(NOW.getTime() + PAYMENT_REMINDER_FAILURE_BACKOFF_MS),
    );
    expect(store.reads[2].excluded).toEqual([]);
    expect(later).toMatchObject({ candidates: 3, afterOrder: 3, failed: 0 });
  });

  it('the keyset cursor pages past 100 candidates: every candidate once, in order', async () => {
    const due = Array.from({ length: 250 }, (_, i) => candidate(i));
    const store = new FakeStore(due);

    const total = await store.tick(NOW);

    expect(total).toMatchObject({ candidates: 250, afterOrder: 250 });
    expect(store.handled).toEqual(due.map((c) => c.id));
    expect(store.reads.map((r) => r.after?.id ?? null)).toEqual([
      null,
      'sale-0099',
      'sale-0199',
    ]);
  });

  it('a tick stops at 5 batches (500 candidates); the rest waits for the next tick', async () => {
    const due = Array.from({ length: 1200 }, (_, i) => candidate(i));
    const store = new FakeStore(due);

    const total = await store.tick(NOW);

    expect(store.reads).toHaveLength(5);
    expect(total).toMatchObject({ candidates: 500, afterOrder: 500 });
    expect(store.handled[499]).toBe('sale-0499');
  });
});

describe('PaymentReminderSweepStore deadline close (R4-001)', () => {
  it('every tick first closes the rows whose deadline passed, once, and counts them', async () => {
    const store = new FakeStore([candidate(1)]);
    store.expiredToClose = 7;

    const total = await store.tick(NOW);

    expect(store.closeExpiredCalls).toEqual([NOW]);
    expect(total).toMatchObject({ expired: 7, afterOrder: 1 });
  });
});
