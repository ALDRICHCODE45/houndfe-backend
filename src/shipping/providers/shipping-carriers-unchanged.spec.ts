/**
 * pos-orders-shipping / T1 → T6 (owner Q7: «se usa la que sea más barata,
 * punto») — `SHIPPING_CARRIERS` (the bot's cheapest-quote engine) holds
 * Skydropx when its credentials exist, Envíos Perros when its token exists
 * (T6), and the dev fake only by its explicit rule. The bot response shape
 * does not change; only `option.carrier` / `service` values may.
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

describe('SHIPPING_CARRIERS wiring (bot quotes)', () => {
  const EP = {
    ENVIOS_PERROS_API_TOKEN: 'ep-token',
    ENVIOS_PERROS_BASE_URL: 'https://staging-app.enviosperros.com/api',
  };

  it('T6 (Q7): Envíos Perros joins the bot engine when its token exists', () => {
    expect(carrierNames({ NODE_ENV: 'production', ...EP })).toEqual([
      'envios_perros',
    ]);
  });

  it('T6 (Q7): Skydropx first, then Envíos Perros (ties never depend on order: the engine tie-breaks by name)', () => {
    expect(
      carrierNames({
        NODE_ENV: 'production',
        SKYDROPX_CLIENT_ID: 'id',
        SKYDROPX_CLIENT_SECRET: 'secret',
        SKYDROPX_WEBHOOK_SECRET: 'whsec',
        ...EP,
      }),
    ).toEqual(['skydropx', 'envios_perros']);
  });

  it('without the Envíos Perros token (or with a non-https base URL) only Skydropx', () => {
    expect(
      carrierNames({
        NODE_ENV: 'production',
        SKYDROPX_CLIENT_ID: 'id',
        SKYDROPX_CLIENT_SECRET: 'secret',
      }),
    ).toEqual(['skydropx']);
    expect(
      carrierNames({
        NODE_ENV: 'production',
        SKYDROPX_CLIENT_ID: 'id',
        SKYDROPX_CLIENT_SECRET: 'secret',
        ENVIOS_PERROS_API_TOKEN: 'ep-token',
        ENVIOS_PERROS_BASE_URL: 'http://staging-app.enviosperros.com/api',
      }),
    ).toEqual(['skydropx']);
  });

  it('keeps the dev fake carrier rule as before (after the real carriers)', () => {
    expect(
      carrierNames({
        NODE_ENV: 'development',
        SHIPPING_FAKE_CARRIER_ENABLED: 'true',
        ...EP,
      }),
    ).toEqual(['envios_perros', 'fake']);
    expect(
      carrierNames({
        NODE_ENV: 'development',
        SHIPPING_FAKE_CARRIER_ENABLED: 'true',
      }),
    ).toEqual(['fake']);
  });
});
