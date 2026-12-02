/**
 * pos-orders-shipping / T1 (S2) — HTTP client for Envíos Perros API v3
 * (`enviosperros.readme.io`, read 2026-12-01; never called live yet).
 *
 * - Bearer token auth (`Authorization: Bearer <token>`), JSON headers.
 * - Every call is bounded by the caller signal and by `requestTimeoutMs`
 *   (reads, 10 s), `quoteTimeoutMs` (`POST /v3/rates`, default 25 s) or
 *   `labelTimeoutMs` (money-moving calls: label purchase, cancel, pickup;
 *   default 60 s). Live incident 2026-12-02 (Log L37): `POST /v3/labels`
 *   quotes, charges and generates with the carrier in one call and outlasted
 *   10 s while EP still charged it. Live 2026-12-02 (Log L41): rates take
 *   ~7–7.6 s on the verified account and sometimes crossed 10 s.
 * - Errors are typed: `EnviosPerrosAuthError` (401/403) vs `EnviosPerrosError`
 *   (any other failure: timeout, network, 4xx/5xx, malformed answer). They
 *   never carry response bodies or the token; only the provider's own text
 *   (`message` / `error`, bounded) as `providerMessage` (EP audit
 *   2026-12-02).
 * - Rate limit: 500 calls/min per token (`x-ratelimit-limit` /
 *   `x-ratelimit-remaining` headers, getting-started docs); not read here —
 *   the tracking poller spaces Envíos Perros calls (≈300/min).
 *
 * Slice 1 implements locations (Sepomex colonias) and balance; T2 adds rates
 * (`POST /v3/rates`, raw answer mapped by the POS quote adapter) and the
 * insurable goods catalog. T4 adds the label purchase (`POST /v3/labels`,
 * only through the guarded label adapter), label and policy downloads
 * (base64 PDF). T5 adds tracking (`GET /v3/labels/{tn}/tracking`). T6 adds
 * label cancel (`DELETE /v3/labels`) and pickup request
 * (`POST /v3/labels/{tn}/pickup`), both only through the guarded adapter.
 */
import {
  ShippingProviderError,
  type ProviderBalance,
  type ProviderErrorCode,
} from '../../domain/shipping-provider';
import {
  ENVIOS_PERROS_LABEL_TIMEOUT_MS,
  ENVIOS_PERROS_QUOTE_TIMEOUT_MS,
} from './envios-perros.config';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class EnviosPerrosError extends ShippingProviderError {
  override name = 'EnviosPerrosError';

  constructor(
    message: string,
    status: number | null,
    code: ProviderErrorCode = 'PROVIDER_ERROR',
    providerMessage: string | null = null,
  ) {
    super(code, message, status, providerMessage);
  }
}

/** The token was refused (missing, revoked, or for another environment). */
export class EnviosPerrosAuthError extends EnviosPerrosError {
  override name = 'EnviosPerrosAuthError';

  constructor(
    message: string,
    status: number,
    providerMessage?: string | null,
  ) {
    super(message, status, 'PROVIDER_AUTH_FAILED', providerMessage ?? null);
  }
}

/** Longest provider text kept on an error (never the raw body). */
const PROVIDER_MESSAGE_MAX = 300;

/**
 * EP compliance audit (2026-12-02) — the human text of a non-2xx answer:
 * documented shapes are 422 `{message, errors}` / `{message}`, 403 / 404 /
 * 503 `{message}` and cancel 500 `{error}`. Anything else (HTML, empty,
 * non-JSON) → null. Bounded; the rest of the body is never kept.
 */
export function enviosPerrosErrorText(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const record = body as Record<string, unknown>;
  const raw =
    typeof record.message === 'string'
      ? record.message
      : typeof record.error === 'string'
        ? record.error
        : null;
  return raw === null ? null : boundEnviosPerrosText(raw);
}

/**
 * Trim + cap a provider text at {@link PROVIDER_MESSAGE_MAX} code points (an
 * emoji at the boundary is never split into a lone surrogate). Blank → null.
 */
