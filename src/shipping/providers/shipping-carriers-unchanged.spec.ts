/**
 * pos-orders-shipping / T1 — the Envíos Perros client of slice 1 must NOT
 * reach the bot quote engine: `SHIPPING_CARRIERS` keeps Skydropx (when its
 * credentials exist) and the dev fake only. Envíos Perros joins the list in
 * T6 (owner Q7), together with its `ShippingCarrier` adapter.
 */
import type { ConfigService } from '@nestjs/config';
import { MODULE_METADATA } from '@nestjs/common/constants';
import type { FactoryProvider } from '@nestjs/common';
import { SHIPPING_CARRIERS } from '../quotes/domain/shipping-carrier.port';
import type { ShippingCarrier } from '../quotes/domain/shipping-carrier.port';
import { ShippingQuotesModule } from '../quotes/shipping-quotes.module';
import { readShippingQuotesConfig } from '../quotes/shipping-quotes.config';

const env = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

function carriersFactory(): FactoryProvider['useFactory'] {
  const providers = Reflect.getMetadata(
    MODULE_METADATA.PROVIDERS,
    ShippingQuotesModule,
  ) as unknown[];
  const provider = providers.find(
    (p): p is FactoryProvider =>
      typeof p === 'object' &&
      p !== null &&
      (p as FactoryProvider).provide === SHIPPING_CARRIERS,
  );
  expect(provider).toBeDefined();
  return provider!.useFactory;
}

function carrierNames(values: Record<string, string | undefined>): string[] {
  const config = env(values);
  const carriers = carriersFactory()(
    readShippingQuotesConfig(config),
    config,
  ) as ShippingCarrier[];
  return carriers.map((carrier) => carrier.name);
}

describe('SHIPPING_CARRIERS wiring (bot quotes) is unchanged by slice 1', () => {
  const EP = {
    ENVIOS_PERROS_API_TOKEN: 'ep-token',
    ENVIOS_PERROS_BASE_URL: 'https://staging-app.enviosperros.com/api',
  };

  it('registers no carrier from the Envíos Perros token alone', () => {
    expect(carrierNames({ NODE_ENV: 'production', ...EP })).toEqual([]);
  });

  it('keeps Skydropx as the only real carrier next to an Envíos Perros token', () => {
    expect(
      carrierNames({
        NODE_ENV: 'production',
        SKYDROPX_CLIENT_ID: 'id',
        SKYDROPX_CLIENT_SECRET: 'secret',
        SKYDROPX_WEBHOOK_SECRET: 'whsec',
        ...EP,
      }),
    ).toEqual(['skydropx']);
  });

  it('keeps the dev fake carrier rule as before', () => {
    expect(
      carrierNames({
        NODE_ENV: 'development',
        SHIPPING_FAKE_CARRIER_ENABLED: 'true',
        ...EP,
      }),
    ).toEqual(['fake']);
  });
});
