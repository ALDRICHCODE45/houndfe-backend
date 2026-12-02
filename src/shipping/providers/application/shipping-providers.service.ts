/**
 * pos-orders-shipping / T1 (S2) — provider status and Sepomex locations.
 *
 *   listProviders — contract §10.1 + §11.2 warnings. Reads configuration only;
 *                   with `withBalance` each connected provider that has a
 *                   balance endpoint is asked (bounded, default 5 s); a failure
 *                   is `balance: null` + `balanceError`, never a failed answer.
 *   locations     — contract §10.2, from Envíos Perros `GET /v3/locations`.
 *
 * Production read guard (contract §11.6, S10): in a non-production process a
 * provider whose base URL is not its staging host is still reported
 * `connected` (with the warning PRODUCTION_PROVIDER_IN_NON_PRODUCTION) but is
 * never called — balance answers `balanceError:
 * PRODUCTION_BLOCKED_IN_NON_PRODUCTION`, locations answers
 * `503 LOCATIONS_UNAVAILABLE` with that reason — unless
 * SHIPPING_ALLOW_PRODUCTION_READS=true.
 *
 * Errors use the shipping envelope `{ statusCode, error, code, message }`
 * (`error` and `code` carry the same stable code).
 */
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import {
  deriveProviderEnvironment,
  PROVIDER_LABEL_FORMATS,
  ShippingProviderError,
  type ProviderLabelFormats,
  type ProviderBalance,
  type ProviderCapabilities,
  type ProviderEnvironment,
  type ProviderErrorCode,
  type ProviderStatus,
  type ShippingProviderCode,
} from '../domain/shipping-provider';
import {
  isProductionCallAllowed,
  PRODUCTION_BLOCKED_IN_NON_PRODUCTION,
  PRODUCTION_PROVIDER_IN_NON_PRODUCTION,
} from '../domain/production-guard';
import type { EnviosPerrosLocation } from '../infrastructure/envios-perros/envios-perros.client';

/** What each provider supports (contract §10.1); not what slice 1 ships. */
export const ENVIOS_PERROS_CAPABILITIES: ProviderCapabilities = Object.freeze({
  quote: true,
  label: true,
  track: true,
  cancel: true,
  pickup: true,
  insurance: true,
  webhooks: false,
});

export const SKYDROPX_CAPABILITIES: ProviderCapabilities = Object.freeze({
  quote: true,
  label: true,
  track: true,
  cancel: true,
  pickup: true,
  insurance: true,
  webhooks: true,
});

/** One provider as configured in the environment. */
export interface ShippingProviderSource {
  provider: ShippingProviderCode;
  /** Validated API base URL, or null when not configured. */
  baseUrl: string | null;
  capabilities: ProviderCapabilities;
  webhookConfigured: boolean;
  /** Null when the provider has no balance endpoint (→ balance null, no error). */
  balance: ((signal: AbortSignal) => Promise<ProviderBalance>) | null;
}

export interface LocationsSource {
  locations(zipCode: string): Promise<EnviosPerrosLocation[]>;
}

export interface ShippingProvidersOptions {
  balanceTimeoutMs: number;
  /** Raw NODE_ENV; absent counts as non-production (guard fails closed). */
  nodeEnv?: string | null;
  /** Raw SHIPPING_ALLOW_PRODUCTION_READS; only `'true'` enables. */
  allowProductionReads?: string | null;
}

export const SHIPPING_PROVIDER_SOURCES = Symbol('SHIPPING_PROVIDER_SOURCES');
export const SHIPPING_LOCATIONS_SOURCE = Symbol('SHIPPING_LOCATIONS_SOURCE');
export const SHIPPING_PROVIDERS_OPTIONS = Symbol('SHIPPING_PROVIDERS_OPTIONS');

export type ShippingProviderWarning =
  | 'ORIGIN_CONTACT_EMAIL_MISSING'
  | typeof PRODUCTION_PROVIDER_IN_NON_PRODUCTION;

export type ProviderBalanceError =
  | ProviderErrorCode
  | typeof PRODUCTION_BLOCKED_IN_NON_PRODUCTION;

export interface ShippingProviderView {
  provider: ShippingProviderCode;
  status: ProviderStatus;
  environment: ProviderEnvironment | null;
  capabilities: ProviderCapabilities;
  /** T4 — label formats (purchase / reprint), contract D8 + Q9. */
  labelFormats: ProviderLabelFormats;
  webhookConfigured: boolean;
  balance: ProviderBalance | null;
  balanceError: ProviderBalanceError | null;
}

export interface ShippingProvidersResponse {
  providers: ShippingProviderView[];
  warnings: ShippingProviderWarning[];
}

export interface ShippingLocationsResponse {
  zipCode: string;
  state: string | null;
  municipality: string | null;
  neighborhoods: string[];
  source: 'ENVIOS_PERROS';
}

const ZIP_CODE = /^\d{5}$/;

function shippingHttpError(
  status: HttpStatus,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): HttpException {
  return new HttpException(
    {
      statusCode: status,
      error: code,
      code,
      message,
      ...(details ? { details } : {}),
    },
    status,
  );
}

@Injectable()
export class ShippingProvidersService {
  static readonly DEFAULT_BALANCE_TIMEOUT_MS = 5000;
  private readonly logger = new Logger(ShippingProvidersService.name);

