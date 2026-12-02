/**
 * pos-orders-shipping / T1 (S2) — provider sources built from the environment.
 */
import type { ConfigService } from '@nestjs/config';
import { EnviosPerrosClient } from './infrastructure/envios-perros/envios-perros.client';
import { buildShippingProviderSources } from './shipping-providers.module';

const env = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

describe('buildShippingProviderSources', () => {
  it('reports both providers not configured with an empty environment', () => {
    const sources = buildShippingProviderSources(env({}), null, 5000);
    expect(
      sources.map(({ provider, baseUrl, webhookConfigured, balance }) => ({
        provider,
        baseUrl,
        webhookConfigured,
        balance,
      })),
    ).toEqual([
      {
        provider: 'ENVIOS_PERROS',
        baseUrl: null,
        webhookConfigured: false,
        balance: null,
      },
      {
        provider: 'SKYDROPX',
        baseUrl: null,
        webhookConfigured: false,
        balance: null,
      },
    ]);
  });

  it('connects each provider from its own variables', () => {
    const values = {
      ENVIOS_PERROS_API_TOKEN: 'ep-token',
      ENVIOS_PERROS_BASE_URL: 'https://staging-app.enviosperros.com/api',
      SKYDROPX_CLIENT_ID: 'id',
      SKYDROPX_CLIENT_SECRET: 'secret',
      SKYDROPX_WEBHOOK_SECRET: 'whsec',
    };
    const client = new EnviosPerrosClient({
      baseUrl: values.ENVIOS_PERROS_BASE_URL,
      apiToken: 'ep-token',
      requestTimeoutMs: 1000,
    });
    const [ep, sky] = buildShippingProviderSources(env(values), client, 5000);
    expect(ep).toMatchObject({
      provider: 'ENVIOS_PERROS',
      baseUrl: 'https://staging-app.enviosperros.com/api',
      webhookConfigured: false,
    });
    expect(typeof ep.balance).toBe('function');
    expect(sky).toMatchObject({
      provider: 'SKYDROPX',
      baseUrl: 'https://api-pro.skydropx.com',
      webhookConfigured: true,
    });
    expect(typeof sky.balance).toBe('function');
  });

  it('reports the Skydropx webhook even without OAuth credentials', () => {
    const [, sky] = buildShippingProviderSources(
      env({ SKYDROPX_WEBHOOK_SECRET: 'whsec' }),
      null,
      5000,
    );
    expect(sky).toMatchObject({ baseUrl: null, webhookConfigured: true });
  });

  it('never leaks a credential into the sources', () => {
    const sources = buildShippingProviderSources(
      env({
        ENVIOS_PERROS_API_TOKEN: 'ep-token',
        SKYDROPX_CLIENT_ID: 'id',
        SKYDROPX_CLIENT_SECRET: 'sky-secret',
        SKYDROPX_WEBHOOK_SECRET: 'whsec',
      }),
      null,
      5000,
    );
    const text = JSON.stringify(sources);
    for (const secret of ['ep-token', 'sky-secret', 'whsec']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('ShippingProvidersModule DI wiring', () => {
  async function compile(values: Record<string, string | undefined>) {
    // Imported lazily so the metadata read stays local to this block.
    const { Test } = await import('@nestjs/testing');
    const { MODULE_METADATA } = await import('@nestjs/common/constants');
    const { ConfigService } = await import('@nestjs/config');
    const { PrismaService } =
      await import('../../shared/prisma/prisma.service');
    const { ShippingProvidersModule, ENVIOS_PERROS_CLIENT } =
      await import('./shipping-providers.module');
    const { ShippingProvidersService } =
      await import('./application/shipping-providers.service');
    const providers = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      ShippingProvidersModule,
    ) as unknown[];
    const moduleRef = await Test.createTestingModule({
      providers: [
        ...(providers as never[]),
        { provide: ConfigService, useValue: env(values) },
        {
          provide: PrismaService,
          useValue: {
            shippingOrigin: {
              findUnique: () => Promise.resolve({ contactEmail: 'a@b.mx' }),
            },
          },
        },
      ],
    }).compile();
    return {
      service: moduleRef.get(ShippingProvidersService),
      client: moduleRef.get<unknown>(ENVIOS_PERROS_CLIENT),
    };
  }

  it('resolves without Envíos Perros: not connected, locations 503', async () => {
    const { service, client } = await compile({});
    expect(client).toBeNull();
    const result = await service.listProviders('t1', false);
    expect(result.providers.map((p) => p.status)).toEqual([
      'not_configured',
      'not_configured',
    ]);
    await expect(service.locations('44630')).rejects.toMatchObject({
      status: 503,
    });
  });

  it('resolves with an Envíos Perros token: connected client', async () => {
    const { service, client } = await compile({
      ENVIOS_PERROS_API_TOKEN: 'ep-token',
    });
    expect(client).toBeInstanceOf(EnviosPerrosClient);
    const result = await service.listProviders('t1', false);
    expect(result.providers[0]).toMatchObject({
      provider: 'ENVIOS_PERROS',
      status: 'connected',
      environment: 'production',
    });
  });
  it('reads NODE_ENV and SHIPPING_ALLOW_PRODUCTION_READS into the read guard (contract §11.6)', async () => {
    const blocked = await compile({
      ENVIOS_PERROS_API_TOKEN: 'ep-token',
      NODE_ENV: 'development',
    });
    await expect(
      blocked.service.listProviders('t1', false),
    ).resolves.toMatchObject({
      warnings: ['PRODUCTION_PROVIDER_IN_NON_PRODUCTION'],
    });
    await expect(blocked.service.locations('44630')).rejects.toMatchObject({
      status: 503,
      response: { details: { reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' } },
    });
    for (const values of [
      { NODE_ENV: 'production' },
      { NODE_ENV: 'development', SHIPPING_ALLOW_PRODUCTION_READS: 'true' },
    ]) {
      const allowed = await compile({
        ENVIOS_PERROS_API_TOKEN: 'ep-token',
        ...values,
      });
      await expect(
        allowed.service.listProviders('t1', false),
      ).resolves.toMatchObject({ warnings: [] });
    }
  });
});
