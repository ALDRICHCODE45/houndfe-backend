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
 * with the bot carrier on Skydropx's side. T4 (Log L44): the Carta Porte
 * selector catalogs (`/shipping/carta-porte/*`) reuse that same client.
 */
import { Logger, Module } from '@nestjs/common';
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
  type SkydropxRequester,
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
  CARTA_PORTE_CATALOG_OPTIONS,
  CARTA_PORTE_CATALOG_SOURCE,
  CartaPorteCatalogService,
  type CartaPorteCatalogOptions,
} from './application/carta-porte-catalog.service';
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
import { SkydropxCartaPorteCatalog } from './infrastructure/skydropx-carta-porte-catalog';
import { SkydropxLabelProvider } from './infrastructure/skydropx-label-provider';
import { CartaPorteCatalogController } from './presentation/carta-porte-catalog.controller';
import { InsuranceCommoditiesController } from './presentation/insurance-commodities.controller';

export const POS_QUOTE_OPTIONS = Symbol('POS_QUOTE_OPTIONS');
export const POS_SKYDROPX_HTTP = Symbol('POS_SKYDROPX_HTTP');

export interface PosQuoteOptions {
  /**
   * Bound of one provider quote in the POS fan-out and of the pre-purchase
   * re-quote (POS_SHIPPING_PROVIDER_TIMEOUT_MS). Not the bot's
   * SHIPPING_CARRIER_TIMEOUT_MS.
   */
  providerTimeoutMs: number;
  nodeEnv: string | null;
  /** Raw SHIPPING_ALLOW_PRODUCTION_READS (contract §11.6). */
  allowProductionReads: string | null;
}

/** Default POS per-provider quote bound (live 2026-12-02, Log L41). */
export const POS_SHIPPING_PROVIDER_TIMEOUT_MS = 30_000;
export const POS_SHIPPING_PROVIDER_TIMEOUT_MIN_MS = 5_000;
export const POS_SHIPPING_PROVIDER_TIMEOUT_MAX_MS = 90_000;

function posProviderTimeoutMs(env: ConfigService): number {
  const key = 'POS_SHIPPING_PROVIDER_TIMEOUT_MS';
  const raw = env.get<string | number>(key);
  const value = typeof raw === 'number' ? String(raw) : (raw ?? '').trim();
  if (value === '') return POS_SHIPPING_PROVIDER_TIMEOUT_MS;
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (
    Number.isSafeInteger(parsed) &&
    parsed >= POS_SHIPPING_PROVIDER_TIMEOUT_MIN_MS &&
    parsed <= POS_SHIPPING_PROVIDER_TIMEOUT_MAX_MS
  ) {
    return parsed;
  }
  new Logger('PosShippingQuote').warn(
    `${key} must be an integer between ${POS_SHIPPING_PROVIDER_TIMEOUT_MIN_MS} and ${POS_SHIPPING_PROVIDER_TIMEOUT_MAX_MS}; using ${POS_SHIPPING_PROVIDER_TIMEOUT_MS}`,
  );
  return POS_SHIPPING_PROVIDER_TIMEOUT_MS;
}

/**
 * POS quote options. Live 2026-12-02 (Log L41): Envíos Perros
 * `POST /v3/rates` takes ~7–7.6 s on the verified account, so the POS
 * fan-out has its own bound (POS_SHIPPING_PROVIDER_TIMEOUT_MS, optional,
 * integer 5000–90000, default 30000; invalid → default + key-only warning).
 * The bot engine keeps SHIPPING_CARRIER_TIMEOUT_MS. The client abort (S3b)
 * still cancels the fan-out at once.
 */
export function readPosQuoteOptions(env: ConfigService): PosQuoteOptions {
  return {
    providerTimeoutMs: posProviderTimeoutMs(env),
    nodeEnv: env.get<string>('NODE_ENV') ?? null,
    allowProductionReads:
      env.get<string>('SHIPPING_ALLOW_PRODUCTION_READS') ?? null,
  };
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
  /** T4 (Log L44) — the module's shared client; built here when omitted. */
  skydropxHttp?: SkydropxRequester | null,
): PosShippingProvider[] {
  const providers: PosShippingProvider[] = [];
  const guard = readPurchaseGuardOptions(env);
  const readGuard = readTrackingReadGuardOptions(env);
  const quotes = readShippingQuotesConfig(env);
  const skydropx = readSkydropxConfig(env, quotes.carrierTimeoutMs);
  const http = skydropx ? (skydropxHttp ?? buildPosSkydropxHttp(env)) : null;
  if (skydropx && http) {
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

/**
 * T4 (Log L44) — the POS Skydropx HTTP client (token cache + 2 req/s
 * limiter), shared by the label adapter and the Carta Porte catalogs.
 * Null without Skydropx credentials.
 */
export function buildPosSkydropxHttp(
  env: ConfigService,
): SkydropxHttpClient | null {
  const skydropx = readSkydropxConfig(
    env,
    readShippingQuotesConfig(env).carrierTimeoutMs,
  );
  return skydropx
    ? new SkydropxHttpClient({
        baseUrl: skydropx.baseUrl,
        clientId: skydropx.clientId,
        clientSecret: skydropx.clientSecret,
        requestTimeoutMs: skydropx.requestTimeoutMs,
        limiter: new SkydropxRateLimiter(SKYDROPX_MIN_REQUEST_INTERVAL_MS),
      })
    : null;
}

/** T4 (Log L44) — Carta Porte catalogs over the shared Skydropx client. */
export function buildCartaPorteCatalog(
  env: ConfigService,
  http: SkydropxRequester | null,
): SkydropxCartaPorteCatalog | null {
  const skydropx = readSkydropxConfig(
    env,
    readShippingQuotesConfig(env).carrierTimeoutMs,
  );
  return skydropx && http
    ? new SkydropxCartaPorteCatalog(http, skydropx.requestTimeoutMs)
    : null;
}

export function readCartaPorteCatalogOptions(
  env: ConfigService,
): CartaPorteCatalogOptions {
  return {
    baseUrl:
      readSkydropxConfig(env, readShippingQuotesConfig(env).carrierTimeoutMs)
        ?.baseUrl ?? null,
    nodeEnv: env.get<string>('NODE_ENV') ?? null,
    allowProductionReads:
      env.get<string>('SHIPPING_ALLOW_PRODUCTION_READS') ?? null,
  };
}

@Module({
  imports: [AuthModule, ShippingProvidersModule],
  controllers: [InsuranceCommoditiesController, CartaPorteCatalogController],
  providers: [
    {
      provide: POS_SKYDROPX_HTTP,
      inject: [ConfigService],
      useFactory: buildPosSkydropxHttp,
    },
    {
      provide: POS_QUOTE_OPTIONS,
      inject: [ConfigService],
      useFactory: readPosQuoteOptions,
    },
    {
      provide: SHIPPING_LABEL_PURCHASERS,
      inject: [ConfigService, ENVIOS_PERROS_CLIENT, POS_SKYDROPX_HTTP],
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
    {
      provide: CARTA_PORTE_CATALOG_SOURCE,
      inject: [ConfigService, POS_SKYDROPX_HTTP],
      useFactory: buildCartaPorteCatalog,
    },
    {
      provide: CARTA_PORTE_CATALOG_OPTIONS,
      inject: [ConfigService],
      useFactory: readCartaPorteCatalogOptions,
    },
    CartaPorteCatalogService,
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
