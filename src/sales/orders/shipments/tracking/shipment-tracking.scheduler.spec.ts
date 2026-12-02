import { ProductionReadBlockedError } from '../../../../shipping/pos-quotes/domain/read-guard';
import type { ShippingTrackingProvider } from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import {
  LABEL_RESOLVE_EVERY_MS,
  LABEL_RESOLVE_MAX_AGE_MS,
  REFUND_CHECK_EVERY_MS,
  ShipmentTrackingScheduler,
  TRACKING_POLL_EVERY_MS,
  TRACKING_POLL_TICK_MS,
  type TrackingPollOptions,
} from './shipment-tracking.scheduler';
import { PURCHASING_LEASE_MS } from '../shipment-view';
import type {
  PendingLabelOutcome,
  RefundCheckOutcome,
} from '../pos-shipment.service';
import type {
  DueShipment,
  ShipmentTrackingStore,
} from './shipment-tracking.store';

const NOW = new Date('2026-12-02T18:00:00.000Z');

const tracker = (
  provider: ShippingTrackingProvider['provider'],
  blocked = false,
): ShippingTrackingProvider => ({
  provider,
  baseUrl: 'https://x.test',
  assertReadAllowed: () => {
    if (blocked) throw new ProductionReadBlockedError(provider, 'production');
  },
  track: jest.fn(),
});

function setup(options: {
  trackers: ShippingTrackingProvider[];
  due?: DueShipment[][];
  claim?: (c: DueShipment) => boolean;
  poll?: (id: string) => Promise<'tracked' | 'skipped'>;
  batchSize?: number;
  maxBatches?: number;
  pendingLabels?: DueShipment[][];
  claimLabel?: (c: DueShipment) => boolean;
  resolve?: (id: string) => Promise<PendingLabelOutcome>;
  refundChecks?: DueShipment[][];
  claimRefund?: (c: DueShipment) => boolean;
  checkRefund?: (id: string) => Promise<RefundCheckOutcome>;
}) {
  const refundBatches = [...(options.refundChecks ?? [])];
  const findRefundChecks = jest.fn<Promise<DueShipment[]>, unknown[]>(() =>
    Promise.resolve(refundBatches.shift() ?? []),
  );
  const claimRefundCheck = jest.fn((c: DueShipment) =>
    Promise.resolve(options.claimRefund ? options.claimRefund(c) : true),
  );
  const batches = [...(options.due ?? [])];
  const labelBatches = [...(options.pendingLabels ?? [])];
  const findPendingLabels = jest.fn<Promise<DueShipment[]>, unknown[]>(() =>
    Promise.resolve(labelBatches.shift() ?? []),
  );
  const claimPendingLabel = jest.fn((c: DueShipment) =>
    Promise.resolve(options.claimLabel ? options.claimLabel(c) : true),
  );
  const findDue = jest.fn<Promise<DueShipment[]>, unknown[]>(() =>
    Promise.resolve(batches.shift() ?? []),
  );
  const claimDue = jest.fn((c: DueShipment) =>
    Promise.resolve(options.claim ? options.claim(c) : true),
  );
  const mocks = {
    findDue,
    claimDue,
    findPendingLabels,
    claimPendingLabel,
    findRefundChecks,
    claimRefundCheck,
  };
  const labels = {
    resolvePendingLabel: jest.fn(
      options.resolve ?? (() => Promise.resolve('pending' as const)),
    ),
    checkProviderRefund: jest.fn(
      options.checkRefund ?? (() => Promise.resolve('paid' as const)),
    ),
  };
  const store = mocks as unknown as ShipmentTrackingStore;
  const service = {
    pollShipment: jest.fn(
      options.poll ?? (() => Promise.resolve('tracked' as const)),
    ),
  };
  const tenants: string[] = [];
  const runner = {
    runWithTenant: jest.fn(<T>(tenantId: string, fn: () => Promise<T>) => {
      tenants.push(tenantId);
      return fn();
    }),
  };
  const sleep = jest.fn(() => Promise.resolve());
  const pollOptions: TrackingPollOptions = {
    batchSize: options.batchSize ?? 2,
    maxBatches: options.maxBatches ?? 3,
    spacingMs: { SKYDROPX: 1000, ENVIOS_PERROS: 200 },
    sleep,
  };
  const scheduler = new ShipmentTrackingScheduler(
    store,
    service as never,
    options.trackers,
    runner as never,
    pollOptions,
    labels as never,
  );
  return { scheduler, store: mocks, service, runner, tenants, sleep, labels };
}

