/**
 * pos-orders-shipping / T2 (S3) — Envíos Perros behind the POS label
 * provider port, against a fake client (never the real API). Shapes from the
 * v3 public docs (`POST /v3/rates`, `GET /v3/locations`, read 2026-12-01).
 */
import { mapEnviosPerrosLocations } from '../../providers/infrastructure/envios-perros/envios-perros.client';
import {
  ProviderQuoteUnavailableError,
  type ProviderQuoteRequest,
} from '../domain/shipping-label-provider.port';
import {
  EnviosPerrosLabelProvider,
  mapEnviosPerrosRates,
  matchNeighborhood,
  parseDeliveryDays,
  toEnviosPerrosRateRequest,
  type EnviosPerrosQuoteClient,
} from './envios-perros-label-provider';

const REQUEST: ProviderQuoteRequest = {
  tenantId: 't1',
  origin: {
    postalCode: '06000',
    state: 'CDMX',
    municipality: 'Cuauhtémoc',
    neighborhood: 'Centro',
    addressLine1: 'Juárez 1',
    addressLine2: null,
    contactPhone: '5512345678',
  },
  destination: {
    postalCode: '44630',
    state: 'Jalisco',
    municipality: 'Guadalajara',
    neighborhood: 'providencia 1A secc',
  },
  parcel: { weightG: 2501, lengthCm: 30, widthCm: 20.5, heightCm: 15 },
  declaredValueCents: 150000,
};

const LOCATIONS = [
  {
    zipCode: '44630',
    neighborhood: 'Providencia 1a Secc',
    municipality: 'Guadalajara',
    state: 'Jalisco',
  },
  {
    zipCode: '44630',
    neighborhood: 'Providencia 2a Secc',
    municipality: 'Guadalajara',
    state: 'Jalisco',
  },
];

const RATES = [
  {
    summary: 'Estafeta Económica',
    available: true,
    details: {
      courier: 'Estafeta',
      service: 'Económica',
      total: 144,
      shippingTotal: 119,
      insuranceTotal: 25,
      currency: 'MXN',
      deliveryCommitment: '2 a 5 días hábiles',
      pickup: false,
    },
    comment: null,
  },
  {
    summary: 'PaqueteExpress Económica con Recolección',
    available: true,
    details: {
      courier: 'PaqueteExpress',
      service: 'Económica con Recolección',
      total: 180.55,
      shippingTotal: 180.55,
      insuranceTotal: null,
      currency: 'MXN',
      deliveryCommitment: '3 días hábiles',
      pickup: true,
    },
  },
  {
    summary: 'DHL Express',
    available: false,
    details: null,
    comment: 'No disponible',
  },
];

describe('Envíos Perros rate mapping', () => {
  it('builds the v3 request: cm, kg, contentValue in pesos', () => {
    expect(toEnviosPerrosRateRequest(REQUEST)).toEqual({
      package: {
        type: 'Box',
        depth: 30,
        width: 21,
        height: 15,
        // EP audit: kg with 2 decimals (rounded up), at least 1.
        weight: 2.51,
        contentValue: 1500,
      },
      originZipCode: '06000',
      destinationZipCode: '44630',
      holdAtLocation: false,
    });
  });

  it('omits contentValue outside the documented 20–300000 MXN range', () => {
    expect(
      toEnviosPerrosRateRequest({ ...REQUEST, declaredValueCents: 1999 })
        .package,
    ).not.toHaveProperty('contentValue');
    expect(
      toEnviosPerrosRateRequest({ ...REQUEST, declaredValueCents: null })
        .package,
    ).not.toHaveProperty('contentValue');
  });

  it('maps available rates: cost without insurance, insurance apart, eta upper bound', () => {
    expect(mapEnviosPerrosRates(RATES, 'Providencia 1a Secc')).toEqual([
      {
        carrier: 'Estafeta',
        service: 'Económica',
        etaDays: 5,
        costCents: 11900,
        insuranceCostCents: 2500,
        validUntil: null,
        pickupAvailable: false,
        pickupRequiredAtPurchase: false,
        providerRef: {
          courier: 'Estafeta',
          service: 'Económica',
          neighborhood: 'Providencia 1a Secc',
        },
      },
      {
        carrier: 'PaqueteExpress',
        service: 'Económica con Recolección',
        etaDays: 3,
        costCents: 18055,
        insuranceCostCents: null,
        validUntil: null,
        pickupAvailable: true,
        pickupRequiredAtPurchase: true,
        providerRef: {
          courier: 'PaqueteExpress',
          service: 'Económica con Recolección',
          neighborhood: 'Providencia 1a Secc',
        },
      },
    ]);
  });

  it('falls back to total − insuranceTotal without shippingTotal and skips bad rows', () => {
    expect(
      mapEnviosPerrosRates(
        [
          {
            available: true,
            details: {
              courier: 'UPS',
              service: 'Express',
              total: 150,
              insuranceTotal: 20,
              currency: 'MXN',
            },
          },
          {
            available: true,
            details: {
              courier: 'UPS',
              service: 'Express',
              total: 'x',
              currency: 'MXN',
            },
          },
          {
            available: true,
            details: {
              courier: 'UPS',
              service: 'Express',
              total: 10,
              currency: 'USD',
            },
          },
          {
            available: true,
            details: { courier: '', service: 'Express', total: 10 },
          },
          'garbage',
        ],
        'Centro',
      ).map((rate) => [rate.costCents, rate.insuranceCostCents, rate.etaDays]),
    ).toEqual([[13000, 2000, null]]);
  });

  it('a non-list answer is a provider error', () => {
    expect(() => mapEnviosPerrosRates({ message: 'x' }, 'Centro')).toThrow();
  });

  it.each([
    ['2 a 5 días hábiles', 5],
    ['1 día hábil', 1],
    ['Siguiente día', null],
    [null, null],
  ])('parseDeliveryDays(%p) = %p', (text, days) => {
    expect(parseDeliveryDays(text)).toBe(days);
  });

  it('matches the colonia accent- and case-insensitively, otherwise exact', () => {
    expect(matchNeighborhood(LOCATIONS, ' PROVIDENCIA  1a secc ')).toBe(
      'Providencia 1a Secc',
    );
    expect(matchNeighborhood(LOCATIONS, 'Próvidencia 2a Secc')).toBe(
      'Providencia 2a Secc',
    );
    expect(matchNeighborhood(LOCATIONS, 'Providencia')).toBeNull();
    expect(matchNeighborhood(LOCATIONS, null)).toBeNull();
  });
});

