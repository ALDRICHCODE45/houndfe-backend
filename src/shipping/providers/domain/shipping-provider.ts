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

/**
 * T4 (S5, D8 / Q9) — label paper formats per provider. `purchase`: formats
 * a label can be bought in; `reprint`: `any` (Envíos Perros downloads any
 * size of a bought label: `GET /v3/labels/{tn}/download?documentSize=`) or
 * `purchased_only` (Skydropx: `shipment.printing_format` is chosen per
 * shipment at creation and the label is one `label_url`; the account
 * setting `PATCH /api/v1/settings/printing_formats` is never touched).
 */
export interface ProviderLabelFormats {
  purchase: ReadonlyArray<'thermal_4x6' | 'letter'>;
  reprint: 'any' | 'purchased_only';
}

export const PROVIDER_LABEL_FORMATS: Readonly<
  Record<ShippingProviderCode, ProviderLabelFormats>
> = {
  ENVIOS_PERROS: { purchase: ['thermal_4x6', 'letter'], reprint: 'any' },
  SKYDROPX: { purchase: ['thermal_4x6', 'letter'], reprint: 'purchased_only' },
};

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
 * response body or a credential. `providerMessage` is the provider's own
 * human text of a non-2xx answer (`message` / `error`, bounded), never the
 * raw body.
 */
export class ShippingProviderError extends Error {
  override name = 'ShippingProviderError';

  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly status: number | null = null,
    readonly providerMessage: string | null = null,
  ) {
    super(message);
  }
}

/**
 * Known API hosts per provider and environment (contract §6.1, §10.1, §11.6).
 * Any host not listed is `custom` (the production guard treats it as
 * production).
 */
const HOSTS: Record<
  ShippingProviderCode,
  { production: readonly string[]; staging: readonly string[] }
> = {
  ENVIOS_PERROS: {
    production: ['app.enviosperros.com'],
    staging: ['staging-app.enviosperros.com'],
  },
  SKYDROPX: {
    // The Skydropx docs show examples on pro.skydropx.com/api/v1.
    production: ['api-pro.skydropx.com', 'pro.skydropx.com'],
    // Sandbox host of docs/shipping-quotes.md §6.1; the exact sandbox API
    // host is still to be confirmed by the owner (more may be added).
    staging: ['sb-pro.skydropx.com'],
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
  if (known.production.includes(host)) return 'production';
  if (known.staging.includes(host)) return 'staging';
  return 'custom';
}
