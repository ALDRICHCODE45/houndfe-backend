/**
 * EP compliance audit (2026-12-02) — the Envíos Perros adapter against the
 * v3 docs (rates, labels, cancel, pickup, tracking; enviosperros.readme.io,
 * read 2026-12-02) and the live staging evidence of 2026-12-02 (`/v3/rates`
 * 422 «El campo peso del paquete debe ser de al menos 1.» at 0.8 kg). Real
 * HTTP client with a MOCKED fetch or a fake client: never the real API.
 */
import {
  EnviosPerrosClient,
  EnviosPerrosError,
} from '../../providers/infrastructure/envios-perros/envios-perros.client';
import type { PurchaseGuardOptions } from '../domain/purchase-guard';
import {
  ProviderActionUnknownError,
  ProviderCancelRefusedError,
  ProviderPurchaseRejectedError,
  PurchaseRequestInvalidError,
  type ProviderQuoteRequest,
  type PurchaseRequest,
} from '../domain/shipping-label-provider.port';
import {
  EnviosPerrosLabelProvider,
  mapEnviosPerrosRates,
  normalizeMxPhone,
  toEnviosPerrosLabelRequest,
  toEnviosPerrosRateRequest,
  toEnviosPerrosWeightKg,
  toEnviosPerrosZipCode,
  type EnviosPerrosQuoteClient,
} from './envios-perros-label-provider';

const STAGING = 'https://staging-app.enviosperros.com/api';
const DEV_GUARD: PurchaseGuardOptions = {
  nodeEnv: 'development',
  allowProductionPurchases: null,
};

const QUOTE: ProviderQuoteRequest = {
  tenantId: 't1',
  origin: {
    postalCode: '6000',
    state: 'CDMX',
    municipality: 'Cuauhtémoc',
    neighborhood: 'Centro',
    addressLine1: 'Juárez 1',
    addressLine2: null,
    contactPhone: '5512345678',
  },
  destination: {
    postalCode: '4460',
    state: 'CDMX',
    municipality: 'Coyoacán',
    neighborhood: 'Pedregal de Santa Úrsula',
  },
  parcel: { weightG: 800, lengthCm: 20, widthCm: 20, heightCm: 10 },
  declaredValueCents: null,
};

const PURCHASE: PurchaseRequest = {
  tenantId: 't1',
  reference: 'shp-1',
  rateRef: {
    courier: 'Estafeta',
    service: 'Económica',
    neighborhood: 'Pedregal de Santa Úrsula',
  },
  carrier: 'Estafeta',
  service: 'Económica',
  origin: {
    company: '',
    name: 'Ana Tienda',
    phone: '+52 1 55 1234 5678',
    email: 'tienda@example.com',
    street: 'Av. Juárez',
    exteriorNumber: 'S/N',
    interiorNumber: null,
    neighborhood: 'Centro',
    municipality: 'Cuauhtémoc',
    state: 'Ciudad de México',
    postalCode: '6000',
    references: null,
    rfc: null,
  },
  destination: {
    company: 'Particular',
    name: 'Juan Cliente',
    phone: '(33) 1234-5678',
    email: 'juan@example.com',
    street: 'Calle 12',
    exteriorNumber: '456',
    interiorNumber: null,
    neighborhood: 'pedregal de santa ursula',
    municipality: 'Coyoacán',
    state: 'Ciudad de México',
    postalCode: '4460',
    references: '',
    rfc: null,
  },
  parcel: { weightG: 800, lengthCm: 20, widthCm: 20, heightCm: 10 },
  contentDescription: 'Croquetas para perro adulto de raza grande 15 kg',
  labelFormat: 'letter',
  cartaPorte: { satProductCode: null, satUnitCode: null, packageType: null },
  insurance: null,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function httpProvider(fetch: jest.Mock) {
  const client = new EnviosPerrosClient({
    baseUrl: STAGING,
    apiToken: 'test-token',
    requestTimeoutMs: 1000,
    fetch,
  });
  return new EnviosPerrosLabelProvider(client, STAGING, DEV_GUARD);
}

function invalid(fn: () => unknown): PurchaseRequestInvalidError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PurchaseRequestInvalidError);
    return error as PurchaseRequestInvalidError;
  }
  throw new Error('expected PurchaseRequestInvalidError');
}

