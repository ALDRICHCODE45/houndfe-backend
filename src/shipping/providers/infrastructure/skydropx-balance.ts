/**
 * pos-orders-shipping / T1 (S2, contract §10.1) — Skydropx PRO credits.
 *
 * `GET /api/v1/finance/credits` is documented in the public OpenAPI
 * (`pro.skydropx.com/es-MX/api-docs.json`, read 2026-12-01) as
 * `{ data: { balance: <number>, currency: "MXN" }, meta: { country_code } }`.
 * ASSUMPTION (never called live): `balance` is in currency units (pesos), as
 * in the docs example `1500.5`.
 */
import {
  SkydropxError,
  type SkydropxRequester,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import {
  ShippingProviderError,
  type ProviderBalance,
} from '../domain/shipping-provider';

export const SKYDROPX_CREDITS_PATH = '/api/v1/finance/credits';

export function mapSkydropxCredits(body: unknown): ProviderBalance {
  const data =
    typeof body === 'object' && body !== null
      ? (body as { data?: unknown }).data
      : undefined;
  const record =
    typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>)
      : {};
  const balance = record.balance;
  if (typeof balance !== 'number' || !Number.isFinite(balance)) {
    throw new ShippingProviderError(
      'PROVIDER_ERROR',
      'Skydropx credits answer has no numeric balance',
      200,
    );
  }
  const currency =
    typeof record.currency === 'string' && record.currency.trim() !== ''
      ? record.currency.trim().toUpperCase()
      : 'MXN';
  return {
    amountCents: Math.round(Number((balance * 100).toFixed(4))),
    currency,
  };
}

export async function fetchSkydropxBalance(
  http: SkydropxRequester,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ProviderBalance> {
  let response: { body: unknown };
  try {
    response = await http.request(
      'GET',
      SKYDROPX_CREDITS_PATH,
      undefined,
      signal,
      timeoutMs,
    );
  } catch (error) {
    if (
      error instanceof SkydropxError &&
      (error.status === 401 || error.status === 403)
    ) {
      throw new ShippingProviderError(
        'PROVIDER_AUTH_FAILED',
        `Skydropx credits answered ${error.status}`,
        error.status,
      );
    }
    throw new ShippingProviderError(
      'PROVIDER_ERROR',
      'Skydropx credits request failed',
      error instanceof SkydropxError ? error.status : null,
    );
  }
  return mapSkydropxCredits(response.body);
}
