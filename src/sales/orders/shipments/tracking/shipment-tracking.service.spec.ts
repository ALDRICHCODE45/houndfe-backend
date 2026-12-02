import { HttpException } from '@nestjs/common';
import { ProductionReadBlockedError } from '../../../../shipping/pos-quotes/domain/read-guard';
import type {
  ShippingTrackingProvider,
  TrackingResult,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import type { ShipmentStore } from '../shipment.store';
import type { ShipmentRecord } from '../shipment-view';
import {
  ShipmentTrackingService,
  TrackingRefreshTooSoonError,
} from './shipment-tracking.service';
import type {
  ShipmentTrackingStore,
  TrackingIngestInput,
  TrackingShipment,
} from './shipment-tracking.store';

const NOW = new Date('2026-12-02T18:00:00.000Z');
const ID = '11111111-1111-4111-8111-111111111111';

function trackingShipment(
  overrides: Partial<TrackingShipment> = {},
): TrackingShipment {
  return {
    id: ID,
    saleId: 'sale-1',
    provider: 'ENVIOS_PERROS',
    providerShipmentId: 'TN1',
    trackingNumber: 'TN1',
    carrier: 'Estafeta',
    status: 'PURCHASED',
    lastTrackedAt: null,
    ...overrides,
  };
}

function setup(
  options: {
    shipment?: TrackingShipment | null;
    claim?: Awaited<ReturnType<ShipmentTrackingStore['claimRefresh']>>;
    track?: () => Promise<TrackingResult>;
    readBlocked?: boolean;
    webhookMatches?: Array<{ id: string; tenantId: string }>;
  } = {},
) {
  const ingest = jest.fn<
    ReturnType<ShipmentTrackingStore['ingest']>,
    [string, TrackingIngestInput]
  >(() =>
    Promise.resolve({
      inserted: 1,
      previousStatus: 'PURCHASED',
      status: 'IN_TRANSIT',
      saleDeliveryStatus: 'SHIPPED',
    }),
  );
  const mocks = {
    findForTracking: jest.fn(() =>
      Promise.resolve(
        options.shipment === undefined ? trackingShipment() : options.shipment,
      ),
    ),
    claimRefresh: jest.fn(() =>
      Promise.resolve(options.claim ?? { claimed: true as const }),
    ),
    ingest,
    findDue: jest.fn(),
    claimDue: jest.fn(),
    findWebhookShipments: jest.fn<
      Promise<Array<{ id: string; tenantId: string }>>,
      unknown[]
    >(() => Promise.resolve(options.webhookMatches ?? [])),
  };
  const store = mocks as unknown as ShipmentTrackingStore;
  const track = jest.fn(
    options.track ??
      (() =>
        Promise.resolve({
          events: [
            {
              occurredAt: new Date('2026-12-02T10:00:00Z'),
              status: 'IN_TRANSIT' as const,
              rawStatus: 'traveling',
              description: 'En tránsito',
              location: 'GDL',
            },
          ],
          estimatedDeliveryAt: null,
        })),
  );
  const tracker: ShippingTrackingProvider = {
    provider: 'ENVIOS_PERROS',
    baseUrl: 'https://staging-app.enviosperros.com/api',
    assertReadAllowed: () => {
      if (options.readBlocked) {
        throw new ProductionReadBlockedError('ENVIOS_PERROS', 'production');
      }
    },
    track: (lookup, signal) => track(lookup, signal),
  };
  const record = {
    id: ID,
    status: 'IN_TRANSIT',
    refundStatus: 'NONE',
    createdAt: NOW,
    updatedAt: NOW,
    purchasedAt: NOW,
    reconciledAt: null,
    pickupDate: null,
  } as unknown as ShipmentRecord;
  const shipments = {
    getShipment: jest.fn(() => Promise.resolve({ record, events: [] })),
  } as unknown as ShipmentStore;
  const runner = {
    runWithTenant: jest.fn(<T>(_tenantId: string, fn: () => Promise<T>) =>
      fn(),
    ),
  };
  const service = new ShipmentTrackingService(
    store,
    [tracker],
    shipments,
    () => NOW,
    runner as never,
  );
  return { service, store: mocks, track, ingest, runner, shipments };
}

async function httpError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return {
        status: error.getStatus(),
        body: error.getResponse() as Record<string, unknown>,
      };
    }
    throw error;
  }
  throw new Error('expected an HttpException');
}

