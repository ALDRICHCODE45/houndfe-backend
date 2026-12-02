/**
 * pos-orders-shipping / T4 (S5, S10) — Skydropx label purchase against the
 * real HTTP client (token cache, limiter) with a MOCKED fetch: never the
 * real API. Shapes from the official OpenAPI (sb-pro.skydropx.com/es-MX/
 * api-docs.json, read 2026-12-02): `POST /api/v1/shipments` (202, JSON:API
 * `data` + `included` packages with tracking_number / label_url),
 * `GET /api/v1/shipments/{id}`, `shipment.printing_format` per shipment,
 * `unique_shipment` replay protection.
 */
import {
  SkydropxHttpClient,
  SkydropxRateLimiter,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import { ProductionPurchaseBlockedError } from '../domain/purchase-guard';
import {
  LabelFormatNotSupportedError,
  ProviderDocumentNotAvailableError,
  ProviderPurchaseRejectedError,
  ProviderLabelPendingError,
  ProviderPurchaseUnknownError,
  toProviderPaymentStatus,
  type PurchaseRequest,
} from '../domain/shipping-label-provider.port';
import {
  readSkydropxShipment,
  SkydropxLabelProvider,
  toSkydropxShipmentRequest,
} from './skydropx-label-provider';
import { SafeDownloadError } from './safe-download-pdf';

const SANDBOX = 'https://sb-pro.skydropx.com';
const PRODUCTION = 'https://api-pro.skydropx.com';
const DEV_GUARD = { nodeEnv: 'development', allowProductionPurchases: null };
const PDF = Buffer.from('%PDF-1.7 skydropx label');

const REQUEST: PurchaseRequest = {
  tenantId: 't1',
  reference: 'shp-1',
  rateRef: { rateId: 'rate-new', quotationId: 'q2' },
  carrier: 'FedEx',
  service: 'Express',
  origin: {
    company: 'Croquetas del Centro',
    name: 'Ana Tienda',
    phone: '5512345678',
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
    neighborhood: 'Providencia 1a Secc',
    municipality: 'Guadalajara',
    state: 'Jalisco',
    postalCode: '44630',
    references: 'Portón negro',
    rfc: null,
  },
  parcel: { weightG: 2500, lengthCm: 30, widthCm: 20, heightCm: 15 },
  contentDescription: 'Alimento para mascotas',
  labelFormat: 'thermal_4x6',
  cartaPorte: {
    satProductCode: '10121800',
    satUnitCode: 'H87',
    packageType: '4G',
  },
  insurance: null,
};

function shipmentBody(
  attributes: Record<string, unknown> = {},
  pkg: Record<string, unknown> | null = {
    tracking_number: '7712345678',
    label_url: 'https://labels.example.test/l.pdf',
    tracking_url_provider: 'https://fedex.example.test/track/7712345678',
  },
) {
  return {
    data: {
      id: 'shp-sky-1',
      type: 'shipment',
      attributes: {
        id: 'shp-sky-1',
        carrier_name: 'fedex',
        workflow_status: 'success',
        payment_status: 'paid',
        total: '158.40',
        master_tracking_number: '7712345678',
        ...attributes,
      },
    },
    included: pkg
      ? [{ id: 'pkg-1', type: 'package', attributes: { id: 'pkg-1', ...pkg } }]
      : [],
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;

function setup(
  options: {
    baseUrl?: string;
    guard?:
      | typeof DEV_GUARD
      | { nodeEnv: string; allowProductionPurchases: string | null };
    create?: Route;
    get?: Route;
    file?: Route;
    deadlineMs?: number;
    labelHosts?: string[] | null;
  } = {},
) {
  const baseUrl = options.baseUrl ?? SANDBOX;
  const fetch = jest.fn((url: string, init: RequestInit) => {
    if (url.endsWith('/api/v1/oauth/token')) {
      return Promise.resolve(
        json(200, { access_token: 'tok', expires_in: 7200 }),
      );
    }
    if (url.endsWith('/api/v1/shipments') && init.method === 'POST') {
      return Promise.resolve(
        (options.create ?? (() => json(202, shipmentBody())))(url, init),
      );
    }
    if (url.includes('/api/v1/shipments/') && init.method === 'GET') {
      return Promise.resolve(
        (options.get ?? (() => json(200, shipmentBody())))(url, init),
      );
    }
    throw new Error(`unexpected ${init.method} ${url}`);
  });
  const fileFetch = jest.fn((url: string, init: RequestInit) =>
    Promise.resolve(
      (options.file ?? (() => new Response(PDF, { status: 200 })))(url, init),
    ),
  );
  const lookupHost = jest.fn((host: string) =>
    Promise.resolve(
      host === 'internal.example.test'
        ? [{ address: '10.0.0.5', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }],
    ),
  );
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
      guard: options.guard ?? DEV_GUARD,
      pollIntervalMs: 1,
      deadlineMs: options.deadlineMs ?? 200,
      fetchFile: fileFetch,
      fileTimeoutMs: 1000,
      ...(options.labelHosts === null
        ? {}
        : { labelHosts: options.labelHosts ?? ['labels.example.test'] }),
      lookupHost: lookupHost,
    },
  );
  return { fetch, fileFetch, lookupHost, provider };
}

describe('SkydropxLabelProvider — purchase guard (S10)', () => {
  it('refuses a production base URL from dev with ZERO HTTP calls (token included)', async () => {
    const { fetch, provider } = setup({ baseUrl: PRODUCTION });
    expect(() => provider.assertPurchaseAllowed()).toThrow(
      ProductionPurchaseBlockedError,
    );
    await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails closed without purchase options', async () => {
    const fetch = jest.fn();
    const http = new SkydropxHttpClient({
      baseUrl: PRODUCTION,
      clientId: 'id',
      clientSecret: 's',
      requestTimeoutMs: 1000,
      fetch,
    });
    const provider = new SkydropxLabelProvider(
      http,
      { pollIntervalMs: 500, deadlineMs: 5000 },
      PRODUCTION,
    );
    await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
      ProductionPurchaseBlockedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('allows production when NODE_ENV=production', async () => {
    const { provider } = setup({
      baseUrl: PRODUCTION,
      guard: { nodeEnv: 'production', allowProductionPurchases: null },
    });
    await expect(provider.purchase(REQUEST)).resolves.toMatchObject({
      trackingNumber: '7712345678',
    });
  });
});

describe('toSkydropxShipmentRequest', () => {
  it('sends rate_id, unique_shipment, printing_format, addresses and Carta Porte', () => {
    expect(toSkydropxShipmentRequest(REQUEST)).toEqual({
      shipment: {
        rate_id: 'rate-new',
        unique_shipment: true,
        printing_format: 'thermal',
        address_from: {
          street1: 'Av. Juárez 123',
          name: 'Ana Tienda',
          company: 'Croquetas del Centro',
          phone: '5512345678',
          email: 'tienda@example.com',
          reference: 'Sin referencias',
          tax_id_number: 'GODE561231GR8',
        },
        address_to: {
          street1: 'Calle 12 456 Int. C',
          name: 'Juan Cliente',
          company: 'Particular',
          phone: '3312345678',
          email: 'juan@example.com',
          reference: 'Portón negro',
        },
        packages: [
          {
            package_number: '1',
            package_protected: false,
            consignment_note: '10121800',
            package_type: '4G',
          },
        ],
      },
    });
  });

  it('letter → printing_format standard', () => {
    expect(
      toSkydropxShipmentRequest({ ...REQUEST, labelFormat: 'letter' }).shipment
        .printing_format,
    ).toBe('standard');
  });
});

describe('SkydropxLabelProvider.purchase', () => {
  it('maps a 202 that already carries the tracking number', async () => {
    const { fetch, provider } = setup();
    await expect(provider.purchase(REQUEST)).resolves.toEqual({
      providerShipmentId: 'shp-sky-1',
      trackingNumber: '7712345678',
      trackingUrl: 'https://fedex.example.test/track/7712345678',
      costCents: 15840,
      insuranceCostCents: null,
      policyNumber: null,
    });
    const create = fetch.mock.calls.find(
      ([url, init]) =>
        url.endsWith('/api/v1/shipments') && init.method === 'POST',
    )!;
    expect(JSON.parse(create[1].body as string)).toEqual(
      toSkydropxShipmentRequest(REQUEST),
    );
  });

  it('polls GET /api/v1/shipments/{id} until the tracking number appears (async label)', async () => {
    let gets = 0;
    const { fetch, provider } = setup({
      create: () =>
        json(
          202,
          shipmentBody(
            { workflow_status: 'pending', master_tracking_number: null },
            { tracking_number: null, label_url: null },
          ),
        ),
      get: () => {
        gets += 1;
        return gets < 3
          ? json(
              200,
              shipmentBody(
                {
                  workflow_status: 'in_progress',
                  master_tracking_number: null,
                },
                { tracking_number: null, label_url: null },
              ),
            )
          : json(200, shipmentBody());
      },
    });
    await expect(provider.purchase(REQUEST)).resolves.toMatchObject({
      providerShipmentId: 'shp-sky-1',
      trackingNumber: '7712345678',
    });
    expect(gets).toBe(3);
    expect(
      fetch.mock.calls.some(([url]) =>
        url.endsWith('/api/v1/shipments/shp-sky-1'),
      ),
    ).toBe(true);
  });

  it('poll bound reached without tracking → UNKNOWN carrying the shipment id', async () => {
    const pending = () =>
      json(
        202,
        shipmentBody(
          { workflow_status: 'pending', master_tracking_number: null },
          { tracking_number: null },
        ),
      );
    const { provider } = setup({
      create: pending,
      get: pending,
      deadlineMs: 20,
    });
    const error = (await provider
      .purchase(REQUEST)
      .catch((e: unknown) => e)) as ProviderPurchaseUnknownError;
    expect(error).toBeInstanceOf(ProviderPurchaseUnknownError);
    expect(error.providerShipmentId).toBe('shp-sky-1');
  });

  it('a shipment that fails with error_detail → definite PROVIDER_VALIDATION', async () => {
    const { provider } = setup({
      create: () =>
        json(
          202,
          shipmentBody(
            {
              workflow_status: 'failed',
              master_tracking_number: null,
              error_detail: {
                error_code: 'ERR_INVALID_ADDRESS',
                error_message: 'La dirección de destino no es válida',
              },
            },
            { tracking_number: null },
          ),
        ),
    });
    // L51 — created then failed: a definite rejection subtype with the id.
    await expect(provider.purchase(REQUEST)).rejects.toMatchObject({
      name: 'ProviderShipmentFailedError',
      code: 'PROVIDER_VALIDATION',
      details: { message: 'La dirección de destino no es válida' },
      providerShipmentId: 'shp-sky-1',
      providerPaymentStatus: 'paid',
    });
  });

  it.each([
    [
      'insufficient credits',
      {
        errors:
          'No tienes los créditos suficientes para este envío. Agrega créditos y continúa.',
      },
      'PROVIDER_INSUFFICIENT_BALANCE',
    ],
    [
      'invalid structure',
      { errors: { consignment_note: ['No puede estar en blanco'] } },
      'PROVIDER_VALIDATION',
    ],
    [
      'rate not found',
      { errors: { rate_id: ['no existe un rate con ese id'] } },
      'PROVIDER_VALIDATION',
    ],
  ])('422 %s → %s (definite)', async (_name, body, code) => {
    const { provider } = setup({ create: () => json(422, body) });
    const error = (await provider
      .purchase(REQUEST)
      .catch((e: unknown) => e)) as ProviderPurchaseRejectedError;
    expect(error).toBeInstanceOf(ProviderPurchaseRejectedError);
    expect(error.code).toBe(code);
    if (code === 'PROVIDER_VALIDATION') {
      expect(error.details.fields).toEqual(body.errors);
    }
  });

  it.each([
    ['500', () => json(500, {})],
    ['409 (unique_shipment: previous request in process)', () => json(409, {})],
    ['408 request timeout (T4 verify D4)', () => json(408, {})],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['202 without data.id', () => json(202, { data: null })],
  ])('%s → UNKNOWN', async (_name, create) => {
    const { provider } = setup({ create: create as Route });
    await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
      ProviderPurchaseUnknownError,
    );
  });

  it('401 twice → PROVIDER_AUTH_FAILED (definite)', async () => {
    const { provider } = setup({ create: () => json(401, {}) });
    await expect(provider.purchase(REQUEST)).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAILED',
    });
  });

  it('declares Carta Porte requirements, no insurance, per-shipment format only', () => {
    const { provider } = setup();
    expect(provider.requiredCartaPorte).toEqual([
      'satProductCode',
      'packageType',
    ]);
    expect(provider.supportsInsurance).toBe(false);
    expect(provider.supportsPickupAtPurchase).toBe(false);
    expect(provider.labelFormats).toEqual({
      purchase: ['thermal_4x6', 'letter'],
      reprint: 'purchased_only',
    });
    expect(provider.downloadPolicy).toBeNull();
  });
});

