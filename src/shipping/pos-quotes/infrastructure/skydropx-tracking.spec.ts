/**
 * pos-orders-shipping / T5 (S6) — Skydropx tracking against the real HTTP
 * client (token cache, limiter) with a MOCKED fetch: never the real API.
 * Shapes from the official OpenAPI (sb-pro.skydropx.com/es-MX/api-docs.json,
 * read 2026-12-02): `GET /api/v1/shipments/{id}` (`carrier_name`, package
 * `tracking_status`) and `GET /api/v1/shipments/tracking?tracking_number=&
 * carrier_name=` (`data[].attributes { status, date, description,
 * event_description, location }`, 404 without events).
 */
import {
  SkydropxHttpClient,
  SkydropxRateLimiter,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import { ProductionReadBlockedError } from '../domain/read-guard';
import { SkydropxLabelProvider } from './skydropx-label-provider';

const SANDBOX = 'https://sb-pro.skydropx.com';
const PRODUCTION = 'https://api-pro.skydropx.com';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const SHIPMENT = {
  data: {
    id: 'shp-sky-1',
    type: 'shipment',
    attributes: {
      id: 'shp-sky-1',
      carrier_name: 'FEDEX',
      workflow_status: 'success',
      master_tracking_number: '7712345678',
      updated_at: '2026-12-02T10:00:00-06:00',
    },
  },
  included: [
    {
      id: 'pkg-1',
      type: 'package',
      attributes: {
        tracking_number: '7712345678',
        tracking_status: 'in_transit',
      },
    },
  ],
};

const TRACKING = {
  data: [
    {
      id: 'ev-1',
      type: 'tracking_event',
      attributes: {
        description: 'RECOLECTADO',
        location: 'CDMX',
        date: '2026-12-01T18:00:00',
        status: 'picked_up',
        event_description: 'Recolectado - CDMX',
      },
    },
    {
      id: 'ev-2',
      type: 'tracking_event',
      attributes: {
        description: 'EN RUTA DE ENTREGA',
        location: 'CORDOBA',
        date: '2026-12-02T23:13:00',
        status: 'last_mile',
        event_description: 'En ruta de entrega - Cordoba',
      },
    },
  ],
};

function setup(
  options: {
    baseUrl?: string;
    readGuard?: { nodeEnv: string; allowProductionReads: string | null };
    shipment?: () => Response;
    tracking?: () => Response;
  } = {},
) {
  const baseUrl = options.baseUrl ?? SANDBOX;
  const fetch = jest.fn((url: string, init: RequestInit) => {
    if (url.endsWith('/api/v1/oauth/token')) {
      return Promise.resolve(
        json(200, { access_token: 'tok', expires_in: 7200 }),
      );
    }
    if (url.includes('/api/v1/shipments/tracking?') && init.method === 'GET') {
      return Promise.resolve(
        (options.tracking ?? (() => json(200, TRACKING)))(),
      );
    }
    if (url.includes('/api/v1/shipments/') && init.method === 'GET') {
      return Promise.resolve(
        (options.shipment ?? (() => json(200, SHIPMENT)))(),
      );
    }
    throw new Error(`unexpected ${init.method} ${url}`);
  });
  const http = new SkydropxHttpClient({
    baseUrl,
    clientId: 'id',
    clientSecret: 'secret',
    requestTimeoutMs: 1000,
    fetch,
    limiter: new SkydropxRateLimiter(0),
  });
  const provider = new SkydropxLabelProvider(
    http,
    { pollIntervalMs: 500, deadlineMs: 5000 },
    baseUrl,
    undefined,
    {
      guard: { nodeEnv: 'development', allowProductionPurchases: null },
      pollIntervalMs: 1,
      deadlineMs: 200,
      fileTimeoutMs: 1000,
      readGuard: options.readGuard ?? {
        nodeEnv: 'development',
        allowProductionReads: null,
      },
    },
  );
  return { fetch, provider };
}

const LOOKUP = {
  providerShipmentId: 'shp-sky-1',
  trackingNumber: '7712345678',
  carrier: 'FedEx',
};

describe('SkydropxLabelProvider.track', () => {
  it('reads carrier_name from the shipment, then maps every tracking event', async () => {
    const { fetch, provider } = setup();
    const result = await provider.track(LOOKUP, new AbortController().signal);
    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls).toContain(`${SANDBOX}/api/v1/shipments/shp-sky-1`);
    expect(urls).toContain(
      `${SANDBOX}/api/v1/shipments/tracking?tracking_number=7712345678&carrier_name=FEDEX`,
    );
    expect(result).toEqual({
      estimatedDeliveryAt: null,
      events: [
        {
          occurredAt: new Date('2026-12-02T00:00:00.000Z'),
          status: 'IN_TRANSIT',
          rawStatus: 'picked_up',
          description: 'Recolectado - CDMX',
          location: 'CDMX',
        },
        {
          occurredAt: new Date('2026-12-03T05:13:00.000Z'),
          status: 'OUT_FOR_DELIVERY',
          rawStatus: 'last_mile',
          description: 'En ruta de entrega - Cordoba',
          location: 'CORDOBA',
        },
      ],
    });
  });

  it('without a provider shipment id the stored carrier name is sent (no shipment read)', async () => {
    const { fetch, provider } = setup();
    await provider.track(
      { ...LOOKUP, providerShipmentId: null },
      new AbortController().signal,
    );
    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls.some((u) => /\/shipments\/shp-sky-1$/.test(u))).toBe(false);
    expect(urls).toContain(
      `${SANDBOX}/api/v1/shipments/tracking?tracking_number=7712345678&carrier_name=FedEx`,
    );
  });

  it('404 (no events yet) → the package tracking_status of the shipment as one event', async () => {
    const { provider } = setup({
      tracking: () => json(404, { error: 'sin eventos' }),
    });
    const result = await provider.track(LOOKUP, new AbortController().signal);
    expect(result.events).toEqual([
      {
        occurredAt: new Date('2026-12-02T16:00:00.000Z'),
        status: 'IN_TRANSIT',
        rawStatus: 'in_transit',
        description:
          'Estado en Skydropx: in_transit (sin eventos de la paquetería)',
        location: null,
      },
    ]);
  });

  it('404 with package tracking_status created → «Guía creada en Skydropx»', async () => {
    const { provider } = setup({
      tracking: () => json(404, { error: 'sin eventos' }),
      shipment: () =>
        json(200, {
          ...SHIPMENT,
          included: [
            {
              id: 'pkg-1',
              type: 'package',
              attributes: {
                tracking_number: '7712345678',
                tracking_status: 'created',
              },
            },
          ],
        }),
    });
    const result = await provider.track(LOOKUP, new AbortController().signal);
    expect(result.events.map((e) => e.description)).toEqual([
      'Guía creada en Skydropx (sin eventos de la paquetería todavía)',
    ]);
  });

  it('unknown raw status → status null, kept verbatim; malformed rows dropped', async () => {
    const { provider } = setup({
      tracking: () =>
        json(200, {
          data: [
            {
              attributes: {
                status: 'warp_drive',
                date: '2026-12-02T10:00:00Z',
              },
            },
            { attributes: { date: '2026-12-02T11:00:00Z' } },
            null,
          ],
        }),
    });
    const result = await provider.track(LOOKUP, new AbortController().signal);
    expect(result.events).toEqual([
      {
        occurredAt: new Date('2026-12-02T10:00:00.000Z'),
        status: null,
        rawStatus: 'warp_drive',
        description: null,
        location: null,
      },
    ]);
  });

  it('a 5xx on tracking throws (the caller decides; never a silent success)', async () => {
    const { provider } = setup({ tracking: () => json(500, {}) });
    await expect(
      provider.track(LOOKUP, new AbortController().signal),
    ).rejects.toMatchObject({ name: 'SkydropxError', status: 500 });
  });

  it('an aborted signal stops before any call', async () => {
    const { fetch, provider } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(provider.track(LOOKUP, controller.signal)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('read guard: production from dev → ProductionReadBlockedError with ZERO calls (token included)', async () => {
    const { fetch, provider } = setup({ baseUrl: PRODUCTION });
    expect(() => provider.assertReadAllowed()).toThrow(
      ProductionReadBlockedError,
    );
    await expect(
      provider.track(LOOKUP, new AbortController().signal),
    ).rejects.toBeInstanceOf(ProductionReadBlockedError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('read guard: SHIPPING_ALLOW_PRODUCTION_READS=true lets production through', async () => {
    const { fetch, provider } = setup({
      baseUrl: PRODUCTION,
      readGuard: { nodeEnv: 'development', allowProductionReads: 'true' },
    });
    await provider.track(LOOKUP, new AbortController().signal);
    expect(fetch).toHaveBeenCalled();
  });
});
