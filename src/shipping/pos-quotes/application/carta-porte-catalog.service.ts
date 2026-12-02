/**
 * pos-orders-shipping / T4 (S5, Log L44) — Carta Porte selectors: the POS
 * never asks the cashier to type a SAT code (Skydropx docs: «never ask the
 * user for a code»).
 *
 *   productCodes(q) — SAT c_ClaveProdServCP from Skydropx consignment notes:
 *                     8 digits → exact `consignment_note`, else `description`
 *                     search; at most 30 items; cached per query (24 h,
 *                     bounded LRU). Also valid as Envíos Perros
 *                     `satProductCode`.
 *   packagings()    — the whole Skydropx packaging catalog (SAT
 *                     c_TipoEmbalaje), cached 24 h.
 *   unitCodes()     — static SAT c_ClaveUnidad list (no provider).
 *
 * The catalogs are the same for every tenant: one copy per process. A
 * failure is never cached; concurrent identical reads share one call. The
 * production read guard (contract §11.6) applies as for every provider read.
 *
 * Errors (shipping envelope, contract §10.5):
 *   400 QUERY_TOO_SHORT — q missing or shorter than 2 characters
 *   503 CARTA_PORTE_CATALOG_UNAVAILABLE { provider: 'SKYDROPX', reason:
 *       PROVIDER_NOT_CONNECTED | PRODUCTION_BLOCKED_IN_NON_PRODUCTION
 *       | PROVIDER_TIMEOUT | PROVIDER_AUTH_FAILED | PROVIDER_ERROR }
 */
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import {
  isProductionCallAllowed,
  PRODUCTION_BLOCKED_IN_NON_PRODUCTION,
} from '../../providers/domain/production-guard';
import {
  deriveProviderEnvironment,
  ShippingProviderError,
} from '../../providers/domain/shipping-provider';
import { shippingHttpError } from '../../shipping-http-error';
import { SAT_UNIT_CODES, type SatUnitCode } from '../domain/sat-unit-codes';
import type {
  CartaPortePackaging,
  CartaPorteProductCode,
  ProductCodeQuery,
} from '../infrastructure/skydropx-carta-porte-catalog';

export interface CartaPorteCatalogSource {
  productCodes(
    query: ProductCodeQuery,
    limit: number,
  ): Promise<CartaPorteProductCode[]>;
  packagings(): Promise<CartaPortePackaging[]>;
}

export interface CartaPorteCatalogOptions {
  /** Skydropx base URL, null when not configured. */
  baseUrl: string | null;
  nodeEnv: string | null | undefined;
  allowProductionReads: string | null | undefined;
  /** Clock of the cache; tests replace it. */
  now?: () => number;
  /** Bound of the product-code cache (distinct queries). */
  maxCachedQueries?: number;
}

export const CARTA_PORTE_CATALOG_SOURCE = Symbol('CARTA_PORTE_CATALOG_SOURCE');
export const CARTA_PORTE_CATALOG_OPTIONS = Symbol(
  'CARTA_PORTE_CATALOG_OPTIONS',
);

export const CARTA_PORTE_PRODUCT_CODES_LIMIT = 30;
export const CARTA_PORTE_QUERY_MIN_LENGTH = 2;
const QUERY_MAX_LENGTH = 100;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CACHED_QUERIES = 500;
const EXACT_CODE = /^\d{8}$/;

export interface CartaPorteProductCodesResponse {
  items: CartaPorteProductCode[];
  source: 'SKYDROPX';
}

export interface CartaPortePackagingsResponse {
  items: CartaPortePackaging[];
  source: 'SKYDROPX';
}

export interface CartaPorteUnitCodesResponse {
  items: SatUnitCode[];
  source: 'SAT';
}

interface Cached<T> {
  at: number;
  value: T;
}

@Injectable()
export class CartaPorteCatalogService {
  private readonly logger = new Logger(CartaPorteCatalogService.name);
  private readonly now: () => number;
  private readonly maxCachedQueries: number;
  /** Insertion order = recency (LRU). */
  private readonly productCache = new Map<
    string,
    Cached<CartaPorteProductCode[]>
  >();
  private readonly productInFlight = new Map<
    string,
    Promise<CartaPorteProductCode[]>
  >();
  private packagingCache: Cached<CartaPortePackaging[]> | null = null;
  private packagingInFlight: Promise<CartaPortePackaging[]> | null = null;