export function boundEnviosPerrosText(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === ''
    ? null
    : Array.from(trimmed).slice(0, PROVIDER_MESSAGE_MAX).join('');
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
  /** Bound of reads (everything but rates and money-moving calls). */
  requestTimeoutMs: number;
  /**
   * Bound of the money-moving calls (createLabel, cancelLabels,
   * requestPickup); defaults to {@link ENVIOS_PERROS_LABEL_TIMEOUT_MS}.
   */
  labelTimeoutMs?: number;
  /**
   * Bound of `POST /v3/rates`; defaults to
   * {@link ENVIOS_PERROS_QUOTE_TIMEOUT_MS} (live 2026-12-02, Log L41).
   */
  quoteTimeoutMs?: number;
  fetch?: FetchLike;
  /** Abort signal of one call; tests replace it to observe the timeout. */
  timeoutSignal?: (ms: number) => AbortSignal;
}

/** Which timeout bounds a call: reads, `POST /v3/rates`, or money moves. */
type CallKind = 'read' | 'quote' | 'money';

const LOCATIONS_PATH = '/v3/locations';
const BALANCE_PATH = '/v3/balance';
const RATES_PATH = '/v3/rates';
const COMMODITIES_PATH = '/v3/insurance/commodities';
const LABELS_PATH = '/v3/labels';

/** `documentSize` of `GET /v3/labels/{trackingNumber}/download`. */
export type EnviosPerrosDocumentSize = 'thermal' | 'letter';

/** Raw answer of a call whose non-2xx bodies the caller maps itself. */
export interface EnviosPerrosRawResponse {
  status: number;
  body: unknown;
}

/** One insurable good (`GET /v3/insurance/commodities`). */
export interface EnviosPerrosCommodity {
  id: number;
  description: string;
  category: string | null;
}

/**
 * `{ data: [{ id, description, category }] }`. Rows without an integer id or
 * a description are dropped (the label needs both verbatim).
 */
