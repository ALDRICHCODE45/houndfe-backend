/**
 * pos-orders-shipping / T4 (S5, S10) — Envíos Perros label purchase, label
 * and policy download, against the real HTTP client with a MOCKED fetch
 * (never the real API: a label spends money). Shapes from the v3 docs
 * (createlabelv3, downloadlabelv3, downloadinsurancepolicyv3; read
 * 2026-12-02).
 */
import { EnviosPerrosClient } from '../../providers/infrastructure/envios-perros/envios-perros.client';
import {
  ProductionPurchaseBlockedError,
  type PurchaseGuardOptions,
} from '../domain/purchase-guard';
import {
  LabelFormatNotSupportedError,
  ProviderDocumentNotAvailableError,
  ProviderPurchaseRejectedError,
  ProviderPurchaseUnknownError,
  type PurchaseRequest,
} from '../domain/shipping-label-provider.port';
import {
  EnviosPerrosLabelProvider,
  toEnviosPerrosLabelRequest,
} from './envios-perros-label-provider';

const STAGING = 'https://staging-app.enviosperros.com/api';
const PRODUCTION = 'https://app.enviosperros.com/api';
const DEV_GUARD: PurchaseGuardOptions = {
  nodeEnv: 'development',
  allowProductionPurchases: null,
};
const PDF = Buffer.from('%PDF-1.4 fake label');

