/**
 * pos-orders-shipping / T6 (S7, S10) — Envíos Perros label cancel
 * (`DELETE /v3/labels`, cancelLabelsV3) and pickup request
 * (`POST /v3/labels/{tn}/pickup`, requestPickupV3), against the real HTTP
 * client with a MOCKED fetch (never the real API: both move money). Shapes
 * from the v3 docs read 2026-12-02.
 */
import { EnviosPerrosClient } from '../../providers/infrastructure/envios-perros/envios-perros.client';
import {
  ProductionPurchaseBlockedError,
  type PurchaseGuardOptions,
} from '../domain/purchase-guard';
import {
  ProviderActionRejectedError,
  ProviderActionUnknownError,
  ProviderCancelRefusedError,
  ProviderPickupRefusedError,
  type CancelLabelRequest,
  type PickupLabelRequest,
} from '../domain/shipping-label-provider.port';
import { EnviosPerrosLabelProvider } from './envios-perros-label-provider';

const STAGING = 'https://staging-app.enviosperros.com/api';
const PRODUCTION = 'https://app.enviosperros.com/api';
const DEV_GUARD: PurchaseGuardOptions = {
  nodeEnv: 'development',
  allowProductionPurchases: null,
};
const TN = '2010000000112720015934';

const CANCEL: CancelLabelRequest = {
  providerShipmentId: TN,
  trackingNumber: TN,
  reason: 'El cliente canceló',
};

