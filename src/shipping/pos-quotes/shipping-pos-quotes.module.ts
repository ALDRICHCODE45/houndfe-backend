/**
 * ShippingPosQuotesModule — pos-orders-shipping / T2 (S3, S3b, S10).
 *
 * Provider-level adapters the POS quotes with (`SHIPPING_LABEL_PROVIDERS`:
 * Skydropx when its credentials exist, Envíos Perros when its token exists)
 * and the insurable goods catalog route. Nothing here touches
 * `SHIPPING_CARRIERS`: the bot keeps its cheapest-only engine unchanged
 * (Envíos Perros joins the bot in T6, owner Q7).
 *
 * The Skydropx provider has its own HTTP client (token cache + 2 req/s
 * limiter), like the slice-1 balance client; the account limit is shared
 * with the bot carrier on Skydropx's side.
 */
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthModule } from '../../auth/auth.module';
import { readEnviosPerrosConfig } from '../providers/infrastructure/envios-perros/envios-perros.config';
import { EnviosPerrosClient } from '../providers/infrastructure/envios-perros/envios-perros.client';
import {
  ENVIOS_PERROS_CLIENT,
  ShippingProvidersModule,
} from '../providers/shipping-providers.module';
import {
  SkydropxHttpClient,
  SkydropxRateLimiter,
} from '../quotes/infrastructure/skydropx/skydropx-http.client';
import {
  readSkydropxConfig,
  SKYDROPX_MIN_REQUEST_INTERVAL_MS,
} from '../quotes/infrastructure/skydropx/skydropx.config';
import { readShippingQuotesConfig } from '../quotes/shipping-quotes.config';
import {
  INSURANCE_COMMODITIES_OPTIONS,
  INSURANCE_COMMODITIES_SOURCE,
  InsuranceCommoditiesService,
  type InsuranceCommoditiesOptions,
} from './application/insurance-commodities.service';
import {
  SHIPPING_LABEL_PROVIDERS,
  type ShippingLabelProvider,
} from './domain/shipping-label-provider.port';
import { EnviosPerrosLabelProvider } from './infrastructure/envios-perros-label-provider';
import { SkydropxLabelProvider } from './infrastructure/skydropx-label-provider';
import { InsuranceCommoditiesController } from './presentation/insurance-commodities.controller';

export const POS_QUOTE_OPTIONS = Symbol('POS_QUOTE_OPTIONS');

export interface PosQuoteOptions {
  /** Bound of one provider quote (SHIPPING_CARRIER_TIMEOUT_MS). */
  providerTimeoutMs: number;
  nodeEnv: string | null;
  /** Raw SHIPPING_ALLOW_PRODUCTION_READS (contract §11.6). */
  allowProductionReads: string | null;
}

export function buildShippingLabelProviders(
  env: ConfigService,
  enviosPerros: EnviosPerrosClient | null,
): ShippingLabelProvider[] {
  const providers: ShippingLabelProvider[] = [];
  const quotes = readShippingQuotesConfig(env);
  const skydropx = readSkydropxConfig(env, quotes.carrierTimeoutMs);
  if (skydropx) {
    const http = new SkydropxHttpClient({
      baseUrl: skydropx.baseUrl,
      clientId: skydropx.clientId,
      clientSecret: skydropx.clientSecret,
      requestTimeoutMs: skydropx.requestTimeoutMs,
      limiter: new SkydropxRateLimiter(SKYDROPX_MIN_REQUEST_INTERVAL_MS),
    });
    providers.push(
      new SkydropxLabelProvider(
        http,
        {
          pollIntervalMs: skydropx.pollIntervalMs,
          deadlineMs: skydropx.deadlineMs,
        },
        skydropx.baseUrl,
      ),
    );
  }
  const ep = readEnviosPerrosConfig(env);
  if (ep && enviosPerros) {
    providers.push(new EnviosPerrosLabelProvider(enviosPerros, ep.baseUrl));
  }
  return providers;
}

@Module({
  imports: [AuthModule, ShippingProvidersModule],
  controllers: [InsuranceCommoditiesController],
  providers: [
    {
      provide: POS_QUOTE_OPTIONS,
      inject: [ConfigService],
      useFactory: (env: ConfigService): PosQuoteOptions => ({
        providerTimeoutMs: readShippingQuotesConfig(env).carrierTimeoutMs,
        nodeEnv: env.get<string>('NODE_ENV') ?? null,
        allowProductionReads:
          env.get<string>('SHIPPING_ALLOW_PRODUCTION_READS') ?? null,
      }),
    },
    {
      provide: SHIPPING_LABEL_PROVIDERS,
      inject: [ConfigService, ENVIOS_PERROS_CLIENT],
      useFactory: buildShippingLabelProviders,
    },
    {
      provide: INSURANCE_COMMODITIES_SOURCE,
      inject: [ENVIOS_PERROS_CLIENT],
      useFactory: (client: EnviosPerrosClient | null) => client,
    },
    {
      provide: INSURANCE_COMMODITIES_OPTIONS,
      inject: [ConfigService],
      useFactory: (env: ConfigService): InsuranceCommoditiesOptions => ({
        baseUrl: readEnviosPerrosConfig(env)?.baseUrl ?? null,
        nodeEnv: env.get<string>('NODE_ENV') ?? null,
        allowProductionReads:
          env.get<string>('SHIPPING_ALLOW_PRODUCTION_READS') ?? null,
      }),
    },
    InsuranceCommoditiesService,
  ],
  exports: [SHIPPING_LABEL_PROVIDERS, POS_QUOTE_OPTIONS],
})
export class ShippingPosQuotesModule {}