describe('EP item 1 — holdAtLocation false (docs default true = ocurre only)', () => {
  it('rates send holdAtLocation: false explicitly', () => {
    expect(toEnviosPerrosRateRequest(QUOTE).holdAtLocation).toBe(false);
  });

  it('labels send holdAtLocation: false explicitly (top-level field)', () => {
    expect(toEnviosPerrosLabelRequest(PURCHASE).holdAtLocation).toBe(false);
  });
});

describe('EP item 2 — postal codes always 5 digits (docs: 4460 → 04460)', () => {
  it('pads 4-digit codes with a leading zero, keeps 5-digit ones', () => {
    expect(toEnviosPerrosZipCode('4460')).toBe('04460');
    expect(toEnviosPerrosZipCode(' 06000 ')).toBe('06000');
    expect(toEnviosPerrosZipCode('44630')).toBe('44630');
  });

  it('rates: origin and destination zip codes padded', () => {
    const body = toEnviosPerrosRateRequest(QUOTE);
    expect(body.originZipCode).toBe('06000');
    expect(body.destinationZipCode).toBe('04460');
  });

  it('locations are asked (and matched) with the padded destination code', async () => {
    const locations = jest.fn().mockResolvedValue([
      {
        zipCode: '04460',
        neighborhood: 'Pedregal de Santa Úrsula',
        municipality: 'Coyoacán',
        state: 'Ciudad de México',
      },
    ]);
    const client: EnviosPerrosQuoteClient = {
      locations,
      rates: jest.fn().mockResolvedValue([
        {
          available: true,
          details: {
            courier: 'Estafeta',
            service: 'Económica',
            total: 119,
            currency: 'MXN',
          },
        },
      ]),
    };
    const provider = new EnviosPerrosLabelProvider(client, STAGING);
    await provider.quoteAll(QUOTE, new AbortController().signal);
    expect(locations).toHaveBeenCalledWith('04460', expect.any(AbortSignal));
  });

  it('labels: origin and destination zip codes padded', () => {
    const body = toEnviosPerrosLabelRequest(PURCHASE);
    expect(body.origin.zipCode).toBe('06000');
    expect(body.destination.zipCode).toBe('04460');
  });
});

describe('EP item 3 — minimum package weight 1 kg (live 422 at 0.8)', () => {
  it.each([
    [800, 1],
    [1, 1],
    [1000, 1],
    [1300, 1.3],
    [1234, 1.24],
    [2501, 2.51],
  ])('%i g → %d kg', (grams, kg) => {
    expect(toEnviosPerrosWeightKg(grams)).toBe(kg);
  });

  it('rates and labels both send max(1, kg)', () => {
    expect(toEnviosPerrosRateRequest(QUOTE).package.weight).toBe(1);
    expect(toEnviosPerrosLabelRequest(PURCHASE).package.weight).toBe(1);
  });
});

