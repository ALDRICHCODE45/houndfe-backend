/**
 * pos-orders-shipping / T2 — POS label providers come from the environment
 * only (owner D4) and never reach the bot `SHIPPING_CARRIERS` list.
 */
import type { ConfigService } from '@nestjs/config';
import { EnviosPerrosClient } from '../providers/infrastructure/envios-perros/envios-perros.client';
import { buildShippingLabelProviders } from './shipping-pos-quotes.module';

const env = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

const EP = {
  ENVIOS_PERROS_API_TOKEN: 'ep-token',
  ENVIOS_PERROS_BASE_URL: 'https://staging-app.enviosperros.com/api/v3',
};
const SKY = {
  SKYDROPX_CLIENT_ID: 'id',
  SKYDROPX_CLIENT_SECRET: 'secret',
  SKYDROPX_BASE_URL: 'https://sb-pro.skydropx.com',
};

const epClient = () =>
  new EnviosPerrosClient({
    baseUrl: 'https://staging-app.enviosperros.com/api',
    apiToken: 'ep-token',
    requestTimeoutMs: 1000,
    fetch: () => Promise.reject(new Error('never called')),
  });

describe('buildShippingLabelProviders', () => {
  it('registers nothing without credentials', () => {
    expect(buildShippingLabelProviders(env({}), null)).toEqual([]);
  });

  it('registers each configured provider with its validated base URL', () => {
    const providers = buildShippingLabelProviders(
      env({ ...EP, ...SKY }),
      epClient(),
    );
    expect(providers.map((p) => [p.provider, p.baseUrl])).toEqual([
      ['SKYDROPX', 'https://sb-pro.skydropx.com'],
      ['ENVIOS_PERROS', 'https://staging-app.enviosperros.com/api'],
    ]);
  });

  it('skips Envíos Perros when its client is absent', () => {
    expect(
      buildShippingLabelProviders(env({ ...SKY }), null).map((p) => p.provider),
    ).toEqual(['SKYDROPX']);
  });
});