describe('ShipmentTrackingService.refresh (POST /shipments/:id/tracking/refresh)', () => {
  it('claims the 1/min slot, pulls now, ingests as POLL and returns the shipment view', async () => {
    const { service, store, track, ingest } = setup();
    const view = await service.refresh(ID);
    expect(store.claimRefresh).toHaveBeenCalledWith(ID, NOW, 60_000);
    expect(track).toHaveBeenCalledWith(
      { providerShipmentId: 'TN1', trackingNumber: 'TN1', carrier: 'Estafeta' },
      expect.any(AbortSignal),
    );
    expect(ingest).toHaveBeenCalledWith(ID, {
      events: [expect.objectContaining({ rawStatus: 'traveling' })],
      estimatedDeliveryAt: null,
      source: 'POLL',
      receivedAt: NOW,
    });
    expect(view).toMatchObject({ id: ID, status: 'IN_TRANSIT' });
  });

  it('within a minute → 429 TRACKING_REFRESH_TOO_SOON with Retry-After seconds, no provider call', async () => {
    const { service, track } = setup({
      claim: {
        claimed: false,
        retryAt: new Date(NOW.getTime() + 41_500),
      },
    });
    const error = await service.refresh(ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrackingRefreshTooSoonError);
    const tooSoon = error as TrackingRefreshTooSoonError;
    expect(tooSoon.getStatus()).toBe(429);
    expect(tooSoon.retryAfterSeconds).toBe(42);
    expect(tooSoon.getResponse()).toMatchObject({
      code: 'TRACKING_REFRESH_TOO_SOON',
      details: { retryAfterSeconds: 42 },
    });
    expect(track).not.toHaveBeenCalled();
  });

  it('unknown shipment → 404 SHIPMENT_NOT_FOUND', async () => {
    const { service } = setup({ shipment: null });
    expect(await httpError(service.refresh(ID))).toMatchObject({
      status: 404,
      body: { code: 'SHIPMENT_NOT_FOUND' },
    });
  });

  it('terminal / unbought shipment → 409 SHIPMENT_NOT_TRACKABLE {status}, nothing claimed', async () => {
    for (const status of [
      'DELIVERED',
      'PURCHASE_UNKNOWN',
      'CANCELLED',
    ] as const) {
      const { service, store } = setup({
        shipment: trackingShipment({ status }),
      });
      expect(await httpError(service.refresh(ID))).toMatchObject({
        status: 409,
        body: { code: 'SHIPMENT_NOT_TRACKABLE', details: { status } },
      });
      expect(store.claimRefresh).not.toHaveBeenCalled();
    }
  });

  it('provider not configured → 503 PROVIDER_NOT_CONNECTED', async () => {
    const { service } = setup({
      shipment: trackingShipment({ provider: 'SKYDROPX' }),
    });
    expect(await httpError(service.refresh(ID))).toMatchObject({
      status: 503,
      body: {
        code: 'PROVIDER_NOT_CONNECTED',
        details: { provider: 'SKYDROPX' },
      },
    });
  });

  it('read guard → 503 TRACKING_UNAVAILABLE {reason: PRODUCTION_BLOCKED_IN_NON_PRODUCTION}, nothing claimed', async () => {
    const { service, store, track } = setup({ readBlocked: true });
    expect(await httpError(service.refresh(ID))).toMatchObject({
      status: 503,
      body: {
        code: 'TRACKING_UNAVAILABLE',
        details: {
          provider: 'ENVIOS_PERROS',
          reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
        },
      },
    });
    expect(store.claimRefresh).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });

  it('provider failure → 502 PROVIDER_ERROR (nothing ingested)', async () => {
    const { service, ingest } = setup({
      track: () => Promise.reject(new Error('boom')),
    });
    expect(await httpError(service.refresh(ID))).toMatchObject({
      status: 502,
      body: { code: 'PROVIDER_ERROR', details: { provider: 'ENVIOS_PERROS' } },
    });
    expect(ingest).not.toHaveBeenCalled();
  });
});