describe('EnviosPerrosLabelProvider.quoteAll', () => {
  function fakeClient(
    overrides: Partial<EnviosPerrosQuoteClient> = {},
  ): EnviosPerrosQuoteClient & {
    locations: jest.Mock;
    rates: jest.Mock;
  } {
    return {
      locations: jest.fn().mockResolvedValue(LOCATIONS),
      rates: jest.fn().mockResolvedValue(RATES),
      ...overrides,
    } as never;
  }

  it('quotes with the matched Sepomex colonia stored in each option', async () => {
    const client = fakeClient();
    const provider = new EnviosPerrosLabelProvider(
      client,
      'https://staging-app.enviosperros.com/api',
    );
    const signal = new AbortController().signal;
    const rates = await provider.quoteAll(REQUEST, signal);
    expect(rates).toHaveLength(2);
    expect(rates[0].providerRef.neighborhood).toBe('Providencia 1a Secc');
    expect(client.locations).toHaveBeenCalledWith('44630', signal);
    expect(client.rates).toHaveBeenCalledWith(
      toEnviosPerrosRateRequest(REQUEST),
      signal,
    );
  });

  it.each([
    ['absent', null],
    ['below 20 MXN', 1999],
    ['above 300000 MXN', 30_000_001],
  ])(
    'declared value %s (contentValue not sent) → every insuranceCostCents is null even if the provider prices it',
    async (_label, declaredValueCents) => {
      const client = fakeClient();
      const provider = new EnviosPerrosLabelProvider(
        client,
        'https://staging-app.enviosperros.com/api',
      );
      const rates = await provider.quoteAll(
        { ...REQUEST, declaredValueCents },
        new AbortController().signal,
      );
      const [body] = client.rates.mock.calls[0] as [{ package: object }];
      expect(body.package).not.toHaveProperty('contentValue');
      expect(rates.map((r) => [r.costCents, r.insuranceCostCents])).toEqual([
        [11900, null],
        [18055, null],
      ]);
    },
  );

  it('declared value inside the range keeps the provider insurance price', async () => {
    const provider = new EnviosPerrosLabelProvider(
      fakeClient(),
      'https://staging-app.enviosperros.com/api',
    );
    const rates = await provider.quoteAll(
      REQUEST,
      new AbortController().signal,
    );
    expect(rates.map((r) => r.insuranceCostCents)).toEqual([2500, null]);
  });

  it('an unknown colonia → NEIGHBORHOOD_NOT_RECOGNIZED with suggestions', async () => {
    const provider = new EnviosPerrosLabelProvider(
      fakeClient(),
      'https://staging-app.enviosperros.com/api',
    );
    const error = await provider
      .quoteAll(
        {
          ...REQUEST,
          destination: { ...REQUEST.destination, neighborhood: 'Providencia' },
        },
        new AbortController().signal,
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderQuoteUnavailableError);
    expect((error as ProviderQuoteUnavailableError).details).toEqual({
      neighborhood: 'Providencia',
      suggestions: ['Providencia 1a Secc', 'Providencia 2a Secc'],
    });
  });

  describe('live staging answers (2026-12-01)', () => {
    /** `POST /v3/rates` HTTP 200, every entry unavailable (verbatim). */
    const LIVE_UNAVAILABLE_RATES = [
      {
        summary: 'PaqueteExpress Económica',
        available: false,
        details: null,
        comment:
          'Tu cuenta no está verificada, verifica tu identidad para seguir enviando.',
      },
      {
        summary: 'DHL Express',
        available: false,
        details: null,
        comment:
          'Tu cuenta alcanzo el limite de envíos, verifica tu identidad para seguir enviando.',
      },
      {
        summary: 'Estafeta Express',
        available: false,
        details: null,
        comment: 'El peso declarado excede el valor permitido',
      },
    ];
    /** `GET /v3/locations?zipCode=06700`: 3 identical rows, via the client mapper. */
    const LIVE_DUPLICATE_LOCATIONS = mapEnviosPerrosLocations(
      [1, 2, 3].map(() => ({
        zipCode: '06700',
        state: 'Ciudad de México',
        city: 'Cuauhtemoc',
        neighborhood: 'Roma Norte',
      })),
      '06700',
    );
    const ROMA = {
      ...REQUEST,
      destination: {
        postalCode: '06700',
        state: 'Ciudad de México',
        municipality: 'Cuauhtémoc',
        neighborhood: 'Roma Norte',
      },
    };
    const quote = (rates: unknown, request = ROMA) =>
      new EnviosPerrosLabelProvider(
        fakeClient({
          locations: jest.fn().mockResolvedValue(LIVE_DUPLICATE_LOCATIONS),
          rates: jest.fn().mockResolvedValue(rates),
        }),
        'https://staging-app.enviosperros.com/api',
      ).quoteAll(request, new AbortController().signal);

    it('every entry unavailable → NO_RATES with each rejection verbatim', async () => {
      const error = await quote(LIVE_UNAVAILABLE_RATES).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ProviderQuoteUnavailableError);
      expect((error as ProviderQuoteUnavailableError).reason).toBe('NO_RATES');
      expect((error as ProviderQuoteUnavailableError).details).toEqual({
        rejections: LIVE_UNAVAILABLE_RATES.map((r) => ({
          service: r.summary,
          message: r.comment,
        })),
      });
    });

    it('an empty list → NO_RATES without rejections', async () => {
      const error = await quote([]).catch((e: unknown) => e);
      expect((error as ProviderQuoteUnavailableError).reason).toBe('NO_RATES');
      expect((error as ProviderQuoteUnavailableError).details).toEqual({
        rejections: [],
      });
    });

    it('rejections are deduplicated, bounded to 10 and null-safe', async () => {
      const error = await quote([
        ...LIVE_UNAVAILABLE_RATES,
        ...LIVE_UNAVAILABLE_RATES,
        { available: false, summary: 'Sin comentario' },
        { available: false, details: null, comment: null, summary: null },
        ...Array.from({ length: 10 }, (_v, i) => ({
          summary: `Extra ${i}`,
          available: false,
          comment: 'x',
        })),
      ]).catch((e: unknown) => e);
      const { rejections } = (error as ProviderQuoteUnavailableError)
        .details as { rejections: unknown[] };
      expect(rejections).toHaveLength(10);
      expect(rejections.slice(0, 4)).toEqual([
        ...LIVE_UNAVAILABLE_RATES.map((r) => ({
          service: r.summary,
          message: r.comment,
        })),
        { service: 'Sin comentario', message: null },
      ]);
    });

    it('available:true without usable details is never an option', async () => {
      const error = await quote([
        { summary: 'UPS', available: true, details: null, comment: null },
      ]).catch((e: unknown) => e);
      expect((error as ProviderQuoteUnavailableError).reason).toBe('NO_RATES');
    });

    it('some available and some not → only the available ones, no error', async () => {
      const rates = await quote([...LIVE_UNAVAILABLE_RATES, RATES[0]]);
      expect(rates.map((r) => [r.carrier, r.service])).toEqual([
        ['Estafeta', 'Económica'],
      ]);
      expect(rates[0].providerRef.neighborhood).toBe('Roma Norte');
    });

    it('duplicate location rows give one suggestion each', async () => {
      const error = await quote(LIVE_UNAVAILABLE_RATES, {
        ...ROMA,
        destination: { ...ROMA.destination, neighborhood: 'Roma Sur' },
      }).catch((e: unknown) => e);
      expect((error as ProviderQuoteUnavailableError).details).toEqual({
        neighborhood: 'Roma Sur',
        suggestions: ['Roma Norte'],
      });
    });
  });
});