export function mapEnviosPerrosCommodities(
  body: unknown,
): EnviosPerrosCommodity[] {
  const data =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).data
      : undefined;
  if (!Array.isArray(data)) {
    throw new EnviosPerrosError(
      'Envíos Perros commodities answer has no data list',
      200,
    );
  }
  const rows: EnviosPerrosCommodity[] = [];
  for (const item of data as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as Record<string, unknown>;
    const description =
      typeof row.description === 'string' ? row.description : '';
    if (!Number.isSafeInteger(row.id) || description.trim() === '') continue;
    rows.push({
      id: row.id as number,
      description,
      category: str(row.category) || null,
    });
  }
  return rows;
}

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

  /** `POST /v3/rates`; the raw answer (mapped by the POS quote adapter). */
  async rates(body: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await this.send(
      'POST',
      RATES_PATH,
      signal,
      [],
      body,
      'quote',
    );
    return response.body;
  }

  async insuranceCommodities(
    signal?: AbortSignal,
  ): Promise<EnviosPerrosCommodity[]> {
    const response = await this.get(COMMODITIES_PATH, signal);
    return mapEnviosPerrosCommodities(response.body);
  }

  /**
   * T4 — `POST /v3/labels` (SPENDS balance). 403 (account limitation) and
   * 422 (validation / business errors) come back raw for the label adapter
   * to map; 401, other non-2xx, timeouts and network errors throw. Never
   * called directly by services: only through the guarded label adapter.
   */
  createLabel(body: unknown): Promise<EnviosPerrosRawResponse> {
    return this.send('POST', LABELS_PATH, undefined, [403, 422], body, 'money');
  }

  /** T4 — `GET /v3/labels/{tn}/download?documentSize=`; 404 comes back raw. */
  downloadLabel(
    trackingNumber: string,
    documentSize: EnviosPerrosDocumentSize,
  ): Promise<EnviosPerrosRawResponse> {
    const query = new URLSearchParams({ documentSize }).toString();
    return this.get(
      `${LABELS_PATH}/${encodeURIComponent(trackingNumber)}/download?${query}`,
      undefined,
      [404],
    );
  }

  /** T4 — `GET /v3/insurance/{tn}/policy`; 403/404 come back raw. */
  downloadPolicy(trackingNumber: string): Promise<EnviosPerrosRawResponse> {
    return this.get(
      `/v3/insurance/${encodeURIComponent(trackingNumber)}/policy`,
      undefined,
      [403, 404],
    );
  }

  /**
   * T5 — `GET /v3/labels/{tn}/tracking` (trackLabelV3); 404 (unknown
   * tracking number / no events yet) comes back raw. Bound to the caller
   * signal (the poller and the refresh route abort it).
   */
  tracking(
    trackingNumber: string,
    signal?: AbortSignal,
  ): Promise<EnviosPerrosRawResponse> {
    return this.get(
      `${LABELS_PATH}/${encodeURIComponent(trackingNumber)}/tracking`,
      signal,
      [404],
    );
  }

  /**
   * T6 — `DELETE /v3/labels {trackingNumbers}` (cancelLabelsV3: voids the
   * labels and refunds the balance after a grace period). 422 comes back
   * raw; only through the guarded label adapter.
   */
  cancelLabels(trackingNumbers: string[]): Promise<EnviosPerrosRawResponse> {
    return this.send(
      'DELETE',
      LABELS_PATH,
      undefined,
      [422],
      { trackingNumbers },
      'money',
    );
  }

  /**
   * T6 — `POST /v3/labels/{tn}/pickup {pickupAt}` (requestPickupV3). 403
   * (business refusal: not available, limit, date / window), 404 and 422
   * come back raw; only through the guarded label adapter.
   */
  requestPickup(
    trackingNumber: string,
    body: { pickupAt: string },
  ): Promise<EnviosPerrosRawResponse> {
    return this.send(
      'POST',
      `${LABELS_PATH}/${encodeURIComponent(trackingNumber)}/pickup`,
      undefined,
      [403, 404, 422],
      body,
      'money',
    );
  }

  private timeoutMs(kind: CallKind): number {
    if (kind === 'money') {
      return this.options.labelTimeoutMs ?? ENVIOS_PERROS_LABEL_TIMEOUT_MS;
    }
    if (kind === 'quote') {
      return this.options.quoteTimeoutMs ?? ENVIOS_PERROS_QUOTE_TIMEOUT_MS;
    }
    return this.options.requestTimeoutMs;
  }

  private get(
    path: string,
    signal: AbortSignal | undefined,
    tolerated: number[] = [],
  ): Promise<EnviosPerrosResponse> {
    return this.send('GET', path, signal, tolerated);
  }

  private async send(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    signal: AbortSignal | undefined,
    tolerated: number[] = [],
    body?: unknown,
    kind: CallKind = 'read',
  ): Promise<EnviosPerrosResponse> {
    const label = `Envíos Perros ${method} ${path.split('?')[0]}`;
    const timeout = this.timeoutSignal(this.timeoutMs(kind));
    let response: Response;
    let text: string;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

    if (
      response.status === 401 ||
      (response.status === 403 && !tolerated.includes(403))
    ) {
      throw new EnviosPerrosAuthError(
        `${label} answered ${response.status}`,
        response.status,
        enviosPerrosErrorText(text),
      );
    }
    const ok = response.status >= 200 && response.status < 300;
    if (!ok && !tolerated.includes(response.status)) {
      throw new EnviosPerrosError(
        `${label} answered ${response.status}`,
        response.status,
        'PROVIDER_ERROR',
        enviosPerrosErrorText(text),
      );
    }
    let parsed: unknown = null;
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (ok) {
          throw new EnviosPerrosError(
            `${label} answered malformed JSON`,
            response.status,
          );
        }
      }
    }
    return { status: response.status, body: parsed };
  }
}