describe('ShipmentTrackingService.pollShipment (scheduler, already claimed)', () => {
  it('tracks a trackable shipment and ingests as POLL', async () => {
    const { service, ingest } = setup();
    await expect(service.pollShipment(ID)).resolves.toBe('tracked');
    expect(ingest).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ source: 'POLL' }),
    );
  });

  it('skips a shipment that moved (terminal) or whose provider is gone', async () => {
    expect(
      await setup({
        shipment: trackingShipment({ status: 'DELIVERED' }),
      }).service.pollShipment(ID),
    ).toBe('skipped');
    expect(
      await setup({
        shipment: trackingShipment({ provider: 'SKYDROPX' }),
      }).service.pollShipment(ID),
    ).toBe('skipped');
  });
});

describe('ShipmentTrackingService.handleSkydropxWebhook', () => {
  const PAYLOAD = {
    data: {
      id: 'pkg-1',
      type: 'packages',
      attributes: {
        status: 'delivered',
        tracking_number: '794874381730',
        event_description: 'Entregado',
        returned: false,
        returned_status: null,
      },
      relationships: {
        shipment: { data: { id: 'sky-shp-1', type: 'shipments' } },
      },
    },
  };

  it('resolves the shipment by provider ids (never by a payload tenant) and ingests in ITS tenant as WEBHOOK', async () => {
    const { service, store, runner, ingest } = setup({
      webhookMatches: [{ id: ID, tenantId: 'tenant-a' }],
    });
    await expect(
      service.handleSkydropxWebhook({ ...PAYLOAD, tenantId: 'evil' }),
    ).resolves.toBe('ingested');
    expect(store.findWebhookShipments).toHaveBeenCalledWith(
      'SKYDROPX',
      'sky-shp-1',
      '794874381730',
    );
    expect(runner.runWithTenant).toHaveBeenCalledWith(
      'tenant-a',
      expect.any(Function),
    );
    expect(ingest).toHaveBeenCalledWith(ID, {
      events: [
        {
          occurredAt: null,
          status: 'DELIVERED',
          rawStatus: 'delivered',
          description: 'Entregado',
          location: null,
        },
      ],
      estimatedDeliveryAt: null,
      source: 'WEBHOOK',
      receivedAt: NOW,
    });
  });

  it('unknown or ambiguous shipment → ignored (no ingestion)', async () => {
    for (const matches of [
      [],
      [
        { id: ID, tenantId: 'a' },
        { id: 'other', tenantId: 'b' },
      ],
    ]) {
      const { service, ingest } = setup({ webhookMatches: matches });
      await expect(service.handleSkydropxWebhook(PAYLOAD)).resolves.toBe(
        'ignored',
      );
      expect(ingest).not.toHaveBeenCalled();
    }
  });

  it('non-package events (orders, pickups, quotations) and shapeless bodies → ignored', async () => {
    const { service, store } = setup({
      webhookMatches: [{ id: ID, tenantId: 'a' }],
    });
    for (const body of [
      { data: { type: 'orders', attributes: { status: 'sent' } } },
      { data: { type: 'pickups', attributes: { status: 'scheduled' } } },
      { data: { type: 'packages', attributes: {} } },
      [],
      null,
      'x',
    ]) {
      await expect(service.handleSkydropxWebhook(body)).resolves.toBe(
        'ignored',
      );
    }
    expect(store.findWebhookShipments).not.toHaveBeenCalled();
  });
});
