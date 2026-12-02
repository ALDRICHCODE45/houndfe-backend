/**
 * pos-orders-shipping / T1 (S2, contract §10.1, §10.2, §11.2) — provider
 * status (with optional balance) and Sepomex locations.
 */
import { HttpException } from '@nestjs/common';
import type { PrismaService } from '../../../shared/prisma/prisma.service';
import {
  ShippingProviderError,
  type ProviderBalance,
} from '../domain/shipping-provider';
import {
  ENVIOS_PERROS_CAPABILITIES,
  SKYDROPX_CAPABILITIES,
  ShippingProvidersService,
  type LocationsSource,
  type ShippingProviderSource,
} from './shipping-providers.service';
import { mapEnviosPerrosLocations } from '../infrastructure/envios-perros/envios-perros.client';

const EP_URL = 'https://staging-app.enviosperros.com/api';

function epSource(
  overrides: Partial<ShippingProviderSource> = {},
): ShippingProviderSource {
  return {
    provider: 'ENVIOS_PERROS',
    baseUrl: EP_URL,
    capabilities: ENVIOS_PERROS_CAPABILITIES,
    webhookConfigured: false,
    balance: () => Promise.resolve({ amountCents: 125000, currency: 'MXN' }),
    ...overrides,
  };
}

function skySource(
  overrides: Partial<ShippingProviderSource> = {},
): ShippingProviderSource {
  return {
    provider: 'SKYDROPX',
    baseUrl: null,
    capabilities: SKYDROPX_CAPABILITIES,
    webhookConfigured: false,
    balance: null,
    ...overrides,
  };
}

function prismaWith(origin: { contactEmail: string | null } | null) {
  const findUnique = jest.fn().mockResolvedValue(origin);
  return {
    prisma: { shippingOrigin: { findUnique } } as unknown as PrismaService,
    findUnique,
  };
}

function service(
  sources: ShippingProviderSource[],
  {
    origin = { contactEmail: 'tienda@example.com' },
    locations = null,
    balanceTimeoutMs = 5000,
    nodeEnv = 'test',
    allowProductionReads,
  }: {
    origin?: { contactEmail: string | null } | null;
    locations?: LocationsSource | null;
    balanceTimeoutMs?: number;
    nodeEnv?: string;
    allowProductionReads?: string;
  } = {},
) {
  const { prisma, findUnique } = prismaWith(origin);
  return {
    svc: new ShippingProvidersService(sources, locations, prisma, {
      balanceTimeoutMs,
      nodeEnv,
      allowProductionReads,
    }),
    findUnique,
  };
}

async function httpError(promise: Promise<unknown>) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HttpException);
  const http = error as HttpException;
  return { status: http.getStatus(), body: http.getResponse() };
}

