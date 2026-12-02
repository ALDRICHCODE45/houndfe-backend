/**
 * pos-orders-shipping / T1 (S2, contract §6.1) — Envíos Perros settings, from
 * the environment only (owner D4).
 *
 * Connected only when ENVIOS_PERROS_API_TOKEN is present; otherwise this
 * returns null. ENVIOS_PERROS_BASE_URL is optional and must be https; it is
 * the API root WITHOUT `/v3` (the client appends `/v3/...`). A trailing `/v3`
 * is dropped so a copy-pasted docs URL still works. The token lives only in
 * the object returned here and in the HTTP client: never logged.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

/** Production API root. Staging: https://staging-app.enviosperros.com/api. */
export const ENVIOS_PERROS_DEFAULT_BASE_URL =
  'https://app.enviosperros.com/api';
/** Upper bound of one HTTP call to Envíos Perros. */
export const ENVIOS_PERROS_REQUEST_TIMEOUT_MS = 10_000;

export interface EnviosPerrosConfig {
  apiToken: string;
  baseUrl: string;
  requestTimeoutMs: number;
}

function text(config: ConfigService, key: string): string | null {
  const raw = config.get<string>(key);
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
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
  };
}