describe('SkydropxLabelProvider documents + reconcile', () => {
  const lookup = {
    providerShipmentId: 'shp-sky-1',
    trackingNumber: '7712345678',
    labelFormat: 'thermal_4x6' as const,
  };

  it('downloads label_url without sending the API token', async () => {
    const { fileFetch, provider } = setup();
    const bytes = await provider.downloadLabel(lookup, 'thermal_4x6');
    expect(bytes.equals(PDF)).toBe(true);
    const [url, init] = fileFetch.mock.calls[0];
    expect(url).toBe('https://labels.example.test/l.pdf');
    expect(JSON.stringify(init.headers ?? {})).not.toContain('tok');
  });

  const labelAt = (label_url: string) => () =>
    json(200, shipmentBody({}, { tracking_number: '7712345678', label_url }));

  it.each([
    [
      'a host outside the allowlist',
      'https://evil.example.com/l.pdf',
      'HOST_NOT_ALLOWED',
    ],
    ['plain http', 'http://labels.example.test/l.pdf', 'NOT_HTTPS'],
    [
      'the cloud metadata IP',
      'https://169.254.169.254/latest',
      'HOST_NOT_ALLOWED',
    ],
  ])(
    'label_url on %s (%s) → SafeDownloadError %s, never fetched (T4 verify D1)',
    async (_n, url, reason) => {
      const { fileFetch, provider } = setup({ get: labelAt(url) });
      const error = (await provider
        .downloadLabel(lookup, 'thermal_4x6')
        .catch((e: unknown) => e)) as SafeDownloadError;
      expect(error).toBeInstanceOf(SafeDownloadError);
      expect(error.reason).toBe(reason);
      expect(fileFetch).not.toHaveBeenCalled();
    },
  );

  it('label host resolving to a private address → BLOCKED_ADDRESS (DNS checked)', async () => {
    const { fileFetch, lookupHost, provider } = setup({
      labelHosts: ['internal.example.test'],
      get: labelAt('https://internal.example.test/l.pdf'),
    });
    await expect(
      provider.downloadLabel(lookup, 'thermal_4x6'),
    ).rejects.toMatchObject({ reason: 'BLOCKED_ADDRESS' });
    expect(lookupHost).toHaveBeenCalledWith('internal.example.test');
    expect(fileFetch).not.toHaveBeenCalled();
  });

  it('without SKYDROPX_LABEL_HOSTS the default allowlist applies (example host refused)', async () => {
    const { fileFetch, provider } = setup({ labelHosts: null });
    await expect(
      provider.downloadLabel(lookup, 'thermal_4x6'),
    ).rejects.toMatchObject({ reason: 'HOST_NOT_ALLOWED' });
    expect(fileFetch).not.toHaveBeenCalled();
  });

  it('label file 404 → not available; redirects are not followed blindly', async () => {
    const missing = setup({ file: () => new Response('x', { status: 404 }) });
    await expect(
      missing.provider.downloadLabel(lookup, 'thermal_4x6'),
    ).rejects.toBeInstanceOf(ProviderDocumentNotAvailableError);
    const redirected = setup({
      file: () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://evil.example.com/x' },
        }),
    });
    await expect(
      redirected.provider.downloadLabel(lookup, 'thermal_4x6'),
    ).rejects.toMatchObject({ reason: 'HOST_NOT_ALLOWED' });
    expect(redirected.fileFetch).toHaveBeenCalledTimes(1);
    expect(redirected.fileFetch.mock.calls[0][1].redirect).toBe('manual');
  });

  it('another format than the purchased one → LabelFormatNotSupported (no HTTP)', async () => {
    const { fetch, provider } = setup();
    const error = (await provider
      .downloadLabel(lookup, 'letter')
      .catch((e: unknown) => e)) as LabelFormatNotSupportedError;
    expect(error).toBeInstanceOf(LabelFormatNotSupportedError);
    expect(error.supported).toEqual(['thermal_4x6']);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('no label_url yet → not available', async () => {
    const { provider } = setup({
      get: () =>
        json(
          200,
          shipmentBody({}, { tracking_number: '7712345678', label_url: null }),
        ),
    });
    await expect(
      provider.downloadLabel(lookup, 'thermal_4x6'),
    ).rejects.toBeInstanceOf(ProviderDocumentNotAvailableError);
  });

  it('findPurchase by shipment id: tracking present → purchased', async () => {
    const { provider } = setup();
    await expect(provider.findPurchase(lookup)).resolves.toEqual({
      kind: 'purchased',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      label: expect.objectContaining({
        providerShipmentId: 'shp-sky-1',
        trackingNumber: '7712345678',
      }),
    });
  });

  it('findPurchase: failed shipment → not_purchased; pending → unknown', async () => {
    const failed = setup({
      get: () =>
        json(
          200,
          shipmentBody(
            {
              workflow_status: 'failed',
              master_tracking_number: null,
              error_detail: { error_code: 'X' },
            },
            { tracking_number: null },
          ),
        ),
    });
    await expect(failed.provider.findPurchase(lookup)).resolves.toEqual({
      kind: 'not_purchased',
      providerPaymentStatus: 'paid',
    });
    const pending = setup({
      get: () =>
        json(
          200,
          shipmentBody(
            { workflow_status: 'pending', master_tracking_number: null },
            { tracking_number: null },
          ),
        ),
    });
    // S5 async labels (L45): pending + paid + no error = bought, not ready.
    await expect(pending.provider.findPurchase(lookup)).resolves.toEqual({
      kind: 'label_pending',
      providerShipmentId: 'shp-sky-1',
      workflowStatus: 'pending',
    });
    const odd = setup({
      get: () =>
        json(
          200,
          shipmentBody(
            {
              workflow_status: 'pending',
              payment_status: 'pending',
              master_tracking_number: null,
            },
            { tracking_number: null },
          ),
        ),
    });
    await expect(odd.provider.findPurchase(lookup)).resolves.toEqual({
      kind: 'unknown',
    });
  });

  it('findPurchase: a failed shipment carries the provider error text', async () => {
    const failed = setup({
      get: () =>
        json(
          200,
          shipmentBody(
            {
              workflow_status: 'in_progress',
              master_tracking_number: null,
              error_detail: {
                error_code: null,
                error_message: 'La dirección de destino no es válida',
              },
            },
            { tracking_number: null, label_url: null },
          ),
        ),
    });
    await expect(failed.provider.findPurchase(lookup)).resolves.toEqual({
      kind: 'not_purchased',
      message: 'La dirección de destino no es válida',
      providerPaymentStatus: 'paid',
    });
  });

  it.each<[string, unknown, 'paid' | 'refunded' | null]>([
    ['refunded (live L49)', 'refunded', 'refunded'],
    ['paid', 'paid', 'paid'],
    ['upper case PAID', 'PAID', 'paid'],
    ['failed', 'failed', null],
    ['absent', undefined, null],
  ])(
    'findPurchase: a failed shipment carries payment_status %s → providerPaymentStatus',
    async (_name, payment, expected) => {
      const failed = setup({
        get: () =>
          json(
            200,
            shipmentBody(
              {
                workflow_status: 'error',
                payment_status: payment,
                master_tracking_number: null,
                error_detail: {
                  error_code: 'CARRIER_SERVICES_NOT_FOUND',
                  error_message: 'No hay servicios disponibles',
                },
              },
              { tracking_number: null, label_url: null },
            ),
          ),
      });
      await expect(failed.provider.findPurchase(lookup)).resolves.toEqual({
        kind: 'not_purchased',
        message: 'No hay servicios disponibles',
        providerPaymentStatus: expected,
      });
    },
  );

  it('findPurchase: GET failing → unknown (never a failure)', async () => {
    const { provider } = setup({ get: () => json(500, {}) });
    await expect(provider.findPurchase(lookup)).resolves.toEqual({
      kind: 'unknown',
    });
  });

  it('findPurchase without a provider id → unknown (no reference filter in the API)', async () => {
    const { fetch, provider } = setup();
    await expect(
      provider.findPurchase({ ...lookup, providerShipmentId: null }),
    ).resolves.toEqual({ kind: 'unknown' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

/**
 * S5 async labels (Log L45, sandbox 2026-12-02): the shipment classification
 * table. OpenAPI (sb-pro.skydropx.com/es-MX/api-docs.json, read 2026-12-02)
 * documents `workflow_status` / `payment_status` as free strings (examples
 * `pending`, `success`, `completed`; `paid`), `error_detail` as «Detalles del
 * error cuando el envío falla» and `label_url` / `tracking_number` nullable.
 */
describe('toProviderPaymentStatus (FE failure.providerPaymentStatus)', () => {
  it.each<[unknown, 'paid' | 'refunded' | null]>([
    ['refunded', 'refunded'],
    [' Refunded ', 'refunded'],
    ['paid', 'paid'],
    ['PAID', 'paid'],
    ['pending', null],
    ['failed', null],
    ['cancelled', null],
    ['', null],
    [null, null],
    [undefined, null],
    [42, null],
  ])('%p → %p', (raw, expected) => {
    expect(toProviderPaymentStatus(raw)).toBe(expected);
  });
});

describe('readSkydropxShipment — classification (S5, L45)', () => {
  const LABEL = {
    tracking_number: '7712345678',
    label_url: 'https://labels.example.test/l.pdf',
  };
  const NONE = { tracking_number: null, label_url: null };
  const noMaster = { master_tracking_number: null };

  it.each<
    [string, Record<string, unknown>, Record<string, unknown> | null, string]
  >([
    ['tracking + label_url (success)', {}, LABEL, 'ready'],
    [
      'tracking + label_url while workflow still in_progress',
      { workflow_status: 'in_progress' },
      LABEL,
      'ready',
    ],
    [
      'live L45: in_progress + paid, no tracking, package in_creation',
      { workflow_status: 'in_progress', error_detail: null, ...noMaster },
      { ...NONE, tracking_status: 'in_creation' },
      'label_pending',
    ],
    [
      'pending + paid, no tracking',
      { workflow_status: 'pending', ...noMaster },
      NONE,
      'label_pending',
    ],
    [
      'tracking known but label_url not yet',
      { workflow_status: 'in_progress' },
      { tracking_number: '7712345678', label_url: null },
      'label_pending',
    ],
    [
      'workflow failed',
      { workflow_status: 'failed', ...noMaster },
      NONE,
      'failed',
    ],
    [
      'workflow cancelled',
      { workflow_status: 'cancelled', ...noMaster },
      NONE,
      'failed',
    ],
    [
      'workflow canceled (US spelling)',
      { workflow_status: 'canceled', ...noMaster },
      NONE,
      'failed',
    ],
    [
      'error_detail with a message (no code)',
      {
        workflow_status: 'in_progress',
        error_detail: { error_code: null, error_message: 'Sin cobertura' },
        ...noMaster,
      },
      NONE,
      'failed',
    ],
    [
      'payment refunded',
      {
        workflow_status: 'in_progress',
        payment_status: 'refunded',
        ...noMaster,
      },
      NONE,
      'failed',
    ],
    [
      'error_detail object with only nulls is not an error',
      {
        workflow_status: 'in_progress',
        error_detail: { error_code: null, error_message: null },
        ...noMaster,
      },
      NONE,
      'label_pending',
    ],
    [
      'pending but payment not paid',
      { workflow_status: 'pending', payment_status: 'pending', ...noMaster },
      NONE,
      'unknown',
    ],
    [
      'success without tracking',
      { workflow_status: 'success', ...noMaster },
      NONE,
      'unknown',
    ],
    [
      'unknown workflow value',
      { workflow_status: 'mystery', ...noMaster },
      NONE,
      'unknown',
    ],
    [
      'failure signal but a tracking number exists (contradictory)',
      { workflow_status: 'cancelled' },
      LABEL,
      'unknown',
    ],
  ])('%s → %s', (_name, attributes, pkg, kind) => {
    expect(readSkydropxShipment(shipmentBody(attributes, pkg))?.kind).toBe(
      kind,
    );
  });
});

describe('SkydropxLabelProvider.purchase — label pending at the bound (S5, L45)', () => {
  const inProgress = () =>
    json(
      202,
      shipmentBody(
        {
          workflow_status: 'in_progress',
          payment_status: 'paid',
          master_tracking_number: null,
          error_detail: null,
        },
        {
          tracking_number: null,
          label_url: null,
          tracking_status: 'in_creation',
        },
      ),
    );

  it('paid + in progress at the bound → ProviderLabelPendingError (an UNKNOWN subtype) with id + workflow', async () => {
    const { provider } = setup({
      create: inProgress,
      get: inProgress,
      deadlineMs: 20,
    });
    const error = (await provider
      .purchase(REQUEST)
      .catch((e: unknown) => e)) as ProviderLabelPendingError;
    expect(error).toBeInstanceOf(ProviderLabelPendingError);
    // Never-buy-twice: still an uncertain outcome for every caller.
    expect(error).toBeInstanceOf(ProviderPurchaseUnknownError);
    expect(error.providerShipmentId).toBe('shp-sky-1');
    expect(error.workflowStatus).toBe('in_progress');
  });

  it('tracking without label_url keeps polling; label ready later → purchased', async () => {
    let gets = 0;
    const { provider } = setup({
      create: () =>
        json(
          202,
          shipmentBody({}, { tracking_number: '7712345678', label_url: null }),
        ),
      get: () => {
        gets += 1;
        return json(200, shipmentBody());
      },
    });
    await expect(provider.purchase(REQUEST)).resolves.toMatchObject({
      trackingNumber: '7712345678',
    });
    expect(gets).toBe(1);
  });

  it('not paid and not failed at the bound → plain UNKNOWN (not label pending)', async () => {
    const odd = () =>
      json(
        202,
        shipmentBody(
          {
            workflow_status: 'pending',
            payment_status: 'pending',
            master_tracking_number: null,
          },
          { tracking_number: null },
        ),
      );
    const { provider } = setup({ create: odd, get: odd, deadlineMs: 20 });
    const error = await provider.purchase(REQUEST).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderPurchaseUnknownError);
    expect(error).not.toBeInstanceOf(ProviderLabelPendingError);
  });

  it('payment refunded → definite rejection', async () => {
    const refunded = () =>
      json(
        202,
        shipmentBody(
          {
            workflow_status: 'cancelled',
            payment_status: 'refunded',
            master_tracking_number: null,
          },
          { tracking_number: null },
        ),
      );
    const { provider } = setup({ create: refunded });
    await expect(provider.purchase(REQUEST)).rejects.toBeInstanceOf(
      ProviderPurchaseRejectedError,
    );
  });
});

/**
 * T4 / S5 (Log L51) — the shipment was CREATED (POST answered with an id)
 * and then failed during the in-purchase poll: Skydropx may have charged,
 * so the rejection carries the shipment id + mapped payment status (the
 * POS stores both on the FAILED shipment and the refund follow-up picks a
 * `paid` one). A POST 4xx created nothing: no id, no payment status.
 */
describe('SkydropxLabelProvider.purchase — created then failed (S5, L51)', () => {
  const created = () =>
    json(
      202,
      shipmentBody(
        {
          workflow_status: 'in_progress',
          payment_status: 'pending',
          master_tracking_number: null,
          error_detail: null,
        },
        { tracking_number: null, label_url: null },
      ),
    );
  const failedWith = (payment: string | null) => () =>
    json(
      200,
      shipmentBody(
        {
          workflow_status: 'error',
          payment_status: payment,
          master_tracking_number: null,
          error_detail: {
            error_code: 'CARRIER_SERVICES_NOT_FOUND',
            error_message: 'No hay servicios disponibles',
          },
        },
        { tracking_number: null, label_url: null },
      ),
    );

  it.each([
    ['paid', 'paid'],
    ['refunded', 'refunded'],
    [null, null],
  ])(
    'poll sees error with payment_status %s → rejection carries the shipment id + %s',
    async (payment, expected) => {
      const { provider } = setup({
        create: created,
        get: failedWith(payment),
      });
      const error = (await provider
        .purchase(REQUEST)
        .catch((e: unknown) => e)) as ProviderPurchaseRejectedError & {
        providerShipmentId?: unknown;
        providerPaymentStatus?: unknown;
      };
      expect(error).toBeInstanceOf(ProviderPurchaseRejectedError);
      expect(error.code).toBe('PROVIDER_VALIDATION');
      expect(error.details.message).toBe('No hay servicios disponibles');
      expect(error.providerShipmentId).toBe('shp-sky-1');
      expect(error.providerPaymentStatus).toBe(expected);
    },
  );

  it('the POST answer itself already failed (paid) → id + paid too', async () => {
    const { provider } = setup({ create: failedWith('paid') });
    await expect(provider.purchase(REQUEST)).rejects.toMatchObject({
      name: 'ProviderShipmentFailedError',
      providerShipmentId: 'shp-sky-1',
      providerPaymentStatus: 'paid',
    });
  });

  it('POST 422 (nothing created) → no shipment id, no payment status', async () => {
    const { provider } = setup({
      create: () => json(422, { errors: { rate_id: ['no existe'] } }),
    });
    const error = (await provider
      .purchase(REQUEST)
      .catch((e: unknown) => e)) as Record<string, unknown>;
    expect(error).toBeInstanceOf(ProviderPurchaseRejectedError);
    expect(error.name).toBe('ProviderPurchaseRejectedError');
    expect(error.providerShipmentId).toBeUndefined();
    expect(error.providerPaymentStatus).toBeUndefined();
  });
});