const REQUEST: PurchaseRequest = {
  tenantId: 't1',
  reference: 'shp-1',
  rateRef: {
    courier: 'Estafeta',
    service: 'Económica',
    neighborhood: 'Providencia 1a Secc',
  },
  carrier: 'Estafeta',
  service: 'Económica',
  origin: {
    company: 'Croquetas del Centro SA de CV con nombre largo',
    name: 'Ana Tienda',
    phone: '+52 55 1234 5678',
    email: 'tienda@example.com',
    street: 'Av. Juárez',
    exteriorNumber: '123',
    interiorNumber: null,
    neighborhood: 'Centro',
    municipality: 'Cuauhtémoc',
    state: 'Ciudad de México',
    postalCode: '06000',
    references: null,
    rfc: 'GODE561231GR8',
  },
  destination: {
    company: 'Particular',
    name: 'Juan Cliente',
    phone: '3312345678',
    email: 'juan@example.com',
    street: 'Calle 12',
    exteriorNumber: '456',
    interiorNumber: 'C',
    neighborhood: 'providencia 1A secc',
    municipality: 'Guadalajara',
    state: 'Jalisco',
    postalCode: '44630',
    references: 'Portón negro junto a la tienda de abarrotes',
    rfc: null,
  },
  parcel: { weightG: 2501, lengthCm: 30, widthCm: 20.5, heightCm: 15 },
  contentDescription: 'Alimento para mascotas',
  labelFormat: 'thermal_4x6',
  cartaPorte: {
    satProductCode: '10121800',
    satUnitCode: 'H87',
    packageType: null,
  },
  insurance: null,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setup(baseUrl = STAGING, guard = DEV_GUARD, fetchImpl?: jest.Mock) {
  const fetch =
    fetchImpl ??
    jest.fn().mockResolvedValue(
      jsonResponse(201, {
        trackingNumber: '0010000000112720015435',
        total: 175,
        shippingTotal: 150,
        insuranceTotal: 25,
        extendedZoneCost: 0,
        extendedZoneIncludedInTotal: false,
        insurancePolicy: 'POL-123456',
      }),
    );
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

describe('EnviosPerrosLabelProvider — purchase guard (S10)', () => {
  it('refuses a production base URL from dev with ZERO HTTP calls', async () => {
    const { fetch, provider } = setup(PRODUCTION);
    expect(() => provider.assertPurchaseAllowed()).toThrow(
      ProductionPurchaseBlockedError,
    );
    await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('defaults to fail-closed when no guard options are given', async () => {
    const fetch = jest.fn();
    const client = new EnviosPerrosClient({
      baseUrl: PRODUCTION,
      apiToken: 't',
      requestTimeoutMs: 1000,
      fetch,
    });
    const provider = new EnviosPerrosLabelProvider(client, PRODUCTION);
    await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('allows production with the explicit flag', async () => {
    const { fetch, provider } = setup(PRODUCTION, {
      nodeEnv: 'development',
      allowProductionPurchases: 'true',
    });
    await provider.purchase(REQUEST);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('toEnviosPerrosLabelRequest', () => {
  it('maps parties, package, Carta Porte and the matched colonia (docs limits)', () => {
    const body = toEnviosPerrosLabelRequest(REQUEST);
    expect(body).toEqual({
      courier: 'Estafeta',
      service: 'Económica',
      origin: {
        company: 'Croquetas del Centro SA de CV',
        name: 'Ana Tienda',
        phone: '5512345678',
        email: 'tienda@example.com',
        street: 'Av. Juárez',
        exteriorNumber: '123',
        interiorNumber: null,
        neighborhood: 'Centro',
        zipCode: '06000',
        references: 'Sin referencias',
        rfc: 'GODE561231GR8',
        save: false,
      },
      destination: {
        company: 'Particular',
        name: 'Juan Cliente',
        phone: '3312345678',
        email: 'juan@example.com',
        street: 'Calle 12',
        exteriorNumber: '456',
        interiorNumber: 'C',
        // The Sepomex text matched at quote time, not the address spelling.
        neighborhood: 'Providencia 1a Secc',
        zipCode: '44630',
        references: 'Portón negro junto a la t',
        save: false,
      },
      package: {
        type: 'Box',
        description: 'Alimento para mascotas',
        depth: 30,
        width: 21,
        height: 15,
        weight: 2.51,
        satProductCode: '10121800',
        satUnitCode: 'H87',
      },
      holdAtLocation: false,
    });
  });

  it('adds contentValue and the insurance block when insured', () => {
    const body = toEnviosPerrosLabelRequest({
      ...REQUEST,
      insurance: {
        declaredValueCents: 150000,
        commodityId: 1669,
        commodityDescription: 'Alimento para perro',
        beneficiary: 'sender',
        condition: 'new',
        nationality: null,
      },
    });
    expect(body.package.contentValue).toBe(1500);
    expect(body.insurance).toEqual({
      beneficiary: 'sender',
      commodityId: 1669,
      commodityDescription: 'Alimento para perro',
      condition: 'new',
    });
  });

  it('omits missing Carta Porte codes (optional at Envíos Perros)', () => {
    const body = toEnviosPerrosLabelRequest({
      ...REQUEST,
      cartaPorte: {
        satProductCode: null,
        satUnitCode: null,
        packageType: null,
      },
    });
    expect(body.package).not.toHaveProperty('satProductCode');
    expect(body.package).not.toHaveProperty('satUnitCode');
  });
});

describe('EnviosPerrosLabelProvider.purchase', () => {
  it('POSTs /v3/labels and maps the documented 201 answer', async () => {
    const { fetch, provider } = setup();
    const label = await provider.purchase(REQUEST);
    expect(label).toEqual({
      providerShipmentId: '0010000000112720015435',
      trackingNumber: '0010000000112720015435',
      trackingUrl: null,
      costCents: 15000,
      insuranceCostCents: 2500,
      policyNumber: 'POL-123456',
    });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${STAGING}/v3/labels`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(
      toEnviosPerrosLabelRequest(REQUEST),
    );
  });

  it.each([
    [
      'insufficient balance',
      {
        message:
          'Saldo insuficiente (20 MXN) para procesar la orden con costo de 155 MXN.',
      },
      'PROVIDER_INSUFFICIENT_BALANCE',
    ],
    [
      'validation',
      {
        message: 'El campo destination.name es obligatorio.',
        errors: {
          'destination.name': ['El campo destination.name es obligatorio.'],
        },
      },
      'PROVIDER_VALIDATION',
    ],
    [
      'insurance RFC',
      {
        message:
          'El RFC de origen es obligatorio para el seguro cuando el beneficiario es el remitente.',
        errors: {
          'origin.rfc': [
            'El RFC de origen es obligatorio para el seguro cuando el beneficiario es el remitente.',
          ],
        },
      },
      'INSURANCE_RFC_REQUIRED',
    ],
    [
      'unavailable service',
      {
        message:
          'El servicio solicitado no está disponible para los códigos postales proporcionados.',
      },
      'PROVIDER_VALIDATION',
    ],
  ])('422 %s → definite rejection %s', async (_name, body, code) => {
    const { provider } = setup(
      STAGING,
      DEV_GUARD,
      jest.fn().mockResolvedValue(jsonResponse(422, body)),
    );
    const error = (await provider
      .purchase(REQUEST)
      .catch((e: unknown) => e)) as ProviderPurchaseRejectedError;
    expect(error).toBeInstanceOf(ProviderPurchaseRejectedError);
    expect(error.code).toBe(code);
    if (code === 'PROVIDER_VALIDATION') {
      expect(error.details.message).toBe(body.message);
      expect(error.details.fields).toEqual('errors' in body ? body.errors : {});
    }
    if (code === 'INSURANCE_RFC_REQUIRED') {
      expect(error.details.beneficiary).toBe('sender');
    }
  });

  it('401 → PROVIDER_AUTH_FAILED (definite)', async () => {
    const { provider } = setup(
      STAGING,
      DEV_GUARD,
      jest
        .fn()
        .mockResolvedValue(jsonResponse(401, { message: 'Unauthenticated.' })),
    );
    await expect(provider.purchase(REQUEST)).rejects.toMatchObject({
      name: 'ProviderPurchaseRejectedError',
      code: 'PROVIDER_AUTH_FAILED',
    });
  });

  it('403 account limitation → PROVIDER_VALIDATION with the provider message', async () => {
    const { provider } = setup(
      STAGING,
      DEV_GUARD,
      jest.fn().mockResolvedValue(
        jsonResponse(403, {
          message: 'Tu cuenta tiene una limitación de seguridad.',
        }),
      ),
    );
    await expect(provider.purchase(REQUEST)).rejects.toMatchObject({
      code: 'PROVIDER_VALIDATION',
      details: {
        message: 'Tu cuenta tiene una limitación de seguridad.',
        fields: {},
      },
    });
  });

  it.each([
    [
      '500',
      () =>
        Promise.resolve(
          jsonResponse(500, { message: 'No fue posible procesar la orden.' }),
        ),
    ],
    [
      '503 without body',
      () => Promise.resolve(new Response('', { status: 503 })),
    ],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    // T4 verify D4 — a request timeout / conflict may hide a created label.
    [
      '408 request timeout',
      () => Promise.resolve(jsonResponse(408, { message: 'Request Timeout' })),
    ],
    [
      '409 conflict',
      () => Promise.resolve(jsonResponse(409, { message: 'Conflict' })),
    ],
    [
      '201 without tracking number',
      () => Promise.resolve(jsonResponse(201, { total: 175 })),
    ],
    [
      '201 malformed JSON',
      () => Promise.resolve(new Response('<html>', { status: 201 })),
    ],
  ])(
    '%s → UNKNOWN outcome (never a definite failure)',
    async (_name, answer) => {
      const { provider } = setup(
        STAGING,
        DEV_GUARD,
        jest.fn().mockImplementation(answer),
      );
      await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
        ProviderPurchaseUnknownError,
      );
    },
  );

  it('timeout → UNKNOWN outcome', async () => {
    const fetch = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const client = new EnviosPerrosClient({
      baseUrl: STAGING,
      apiToken: 't',
      requestTimeoutMs: 10_000,
      // The purchase is bounded by the money-moving timeout (Log L37).
      labelTimeoutMs: 5,
      fetch,
    });
    const provider = new EnviosPerrosLabelProvider(client, STAGING, DEV_GUARD);
    await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
      ProviderPurchaseUnknownError,
    );
  });
});

describe('EnviosPerrosLabelProvider documents', () => {
  const lookup = {
    providerShipmentId: 'TN1',
    trackingNumber: 'TN1',
    labelFormat: 'thermal_4x6' as const,
  };

  it.each([
    ['thermal_4x6', 'thermal'],
    ['letter', 'letter'],
  ] as const)(
    'downloads the %s label as documentSize=%s',
    async (format, size) => {
      const fetch = jest
        .fn()
        .mockResolvedValue(
          jsonResponse(200, { document: PDF.toString('base64') }),
        );
      const { provider } = setup(STAGING, DEV_GUARD, fetch);
      const bytes = await provider.downloadLabel(lookup, format);
      expect(bytes.equals(PDF)).toBe(true);
      expect((fetch.mock.calls[0] as [string, RequestInit])[0]).toBe(
        `${STAGING}/v3/labels/TN1/download?documentSize=${size}`,
      );
    },
  );

  it('reprints in any format (not only the purchased one)', () => {
    const { provider } = setup();
    expect(provider.labelFormats).toEqual({
      purchase: ['thermal_4x6', 'letter'],
      reprint: 'any',
    });
  });

  it('404 label → not available', async () => {
    const { provider } = setup(
      STAGING,
      DEV_GUARD,
      jest
        .fn()
        .mockResolvedValue(jsonResponse(404, { message: 'No encontrado' })),
    );
    await expect(
      provider.downloadLabel(lookup, 'letter'),
    ).rejects.toBeInstanceOf(ProviderDocumentNotAvailableError);
  });

  it('a document that is not a PDF is refused', async () => {
    const { provider } = setup(
      STAGING,
      DEV_GUARD,
      jest.fn().mockResolvedValue(
        jsonResponse(200, {
          document: Buffer.from('nope').toString('base64'),
        }),
      ),
    );
    await expect(provider.downloadLabel(lookup, 'letter')).rejects.toThrow();
  });

  it('downloads the policy from /v3/insurance/{tn}/policy', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValue(
        jsonResponse(200, { document: PDF.toString('base64') }),
      );
    const { provider } = setup(STAGING, DEV_GUARD, fetch);
    const bytes = await provider.downloadPolicy(lookup);
    expect(bytes.equals(PDF)).toBe(true);
    expect((fetch.mock.calls[0] as [string, RequestInit])[0]).toBe(
      `${STAGING}/v3/insurance/TN1/policy`,
    );
  });

  it.each([403, 404])('policy %s → not available', async (status) => {
    const { provider } = setup(
      STAGING,
      DEV_GUARD,
      jest
        .fn()
        .mockResolvedValue(
          jsonResponse(status, { message: 'La póliza no existe.' }),
        ),
    );
    await expect(provider.downloadPolicy(lookup)).rejects.toBeInstanceOf(
      ProviderDocumentNotAvailableError,
    );
  });

  it('has no label listing: findPurchase is always unknown (manual reconcile)', async () => {
    const { fetch, provider } = setup();
    await expect(provider.findPurchase()).resolves.toEqual({ kind: 'unknown' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('declares no required Carta Porte field and insurance support', () => {
    const { provider } = setup();
    expect(provider.requiredCartaPorte).toEqual([]);
    expect(provider.supportsInsurance).toBe(true);
    expect(provider.supportsPickupAtPurchase).toBe(false);
  });

  it('LabelFormatNotSupportedError is never raised for EP', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValue(
        jsonResponse(200, { document: PDF.toString('base64') }),
      );
    const { provider } = setup(STAGING, DEV_GUARD, fetch);
    await expect(
      provider.downloadLabel(
        { ...lookup, labelFormat: 'letter' },
        'thermal_4x6',
      ),
    ).resolves.not.toBeInstanceOf(LabelFormatNotSupportedError);
  });
});
