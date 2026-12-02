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
  }: {
    origin?: { contactEmail: string | null } | null;
    locations?: LocationsSource | null;
    balanceTimeoutMs?: number;
  } = {},
) {
  const { prisma, findUnique } = prismaWith(origin);
  return {
    svc: new ShippingProvidersService(sources, locations, prisma, {
      balanceTimeoutMs,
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
    const { svc } = service([
      epSource(),
      skySource({
        baseUrl: 'https://api-pro.skydropx.com',
        webhookConfigured: true,
        balance: skyBalance,
      }),
    ]);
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
    const { svc } = service([], { locations: { locations } });
    await expect(svc.locations('44630')).resolves.toEqual({
      zipCode: '44630',
      state: 'Jalisco',
      municipality: 'Guadalajara',
      neighborhoods: ['Providencia 1a Secc', 'Providencia 2a Secc'],
      source: 'ENVIOS_PERROS',
    });
    expect(locations).toHaveBeenCalledWith('44630');
  });

  it('answers an unknown zip code with 200 and no neighborhoods', async () => {
    const { svc } = service([], {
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
      const { svc } = service([], { locations: { locations } });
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
    const { svc } = service([], { locations: null });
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
      const { svc } = service([], {
        locations: { locations: () => Promise.reject(error) },
      });
      const { status, body } = await httpError(svc.locations('44630'));
      expect(status).toBe(503);
      expect(body).toMatchObject({ code: 'LOCATIONS_UNAVAILABLE' });
    },
  );
});
