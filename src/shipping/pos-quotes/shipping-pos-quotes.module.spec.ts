/**
 * pos-orders-shipping / T2 — POS label providers come from the environment
 * only (owner D4) and never reach the bot `SHIPPING_CARRIERS` list.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { EnviosPerrosClient } from '../providers/infrastructure/envios-perros/envios-perros.client';
import { readShippingQuotesConfig } from '../quotes/shipping-quotes.config';
import {
  buildCartaPorteCatalog,
  buildPosSkydropxHttp,
  buildShippingLabelProviders,
  POS_SHIPPING_PROVIDER_TIMEOUT_MS,
  readCartaPorteCatalogOptions,
  readPosQuoteOptions,
} from './shipping-pos-quotes.module';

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

/**
 * Live 2026-12-02 (Log L41) — Envíos Perros `POST /v3/rates` takes ~7–7.6 s
 * on the verified staging account. The POS fan-out gets its own bound so it
 * waits for EP; the bot engine keeps SHIPPING_CARRIER_TIMEOUT_MS.
 */
describe('readPosQuoteOptions (POS_SHIPPING_PROVIDER_TIMEOUT_MS)', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  const timeout = (value: string | undefined, extra = {}) =>
    readPosQuoteOptions(
      env({ POS_SHIPPING_PROVIDER_TIMEOUT_MS: value, ...extra }),
    ).providerTimeoutMs;

  it('defaults to 30 s, independent of SHIPPING_CARRIER_TIMEOUT_MS', () => {
    expect(POS_SHIPPING_PROVIDER_TIMEOUT_MS).toBe(30_000);
    expect(timeout(undefined)).toBe(30_000);
    expect(timeout('  ')).toBe(30_000);
    expect(timeout(undefined, { SHIPPING_CARRIER_TIMEOUT_MS: '15000' })).toBe(
      30_000,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['5000', 5000],
    ['45000', 45_000],
    [' 90000 ', 90_000],
  ])('reads a valid value (%s)', (raw, expected) => {
    expect(timeout(raw)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['4999', '90001', '0', '-30000', '30000.5', '30s', 'abc', '3e4'])(
    'falls back to 30 s with a key-only warning on an invalid value (%s)',
    (raw) => {
      expect(timeout(raw)).toBe(30_000);
      expect(warn).toHaveBeenCalledTimes(1);
      const [[message]] = warn.mock.calls as [[string]];
      expect(message).toContain('POS_SHIPPING_PROVIDER_TIMEOUT_MS');
    },
  );

  it('keeps NODE_ENV and SHIPPING_ALLOW_PRODUCTION_READS', () => {
    expect(
      readPosQuoteOptions(
        env({
          NODE_ENV: 'production',
          SHIPPING_ALLOW_PRODUCTION_READS: 'true',
        }),
      ),
    ).toEqual({
      providerTimeoutMs: 30_000,
      nodeEnv: 'production',
      allowProductionReads: 'true',
    });
    expect(readPosQuoteOptions(env({}))).toEqual({
      providerTimeoutMs: 30_000,
      nodeEnv: null,
      allowProductionReads: null,
    });
  });

  it('never changes the bot engine bound (SHIPPING_CARRIER_TIMEOUT_MS, default 15 s)', () => {
    const values = { POS_SHIPPING_PROVIDER_TIMEOUT_MS: '45000' };
    expect(readShippingQuotesConfig(env(values)).carrierTimeoutMs).toBe(15_000);
    expect(
      readShippingQuotesConfig(
        env({ ...values, SHIPPING_CARRIER_TIMEOUT_MS: '8000' }),
      ).carrierTimeoutMs,
    ).toBe(8000);
  });
});

/** T4 (Log L44) — Carta Porte selectors reuse the POS Skydropx client. */
describe('Carta Porte catalog wiring', () => {
  it('nothing without Skydropx credentials', () => {
    expect(buildPosSkydropxHttp(env({}))).toBeNull();
    expect(buildCartaPorteCatalog(env({}), null)).toBeNull();
    expect(readCartaPorteCatalogOptions(env({}))).toMatchObject({
      baseUrl: null,
    });
  });

  it('the label adapter and the catalog share one Skydropx client', () => {
    const vars = env({ ...SKY, NODE_ENV: 'development' });
    const http = buildPosSkydropxHttp(vars);
    expect(http).not.toBeNull();
    const catalog = buildCartaPorteCatalog(vars, http) as unknown as {
      http: unknown;
    };
    const [label] = buildShippingLabelProviders(
      vars,
      null,
      http,
    ) as unknown as Array<{ http: unknown }>;
    expect(catalog.http).toBe(http);
    expect(label.http).toBe(http);
    expect(readCartaPorteCatalogOptions(vars)).toEqual({
      baseUrl: 'https://sb-pro.skydropx.com',
      nodeEnv: 'development',
      allowProductionReads: null,
    });
  });
});