  constructor(
    @Inject(CARTA_PORTE_CATALOG_SOURCE)
    private readonly source: CartaPorteCatalogSource | null,
    @Inject(CARTA_PORTE_CATALOG_OPTIONS)
    private readonly options: CartaPorteCatalogOptions,
  ) {
    this.now = options.now ?? (() => Date.now());
    this.maxCachedQueries = Math.max(
      1,
      options.maxCachedQueries ?? DEFAULT_MAX_CACHED_QUERIES,
    );
  }

  async productCodes(q: unknown): Promise<CartaPorteProductCodesResponse> {
    const query = (typeof q === 'string' ? q : '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, QUERY_MAX_LENGTH);
    if (query.length < CARTA_PORTE_QUERY_MIN_LENGTH) {
      throw shippingHttpError(
        HttpStatus.BAD_REQUEST,
        'QUERY_TOO_SHORT',
        `q must have at least ${CARTA_PORTE_QUERY_MIN_LENGTH} characters`,
      );
    }
    const source = this.connectedSource();
    const filter: ProductCodeQuery = EXACT_CODE.test(query)
      ? { consignmentNote: query }
      : { description: query };
    const key =
      filter.consignmentNote !== undefined
        ? `code:${filter.consignmentNote}`
        : `text:${query.toLowerCase()}`;

    const cached = this.productCache.get(key);
    if (cached && this.fresh(cached)) {
      this.productCache.delete(key);
      this.productCache.set(key, cached);
      return { items: cached.value, source: 'SKYDROPX' };
    }
    let pending = this.productInFlight.get(key);
    if (!pending) {
      pending = this.call('product codes', () =>
        source.productCodes(filter, CARTA_PORTE_PRODUCT_CODES_LIMIT),
      )
        .then((rows) => {
          const value = rows.slice(0, CARTA_PORTE_PRODUCT_CODES_LIMIT);
          this.remember(key, value);
          return value;
        })
        .finally(() => this.productInFlight.delete(key));
      this.productInFlight.set(key, pending);
    }
    return { items: await pending, source: 'SKYDROPX' };
  }

  async packagings(): Promise<CartaPortePackagingsResponse> {
    const source = this.connectedSource();
    if (this.packagingCache && this.fresh(this.packagingCache)) {
      return { items: this.packagingCache.value, source: 'SKYDROPX' };
    }
    this.packagingInFlight ??= this.call('packagings', () =>
      source.packagings(),
    )
      .then((value) => {
        this.packagingCache = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        this.packagingInFlight = null;
      });
    return { items: await this.packagingInFlight, source: 'SKYDROPX' };
  }

  unitCodes(): CartaPorteUnitCodesResponse {
    return {
      items: SAT_UNIT_CODES.map((unit) => ({ ...unit })),
      source: 'SAT',
    };
  }

  /** Not connected / production read guard → 503 before any call. */
  private connectedSource(): CartaPorteCatalogSource {
    if (!this.source || !this.options.baseUrl) {
      throw unavailable('PROVIDER_NOT_CONNECTED');
    }
    const allowed = isProductionCallAllowed({
      providerEnvironment: deriveProviderEnvironment(
        'SKYDROPX',
        this.options.baseUrl,
      ),
      nodeEnv: this.options.nodeEnv,
      allowFlag: this.options.allowProductionReads,
    });
    if (!allowed) {
      this.logger.warn(
        `Skydropx Carta Porte catalog skipped: ${PRODUCTION_BLOCKED_IN_NON_PRODUCTION}`,
      );
      throw unavailable(PRODUCTION_BLOCKED_IN_NON_PRODUCTION);
    }
    return this.source;
  }

  private async call<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const reason =
        error instanceof ShippingProviderError ? error.code : 'PROVIDER_ERROR';
      this.logger.warn(`Skydropx Carta Porte ${what} unavailable: ${reason}`);
      throw unavailable(reason);
    }
  }

  private fresh(entry: Cached<unknown>): boolean {
    return this.now() - entry.at < CACHE_TTL_MS;
  }

  private remember(key: string, value: CartaPorteProductCode[]): void {
    this.productCache.delete(key);
    this.productCache.set(key, { at: this.now(), value });
    while (this.productCache.size > this.maxCachedQueries) {
      const oldest = this.productCache.keys().next().value as string;
      this.productCache.delete(oldest);
    }
  }
}

function unavailable(reason: string) {
  return shippingHttpError(
    HttpStatus.SERVICE_UNAVAILABLE,
    'CARTA_PORTE_CATALOG_UNAVAILABLE',
    'The Carta Porte catalog is not available right now',
    { provider: 'SKYDROPX', reason },
  );
}
