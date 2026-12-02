/**
 * pos-orders-shipping / S10 (contract §11.6) — production-money guard.
 *
 * One rule, shared by the read guard (balance, locations, later quotes and
 * tracking; flag `SHIPPING_ALLOW_PRODUCTION_READS`) and the purchase guard of
 * slice 4 (flag `SHIPPING_ALLOW_PRODUCTION_PURCHASES`): a call to a provider
 * is allowed when
 *
 *   - the provider environment is `staging` (sandbox / staging host), or
 *   - the process runs in production (`NODE_ENV === 'production'`), or
 *   - the caller's explicit flag is exactly the string `'true'`.
 *
 * `production`, `custom` (any other host) and `null` (unknown) environments
 * all count as production: the guard fails closed.
 */
import type { ProviderEnvironment } from './shipping-provider';

/** Reason / balanceError of a call the guard skipped. */
export const PRODUCTION_BLOCKED_IN_NON_PRODUCTION =
  'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' as const;

/** Top-level warning of `GET /shipping/providers`. */
export const PRODUCTION_PROVIDER_IN_NON_PRODUCTION =
  'PRODUCTION_PROVIDER_IN_NON_PRODUCTION' as const;

export interface ProductionCallInput {
  providerEnvironment: ProviderEnvironment | null;
  /** Raw `NODE_ENV` of the process. */
  nodeEnv: string | null | undefined;
  /** Raw value of the flag that authorizes this kind of call. */
  allowFlag: string | null | undefined;
}

export function isProductionCallAllowed({
  providerEnvironment,
  nodeEnv,
  allowFlag,
}: ProductionCallInput): boolean {
  return (
    providerEnvironment === 'staging' ||
    nodeEnv === 'production' ||
    allowFlag === 'true'
  );
}
