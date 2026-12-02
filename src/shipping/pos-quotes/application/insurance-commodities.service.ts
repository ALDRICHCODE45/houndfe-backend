/**
 * pos-orders-shipping / T2 (contract §2.1, D8b) — Envíos Perros insurable
 * goods catalog (`GET /v3/insurance/commodities`), filtered for the POS.
 *
 * The catalog is the same for every tenant and rarely changes: one copy is
 * cached per process for `CACHE_TTL_MS` (a failure is never cached). The
 * production read guard (contract §11.6) applies as for every provider read.
 *
 * Errors (not in contract §10.5, this route had none):
 *   503 INSURANCE_COMMODITIES_UNAVAILABLE { provider: 'ENVIOS_PERROS',
 *       reason: PROVIDER_NOT_CONNECTED | PRODUCTION_BLOCKED_IN_NON_PRODUCTION
 *       | PROVIDER_TIMEOUT | PROVIDER_ERROR | PROVIDER_AUTH_FAILED }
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
import type { EnviosPerrosCommodity } from '../../providers/infrastructure/envios-perros/envios-perros.client';
import { shippingHttpError } from '../../shipping-http-error';

export interface CommoditiesSource {
  insuranceCommodities(signal?: AbortSignal): Promise<EnviosPerrosCommodity[]>;
}

export interface InsuranceCommoditiesOptions {
  /** Envíos Perros base URL, null when not configured. */
  baseUrl: string | null;
  nodeEnv: string | null | undefined;
  allowProductionReads: string | null | undefined;
}

export const INSURANCE_COMMODITIES_SOURCE = Symbol(
  'INSURANCE_COMMODITIES_SOURCE',
);
export const INSURANCE_COMMODITIES_OPTIONS = Symbol(
  'INSURANCE_COMMODITIES_OPTIONS',
);

export interface InsuranceCommoditiesResponse {
  commodities: EnviosPerrosCommodity[];
  source: 'ENVIOS_PERROS';
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_RESULTS = 100;

const normalize = (value: string | null | undefined): string =>
  (value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

@Injectable()
export class InsuranceCommoditiesService {
  private readonly logger = new Logger(InsuranceCommoditiesService.name);
  private cache: { at: number; rows: EnviosPerrosCommodity[] } | null = null;

  constructor(
    @Inject(INSURANCE_COMMODITIES_SOURCE)
    private readonly source: CommoditiesSource | null,
    @Inject(INSURANCE_COMMODITIES_OPTIONS)
    private readonly options: InsuranceCommoditiesOptions,
  ) {}

  async list(q: unknown): Promise<InsuranceCommoditiesResponse> {
    const rows = await this.catalog();
    const wanted = normalize(typeof q === 'string' ? q.slice(0, 100) : '');
    const commodities = (
      wanted === ''
        ? rows
        : rows.filter(
            (row) =>
              normalize(row.description).includes(wanted) ||
              normalize(row.category).includes(wanted),
          )
    ).slice(0, MAX_RESULTS);
    return { commodities, source: 'ENVIOS_PERROS' };
  }

  private async catalog(): Promise<EnviosPerrosCommodity[]> {
    if (!this.source || !this.options.baseUrl) {
      throw unavailable('PROVIDER_NOT_CONNECTED');
    }
    const allowed = isProductionCallAllowed({
      providerEnvironment: deriveProviderEnvironment(
        'ENVIOS_PERROS',
        this.options.baseUrl,
      ),
      nodeEnv: this.options.nodeEnv,
      allowFlag: this.options.allowProductionReads,
    });
    if (!allowed) throw unavailable(PRODUCTION_BLOCKED_IN_NON_PRODUCTION);
    if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.rows;
    }
    try {
      const rows = await this.source.insuranceCommodities();
      this.cache = { at: Date.now(), rows };
      return rows;
    } catch (error) {
      const reason =
        error instanceof ShippingProviderError ? error.code : 'PROVIDER_ERROR';
      this.logger.warn(`Envíos Perros commodities unavailable: ${reason}`);
      throw unavailable(reason);
    }
  }
}

function unavailable(reason: string) {
  return shippingHttpError(
    HttpStatus.SERVICE_UNAVAILABLE,
    'INSURANCE_COMMODITIES_UNAVAILABLE',
    'The insurable goods catalog is not available right now',
    { provider: 'ENVIOS_PERROS', reason },
  );
}