describe('ShippingProvidersService.listProviders', () => {
  it('reports both providers exactly as contract §10.1, without balance by default', async () => {
    const balance = jest.fn();
    const { svc } = service([epSource({ balance }), skySource()]);
    await expect(svc.listProviders('tenant-1', false)).resolves.toEqual({
      providers: [
        {
          provider: 'ENVIOS_PERROS',
          status: 'connected',
          environment: 'staging',
          capabilities: {
            quote: true,
            label: true,
            track: true,
            cancel: true,
            pickup: true,
            insurance: true,
            webhooks: false,
          },
          // T4 — any format, reprint in the other one too.
          labelFormats: { purchase: ['thermal_4x6', 'letter'], reprint: 'any' },
          webhookConfigured: false,
          balance: null,
          balanceError: null,
        },
        {
          provider: 'SKYDROPX',
          status: 'not_configured',
          environment: null,
          capabilities: {
            quote: true,
            label: true,
            track: true,
            cancel: true,
            pickup: true,
            insurance: true,
            webhooks: true,
          },
          // T4 — chosen per shipment at purchase; one label_url per label.
          labelFormats: {
            purchase: ['thermal_4x6', 'letter'],
            reprint: 'purchased_only',
          },
          webhookConfigured: false,
          balance: null,
          balanceError: null,
        },
      ],
      warnings: [],
    });
    expect(balance).not.toHaveBeenCalled();
  });

  it('asks each connected provider for its balance with ?withBalance=true', async () => {
    const skyBalance = jest
      .fn<Promise<ProviderBalance>, [AbortSignal]>()
      .mockResolvedValue({ amountCents: 900, currency: 'MXN' });
    const { svc } = service(
      [
        epSource(),
        skySource({
          baseUrl: 'https://api-pro.skydropx.com',
          webhookConfigured: true,
          balance: skyBalance,
        }),
      ],
      { allowProductionReads: 'true' },
    );
    const result = await svc.listProviders('tenant-1', true);
    expect(result.providers[0]).toMatchObject({
      balance: { amountCents: 125000, currency: 'MXN' },
      balanceError: null,
    });
    expect(result.providers[1]).toMatchObject({
      status: 'connected',
      environment: 'production',
      webhookConfigured: true,
      balance: { amountCents: 900, currency: 'MXN' },
      balanceError: null,
    });
    expect(skyBalance.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
  });

  it('never asks a provider that is not configured', async () => {
    const balance = jest.fn();
    const { svc } = service([skySource({ balance })]);
    const result = await svc.listProviders('tenant-1', true);
    expect(balance).not.toHaveBeenCalled();
    expect(result.providers[0]).toMatchObject({
      balance: null,
      balanceError: null,
    });
  });

  it('answers balance null without error for a provider with no balance endpoint', async () => {
    const { svc } = service([epSource({ balance: null })]);
    const result = await svc.listProviders('tenant-1', true);
    expect(result.providers[0]).toMatchObject({
      balance: null,
      balanceError: null,
    });
  });

  it.each([
    [
      new ShippingProviderError('PROVIDER_AUTH_FAILED', 'x'),
      'PROVIDER_AUTH_FAILED',
    ],
    [new ShippingProviderError('PROVIDER_ERROR', 'x'), 'PROVIDER_ERROR'],
    [new ShippingProviderError('PROVIDER_TIMEOUT', 'x'), 'PROVIDER_TIMEOUT'],
    [new Error('anything'), 'PROVIDER_ERROR'],
  ])(
    'turns a balance failure (%s) into balance null + balanceError %s',
    async (error, code) => {
      const { svc } = service([
        epSource({ balance: () => Promise.reject(error) }),
      ]);
      const result = await svc.listProviders('tenant-1', true);
      expect(result.providers[0]).toMatchObject({
        status: 'connected',
        balance: null,
        balanceError: code,
      });
    },
  );

  it('gives up a balance after balanceTimeoutMs, aborts it, and still answers', async () => {
    let seen: AbortSignal | undefined;
    const { svc } = service(
      [
        epSource({
          balance: (signal) => {
            seen = signal;
            return new Promise<ProviderBalance>(() => undefined);
          },
        }),
      ],
      { balanceTimeoutMs: 20 },
    );
    const result = await svc.listProviders('tenant-1', true);
    expect(result.providers[0]).toMatchObject({
      balance: null,
      balanceError: 'PROVIDER_TIMEOUT',
    });
    expect(seen?.aborted).toBe(true);
  });

  it('defaults the balance timeout to 5 s (contract §10.1)', () => {
    expect(ShippingProvidersService.DEFAULT_BALANCE_TIMEOUT_MS).toBe(5000);
  });

  describe('warnings (contract §11.2)', () => {
    it('adds ORIGIN_CONTACT_EMAIL_MISSING when the origin has no contactEmail', async () => {
      const { svc, findUnique } = service([epSource()], {
        origin: { contactEmail: null },
      });
      const result = await svc.listProviders('tenant-1', false);
      expect(result.warnings).toEqual(['ORIGIN_CONTACT_EMAIL_MISSING']);
      expect(findUnique).toHaveBeenCalledWith({
        where: { tenantId: 'tenant-1' },
        select: { contactEmail: true },
      });
    });

    it('adds it when the tenant has no shipping origin at all', async () => {
      const { svc } = service([epSource()], { origin: null });
      await expect(svc.listProviders('tenant-1', false)).resolves.toMatchObject(
        { warnings: ['ORIGIN_CONTACT_EMAIL_MISSING'] },
      );
    });

    it('is empty when the origin has a contactEmail', async () => {
      const { svc } = service([epSource()], {
        origin: { contactEmail: 'tienda@example.com' },
      });
      await expect(svc.listProviders('tenant-1', false)).resolves.toMatchObject(
        { warnings: [] },
      );
    });

    it('is empty without a tenant (super admin without tenant context)', async () => {
      const { svc, findUnique } = service([epSource()], { origin: null });
      await expect(svc.listProviders(null, false)).resolves.toMatchObject({
        warnings: [],
      });
      expect(findUnique).not.toHaveBeenCalled();
    });
  });
});

describe('ShippingProvidersService.locations', () => {
  const ROWS = [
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
    {
      zipCode: '44630',
      neighborhood: 'Providencia 1a Secc',
      municipality: 'Guadalajara',
      state: 'Jalisco',
    },
  ];

  it('answers contract §10.2 from Envíos Perros, without duplicate colonias', async () => {
    const locations = jest.fn().mockResolvedValue(ROWS);
    const { svc } = service([epSource()], { locations: { locations } });
    await expect(svc.locations('44630')).resolves.toEqual({
      zipCode: '44630',
      state: 'Jalisco',
      municipality: 'Guadalajara',
      neighborhoods: ['Providencia 1a Secc', 'Providencia 2a Secc'],
      source: 'ENVIOS_PERROS',
    });
    expect(locations).toHaveBeenCalledWith('44630');
  });

  it('live staging 06700 (3 identical Roma Norte rows, 2026-12-01) → one colonia', async () => {
    const raw = [1, 2, 3].map(() => ({
      zipCode: '06700',
      state: 'Ciudad de México',
      city: 'Cuauhtemoc',
      neighborhood: 'Roma Norte',
    }));
    const { svc } = service([epSource()], {
      locations: {
        locations: () =>
          Promise.resolve(mapEnviosPerrosLocations(raw, '06700')),
      },
    });
    await expect(svc.locations('06700')).resolves.toEqual({
      zipCode: '06700',
      state: 'Ciudad de México',
      municipality: 'Cuauhtemoc',
      neighborhoods: ['Roma Norte'],
      source: 'ENVIOS_PERROS',
    });
  });

  it('answers an unknown zip code with 200 and no neighborhoods', async () => {
    const { svc } = service([epSource()], {
      locations: { locations: () => Promise.resolve([]) },
    });
    await expect(svc.locations('99999')).resolves.toEqual({
      zipCode: '99999',
      state: null,
      municipality: null,
      neighborhoods: [],
      source: 'ENVIOS_PERROS',
    });
  });

  it.each([undefined, '', '4463', '446300', '44a30', ' 44630', ['44630']])(
    'rejects zip code %j with 400 ZIP_CODE_INVALID before calling the provider',
    async (zip) => {
      const locations = jest.fn();
      const { svc } = service([epSource()], { locations: { locations } });
      const { status, body } = await httpError(svc.locations(zip));
      expect(status).toBe(400);
      expect(body).toMatchObject({
        statusCode: 400,
        error: 'ZIP_CODE_INVALID',
        code: 'ZIP_CODE_INVALID',
      });
      expect(locations).not.toHaveBeenCalled();
    },
  );

  it('answers 503 LOCATIONS_UNAVAILABLE when Envíos Perros is not connected', async () => {
    const { svc } = service([epSource()], { locations: null });
    const { status, body } = await httpError(svc.locations('44630'));
    expect(status).toBe(503);
    expect(body).toMatchObject({
      statusCode: 503,
      error: 'LOCATIONS_UNAVAILABLE',
      code: 'LOCATIONS_UNAVAILABLE',
    });
  });

  it.each([
    new ShippingProviderError('PROVIDER_AUTH_FAILED', 'x'),
    new ShippingProviderError('PROVIDER_TIMEOUT', 'x'),
    new Error('network'),
  ])(
    'answers 503 LOCATIONS_UNAVAILABLE when the provider fails (%s)',
    async (error) => {
      const { svc } = service([epSource()], {
        locations: { locations: () => Promise.reject(error) },
      });
      const { status, body } = await httpError(svc.locations('44630'));
      expect(status).toBe(503);
      expect(body).toMatchObject({ code: 'LOCATIONS_UNAVAILABLE' });
    },
  );
});

describe('ShippingProvidersService production read guard (contract §11.6)', () => {
  const SKY_PROD = 'https://api-pro.skydropx.com';
  const SKY_PROD_ALT = 'https://pro.skydropx.com';
  const SKY_SANDBOX = 'https://sb-pro.skydropx.com';
  const EP_PROD = 'https://app.enviosperros.com/api';
  const EP_CUSTOM = 'https://ep.example.com/api';
  const MONEY = { amountCents: 900, currency: 'MXN' };

  function balanceFake() {
    return jest
      .fn<Promise<ProviderBalance>, [AbortSignal]>()
      .mockResolvedValue(MONEY);
  }

  describe('GET /shipping/providers', () => {
    it('skips the balance call of a production provider in a non-production process', async () => {
      const skyBalance = balanceFake();
      const epBalance = balanceFake();
      const { svc } = service(
        [
          epSource({ balance: epBalance }),
          skySource({ baseUrl: SKY_PROD, balance: skyBalance }),
        ],
        { nodeEnv: 'development' },
      );
      const result = await svc.listProviders('tenant-1', true);
      expect(skyBalance).toHaveBeenCalledTimes(0);
      expect(epBalance).toHaveBeenCalledTimes(1);
      expect(result.providers[1]).toMatchObject({
        provider: 'SKYDROPX',
        status: 'connected',
        environment: 'production',
        balance: null,
        balanceError: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
      });
      expect(result.providers[0]).toMatchObject({
        environment: 'staging',
        balance: MONEY,
        balanceError: null,
      });
      expect(result.warnings).toEqual([
        'PRODUCTION_PROVIDER_IN_NON_PRODUCTION',
      ]);
    });

    it('adds the warning once when both providers are production, and blocks both', async () => {
      const skyBalance = balanceFake();
      const epBalance = balanceFake();
      const { svc } = service(
        [
          epSource({ baseUrl: EP_PROD, balance: epBalance }),
          skySource({ baseUrl: SKY_PROD, balance: skyBalance }),
        ],
        { nodeEnv: 'development', origin: { contactEmail: null } },
      );
      const result = await svc.listProviders('tenant-1', true);
      expect(skyBalance).toHaveBeenCalledTimes(0);
      expect(epBalance).toHaveBeenCalledTimes(0);
      expect(result.warnings).toEqual([
        'ORIGIN_CONTACT_EMAIL_MISSING',
        'PRODUCTION_PROVIDER_IN_NON_PRODUCTION',
      ]);
      for (const view of result.providers) {
        expect(view).toMatchObject({
          status: 'connected',
          environment: 'production',
          balance: null,
          balanceError: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
        });
      }
    });

    it('blocks the pro.skydropx.com production host too', async () => {
      const skyBalance = balanceFake();
      const { svc } = service(
        [skySource({ baseUrl: SKY_PROD_ALT, balance: skyBalance })],
        { nodeEnv: 'development' },
      );
      const result = await svc.listProviders('tenant-1', true);
      expect(skyBalance).toHaveBeenCalledTimes(0);
      expect(result.providers[0]).toMatchObject({
        environment: 'production',
        balanceError: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
      });
      expect(result.warnings).toEqual([
        'PRODUCTION_PROVIDER_IN_NON_PRODUCTION',
      ]);
    });

    it('treats a custom host as production', async () => {
      const epBalance = balanceFake();
      const { svc } = service(
        [epSource({ baseUrl: EP_CUSTOM, balance: epBalance })],
        { nodeEnv: 'development' },
      );
      const result = await svc.listProviders('tenant-1', true);
      expect(epBalance).toHaveBeenCalledTimes(0);
      expect(result.providers[0]).toMatchObject({
        environment: 'custom',
        balanceError: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
      });
      expect(result.warnings).toEqual([
        'PRODUCTION_PROVIDER_IN_NON_PRODUCTION',
      ]);
    });

    it('warns without balance too, and never calls the provider', async () => {
      const skyBalance = balanceFake();
      const { svc } = service(
        [skySource({ baseUrl: SKY_PROD, balance: skyBalance })],
        { nodeEnv: 'development' },
      );
      const result = await svc.listProviders('tenant-1', false);
      expect(skyBalance).toHaveBeenCalledTimes(0);
      expect(result.providers[0]).toMatchObject({
        status: 'connected',
        environment: 'production',
        balance: null,
        balanceError: null,
      });
      expect(result.warnings).toEqual([
        'PRODUCTION_PROVIDER_IN_NON_PRODUCTION',
      ]);
    });

    it('fails closed when nodeEnv and the flag are not given', async () => {
      const skyBalance = balanceFake();
      const prisma = prismaWith({ contactEmail: 'a@b.mx' }).prisma;
      const svc = new ShippingProvidersService(
        [skySource({ baseUrl: SKY_PROD, balance: skyBalance })],
        null,
        prisma,
        { balanceTimeoutMs: 5000 },
      );
      const result = await svc.listProviders('tenant-1', true);
      expect(skyBalance).toHaveBeenCalledTimes(0);
      expect(result.providers[0]).toMatchObject({
        balanceError: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
      });
    });

    it('does not warn for a production provider that is not configured', async () => {
      const { svc } = service([epSource(), skySource({ baseUrl: null })], {
        nodeEnv: 'development',
      });
      const result = await svc.listProviders('tenant-1', true);
      expect(result.warnings).toEqual([]);
    });

    it.each([
      ['SHIPPING_ALLOW_PRODUCTION_READS=true', 'development', 'true'],
      ['NODE_ENV=production', 'production', undefined],
    ])(
      'calls a production provider with %s, without the warning',
      async (_label, nodeEnv, allowProductionReads) => {
        const skyBalance = balanceFake();
        const { svc } = service(
          [skySource({ baseUrl: SKY_PROD, balance: skyBalance })],
          { nodeEnv, allowProductionReads },
        );
        const result = await svc.listProviders('tenant-1', true);
        expect(skyBalance).toHaveBeenCalledTimes(1);
        expect(result.providers[0]).toMatchObject({
          environment: 'production',
          balance: MONEY,
          balanceError: null,
        });
        expect(result.warnings).toEqual([]);
      },
    );

    it('calls a staging (sandbox) provider in a non-production process', async () => {
      const skyBalance = balanceFake();
      const { svc } = service(
        [skySource({ baseUrl: SKY_SANDBOX, balance: skyBalance })],
        { nodeEnv: 'development' },
      );
      const result = await svc.listProviders('tenant-1', true);
      expect(skyBalance).toHaveBeenCalledTimes(1);
      expect(result.providers[0]).toMatchObject({
        environment: 'staging',
        balance: MONEY,
      });
      expect(result.warnings).toEqual([]);
    });

    it.each(['TRUE', '1', 'yes'])(
      'keeps blocking with flag %j (only "true" enables)',
      async (allowProductionReads) => {
        const skyBalance = balanceFake();
        const { svc } = service(
          [skySource({ baseUrl: SKY_PROD, balance: skyBalance })],
          { nodeEnv: 'development', allowProductionReads },
        );
        await svc.listProviders('tenant-1', true);
        expect(skyBalance).toHaveBeenCalledTimes(0);
      },
    );
  });

  describe('GET /shipping/locations', () => {
    const ROW = {
      zipCode: '44630',
      neighborhood: 'Providencia 1a Secc',
      municipality: 'Guadalajara',
      state: 'Jalisco',
    };

    it.each([EP_PROD, EP_CUSTOM])(
      'answers 503 LOCATIONS_UNAVAILABLE without calling Envíos Perros at %s in a non-production process',
      async (baseUrl) => {
        const locations = jest.fn().mockResolvedValue([ROW]);
        const { svc } = service([epSource({ baseUrl })], {
          locations: { locations },
          nodeEnv: 'development',
        });
        const { status, body } = await httpError(svc.locations('44630'));
        expect(status).toBe(503);
        expect(body).toMatchObject({
          statusCode: 503,
          error: 'LOCATIONS_UNAVAILABLE',
          code: 'LOCATIONS_UNAVAILABLE',
          details: { reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' },
        });
        expect(locations).toHaveBeenCalledTimes(0);
      },
    );

    it('still validates the zip code first (400 beats the guard)', async () => {
      const locations = jest.fn();
      const { svc } = service([epSource({ baseUrl: EP_PROD })], {
        locations: { locations },
        nodeEnv: 'development',
      });
      const { status } = await httpError(svc.locations('4463'));
      expect(status).toBe(400);
      expect(locations).toHaveBeenCalledTimes(0);
    });

    it.each([
      ['SHIPPING_ALLOW_PRODUCTION_READS=true', 'development', 'true'],
      ['NODE_ENV=production', 'production', undefined],
    ])(
      'calls production Envíos Perros with %s',
      async (_label, nodeEnv, allowProductionReads) => {
        const locations = jest.fn().mockResolvedValue([ROW]);
        const { svc } = service([epSource({ baseUrl: EP_PROD })], {
          locations: { locations },
          nodeEnv,
          allowProductionReads,
        });
        await expect(svc.locations('44630')).resolves.toMatchObject({
          neighborhoods: ['Providencia 1a Secc'],
        });
        expect(locations).toHaveBeenCalledTimes(1);
      },
    );

    it('calls staging Envíos Perros in a non-production process', async () => {
      const locations = jest.fn().mockResolvedValue([ROW]);
      const { svc } = service([epSource()], {
        locations: { locations },
        nodeEnv: 'development',
      });
      await svc.locations('44630');
      expect(locations).toHaveBeenCalledTimes(1);
    });
  });
});