const PICKUP: PickupLabelRequest = {
  providerShipmentId: TN,
  trackingNumber: TN,
  date: '2026-12-03',
  windowFrom: '12:00',
  windowTo: null,
  packages: 1,
  totalWeightGrams: 2500,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setup(
  response: Response | Error,
  baseUrl = STAGING,
  guard = DEV_GUARD,
) {
  const fetch =
    response instanceof Error
      ? jest.fn().mockRejectedValue(response)
      : jest.fn().mockResolvedValue(response);
  const client = new EnviosPerrosClient({
    baseUrl,
    apiToken: 'test-token',
    requestTimeoutMs: 1000,
    fetch,
  });
  return {
    fetch,
    provider: new EnviosPerrosLabelProvider(client, baseUrl, guard),
  };
}

const ACCEPTED = {
  message: 'Cancelación de etiquetas procesada',
  cancelations: [
    {
      reference: TN,
      status: 'ACCEPTED',
      cancelationStarted: '2026-12-02 10:00:00',
      daysRemaining: 7,
    },
  ],
  errors: {},
};

describe('EnviosPerrosLabelProvider.cancel', () => {
  it('refuses a production base URL from dev with ZERO HTTP calls (money moves)', async () => {
    const { fetch, provider } = setup(jsonResponse(200, ACCEPTED), PRODUCTION);
    await expect(provider.cancel(CANCEL)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('DELETE /v3/labels {trackingNumbers:[tn]} → ACCEPTED = cancelled, refund pending (grace period)', async () => {
    const { fetch, provider } = setup(jsonResponse(200, ACCEPTED));
    await expect(provider.cancel(CANCEL)).resolves.toEqual({
      kind: 'cancelled',
      refund: { status: 'PENDING', refundedCents: null, daysRemaining: 7 },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${STAGING}/v3/labels`);
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body as string)).toEqual({ trackingNumbers: [TN] });
  });

  it('errors[tn] (e.g. past 3 days) → definite refusal with the provider text', async () => {
    const { provider } = setup(
      jsonResponse(200, {
        message: 'Cancelación de etiquetas procesada',
        cancelations: [],
        errors: {
          [TN]: 'La guía no puede ser cancelada pasados 3 días de su creación',
        },
      }),
    );
    const error = (await provider
      .cancel(CANCEL)
      .catch((e: unknown) => e)) as ProviderCancelRefusedError;
    expect(error).toBeInstanceOf(ProviderCancelRefusedError);
    // EP audit item 7: the 3-day window has its own reason.
    expect(error.reason).toBe('CANCEL_WINDOW_EXPIRED');
    expect(error.providerMessage).toBe(
      'La guía no puede ser cancelada pasados 3 días de su creación',
    );
  });

  it('an error mentioning the carrier already has it → IN_TRANSIT', async () => {
    const { provider } = setup(
      jsonResponse(200, {
        cancelations: [],
        errors: { [TN]: 'La guía ya fue recolectada por la paquetería' },
      }),
    );
    await expect(provider.cancel(CANCEL)).rejects.toMatchObject({
      reason: 'IN_TRANSIT',
    });
  });

  it('422 (unknown label) → definite refusal', async () => {
    const { provider } = setup(
      jsonResponse(422, {
        message: 'Esta guia no existe.',
        errors: { 'trackingNumbers.0': ['Esta guia no existe.'] },
      }),
    );
    await expect(provider.cancel(CANCEL)).rejects.toMatchObject({
      name: 'ProviderCancelRefusedError',
      reason: 'PROVIDER_REFUSED',
      providerMessage: 'Esta guia no existe.',
    });
  });

  it.each([
    ['422 message', 422, (t: string) => ({ message: t, errors: {} })],
    [
      'errors[tn]',
      200,
      (t: string) => ({ cancelations: [], errors: { [TN]: t } }),
    ],
    [
      'errors[tn] as array',
      200,
      (t: string) => ({ cancelations: [], errors: { [TN]: [t] } }),
    ],
  ])(
    '%s refusal text is trimmed and capped at 300 code points (verify D2)',
    async (_n, status, body) => {
      const long = `  ${'x'.repeat(299)}🐶${'y'.repeat(50)}  `;
      const { provider } = setup(jsonResponse(status, body(long)));
      const error = (await provider
        .cancel(CANCEL)
        .catch((e: unknown) => e)) as ProviderCancelRefusedError;
      expect(error).toBeInstanceOf(ProviderCancelRefusedError);
      expect(error.providerMessage).toBe(`${'x'.repeat(299)}🐶`);
    },
  );

  it('a blank 422 message → PROVIDER_REFUSED without text (verify D2)', async () => {
    const { provider } = setup(jsonResponse(422, { message: '   ' }));
    await expect(provider.cancel(CANCEL)).rejects.toMatchObject({
      reason: 'PROVIDER_REFUSED',
      providerMessage: null,
    });
  });

  it('another status for the label → pending (not confirmed yet)', async () => {
    const { provider } = setup(
      jsonResponse(200, {
        cancelations: [{ reference: TN, status: 'PROCESSING' }],
        errors: {},
      }),
    );
    await expect(provider.cancel(CANCEL)).resolves.toEqual({ kind: 'pending' });
  });

  it.each([
    ['500', () => jsonResponse(500, { error: 'Error al cancelar las guías' })],
    ['408', () => jsonResponse(408, {})],
    ['network', () => new TypeError('fetch failed')],
    ['200 without the label', () => jsonResponse(200, { message: 'ok' })],
  ])('%s → UNKNOWN (never a definite answer)', async (_label, make) => {
    const { provider } = setup(make());
    await expect(provider.cancel(CANCEL)).rejects.toBeInstanceOf(
      ProviderActionUnknownError,
    );
  });

  it('401 → PROVIDER_AUTH_FAILED (definite, nothing cancelled)', async () => {
    const { provider } = setup(
      jsonResponse(401, { message: 'Unauthenticated.' }),
    );
    await expect(provider.cancel(CANCEL)).rejects.toMatchObject({
      name: 'ProviderActionRejectedError',
      code: 'PROVIDER_AUTH_FAILED',
    });
  });
});

describe('EnviosPerrosLabelProvider.requestPickup', () => {
  const OK = {
    message: 'Recolección solicitada correctamente.',
    folio: 'PICKUP-123456',
    pickups: [
      {
        reference: 'PICKUP-123456',
        windowStartAt: '2026-12-03 11:00',
        windowEndAt: '2026-12-03 16:00',
        requestedAt: '2026-12-02 10:00',
      },
    ],
  };

  it('refuses a production base URL from dev with ZERO HTTP calls', async () => {
    const { fetch, provider } = setup(jsonResponse(200, OK), PRODUCTION);
    await expect(provider.requestPickup(PICKUP)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('POST /v3/labels/{tn}/pickup {pickupAt: "YYYY-MM-DDTHH:MM"} → folio + provider window', async () => {
    const { fetch, provider } = setup(jsonResponse(200, OK));
    await expect(provider.requestPickup(PICKUP)).resolves.toEqual({
      ref: 'PICKUP-123456',
      date: '2026-12-03',
      windowFrom: '11:00',
      windowTo: '16:00',
    });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${STAGING}/v3/labels/${TN}/pickup`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      pickupAt: '2026-12-03T12:00',
    });
  });

  it('without a window the documented first window start (11:00) is asked', async () => {
    const { fetch, provider } = setup(jsonResponse(200, OK));
    await provider.requestPickup({ ...PICKUP, windowFrom: null });
    const [, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      pickupAt: '2026-12-03T11:00',
    });
  });

  it.each([
    ['No disponible para recolección.', 'PICKUP_NOT_AVAILABLE'],
    [
      'Se ha alcanzado el límite de recolecciones solicitadas para esta guía.',
      'PICKUP_ALREADY_REQUESTED',
    ],
    [
      'Expiró el tiempo para solicitar recolección.',
      'PICKUP_DATE_OUT_OF_RANGE',
    ],
    [
      'La recolección es únicamente de lunes a viernes.',
      'PICKUP_DATE_OUT_OF_RANGE',
    ],
    ['La hora seleccionada ya ha pasado.', 'PICKUP_DATE_OUT_OF_RANGE'],
    [
      'La hora de recolección debe estar entre 11:00:00 y 19:00:00.',
      'PICKUP_DATE_OUT_OF_RANGE',
    ],
  ])('403 «%s» → %s (definite, not an auth error)', async (message, code) => {
    const { provider } = setup(jsonResponse(403, { message }));
    const error = (await provider
      .requestPickup(PICKUP)
      .catch((e: unknown) => e)) as ProviderPickupRefusedError;
    expect(error).toBeInstanceOf(ProviderPickupRefusedError);
    expect(error.code).toBe(code);
    expect(error.providerMessage).toBe(message);
  });

  it('404 (unknown label) → PICKUP_NOT_AVAILABLE; 422 → PROVIDER_VALIDATION', async () => {
    await expect(
      setup(jsonResponse(404, { message: 'Not Found' })).provider.requestPickup(
        PICKUP,
      ),
    ).rejects.toMatchObject({ code: 'PICKUP_NOT_AVAILABLE' });
    const invalid = setup(
      jsonResponse(422, {
        message:
          'La fecha y hora de recolección debe tener el formato YYYY-MM-DDTHH:mm.',
        errors: { pickupAt: ['…'] },
      }),
    );
    const error = (await invalid.provider
      .requestPickup(PICKUP)
      .catch((e: unknown) => e)) as ProviderActionRejectedError;
    expect(error).toBeInstanceOf(ProviderActionRejectedError);
    expect(error.code).toBe('PROVIDER_VALIDATION');
  });

  it.each([
    ['500', () => jsonResponse(500, { message: 'No fue posible…' })],
    ['network', () => new TypeError('fetch failed')],
    ['200 without folio or pickups', () => jsonResponse(200, {})],
  ])('%s → UNKNOWN', async (_label, make) => {
    const { provider } = setup(make());
    await expect(provider.requestPickup(PICKUP)).rejects.toBeInstanceOf(
      ProviderActionUnknownError,
    );
  });
});
