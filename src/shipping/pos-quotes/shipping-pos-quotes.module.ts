/**
 * ShippingPosQuotesModule — pos-orders-shipping / T2 (S3, S3b, S10), T4
 * (S5: the same adapters buy labels, each enforcing the purchase guard).
 *
 * T6 (S7) — the same adapters cancel labels and request pickups
 * (`SHIPPING_LABEL_MANAGERS`, purchase guard first).
 *
 * Provider-level adapters the POS quotes with (`SHIPPING_LABEL_PROVIDERS`:
 * Skydropx when its credentials exist, Envíos Perros when its token exists)
 * and the insurable goods catalog route. Nothing here touches
 * `SHIPPING_CARRIERS`: the bot keeps its cheapest-only engine (Envíos
 * Perros joined it in T6, owner Q7, from `ShippingQuotesModule`).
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
import type { PurchaseGuardOptions } from './domain/purchase-guard';
import {
  SHIPPING_LABEL_MANAGERS,
  SHIPPING_LABEL_PROVIDERS,
  SHIPPING_LABEL_PURCHASERS,
  SHIPPING_TRACKERS,
  type ShippingLabelManager,
  type ShippingLabelPurchaser,
  type ShippingTrackingProvider,
} from './domain/shipping-label-provider.port';
import type { ReadGuardOptions } from './domain/read-guard';
import { EnviosPerrosLabelProvider } from './infrastructure/envios-perros-label-provider';
import {
  LABEL_DOWNLOAD_TIMEOUT_MS,
  parseHostAllowlist,
} from './infrastructure/safe-download-pdf';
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

/** T4 (S10, contract §11.6) — the money guard every adapter enforces. */
export function readPurchaseGuardOptions(
  env: ConfigService,
): PurchaseGuardOptions {
  return {
    nodeEnv: env.get<string>('NODE_ENV') ?? null,
    allowProductionPurchases:
      env.get<string>('SHIPPING_ALLOW_PRODUCTION_PURCHASES') ?? null,
  };
}

/**
 * One configured provider: quote, purchase (T4), tracking (T5), cancel +
 * pickup (T6).
 */
export type PosShippingProvider = ShippingLabelPurchaser &
  ShippingTrackingProvider &
  ShippingLabelManager;

/** T5 (S6, S10, contract §11.6) — the read guard tracking enforces. */
export function readTrackingReadGuardOptions(
  env: ConfigService,
): ReadGuardOptions {
  return {
    nodeEnv: env.get<string>('NODE_ENV') ?? null,
    allowProductionReads:
      env.get<string>('SHIPPING_ALLOW_PRODUCTION_READS') ?? null,
  };
}

/**
 * Every configured provider adapter, built ONCE: the same instances serve
 * the quote (`SHIPPING_LABEL_PROVIDERS`) and the purchase
 * (`SHIPPING_LABEL_PURCHASERS`), so they share one HTTP client / token cache
 * / rate limiter per provider. Each adapter carries the purchase guard.
 */
export function buildShippingLabelProviders(
  env: ConfigService,
  enviosPerros: EnviosPerrosClient | null,
): PosShippingProvider[] {
  const providers: PosShippingProvider[] = [];
  const guard = readPurchaseGuardOptions(env);
  const readGuard = readTrackingReadGuardOptions(env);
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
        undefined,
        {
          guard,
          pollIntervalMs: skydropx.pollIntervalMs,
          deadlineMs: skydropx.deadlineMs,
          // T4 verify D1 — `label_url` is untrusted: 15 s, 10 MB, allowlist.
          fileTimeoutMs: LABEL_DOWNLOAD_TIMEOUT_MS,
          labelHosts: parseHostAllowlist(
            env.get<string>('SKYDROPX_LABEL_HOSTS'),
          ),
          readGuard,
        },
      ),
    );
  }
  const ep = readEnviosPerrosConfig(env);
  if (ep && enviosPerros) {
    providers.push(
      new EnviosPerrosLabelProvider(enviosPerros, ep.baseUrl, guard, readGuard),
    );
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
      provide: SHIPPING_LABEL_PURCHASERS,
      inject: [ConfigService, ENVIOS_PERROS_CLIENT],
      useFactory: buildShippingLabelProviders,
    },
    {
      provide: SHIPPING_LABEL_PROVIDERS,
      inject: [SHIPPING_LABEL_PURCHASERS],
      useFactory: (purchasers: ShippingLabelPurchaser[]) => purchasers,
    },
    {
      // T5 — the same adapter instances, tracking surface.
      provide: SHIPPING_TRACKERS,
      inject: [SHIPPING_LABEL_PURCHASERS],
      useFactory: (providers: PosShippingProvider[]) => providers,
    },
    {
      // T6 — the same adapter instances, cancel / pickup surface (both
      // enforce the purchase guard).
      provide: SHIPPING_LABEL_MANAGERS,
      inject: [SHIPPING_LABEL_PURCHASERS],
      useFactory: (providers: PosShippingProvider[]) => providers,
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
  exports: [
    SHIPPING_LABEL_PROVIDERS,
    SHIPPING_LABEL_PURCHASERS,
    SHIPPING_TRACKERS,
    SHIPPING_LABEL_MANAGERS,
    POS_QUOTE_OPTIONS,
  ],
})
export class ShippingPosQuotesModule {}