const due = (
  id: string,
  provider: DueShipment['provider'] = 'ENVIOS_PERROS',
  tenantId = `t-${id}`,
): DueShipment => ({
  id,
  tenantId,
  provider,
});

describe('ShipmentTrackingScheduler.tick', () => {
  it('disabled when no provider is connected (no DB read)', async () => {
    const { scheduler, store } = setup({ trackers: [] });
    await expect(scheduler.tick(NOW)).resolves.toMatchObject({
      disabled: true,
    });
    expect(store.findDue).not.toHaveBeenCalled();
  });

  it('disabled when every connected provider is blocked by the production read guard', async () => {
    const { scheduler, store } = setup({
      trackers: [tracker('SKYDROPX', true), tracker('ENVIOS_PERROS', true)],
    });
    await expect(scheduler.tick(NOW)).resolves.toMatchObject({
      disabled: true,
    });
    expect(store.findDue).not.toHaveBeenCalled();
  });

  it('only asks for shipments of readable providers, not pulled for 2 h', async () => {
    const { scheduler, store } = setup({
      trackers: [tracker('SKYDROPX', true), tracker('ENVIOS_PERROS')],
    });
    await scheduler.tick(NOW);
    expect(store.findDue).toHaveBeenCalledWith(
      ['ENVIOS_PERROS'],
      new Date(NOW.getTime() - TRACKING_POLL_EVERY_MS),
      2,
    );
    expect(TRACKING_POLL_EVERY_MS).toBe(2 * 60 * 60 * 1000);
  });

  it('claims each candidate, polls it in ITS tenant, spaces calls per provider, pages batches', async () => {
    const { scheduler, store, service, tenants, sleep } = setup({
      trackers: [tracker('SKYDROPX'), tracker('ENVIOS_PERROS')],
      due: [[due('a', 'SKYDROPX'), due('b')], [due('c')]],
    });
    const result = await scheduler.tick(NOW);
    expect(store.claimDue).toHaveBeenCalledTimes(3);
    expect(store.claimDue).toHaveBeenCalledWith(
      due('a', 'SKYDROPX'),
      new Date(NOW.getTime() - TRACKING_POLL_EVERY_MS),
      NOW,
    );
    expect(service.pollShipment.mock.calls.map(([id]) => id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(tenants).toEqual(['t-a', 't-b', 't-c']);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 200, 200]);
    expect(result).toMatchObject({
      claimed: 3,
      tracked: 3,
      failed: 0,
      lost: 0,
    });
    // Second batch was short → no third query.
    expect(store.findDue).toHaveBeenCalledTimes(2);
  });

  it('a candidate another replica claimed is skipped (no provider call)', async () => {
    const { scheduler, service } = setup({
      trackers: [tracker('ENVIOS_PERROS')],
      due: [[due('a'), due('b')], []],
      claim: (c) => c.id !== 'a',
    });
    const result = await scheduler.tick(NOW);
    expect(service.pollShipment.mock.calls.map(([id]) => id)).toEqual(['b']);
    expect(result).toMatchObject({ lost: 1, tracked: 1 });
  });

  it('a failing shipment never stops the batch', async () => {
    const { scheduler } = setup({
      trackers: [tracker('ENVIOS_PERROS')],
      due: [[due('a'), due('b')], []],
      poll: (id) =>
        id === 'a'
          ? Promise.reject(new Error('503'))
          : Promise.resolve('tracked'),
    });
    await expect(scheduler.tick(NOW)).resolves.toMatchObject({
      failed: 1,
      tracked: 1,
    });
  });

  it('stops at the per-tick batch cap', async () => {
    const { scheduler, store } = setup({
      trackers: [tracker('ENVIOS_PERROS')],
      batchSize: 1,
      maxBatches: 2,
      due: [[due('a')], [due('b')], [due('c')]],
    });
    await scheduler.tick(NOW);
    expect(store.findDue).toHaveBeenCalledTimes(2);
  });

  it('poll() never overlaps itself and never rejects', async () => {
    let release: () => void = () => undefined;
    const { scheduler, store } = setup({
      trackers: [tracker('ENVIOS_PERROS')],
      due: [[due('a')]],
      batchSize: 5,
      poll: () =>
        new Promise((resolve) => {
          release = () => resolve('tracked');
        }),
    });
    const first = scheduler.poll();
    await new Promise((r) => setImmediate(r));
    await scheduler.poll();
    release();
    await first;
    expect(store.findDue).toHaveBeenCalledTimes(1);
    store.findDue.mockRejectedValueOnce(new Error('db down'));
    await expect(scheduler.poll()).resolves.toBeUndefined();
  });
});

