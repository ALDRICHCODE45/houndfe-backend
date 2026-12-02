/**
 * pos-orders-shipping / T5 (S6) — Envíos Perros tracking behind the POS
 * tracking port, with a FAKE client (never the real API). Shape from
 * `trackLabelV3` (enviosperros.readme.io, read 2026-12-02).
 */
import { EnviosPerrosClient } from '../../providers/infrastructure/envios-perros/envios-perros.client';
import { ProductionReadBlockedError } from '../domain/read-guard';
import { EnviosPerrosLabelProvider } from './envios-perros-label-provider';

const STAGING = 'https://staging-app.enviosperros.com/api';
const PRODUCTION = 'https://app.enviosperros.com/api';
const DEV_PURCHASE = { nodeEnv: 'development', allowProductionPurchases: null };
const DEV_READ = { nodeEnv: 'development', allowProductionReads: null };

const DOC_EXAMPLE = {
  tracking_number: '0010000000112720015435',
  courier: 'Estafeta',
  status: {
    code: 'traveling',
    label: 'Viajando',
    description: 'El paquete se encuentra en tránsito',
  },
  estimated_delivery_date: '2026-06-27T00:00:00.000000Z',
  current_location: { city: 'Guadalajara' },
  events: [
    {
      occurred_at: '2026-06-24T10:30:00.000000Z',
      status: {
        code: 'documented',
        label: 'Procesado',
        description: 'La paquetería ha recibido el envío',
      },
      location: { city: 'Ciudad de México' },
    },
    {
      occurred_at: '2026-06-25T08:00:00.000000Z',
      status: {
        code: 'traveling',
        label: 'Viajando',
        description: 'El paquete se encuentra en tránsito',
      },
      location: { city: 'Guadalajara' },
    },
  ],
};

const LOOKUP = {
  providerShipmentId: '0010000000112720015435',
  trackingNumber: '0010000000112720015435',
  carrier: 'Estafeta',
};

function setup(
  respond: () => { status: number; body: unknown },
  baseUrl = STAGING,
  readGuard = DEV_READ,
) {
  const tracking = jest.fn<
    Promise<{ status: number; body: unknown }>,
    [string, AbortSignal?]
  >(() => Promise.resolve(respond()));
  const client = {
    locations: jest.fn(),
    rates: jest.fn(),
    createLabel: jest.fn(),
    downloadLabel: jest.fn(),
    downloadPolicy: jest.fn(),
    tracking,
  };
  const provider = new EnviosPerrosLabelProvider(
    client,
    baseUrl,
    DEV_PURCHASE,
    readGuard,
  );
  return { provider, tracking };
}

