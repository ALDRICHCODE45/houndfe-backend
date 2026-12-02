/**
 * ShippingProvidersModule — pos-orders-shipping / T1 (S2).
 *
 * Provider status (`GET /shipping/providers`) and Sepomex locations
 * (`GET /shipping/locations`). Wires the Envíos Perros client (when
 * ENVIOS_PERROS_API_TOKEN is present) and a Skydropx client used only for
 * the credits balance. Nothing here touches `SHIPPING_CARRIERS`: since T6
 * (owner Q7) Envíos Perros joins the bot engine from `ShippingQuotesModule`
 * with its own client.
 * NODE_ENV and SHIPPING_ALLOW_PRODUCTION_READS feed the production read guard
 * (contract §11.6).
 */
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import {
  SkydropxHttpClient,
  SkydropxRateLimiter,
} from '../quotes/infrastructure/skydropx/skydropx-http.client';
import {
  readSkydropxConfig,
  readSkydropxWebhookSecret,
  SKYDROPX_MIN_REQUEST_INTERVAL_MS,
} from '../quotes/infrastructure/skydropx/skydropx.config';
import { readShippingQuotesConfig } from '../quotes/shipping-quotes.config';
import {
  ENVIOS_PERROS_CAPABILITIES,
  SHIPPING_LOCATIONS_SOURCE,
  SHIPPING_PROVIDER_SOURCES,
  SHIPPING_PROVIDERS_OPTIONS,
  SKYDROPX_CAPABILITIES,
  ShippingProvidersService,
  type LocationsSource,
  type ShippingProviderSource,
  type ShippingProvidersOptions,
} from './application/shipping-providers.service';
import { EnviosPerrosClient } from './infrastructure/envios-perros/envios-perros.client';
import { readEnviosPerrosConfig } from './infrastructure/envios-perros/envios-perros.config';
import { fetchSkydropxBalance } from './infrastructure/skydropx-balance';
import { ShippingProvidersController } from './presentation/shipping-providers.controller';

export const ENVIOS_PERROS_CLIENT = Symbol('ENVIOS_PERROS_CLIENT');

export function buildShippingProviderSources(
  env: ConfigService,
  enviosPerros: EnviosPerrosClient | null,
  balanceTimeoutMs: number,
): ShippingProviderSource[] {
  const ep = readEnviosPerrosConfig(env);
  const skydropx = readSkydropxConfig(
    env,
    readShippingQuotesConfig(env).carrierTimeoutMs,
  );
  // A separate client from the quote carrier: own token cache and limiter.
  // Balance reads are rare (settings screen), so the shared 2 req/s account
  // limit is not a concern in v1.
  const skydropxHttp = skydropx
    ? new SkydropxHttpClient({
        baseUrl: skydropx.baseUrl,
        clientId: skydropx.clientId,
        clientSecret: skydropx.clientSecret,
        requestTimeoutMs: Math.min(skydropx.requestTimeoutMs, balanceTimeoutMs),
        limiter: new SkydropxRateLimiter(SKYDROPX_MIN_REQUEST_INTERVAL_MS),
      })
    : null;
  return [
    {
      provider: 'ENVIOS_PERROS',
      baseUrl: ep?.baseUrl ?? null,
      capabilities: ENVIOS_PERROS_CAPABILITIES,
      webhookConfigured: false,
      balance: enviosPerros ? (signal) => enviosPerros.balance(signal) : null,
    },
    {
      provider: 'SKYDROPX',
      baseUrl: skydropx?.baseUrl ?? null,
      capabilities: SKYDROPX_CAPABILITIES,
      webhookConfigured: readSkydropxWebhookSecret(env) !== null,
      balance: skydropxHttp
        ? (signal) =>
            fetchSkydropxBalance(skydropxHttp, signal, balanceTimeoutMs)
        : null,
    },
  ];
}

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [ShippingProvidersController],
  providers: [
    {
      provide: SHIPPING_PROVIDERS_OPTIONS,
      inject: [ConfigService],
      useFactory: (env: ConfigService): ShippingProvidersOptions => ({
        balanceTimeoutMs: ShippingProvidersService.DEFAULT_BALANCE_TIMEOUT_MS,
        // Production read guard (contract §11.6).
        nodeEnv: env.get<string>('NODE_ENV') ?? null,
        allowProductionReads:
          env.get<string>('SHIPPING_ALLOW_PRODUCTION_READS') ?? null,
      }),
    },
    {
      provide: ENVIOS_PERROS_CLIENT,
      inject: [ConfigService],
      useFactory: (env: ConfigService): EnviosPerrosClient | null => {
        const config = readEnviosPerrosConfig(env);
        return config ? new EnviosPerrosClient(config) : null;
      },
    },
    {
      provide: SHIPPING_LOCATIONS_SOURCE,
      inject: [ENVIOS_PERROS_CLIENT],
      useFactory: (client: EnviosPerrosClient | null): LocationsSource | null =>
        client,
    },
    {
      provide: SHIPPING_PROVIDER_SOURCES,
      inject: [ConfigService, ENVIOS_PERROS_CLIENT, SHIPPING_PROVIDERS_OPTIONS],
      useFactory: (
        env: ConfigService,
        client: EnviosPerrosClient | null,
        options: ShippingProvidersOptions,
      ) => buildShippingProviderSources(env, client, options.balanceTimeoutMs),
    },
    ShippingProvidersService,
  ],
  exports: [ENVIOS_PERROS_CLIENT],
})
export class ShippingProvidersModule {}