describe('ShipmentTrackingScheduler.tick — Skydropx pending labels (S5, L45)', () => {
  it('the shared tick runs every ≤ 5 min (tracking cadence per shipment stays 2 h)', () => {
    expect(TRACKING_POLL_TICK_MS).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(LABEL_RESOLVE_EVERY_MS).toBeGreaterThanOrEqual(2 * 60 * 1000);
    expect(LABEL_RESOLVE_EVERY_MS).toBeLessThan(TRACKING_POLL_TICK_MS);
  });

  it('asks only for Skydropx uncertain purchases not looked at for ~2 min, claims each and resolves it in ITS tenant', async () => {
    const outcomes: Record<string, PendingLabelOutcome> = {
      a: 'purchased',
      b: 'failed',
      c: 'pending',
    };
    const { scheduler, store, labels, tenants, sleep } = setup({
      trackers: [tracker('SKYDROPX'), tracker('ENVIOS_PERROS')],
      pendingLabels: [
        [due('a', 'SKYDROPX'), due('b', 'SKYDROPX')],
        [due('c', 'SKYDROPX')],
      ],
      resolve: (id) => Promise.resolve(outcomes[id]),
    });
    const result = await scheduler.tick(NOW);
    expect(store.findPendingLabels).toHaveBeenCalledWith(
      ['SKYDROPX'],
      new Date(NOW.getTime() - LABEL_RESOLVE_EVERY_MS),
      new Date(NOW.getTime() - PURCHASING_LEASE_MS),
      new Date(NOW.getTime() - LABEL_RESOLVE_MAX_AGE_MS),
      2,
    );
    expect(store.claimPendingLabel).toHaveBeenCalledWith(
      due('a', 'SKYDROPX'),
      new Date(NOW.getTime() - LABEL_RESOLVE_EVERY_MS),
      new Date(NOW.getTime() - PURCHASING_LEASE_MS),
      NOW,
    );
    expect(labels.resolvePendingLabel.mock.calls.map(([id]) => id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(tenants.slice(0, 3)).toEqual(['t-a', 't-b', 't-c']);
    expect(sleep.mock.calls.slice(0, 3).map(([ms]) => ms)).toEqual([
      1000, 1000, 1000,
    ]);
    expect(result.labels).toEqual({
      candidates: 3,
      claimed: 3,
      lost: 0,
      purchased: 1,
      failed: 1,
      pending: 1,
      unknown: 0,
      skipped: 0,
      errors: 0,
    });
    // The tracking step still runs in the same tick.
    expect(store.findDue).toHaveBeenCalled();
  });

  it('Skydropx blocked by the production read guard → no pending-label read at all (Envíos Perros still tracked)', async () => {
    const { scheduler, store, labels } = setup({
      trackers: [tracker('SKYDROPX', true), tracker('ENVIOS_PERROS')],
      pendingLabels: [[due('a', 'SKYDROPX')]],
    });
    const result = await scheduler.tick(NOW);
    expect(store.findPendingLabels).not.toHaveBeenCalled();
    expect(labels.resolvePendingLabel).not.toHaveBeenCalled();
    expect(result.labels.candidates).toBe(0);
    expect(store.findDue).toHaveBeenCalled();
  });

  it('Envíos Perros only → no pending-label step (no lookup endpoint)', async () => {
    const { scheduler, store } = setup({
      trackers: [tracker('ENVIOS_PERROS')],
    });
    await scheduler.tick(NOW);
    expect(store.findPendingLabels).not.toHaveBeenCalled();
  });

  it('claim race: a candidate claimed by another replica is not resolved here', async () => {
    const { scheduler, labels } = setup({
      trackers: [tracker('SKYDROPX')],
      pendingLabels: [[due('a', 'SKYDROPX'), due('b', 'SKYDROPX')], []],
      claimLabel: (c) => c.id !== 'a',
    });
    const result = await scheduler.tick(NOW);
    expect(labels.resolvePendingLabel.mock.calls.map(([id]) => id)).toEqual([
      'b',
    ]);
    expect(result.labels).toMatchObject({ lost: 1, claimed: 1 });
  });

  it('a failing resolution never stops the batch nor the tracking step', async () => {
    const { scheduler, store } = setup({
      trackers: [tracker('SKYDROPX')],
      pendingLabels: [[due('a', 'SKYDROPX'), due('b', 'SKYDROPX')], []],
      resolve: (id) =>
        id === 'a'
          ? Promise.reject(new Error('db'))
          : Promise.resolve('unknown'),
    });
    const result = await scheduler.tick(NOW);
    expect(result.labels).toMatchObject({ errors: 1, unknown: 1 });
    expect(store.findDue).toHaveBeenCalled();
  });

  it('a failing pending-label query never stops the tracking step', async () => {
    const { scheduler, store } = setup({
      trackers: [tracker('SKYDROPX')],
      due: [[due('t', 'SKYDROPX')]],
    });
    store.findPendingLabels.mockRejectedValueOnce(new Error('db down'));
    const result = await scheduler.tick(NOW);
    expect(result.labels.errors).toBe(1);
    expect(result.tracked).toBe(1);
  });
});

describe('ShipmentTrackingScheduler.tick — Skydropx refund follow-up (FE providerPaymentStatus)', () => {
  it('re-checks FAILED Skydropx «paid» shipments of the last 7 days not asked for ~10 min, claimed, in ITS tenant', async () => {
    const outcomes: Record<string, RefundCheckOutcome> = {
      a: 'refunded',
      b: 'paid',
      c: 'unknown',
    };
    const { scheduler, store, labels, tenants } = setup({
      trackers: [tracker('SKYDROPX'), tracker('ENVIOS_PERROS')],
      refundChecks: [
        [due('a', 'SKYDROPX'), due('b', 'SKYDROPX')],
        [due('c', 'SKYDROPX')],
      ],
      checkRefund: (id) => Promise.resolve(outcomes[id]),
    });
    const result = await scheduler.tick(NOW);
    expect(REFUND_CHECK_EVERY_MS).toBe(10 * 60 * 1000);
    expect(store.findRefundChecks).toHaveBeenCalledWith(
      ['SKYDROPX'],
      new Date(NOW.getTime() - REFUND_CHECK_EVERY_MS),
      new Date(NOW.getTime() - LABEL_RESOLVE_MAX_AGE_MS),
      2,
    );
    expect(store.claimRefundCheck).toHaveBeenCalledWith(
      due('a', 'SKYDROPX'),
      new Date(NOW.getTime() - REFUND_CHECK_EVERY_MS),
      NOW,
    );
    expect(labels.checkProviderRefund.mock.calls.map(([id]) => id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(tenants.slice(0, 3)).toEqual(['t-a', 't-b', 't-c']);
    expect(result.refunds).toEqual({
      candidates: 3,
      claimed: 3,
      lost: 0,
      refunded: 1,
      paid: 1,
      unknown: 1,
      skipped: 0,
      errors: 0,
    });
    expect(labels.resolvePendingLabel).not.toHaveBeenCalled();
    expect(store.findDue).toHaveBeenCalled();
  });

  it('Skydropx blocked by the production read guard → no refund read at all', async () => {
    const { scheduler, store, labels } = setup({
      trackers: [tracker('SKYDROPX', true), tracker('ENVIOS_PERROS')],
      refundChecks: [[due('a', 'SKYDROPX')]],
    });
    const result = await scheduler.tick(NOW);
    expect(store.findRefundChecks).not.toHaveBeenCalled();
    expect(labels.checkProviderRefund).not.toHaveBeenCalled();
    expect(result.refunds.candidates).toBe(0);
  });

  it('claim race and failures never stop the batch nor the tracking step', async () => {
    const { scheduler, store, labels } = setup({
      trackers: [tracker('SKYDROPX')],
      refundChecks: [
        [due('a', 'SKYDROPX'), due('b', 'SKYDROPX'), due('c', 'SKYDROPX')],
        [],
      ],
      batchSize: 3,
      claimRefund: (c) => c.id !== 'a',
      checkRefund: (id) =>
        id === 'b' ? Promise.reject(new Error('db')) : Promise.resolve('paid'),
    });
    const result = await scheduler.tick(NOW);
    expect(labels.checkProviderRefund.mock.calls.map(([id]) => id)).toEqual([
      'b',
      'c',
    ]);
    expect(result.refunds).toMatchObject({
      lost: 1,
      claimed: 2,
      errors: 1,
      paid: 1,
    });
    expect(store.findDue).toHaveBeenCalled();
  });

  it('a failing refund query never stops the tracking step', async () => {
    const { scheduler, store } = setup({
      trackers: [tracker('SKYDROPX')],
      due: [[due('t', 'SKYDROPX')]],
    });
    store.findRefundChecks.mockRejectedValueOnce(new Error('db down'));
    const result = await scheduler.tick(NOW);
    expect(result.refunds.errors).toBe(1);
    expect(result.tracked).toBe(1);
  });
});
