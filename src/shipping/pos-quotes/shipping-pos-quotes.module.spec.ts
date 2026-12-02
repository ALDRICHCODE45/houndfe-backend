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

  it('T4 (S10): every adapter carries the purchase guard from the env flag', () => {
    const prod = {
      ...SKY,
      SKYDROPX_BASE_URL: 'https://api-pro.skydropx.com',
      ENVIOS_PERROS_API_TOKEN: 'ep-token',
      ENVIOS_PERROS_BASE_URL: 'https://app.enviosperros.com/api',
    };
    const blocked = buildShippingLabelProviders(
      env({ ...prod, NODE_ENV: 'development' }),
      epClient(),
    );
    for (const provider of blocked) {
      expect(() => provider.assertPurchaseAllowed()).toThrow(
        'purchase blocked',
      );
    }
    const flagged = buildShippingLabelProviders(
      env({
        ...prod,
        NODE_ENV: 'development',
        SHIPPING_ALLOW_PRODUCTION_PURCHASES: 'true',
      }),
      epClient(),
    );
    for (const provider of flagged) {
      expect(() => provider.assertPurchaseAllowed()).not.toThrow();
    }
    // The read flag never authorizes purchases.
    const readsOnly = buildShippingLabelProviders(
      env({ ...prod, SHIPPING_ALLOW_PRODUCTION_READS: 'true' }),
      epClient(),
    );
    for (const provider of readsOnly) {
      expect(() => provider.assertPurchaseAllowed()).toThrow();
    }
  });

  it('T4 verify D1: SKYDROPX_LABEL_HOSTS reaches the Skydropx adapter (default when unset); label download bound 15 s', () => {
    const options = (vars: Record<string, string | undefined>) =>
      (
        buildShippingLabelProviders(
          env({ ...SKY, ...vars }),
          null,
        )[0] as unknown as {
          purchaseOptions: {
            labelHosts?: string[] | null;
            fileTimeoutMs: number;
          };
        }
      ).purchaseOptions;
    expect(
      options({ SKYDROPX_LABEL_HOSTS: 'files.skydropx.com, *.cloudfront.net' }),
    ).toMatchObject({
      labelHosts: ['files.skydropx.com', '*.cloudfront.net'],
      fileTimeoutMs: 15_000,
    });
    expect(options({}).labelHosts ?? null).toBeNull();
    expect(
      options({ SKYDROPX_LABEL_HOSTS: '*' }).labelHosts ?? null,
    ).toBeNull();
  });

  it('T5 (S6, S10): every adapter carries the READ guard for tracking (SHIPPING_ALLOW_PRODUCTION_READS)', () => {
    const prod = {
      ...SKY,
      SKYDROPX_BASE_URL: 'https://api-pro.skydropx.com',
      ENVIOS_PERROS_API_TOKEN: 'ep-token',
      ENVIOS_PERROS_BASE_URL: 'https://app.enviosperros.com/api',
    };
    const asTrackers = (vars: Record<string, string | undefined>) =>
      buildShippingLabelProviders(env(vars), epClient()) as unknown as Array<{
        assertReadAllowed(): void;
      }>;
    for (const provider of asTrackers({ ...prod, NODE_ENV: 'development' })) {
      expect(() => provider.assertReadAllowed()).toThrow('read blocked');
    }
    for (const provider of asTrackers({
      ...prod,
      NODE_ENV: 'development',
      SHIPPING_ALLOW_PRODUCTION_READS: 'true',
    })) {
      expect(() => provider.assertReadAllowed()).not.toThrow();
    }
    // The purchase flag never authorizes reads.
    for (const provider of asTrackers({
      ...prod,
      NODE_ENV: 'development',
      SHIPPING_ALLOW_PRODUCTION_PURCHASES: 'true',
    })) {
      expect(() => provider.assertReadAllowed()).toThrow();
    }
    for (const provider of asTrackers({ ...EP, ...SKY })) {
      expect(() => provider.assertReadAllowed()).not.toThrow();
    }
  });

  it('skips Envíos Perros when its client is absent', () => {
    expect(
      buildShippingLabelProviders(env({ ...SKY }), null).map((p) => p.provider),
    ).toEqual(['SKYDROPX']);
  });
});
