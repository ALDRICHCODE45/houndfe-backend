import { ProductionReadBlockedError } from '../../../../shipping/pos-quotes/domain/read-guard';
import type { ShippingTrackingProvider } from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import {
  ShipmentTrackingScheduler,
  TRACKING_POLL_EVERY_MS,
  type TrackingPollOptions,
} from './shipment-tracking.scheduler';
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
}) {
  const batches = [...(options.due ?? [])];
  const findDue = jest.fn<Promise<DueShipment[]>, unknown[]>(() =>
    Promise.resolve(batches.shift() ?? []),
  );
  const claimDue = jest.fn((c: DueShipment) =>
    Promise.resolve(options.claim ? options.claim(c) : true),
  );
  const mocks = { findDue, claimDue };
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
  );
  return { scheduler, store: mocks, service, runner, tenants, sleep };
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
