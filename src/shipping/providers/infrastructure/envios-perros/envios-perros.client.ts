/**
 * pos-orders-shipping / T1 (S2) — HTTP client for Envíos Perros API v3
 * (`enviosperros.readme.io`, read 2026-12-01; never called live yet).
 *
 * - Bearer token auth (`Authorization: Bearer <token>`), JSON headers.
 * - Every call is bounded by `requestTimeoutMs` and by the caller signal.
 * - Errors are typed: `EnviosPerrosAuthError` (401/403) vs `EnviosPerrosError`
 *   (any other failure: timeout, network, 4xx/5xx, malformed answer). They
 *   never carry response bodies or the token.
 *
 * Slice 1 implements only locations (Sepomex colonias) and balance. Quotes,
 * labels, tracking, cancel and pickups come with T2–T6.
 */
import {
  ShippingProviderError,
  type ProviderBalance,
  type ProviderErrorCode,
} from '../../domain/shipping-provider';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class EnviosPerrosError extends ShippingProviderError {
  override name = 'EnviosPerrosError';

  constructor(
    message: string,
    status: number | null,
    code: ProviderErrorCode = 'PROVIDER_ERROR',
  ) {
    super(code, message, status);
  }
}

/** The token was refused (missing, revoked, or for another environment). */
export class EnviosPerrosAuthError extends EnviosPerrosError {
  override name = 'EnviosPerrosAuthError';

  constructor(message: string, status: number) {
    super(message, status, 'PROVIDER_AUTH_FAILED');
  }
}

/** One Sepomex colonia as Envíos Perros spells it (used verbatim on labels). */
export interface EnviosPerrosLocation {
  zipCode: string;
  neighborhood: string;
  municipality: string;
  state: string;
}

export interface EnviosPerrosClientOptions {
  /** API root without `/v3` (see envios-perros.config.ts). */
  baseUrl: string;
  apiToken: string;
  requestTimeoutMs: number;
  fetch?: FetchLike;
  /** Abort signal of one call; tests replace it to observe the timeout. */
  timeoutSignal?: (ms: number) => AbortSignal;
}

const LOCATIONS_PATH = '/v3/locations';
const BALANCE_PATH = '/v3/balance';

const str = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

/**
 * `GET /v3/locations?zipCode=` answers an array of
 * `{ zipCode, neighborhood, city, state }`. The API matches the first 4–5
 * digits, so only rows of the exact zip code are kept. ASSUMPTION (docs give
 * no definition): `city` is the municipality / alcaldía (the example maps
 * 01000 to «Álvaro Obregón», an alcaldía).
 */
export function mapEnviosPerrosLocations(
  body: unknown,
  zipCode: string,
): EnviosPerrosLocation[] {
  if (!Array.isArray(body)) {
    throw new EnviosPerrosError(
      'Envíos Perros locations answer is not a list',
      200,
    );
  }
  const rows: EnviosPerrosLocation[] = [];
  for (const item of body as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as Record<string, unknown>;
    const neighborhood = str(row.neighborhood);
    if (str(row.zipCode) !== zipCode || neighborhood === '') continue;
    rows.push({
      zipCode,
      neighborhood,
      municipality: str(row.city),
      state: str(row.state),
    });
  }
  return rows;
}

/** Pesos (decimal) to integer cents, without float drift (150.505 → 15051). */
function pesosToCents(value: number): number {
  return Math.round(Number((value * 100).toFixed(4)));
}

/**
 * `GET /v3/balance` answers `{ balance: <pesos, float>, clabe }`. Only the
 * amount is kept (the CLABE is a bank account; never exposed). The docs give
 * no currency: the account is Mexican, so MXN.
 */
export function mapEnviosPerrosBalance(body: unknown): ProviderBalance {
  const raw =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).balance
      : undefined;
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value)) {
    throw new EnviosPerrosError(
      'Envíos Perros balance answer has no numeric balance',
      200,
    );
  }
  return { amountCents: pesosToCents(value), currency: 'MXN' };
}

interface EnviosPerrosResponse {
  status: number;
  body: unknown;
}

export class EnviosPerrosClient {
  private readonly baseUrl: string;
  private readonly fetch: FetchLike;
  private readonly timeoutSignal: (ms: number) => AbortSignal;

  constructor(private readonly options: EnviosPerrosClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.timeoutSignal =
      options.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms));
  }

  /**
   * Colonias of a 5-digit zip code. An unknown zip code is an empty list;
   * ASSUMPTION: a 404/422 for an already validated 5-digit code means
   * «no match» (the docs only document 422 for a missing/short zip code).
   */
  async locations(
    zipCode: string,
    signal?: AbortSignal,
  ): Promise<EnviosPerrosLocation[]> {
    const path = `${LOCATIONS_PATH}?${new URLSearchParams({ zipCode }).toString()}`;
    const response = await this.get(path, signal, [404, 422]);
    if (response.status === 404 || response.status === 422) return [];
    return mapEnviosPerrosLocations(response.body, zipCode);
  }

  async balance(signal?: AbortSignal): Promise<ProviderBalance> {
    const response = await this.get(BALANCE_PATH, signal);
    return mapEnviosPerrosBalance(response.body);
  }

  private async get(
    path: string,
    signal: AbortSignal | undefined,
    tolerated: number[] = [],
  ): Promise<EnviosPerrosResponse> {
    const label = `Envíos Perros GET ${path.split('?')[0]}`;
    const timeout = this.timeoutSignal(this.options.requestTimeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.options.apiToken}`,
        },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      text = await response.text();
    } catch {
      if (timeout.aborted && !signal?.aborted) {
        throw new EnviosPerrosError(
          `${label} timed out`,
          null,
          'PROVIDER_TIMEOUT',
        );
      }
      throw new EnviosPerrosError(`${label} failed`, null);
    }

    if (response.status === 401 || response.status === 403) {
      throw new EnviosPerrosAuthError(
        `${label} answered ${response.status}`,
        response.status,
      );
    }
    const ok = response.status >= 200 && response.status < 300;
    if (!ok && !tolerated.includes(response.status)) {
      throw new EnviosPerrosError(
        `${label} answered ${response.status}`,
        response.status,
      );
    }
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        if (ok) {
          throw new EnviosPerrosError(
            `${label} answered malformed JSON`,
            response.status,
          );
        }
      }
    }
    return { status: response.status, body };
  }
}
