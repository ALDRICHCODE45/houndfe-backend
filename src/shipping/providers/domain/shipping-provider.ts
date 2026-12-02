/**
 * pos-orders-shipping / T1 (S2, contract §10.1) — shipping providers the POS
 * can use for carrier orders, their status vocabulary and the provider error
 * every adapter normalizes to.
 *
 * Credentials live only in the server environment (owner D4): nothing here
 * carries a token, a secret or a provider response body.
 */

export type ShippingProviderCode = 'SKYDROPX' | 'ENVIOS_PERROS';

export type ProviderStatus = 'connected' | 'not_configured';

export type ProviderEnvironment = 'staging' | 'production' | 'custom';

export interface ProviderCapabilities {
  quote: boolean;
  label: boolean;
  track: boolean;
  cancel: boolean;
  pickup: boolean;
  insurance: boolean;
  webhooks: boolean;
}

/** Provider account balance (Envíos Perros saldo, Skydropx credits). */
export interface ProviderBalance {
  amountCents: number;
  currency: string;
}

export type ProviderErrorCode =
  | 'PROVIDER_AUTH_FAILED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_ERROR';

/**
 * A provider call failed. `status` is the HTTP status the provider answered,
 * or null (timeout, network, malformed answer). The message never carries a
 * response body or a credential.
 */
export class ShippingProviderError extends Error {
  override name = 'ShippingProviderError';

  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** Known API hosts per provider (contract §6.1, §10.1). */
const HOSTS: Record<
  ShippingProviderCode,
  { production: string; staging: string }
> = {
  ENVIOS_PERROS: {
    production: 'app.enviosperros.com',
    staging: 'staging-app.enviosperros.com',
  },
  SKYDROPX: {
    production: 'api-pro.skydropx.com',
    // Sandbox host of docs/shipping-quotes.md §6.1 (to confirm live).
    staging: 'sb-pro.skydropx.com',
  },
};

/**
 * `staging` / `production` for the documented hosts, `custom` for any other
 * base URL, `null` when the provider is not configured.
 */
export function deriveProviderEnvironment(
  provider: ShippingProviderCode,
  baseUrl: string | null,
): ProviderEnvironment | null {
  if (baseUrl === null) return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return 'custom';
  }
  const known = HOSTS[provider];
  if (host === known.production) return 'production';
  if (host === known.staging) return 'staging';
  return 'custom';
}