describe('EP item 4 — POST /v3/labels field limits', () => {
  it.each([
    ['+52 1 55 1234 5678', '5512345678'],
    ['+52 (33) 1234-5678', '3312345678'],
    ['0052 33 1234 5678', '3312345678'],
    ['33 1234 5678', '3312345678'],
    ['12345', null],
    ['', null],
    ['+1 415 555 0100 22', null],
  ])('phone %j → %j', (raw, expected) => {
    expect(normalizeMxPhone(raw)).toBe(expected);
  });

  it('company "Particular" when none; company / name ≤ 30 (trimmed); references and description fallback / ≤ 25', () => {
    const body = toEnviosPerrosLabelRequest({
      ...PURCHASE,
      origin: {
        ...PURCHASE.origin,
        company: 'Croquetas del Centro SA de CV con nombre largo',
        name: 'Ana María de los Ángeles Pérez Hernández',
      },
    });
    expect(toEnviosPerrosLabelRequest(PURCHASE).origin.company).toBe(
      'Particular',
    );
    expect(body.origin.company).toBe('Croquetas del Centro SA de CV');
    expect(body.origin.name).toBe('Ana María de los Ángeles Pérez');
    expect(body.origin.phone).toBe('5512345678');
    expect(body.destination.phone).toBe('3312345678');
    expect(body.destination.references).toBe('Sin referencias');
    expect(body.package.description).toBe('Croquetas para perro adul');
    expect(
      toEnviosPerrosLabelRequest({ ...PURCHASE, contentDescription: ' ' })
        .package.description,
    ).toBe('Mercancía');
  });

  // ENVIOS-28 — the printed PaqueteExpress label said «VAL. DECLARADO $0.00»
  // on an insured shipment. Our side: the insured purchase DOES send the
  // declared value (pesos) as `package.contentValue` next to the insurance
  // block; the label PDF is rendered by Envíos Perros / the carrier.
  it('an insured purchase sends the declared value as package.contentValue (pesos) with the insurance block', () => {
    const body = toEnviosPerrosLabelRequest({
      ...PURCHASE,
      insurance: {
        declaredValueCents: 149900,
        commodityId: 42,
        commodityDescription: 'FORRAJES Y/O ALIMENTO PARA ANIMALES',
        beneficiary: 'sender',
        condition: 'new',
        nationality: null,
      },
    });
    expect(body.package.contentValue).toBe(1499);
    expect(body).toMatchObject({
      insurance: { commodityId: 42, beneficiary: 'sender', condition: 'new' },
    });
  });

  it('validatePurchase: a phone that is not 10 digits → CONTACT_PHONE_INVALID {party}', () => {
    const provider = new EnviosPerrosLabelProvider(
      { locations: jest.fn(), rates: jest.fn() },
      STAGING,
      DEV_GUARD,
    );
    const recipient = invalid(() =>
      provider.validatePurchase({
        ...PURCHASE,
        destination: { ...PURCHASE.destination, phone: '1234567' },
      }),
    );
    expect(recipient.code).toBe('CONTACT_PHONE_INVALID');
    expect(recipient.details).toEqual({ party: 'recipient', field: 'phone' });
    const sender = invalid(() =>
      provider.validatePurchase({
        ...PURCHASE,
        origin: { ...PURCHASE.origin, phone: '' },
      }),
    );
    expect(sender.details).toEqual({ party: 'sender', field: 'phone' });
    expect(() => provider.validatePurchase(PURCHASE)).not.toThrow();
  });

  it.each([
    [
      'street shorter than 3',
      { destination: { ...PURCHASE.destination, street: 'A1' } },
      { party: 'recipient', field: 'street', rule: 'MIN_LENGTH', limit: 3 },
    ],
    [
      'exterior number over 16',
      {
        destination: {
          ...PURCHASE.destination,
          exteriorNumber: 'Manzana 12 Lote 34',
        },
      },
      {
        party: 'recipient',
        field: 'exteriorNumber',
        rule: 'MAX_LENGTH',
        limit: 16,
      },
    ],
    [
      'interior number over 16',
      {
        origin: {
          ...PURCHASE.origin,
          interiorNumber: 'Local 4 Planta Baja B',
        },
      },
      {
        party: 'sender',
        field: 'interiorNumber',
        rule: 'MAX_LENGTH',
        limit: 16,
      },
    ],
    [
      'Sepomex colonia over 35 (never truncated: must match verbatim)',
      {
        rateRef: {
          ...PURCHASE.rateRef,
          neighborhood: 'Unidad Habitacional Infonavit Iztacalco Sección 2',
        },
      },
      {
        party: 'recipient',
        field: 'neighborhood',
        rule: 'MAX_LENGTH',
        limit: 35,
      },
    ],
    [
      'zip code that is not 4–5 digits',
      { origin: { ...PURCHASE.origin, postalCode: '123' } },
      { party: 'sender', field: 'zipCode', rule: 'FORMAT' },
    ],
  ])('validatePurchase: %s → LABEL_FIELD_INVALID', (_name, patch, details) => {
    const provider = new EnviosPerrosLabelProvider(
      { locations: jest.fn(), rates: jest.fn() },
      STAGING,
      DEV_GUARD,
    );
    const error = invalid(() =>
      provider.validatePurchase({ ...PURCHASE, ...patch }),
    );
    expect(error.code).toBe('LABEL_FIELD_INVALID');
    expect(error.details).toEqual(details);
  });

  it('purchase re-validates: invalid data is a definite rejection with ZERO HTTP calls', async () => {
    const fetch = jest.fn();
    const provider = httpProvider(fetch);
    const error = (await provider
      .purchase({
        ...PURCHASE,
        destination: { ...PURCHASE.destination, phone: '123' },
      })
      .catch((e: unknown) => e)) as ProviderPurchaseRejectedError;
    expect(error).toBeInstanceOf(ProviderPurchaseRejectedError);
    expect(error.code).toBe('PROVIDER_VALIDATION');
    expect(error.details.fields).toEqual({
      'destination.phone': [expect.any(String)],
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('EP item 5 — error body shapes never crash and keep the provider text', () => {
  it('422 {message, errors} on rates → EnviosPerrosError carrying the message', async () => {
    const fetch = jest.fn().mockResolvedValue(
      jsonResponse(422, {
        message: 'El campo peso del paquete debe ser de al menos 1.',
        errors: {
          'package.weight': [
            'El campo peso del paquete debe ser de al menos 1.',
          ],
        },
      }),
    );
    const client = new EnviosPerrosClient({
      baseUrl: STAGING,
      apiToken: 't',
      requestTimeoutMs: 1000,
      fetch,
    });
    const error = (await client
      .rates({})
      .catch((e: unknown) => e)) as EnviosPerrosError;
    expect(error).toBeInstanceOf(EnviosPerrosError);
    expect(error.status).toBe(422);
    expect(error.providerMessage).toBe(
      'El campo peso del paquete debe ser de al menos 1.',
    );
  });

  it.each([
    ['cancel 500 {error}', 500, { error: 'Error al cancelar las guías' }],
    ['503 {message}', 503, { message: 'Tracking service unavailable.' }],
    ['HTML body', 502, '<html>Bad gateway</html>'],
  ])('%s → typed error, provider text when there is one', async (_n, s, b) => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse(s, b));
    const client = new EnviosPerrosClient({
      baseUrl: STAGING,
      apiToken: 't',
      requestTimeoutMs: 1000,
      fetch,
    });
    const error = (await client
      .cancelLabels(['TN'])
      .catch((e: unknown) => e)) as EnviosPerrosError;
    expect(error).toBeInstanceOf(EnviosPerrosError);
    expect(error.status).toBe(s);
    expect(error.providerMessage).toBe(
      typeof b === 'string' ? null : (b.error ?? b.message),
    );
  });

  it('cancel 500 {error} → uncertain (never a crash, never a definite refusal)', async () => {
    const provider = httpProvider(
      jest
        .fn()
        .mockResolvedValue(
          jsonResponse(500, { error: 'Error al cancelar las guías' }),
        ),
    );
    await expect(
      provider.cancel({
        providerShipmentId: 'TN',
        trackingNumber: 'TN',
        reason: 'x',
      }),
    ).rejects.toBeInstanceOf(ProviderActionUnknownError);
  });

  it('an undocumented 4xx on the label keeps the provider text (PROVIDER_ERROR)', async () => {
    const provider = httpProvider(
      jest
        .fn()
        .mockResolvedValue(
          jsonResponse(400, { message: 'Solicitud inválida.' }),
        ),
    );
    await expect(provider.purchase(PURCHASE)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      details: { message: 'Solicitud inválida.' },
    });
  });
});

describe('EP item 7 — cancel window and refund days', () => {
  const TN = '2010000000112720015934';
  const CANCEL = { providerShipmentId: TN, trackingNumber: TN, reason: 'x' };

  it('declares the documented 3-calendar-day cancel window', () => {
    expect(httpProvider(jest.fn()).cancelWindowDays).toBe(3);
  });

  it('errors[tn] «pasados 3 días» → CANCEL_WINDOW_EXPIRED with the provider text', async () => {
    const provider = httpProvider(
      jest.fn().mockResolvedValue(
        jsonResponse(200, {
          message: 'Cancelación de etiquetas procesada',
          cancelations: [],
          errors: {
            [TN]: 'La guía no puede ser cancelada pasados 3 días de su creación',
          },
        }),
      ),
    );
    const error = (await provider
      .cancel(CANCEL)
      .catch((e: unknown) => e)) as ProviderCancelRefusedError;
    expect(error).toBeInstanceOf(ProviderCancelRefusedError);
    expect(error.reason).toBe('CANCEL_WINDOW_EXPIRED');
    expect(error.providerMessage).toContain('pasados 3 días');
  });

  it('a single per-label error keyed otherwise is still ours (one label per call)', async () => {
    const provider = httpProvider(
      jest.fn().mockResolvedValue(
        jsonResponse(200, {
          cancelations: [],
          errors: { 'G-1': 'La guía ya fue recolectada' },
        }),
      ),
    );
    await expect(provider.cancel(CANCEL)).rejects.toMatchObject({
      name: 'ProviderCancelRefusedError',
      reason: 'IN_TRANSIT',
    });
  });

  it('ACCEPTED exposes refund.daysRemaining when the answer has it', async () => {
    const provider = httpProvider(
      jest.fn().mockResolvedValue(
        jsonResponse(200, {
          cancelations: [
            {
              reference: TN,
              status: 'ACCEPTED',
              cancelationStarted: '2026-12-02 10:00:00',
              daysRemaining: 7,
            },
          ],
          errors: {},
        }),
      ),
    );
    await expect(provider.cancel(CANCEL)).resolves.toEqual({
      kind: 'cancelled',
      refund: { status: 'PENDING', refundedCents: null, daysRemaining: 7 },
    });
  });
});

describe('EP item 8 — rates details.pickup', () => {
  const rateRow = (details: Record<string, unknown>) => ({
    available: true,
    details: { service: 'Económica', total: 100, currency: 'MXN', ...details },
  });

  it('uses details.pickup when present; absent → the documented carrier rule', () => {
    const rates = mapEnviosPerrosRates(
      [
        rateRow({ courier: 'FedEx', pickup: false }),
        rateRow({ courier: 'DHL', pickup: true }),
        rateRow({ courier: 'UPS' }),
        rateRow({ courier: 'Estafeta' }),
        rateRow({ courier: 'J&T Express' }),
        rateRow({ courier: 'JTExpress' }),
      ],
      'Centro',
      false,
    );
    expect(rates.map((r) => [r.carrier, r.pickupAvailable])).toEqual([
      ['FedEx', false],
      ['DHL', true],
      ['UPS', true],
      ['Estafeta', false],
      ['J&T Express', false],
      ['JTExpress', false],
    ]);
  });
});

describe('EP item 10 — extended zone recorded on the option reference', () => {
  it('extendedZoneCost / extendedZoneIncludedInTotal ride on providerRef when present', () => {
    const [withZone, without] = mapEnviosPerrosRates(
      [
        {
          available: true,
          details: {
            courier: 'FedEx',
            service: 'Económica',
            total: 175,
            currency: 'MXN',
            extendedZoneCost: 175,
            extendedZoneIncludedInTotal: false,
          },
        },
        {
          available: true,
          details: {
            courier: 'DHL',
            service: 'Económica',
            total: 150,
            currency: 'MXN',
          },
        },
      ],
      'Centro',
      false,
    );
    expect(withZone.providerRef).toEqual({
      courier: 'FedEx',
      service: 'Económica',
      neighborhood: 'Centro',
      extendedZoneCostCents: 17500,
      extendedZoneIncludedInTotal: false,
    });
    expect(without.providerRef).toEqual({
      courier: 'DHL',
      service: 'Económica',
      neighborhood: 'Centro',
    });
  });
});