  constructor(
    @Inject(SHIPPING_PROVIDER_SOURCES)
    private readonly sources: ShippingProviderSource[],
    @Inject(SHIPPING_LOCATIONS_SOURCE)
    private readonly locationsSource: LocationsSource | null,
    private readonly prisma: PrismaService,
    @Inject(SHIPPING_PROVIDERS_OPTIONS)
    private readonly options: ShippingProvidersOptions,
  ) {}

  async listProviders(
    tenantId: string | null,
    withBalance: boolean,
  ): Promise<ShippingProvidersResponse> {
    const [providers, warnings] = await Promise.all([
      Promise.all(
        this.sources.map((source) => this.viewOf(source, withBalance)),
      ),
      this.warningsFor(tenantId),
    ]);
    const blocked = this.sources.some(
      (source) => source.baseUrl !== null && !this.readAllowed(source),
    );
    if (blocked) warnings.push(PRODUCTION_PROVIDER_IN_NON_PRODUCTION);
    return { providers, warnings };
  }

  async locations(zipCode: unknown): Promise<ShippingLocationsResponse> {
    if (typeof zipCode !== 'string' || !ZIP_CODE.test(zipCode)) {
      throw shippingHttpError(
        HttpStatus.BAD_REQUEST,
        'ZIP_CODE_INVALID',
        'zipCode must be exactly 5 digits',
      );
    }
    if (!this.locationsSource) {
      throw shippingHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'LOCATIONS_UNAVAILABLE',
        'Envíos Perros is not connected',
      );
    }
    const enviosPerros = this.sources.find(
      (source) => source.provider === 'ENVIOS_PERROS',
    ) ?? { provider: 'ENVIOS_PERROS' as const, baseUrl: null };
    if (!this.readAllowed(enviosPerros)) {
      this.logger.warn(
        `Envíos Perros locations skipped: ${PRODUCTION_BLOCKED_IN_NON_PRODUCTION}`,
      );
      throw shippingHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'LOCATIONS_UNAVAILABLE',
        'Envíos Perros points at production in a non-production environment',
        { reason: PRODUCTION_BLOCKED_IN_NON_PRODUCTION },
      );
    }
    let rows: EnviosPerrosLocation[];
    try {
      rows = await this.locationsSource.locations(zipCode);
    } catch (error) {
      this.logger.warn(
        `Envíos Perros locations failed: ${error instanceof ShippingProviderError ? error.code : 'PROVIDER_ERROR'}`,
      );
      throw shippingHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'LOCATIONS_UNAVAILABLE',
        'Locations are not available right now',
      );
    }
    const first = rows[0];
    return {
      zipCode,
      state: first?.state || null,
      municipality: first?.municipality || null,
      neighborhoods: [...new Set(rows.map((row) => row.neighborhood))],
      source: 'ENVIOS_PERROS',
    };
  }

  private async viewOf(
    source: ShippingProviderSource,
    withBalance: boolean,
  ): Promise<ShippingProviderView> {
    const connected = source.baseUrl !== null;
    const view: ShippingProviderView = {
      provider: source.provider,
      status: connected ? 'connected' : 'not_configured',
      environment: deriveProviderEnvironment(source.provider, source.baseUrl),
      capabilities: { ...source.capabilities },
      labelFormats: {
        purchase: [...PROVIDER_LABEL_FORMATS[source.provider].purchase],
        reprint: PROVIDER_LABEL_FORMATS[source.provider].reprint,
      },
      webhookConfigured: source.webhookConfigured,
      balance: null,
      balanceError: null,
    };
    if (withBalance && connected && source.balance) {
      if (!this.readAllowed(source)) {
        view.balanceError = PRODUCTION_BLOCKED_IN_NON_PRODUCTION;
        return view;
      }
      const outcome = await this.balanceOf(source.provider, source.balance);
      view.balance = outcome.balance;
      view.balanceError = outcome.balanceError;
    }
    return view;
  }

  private async balanceOf(
    provider: ShippingProviderCode,
    fetchBalance: (signal: AbortSignal) => Promise<ProviderBalance>,
  ): Promise<{
    balance: ProviderBalance | null;
    balanceError: ProviderErrorCode | null;
  }> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new ShippingProviderError('PROVIDER_TIMEOUT', 'balance timed out'),
        );
      }, this.options.balanceTimeoutMs);
    });
    try {
      const balance = await Promise.race([
        fetchBalance(controller.signal),
        timeout,
      ]);
      return { balance, balanceError: null };
    } catch (error) {
      const code =
        error instanceof ShippingProviderError ? error.code : 'PROVIDER_ERROR';
      this.logger.warn(`${provider} balance unavailable: ${code}`);
      return { balance: null, balanceError: code };
    } finally {
      clearTimeout(timer);
    }
  }

  /** §11.6: may this process read from the provider's environment? */
  private readAllowed(
    source: Pick<ShippingProviderSource, 'provider' | 'baseUrl'>,
  ): boolean {
    return isProductionCallAllowed({
      providerEnvironment: deriveProviderEnvironment(
        source.provider,
        source.baseUrl,
      ),
      nodeEnv: this.options.nodeEnv,
      allowFlag: this.options.allowProductionReads,
    });
  }

  /** §11.2: the store email is the label fallback; warn early when missing. */
  private async warningsFor(
    tenantId: string | null,
  ): Promise<ShippingProviderWarning[]> {
    if (!tenantId) return [];
    const origin = await this.prisma.shippingOrigin.findUnique({
      where: { tenantId },
      select: { contactEmail: true },
    });
    return origin?.contactEmail ? [] : ['ORIGIN_CONTACT_EMAIL_MISSING'];
  }
}
