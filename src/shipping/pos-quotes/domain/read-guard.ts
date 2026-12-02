/**
 * pos-orders-shipping / T5 (S6, S10; contract §11.6) — production READ guard
 * for provider calls made outside the quote engine (tracking now).
 *
 * Same rule as the quote / balance / locations reads
 * (`isProductionCallAllowed` with `SHIPPING_ALLOW_PRODUCTION_READS`): a
 * non-production process may read only from a provider's staging / sandbox
 * host unless the flag is exactly `'true'`. Enforced inside the adapter
 * (single choke point: the poller, the refresh route and anything later
 * cannot bypass it). Absent options fail closed.
 */
import { isProductionCallAllowed } from '../../providers/domain/production-guard';
import {
  deriveProviderEnvironment,
  type ProviderEnvironment,
  type ShippingProviderCode,
} from '../../providers/domain/shipping-provider';

export interface ReadGuardOptions {
  /** Raw NODE_ENV; absent counts as non-production. */
  nodeEnv: string | null | undefined;
  /** Raw SHIPPING_ALLOW_PRODUCTION_READS; only `'true'` enables. */
  allowProductionReads: string | null | undefined;
}

export const FAIL_CLOSED_READ_GUARD: ReadGuardOptions = {
  nodeEnv: null,
  allowProductionReads: null,
};

export class ProductionReadBlockedError extends Error {
  override name = 'ProductionReadBlockedError';

  constructor(
    readonly provider: ShippingProviderCode,
    readonly environment: ProviderEnvironment | null,
  ) {
    super(
      `${provider} read blocked: ${environment ?? 'unknown'} provider from a non-production process`,
    );
  }
}

/** @throws ProductionReadBlockedError */
export function assertReadAllowed(
  provider: ShippingProviderCode,
  baseUrl: string,
  options: ReadGuardOptions,
): void {
  const environment = deriveProviderEnvironment(provider, baseUrl);
  const allowed = isProductionCallAllowed({
    providerEnvironment: environment,
    nodeEnv: options.nodeEnv,
    allowFlag: options.allowProductionReads,
  });
  if (!allowed) throw new ProductionReadBlockedError(provider, environment);
}