describe('EnviosPerrosLabelProvider.track', () => {
  it('maps the documented answer: every event normalized, oldest first, with the estimate', async () => {
    const { provider, tracking } = setup(() => ({
      status: 200,
      body: DOC_EXAMPLE,
    }));
    const signal = new AbortController().signal;
    const result = await provider.track(LOOKUP, signal);
    expect(tracking).toHaveBeenCalledWith('0010000000112720015435', signal);
    expect(result).toEqual({
      estimatedDeliveryAt: new Date('2026-06-27T00:00:00.000Z'),
      events: [
        {
          occurredAt: new Date('2026-06-24T10:30:00.000Z'),
          status: 'IN_TRANSIT',
          rawStatus: 'documented',
          description: 'La paquetería ha recibido el envío',
          location: 'Ciudad de México',
        },
        {
          occurredAt: new Date('2026-06-25T08:00:00.000Z'),
          status: 'IN_TRANSIT',
          rawStatus: 'traveling',
          description: 'El paquete se encuentra en tránsito',
          location: 'Guadalajara',
        },
      ],
    });
  });

  it('an unknown raw code is kept with status null (never throws); events without a code are dropped', async () => {
    const { provider } = setup(() => ({
      status: 200,
      body: {
        status: { code: 'teleported' },
        events: [
          {
            occurred_at: '2026-06-24T10:30:00Z',
            status: { code: 'teleported', label: 'Teletransportado' },
            location: null,
          },
          { occurred_at: '2026-06-24T11:00:00Z', status: {} },
          'garbage',
        ],
      },
    }));
    const result = await provider.track(LOOKUP, new AbortController().signal);
    expect(result.events).toEqual([
      {
        occurredAt: new Date('2026-06-24T10:30:00.000Z'),
        status: null,
        rawStatus: 'teleported',
        description: 'Teletransportado',
        location: null,
      },
    ]);
    expect(result.estimatedDeliveryAt).toBeNull();
  });

  it('no event list but a main status → one event without timestamp', async () => {
    const { provider } = setup(() => ({
      status: 200,
      body: {
        status: { code: 'delivered', label: 'Entregado' },
        current_location: { city: 'Zapopan' },
      },
    }));
    const result = await provider.track(LOOKUP, new AbortController().signal);
    expect(result.events).toEqual([
      {
        occurredAt: null,
        status: 'DELIVERED',
        rawStatus: 'delivered',
        description: 'Entregado',
        location: 'Zapopan',
      },
    ]);
  });

  it('404 (unknown tracking number / no events yet) → no events', async () => {
    const { provider } = setup(() => ({
      status: 404,
      body: { message: 'No tracking events found.' },
    }));
    await expect(
      provider.track(LOOKUP, new AbortController().signal),
    ).resolves.toEqual({ events: [], estimatedDeliveryAt: null });
  });

  it('read guard: production base URL from dev → ProductionReadBlockedError, zero calls', async () => {
    const { provider, tracking } = setup(
      () => ({ status: 200, body: DOC_EXAMPLE }),
      PRODUCTION,
    );
    expect(() => provider.assertReadAllowed()).toThrow(
      ProductionReadBlockedError,
    );
    await expect(
      provider.track(LOOKUP, new AbortController().signal),
    ).rejects.toBeInstanceOf(ProductionReadBlockedError);
    expect(tracking).not.toHaveBeenCalled();
  });

  it('read guard: SHIPPING_ALLOW_PRODUCTION_READS=true or NODE_ENV=production allows production', async () => {
    for (const readGuard of [
      { nodeEnv: 'development', allowProductionReads: 'true' },
      { nodeEnv: 'production', allowProductionReads: null },
    ]) {
      const { provider, tracking } = setup(
        () => ({ status: 200, body: DOC_EXAMPLE }),
        PRODUCTION,
        readGuard,
      );
      await provider.track(LOOKUP, new AbortController().signal);
      expect(tracking).toHaveBeenCalledTimes(1);
    }
  });

  it('without read guard options the adapter fails closed for production', async () => {
    const client = {
      locations: jest.fn(),
      rates: jest.fn(),
      tracking: jest.fn(),
    };
    const provider = new EnviosPerrosLabelProvider(client, PRODUCTION);
    await expect(
      provider.track(LOOKUP, new AbortController().signal),
    ).rejects.toBeInstanceOf(ProductionReadBlockedError);
    expect(client.tracking).not.toHaveBeenCalled();
  });
});

describe('EnviosPerrosClient.tracking (mocked fetch)', () => {
  it('GETs /v3/labels/{tn}/tracking (encoded) with the signal; 404 comes back raw', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new EnviosPerrosClient({
      baseUrl: STAGING,
      apiToken: 'secret-token',
      requestTimeoutMs: 7000,
      fetch: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(
          new Response(
            JSON.stringify({ message: 'Tracking number not found.' }),
            {
              status: 404,
            },
          ),
        );
      },
    });
    const controller = new AbortController();
    const response = await client.tracking('AB/12', controller.signal);
    expect(response.status).toBe(404);
    expect(calls[0].url).toBe(`${STAGING}/v3/labels/AB%2F12/tracking`);
    expect(calls[0].init.method).toBe('GET');
    controller.abort();
    expect((calls[0].init.signal as AbortSignal).aborted).toBe(true);
  });

  it('a 503 is a provider error (never a crash with the body)', async () => {
    const client = new EnviosPerrosClient({
      baseUrl: STAGING,
      apiToken: 'secret-token',
      requestTimeoutMs: 7000,
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({ message: 'Tracking service unavailable.' }),
            {
              status: 503,
            },
          ),
        ),
    });
    await expect(client.tracking('TN1')).rejects.toMatchObject({
      name: 'EnviosPerrosError',
      status: 503,
    });
  });
});
