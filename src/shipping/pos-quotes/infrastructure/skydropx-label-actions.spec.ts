/**
 * pos-orders-shipping / T6 (S7, S10) — Skydropx label cancel
 * (`POST /api/v1/shipments/{id}/cancellations`) and pickup
 * (`GET /api/v1/pickups/coverage` + `POST /api/v1/pickups/`) against the real
 * HTTP client (token cache, limiter) with a MOCKED fetch: never the real API.
 * Shapes from the official OpenAPI (sb-pro.skydropx.com/es-MX/api-docs.json,
 * read 2026-12-02).
 */
import {
  SkydropxHttpClient,
  SkydropxRateLimiter,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import { ProductionPurchaseBlockedError } from '../domain/purchase-guard';
import {
  ProviderActionRejectedError,
  ProviderActionUnknownError,
  ProviderCancelRefusedError,
  ProviderPickupRefusedError,
  type CancelLabelRequest,
  type PickupLabelRequest,
} from '../domain/shipping-label-provider.port';
import { SkydropxLabelProvider } from './skydropx-label-provider';

const SANDBOX = 'https://sb-pro.skydropx.com';
const PRODUCTION = 'https://api-pro.skydropx.com';
const DEV_GUARD = { nodeEnv: 'development', allowProductionPurchases: null };

const CANCEL: CancelLabelRequest = {
  providerShipmentId: 'shp-sky-1',
  trackingNumber: '7712345678',
  reason: 'El cliente canceló',
};

const PICKUP: PickupLabelRequest = {
  providerShipmentId: 'shp-sky-1',
  trackingNumber: '7712345678',
  date: '2026-12-03',
  windowFrom: null,
  windowTo: null,
  packages: 1,
  totalWeightGrams: 2500,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type Route = () => Response | Promise<Response>;

function setup(
  options: {
    baseUrl?: string;
    cancel?: Route;
    coverage?: Route;
    pickup?: Route;
  } = {},
) {
  const baseUrl = options.baseUrl ?? SANDBOX;
  const fetch = jest.fn((url: string, init: RequestInit) => {
    if (url.endsWith('/api/v1/oauth/token')) {
      return Promise.resolve(
        json(200, { access_token: 'tok', expires_in: 7200 }),
      );
    }
    if (url.includes('/cancellations') && init.method === 'POST') {
      return Promise.resolve(
        (
          options.cancel ??
          (() =>
            json(201, {
              id: 'c-1',
              reason: 'El cliente canceló',
              status: 'approved',
              success: true,
            }))
        )(),
      );
    }
    if (url.includes('/api/v1/pickups/coverage') && init.method === 'GET') {
      return Promise.resolve(
        (
          options.coverage ??
          (() =>
            json(200, {
              success: true,
              carrier: 'FEDEX',
              pickupDates: [
                {
                  date: '2026-12-03',
                  startHour: '09:00:00',
                  endHour: '14:00:00',
                },
                {
                  date: '2026-12-04',
                  startHour: '09:00:00',
                  endHour: '14:00:00',
                },
              ],
            }))
        )(),
      );
    }
    if (url.endsWith('/api/v1/pickups/') && init.method === 'POST') {
      return Promise.resolve(
        (
          options.pickup ??
          (() =>
            json(201, {
              data: {
                id: 'pk-1',
                type: 'pickup',
                attributes: {
                  id: 'pk-1',
                  status: 'scheduled',
                  request_number: '123456789',
                  scheduled_from: '2026-12-03T09:00:00.000-06:00',
                  scheduled_to: '2026-12-03T14:00:00.000-06:00',
                  error_reason: null,
                },
              },
            }))
        )(),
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
      guard: DEV_GUARD,
      pollIntervalMs: 1,
      deadlineMs: 200,
      fileTimeoutMs: 1000,
    },
  );
  const calls = (part: string) =>
    fetch.mock.calls.filter(([url]) => url.includes(part)) as Array<
      [string, RequestInit]
    >;
  return { fetch, provider, calls };
}

describe('SkydropxLabelProvider.cancel', () => {
  it('refuses a production base URL from dev with ZERO HTTP calls (token included)', async () => {
    const { fetch, provider } = setup({ baseUrl: PRODUCTION });
    await expect(provider.cancel(CANCEL)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('POST /api/v1/shipments/{id}/cancellations {reason, shipment_id} → approved = cancelled, credits refunded', async () => {
    const { provider, calls } = setup();
    await expect(provider.cancel(CANCEL)).resolves.toEqual({
      kind: 'cancelled',
      refund: { status: 'REFUNDED', refundedCents: null },
    });
    const [[url, init]] = calls('/cancellations');
    expect(url).toBe(`${SANDBOX}/api/v1/shipments/shp-sky-1/cancellations`);
    expect(JSON.parse(init.body as string)).toEqual({
      reason: 'El cliente canceló',
      shipment_id: 'shp-sky-1',
    });
  });

  it('pending / in review → pending (stays CANCEL_REQUESTED)', async () => {
    const { provider } = setup({
      cancel: () => json(201, { id: 'c', status: 'pending', success: true }),
    });
    await expect(provider.cancel(CANCEL)).resolves.toEqual({ kind: 'pending' });
  });

  it.each([
    [
      'La cuenta no tiene habilitadas las cancelaciones',
      'CANCELLATIONS_DISABLED',
    ],
    ['El envío ya está en tránsito', 'IN_TRANSIT'],
    ['El envío no se puede cancelar', 'PROVIDER_REFUSED'],
  ])('422 «%s» → %s', async (error, reason) => {
    const { provider } = setup({ cancel: () => json(422, { error }) });
    const failure = (await provider
      .cancel(CANCEL)
      .catch((e: unknown) => e)) as ProviderCancelRefusedError;
    expect(failure).toBeInstanceOf(ProviderCancelRefusedError);
    expect(failure.reason).toBe(reason);
    expect(failure.providerMessage).toBe(error);
  });

  it('422 «ya cancelado» on a repeated cancel → cancelled (refund pending)', async () => {
    const { provider } = setup({
      cancel: () => json(422, { error: 'El envío ya fue cancelado' }),
    });
    await expect(provider.cancel(CANCEL)).resolves.toEqual({
      kind: 'cancelled',
      refund: { status: 'PENDING', refundedCents: null },
    });
  });

  it('rejected / success false → refused; 404 → refused', async () => {
    await expect(
      setup({
        cancel: () => json(201, { status: 'rejected', success: false }),
      }).provider.cancel(CANCEL),
    ).rejects.toMatchObject({ reason: 'PROVIDER_REFUSED' });
    await expect(
      setup({
        cancel: () => json(404, { message: 'Envío no encontrado' }),
      }).provider.cancel(CANCEL),
    ).rejects.toMatchObject({
      reason: 'PROVIDER_REFUSED',
      providerMessage: 'Envío no encontrado',
    });
  });

  it.each([
    ['500', () => json(500, {})],
    ['408', () => json(408, {})],
    ['unreadable 201', () => json(201, { nothing: true })],
  ])('%s → UNKNOWN', async (_label, cancel) => {
    const { provider } = setup({ cancel });
    await expect(provider.cancel(CANCEL)).rejects.toBeInstanceOf(
      ProviderActionUnknownError,
    );
  });

  it('403 → PROVIDER_AUTH_FAILED (definite)', async () => {
    const { provider } = setup({ cancel: () => json(403, {}) });
    await expect(provider.cancel(CANCEL)).rejects.toMatchObject({
      name: 'ProviderActionRejectedError',
      code: 'PROVIDER_AUTH_FAILED',
    });
  });
});

describe('SkydropxLabelProvider.requestPickup', () => {
  it('refuses a production base URL from dev with ZERO HTTP calls', async () => {
    const { fetch, provider } = setup({ baseUrl: PRODUCTION });
    await expect(provider.requestPickup(PICKUP)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks the coverage, then POST /api/v1/pickups/ with the coverage window of that date', async () => {
    const { provider, calls } = setup();
    await expect(provider.requestPickup(PICKUP)).resolves.toEqual({
      ref: '123456789',
      date: '2026-12-03',
      windowFrom: '09:00',
      windowTo: '14:00',
    });
    const [[coverageUrl]] = calls('/pickups/coverage');
    expect(coverageUrl).toBe(
      `${SANDBOX}/api/v1/pickups/coverage?shipment_id=shp-sky-1`,
    );
    const [[, init]] = calls('/api/v1/pickups/').filter(
      ([, i]) => i.method === 'POST',
    );
    expect(JSON.parse(init.body as string)).toEqual({
      pickup: {
        reference_shipment_id: 'shp-sky-1',
        packages: 1,
        total_weight: '2.5',
        scheduled_from: '2026-12-03 09:00:00',
        scheduled_to: '2026-12-03 14:00:00',
      },
    });
  });

  it('a date the coverage does not offer → PICKUP_DATE_OUT_OF_RANGE with the offered range, nothing scheduled', async () => {
    const { provider, calls } = setup();
    const error = (await provider
      .requestPickup({ ...PICKUP, date: '2026-12-07' })
      .catch((e: unknown) => e)) as ProviderPickupRefusedError;
    expect(error).toBeInstanceOf(ProviderPickupRefusedError);
    expect(error.code).toBe('PICKUP_DATE_OUT_OF_RANGE');
    expect(error.rules).toEqual({
      earliestDate: '2026-12-03',
      latestDate: '2026-12-04',
      windows: [{ from: '09:00', to: '14:00' }],
    });
    expect(
      calls('/api/v1/pickups/').filter(([, i]) => i.method === 'POST'),
    ).toHaveLength(0);
  });

  it('a window outside the offered one → PICKUP_DATE_OUT_OF_RANGE', async () => {
    const { provider } = setup();
    await expect(
      provider.requestPickup({
        ...PICKUP,
        windowFrom: '15:00',
        windowTo: '17:00',
      }),
    ).rejects.toMatchObject({ code: 'PICKUP_DATE_OUT_OF_RANGE' });
  });

  it('no coverage dates → PICKUP_NOT_AVAILABLE; no shipment id → PICKUP_NOT_AVAILABLE', async () => {
    await expect(
      setup({
        coverage: () => json(200, { success: true, pickupDates: [] }),
      }).provider.requestPickup(PICKUP),
    ).rejects.toMatchObject({ code: 'PICKUP_NOT_AVAILABLE' });
    await expect(
      setup().provider.requestPickup({ ...PICKUP, providerShipmentId: null }),
    ).rejects.toMatchObject({ code: 'PICKUP_NOT_AVAILABLE' });
  });

  it('coverage failing → definite PROVIDER_ERROR (nothing scheduled)', async () => {
    const { provider, calls } = setup({ coverage: () => json(500, {}) });
    await expect(provider.requestPickup(PICKUP)).rejects.toBeInstanceOf(
      ProviderActionRejectedError,
    );
    expect(
      calls('/api/v1/pickups/').filter(([, i]) => i.method === 'POST'),
    ).toHaveLength(0);
  });

  // ENVIOS-16 — the audit saw `502 PROVIDER_ERROR` with `details.message:
  // null`: the provider's own reason must travel to the POS.
  it('coverage failing with a provider reason → PROVIDER_ERROR carrying that reason', async () => {
    const { provider } = setup({
      coverage: () =>
        json(500, { message: 'La paquetería no ofrece recolección' }),
    });
    await expect(provider.requestPickup(PICKUP)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      providerMessage: 'La paquetería no ofrece recolección',
    });
  });

  it('pickup refused with a 4xx and a reason → PROVIDER_ERROR carrying that reason', async () => {
    const { provider } = setup({
      pickup: () => json(404, { error: 'Envío sin recolección disponible' }),
    });
    await expect(provider.requestPickup(PICKUP)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      providerMessage: 'Envío sin recolección disponible',
    });
  });

  it('422 / an error_reason → PROVIDER_VALIDATION (definite)', async () => {
    await expect(
      setup({
        pickup: () => json(422, { errors: { scheduled_from: ['inválida'] } }),
      }).provider.requestPickup(PICKUP),
    ).rejects.toMatchObject({ code: 'PROVIDER_VALIDATION' });
    await expect(
      setup({
        pickup: () =>
          json(201, {
            data: {
              id: 'pk',
              attributes: {
                status: 'error',
                error_reason: 'Error al programar la recolección',
              },
            },
          }),
      }).provider.requestPickup(PICKUP),
    ).rejects.toMatchObject({
      code: 'PROVIDER_VALIDATION',
      providerMessage: 'Error al programar la recolección',
    });
  });

  it.each([
    ['500', () => json(500, {})],
    ['unreadable 201', () => json(201, {})],
  ])('pickup %s → UNKNOWN', async (_label, pickup) => {
    const { provider } = setup({ pickup });
    await expect(provider.requestPickup(PICKUP)).rejects.toBeInstanceOf(
      ProviderActionUnknownError,
    );
  });
});
