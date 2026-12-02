/**
 * pos-orders-shipping / T1 (S2, contract §6.1) — Envíos Perros settings, from
 * the environment only (owner D4).
 *
 * Connected only when ENVIOS_PERROS_API_TOKEN is present; otherwise this
 * returns null. ENVIOS_PERROS_BASE_URL is optional and must be https; it is
 * the API root WITHOUT `/v3` (the client appends `/v3/...`). A trailing `/v3`
 * is dropped so a copy-pasted docs URL still works. The token lives only in
 * the object returned here and in the HTTP client: never logged.
 *
 * ENVIOS_PERROS_LABEL_TIMEOUT_MS (optional, integer 5000–180000, default
 * 60000) bounds the money-moving calls only — label purchase, cancel and
 * pickup. Live incident 2026-12-02 (Log L37): `POST /v3/labels` quotes,
 * charges and generates with the carrier in one call; the 10 s read bound
 * cut it while Envíos Perros still created and charged the label. An invalid
 * value falls back to the default with a warning (only the key is logged).
 *
 * ENVIOS_PERROS_QUOTE_TIMEOUT_MS (optional, integer 5000–60000, default
 * 25000) bounds `POST /v3/rates` only. Live 2026-12-02 (Log L41): on the
 * verified staging account rates take ~7.0–7.6 s and sometimes crossed the
 * 10 s read bound (POS quote: ENVIOS_PERROS PROVIDER_TIMEOUT). Other reads
 * (locations ~300 ms, balance, tracking…) keep 10 s. Same invalid-value
 * rule as the label timeout (default + key-only warning).
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

/** Production API root. Staging: https://staging-app.enviosperros.com/api. */
export const ENVIOS_PERROS_DEFAULT_BASE_URL =
  'https://app.enviosperros.com/api';
/** Upper bound of one read HTTP call to Envíos Perros (not rates). */
export const ENVIOS_PERROS_REQUEST_TIMEOUT_MS = 10_000;
/** Default upper bound of one money-moving call (label, cancel, pickup). */
export const ENVIOS_PERROS_LABEL_TIMEOUT_MS = 60_000;
export const ENVIOS_PERROS_LABEL_TIMEOUT_MIN_MS = 5_000;
export const ENVIOS_PERROS_LABEL_TIMEOUT_MAX_MS = 180_000;
/** Default upper bound of one `POST /v3/rates` call. */
export const ENVIOS_PERROS_QUOTE_TIMEOUT_MS = 25_000;
export const ENVIOS_PERROS_QUOTE_TIMEOUT_MIN_MS = 5_000;
export const ENVIOS_PERROS_QUOTE_TIMEOUT_MAX_MS = 60_000;

export interface EnviosPerrosConfig {
  apiToken: string;
  baseUrl: string;
  requestTimeoutMs: number;
  /** Bound of `POST /v3/labels`, `DELETE /v3/labels` and pickup. */
  labelTimeoutMs: number;
  /** Bound of `POST /v3/rates` (live 2026-12-02, Log L41). */
  quoteTimeoutMs: number;
}

function text(config: ConfigService, key: string): string | null {
  const raw = config.get<string>(key);
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

/** Optional integer in [min, max]; otherwise the default + key-only warning. */
function boundedMs(
  config: ConfigService,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = text(config, key);
  if (raw === null) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isSafeInteger(value) && value >= min && value <= max) {
    return value;
  }
  new Logger('ShippingProviders').warn(
    `${key} must be an integer between ${min} and ${max}; using ${fallback}`,
  );
  return fallback;
}

export function readEnviosPerrosConfig(
  config: ConfigService,
): EnviosPerrosConfig | null {
  const apiToken = text(config, 'ENVIOS_PERROS_API_TOKEN');
  if (!apiToken) return null;

  const raw =
    text(config, 'ENVIOS_PERROS_BASE_URL') ?? ENVIOS_PERROS_DEFAULT_BASE_URL;
  let protocol: string | null = null;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    protocol = null;
  }
  if (protocol !== 'https:') {
    // Never send the token to a host nobody meant: stay not configured.
    new Logger('ShippingProviders').warn(
      'ENVIOS_PERROS_BASE_URL is not an https URL; Envíos Perros is not configured',
    );
    return null;
  }

  const baseUrl = raw.replace(/\/+$/, '').replace(/\/v3$/i, '');
  return {
    apiToken,
    baseUrl,
    requestTimeoutMs: ENVIOS_PERROS_REQUEST_TIMEOUT_MS,
    labelTimeoutMs: boundedMs(
      config,
      'ENVIOS_PERROS_LABEL_TIMEOUT_MS',
      ENVIOS_PERROS_LABEL_TIMEOUT_MS,
      ENVIOS_PERROS_LABEL_TIMEOUT_MIN_MS,
      ENVIOS_PERROS_LABEL_TIMEOUT_MAX_MS,
    ),
    quoteTimeoutMs: boundedMs(
      config,
      'ENVIOS_PERROS_QUOTE_TIMEOUT_MS',
      ENVIOS_PERROS_QUOTE_TIMEOUT_MS,
      ENVIOS_PERROS_QUOTE_TIMEOUT_MIN_MS,
      ENVIOS_PERROS_QUOTE_TIMEOUT_MAX_MS,
    ),
  };
}
