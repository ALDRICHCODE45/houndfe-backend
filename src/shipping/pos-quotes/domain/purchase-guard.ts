/**
 * pos-orders-shipping / T4 (S10, contract §11.6) — production-money guard
 * for calls that SPEND money with a provider: label purchase now, pickup
 * request and insurance/protection later (T6).
 *
 * Same rule as the read guard (`isProductionCallAllowed`), with its own
 * flag `SHIPPING_ALLOW_PRODUCTION_PURCHASES`: allowed only when the provider
 * base URL is its staging/sandbox host, or the process runs with
 * `NODE_ENV=production`, or the flag is exactly the string `'true'`. A
 * production or custom host from any other process is refused with
 * `ProductionPurchaseBlockedError` (→ `403 PRODUCTION_PURCHASE_BLOCKED
 * {provider, environment}`).
 *
 * Enforced inside every adapter's money-spending method (single choke
 * point: services, jobs and reconcile cannot bypass it); services also call
 * `assertPurchaseAllowed()` of the adapter before writing a shipment row so
 * the refusal happens before anything is stored.
 */
import { isProductionCallAllowed } from '../../providers/domain/production-guard';
import {
  deriveProviderEnvironment,
  type ProviderEnvironment,
  type ShippingProviderCode,
} from '../../providers/domain/shipping-provider';

export const PRODUCTION_PURCHASE_BLOCKED = 'PRODUCTION_PURCHASE_BLOCKED';

export interface PurchaseGuardOptions {
  /** Raw NODE_ENV; absent counts as non-production (fails closed). */
  nodeEnv: string | null | undefined;
  /** Raw SHIPPING_ALLOW_PRODUCTION_PURCHASES; only `'true'` enables. */
  allowProductionPurchases: string | null | undefined;
}

export class ProductionPurchaseBlockedError extends Error {
  override name = 'ProductionPurchaseBlockedError';

  constructor(
    readonly provider: ShippingProviderCode,
    readonly environment: ProviderEnvironment | null,
  ) {
    super(
      `${provider} purchase blocked: ${environment ?? 'unknown'} provider from a non-production process`,
    );
  }
}

export function isPurchaseAllowed(
  provider: ShippingProviderCode,
  baseUrl: string,
  options: PurchaseGuardOptions,
): boolean {
  return isProductionCallAllowed({
    providerEnvironment: deriveProviderEnvironment(provider, baseUrl),
    nodeEnv: options.nodeEnv,
    allowFlag: options.allowProductionPurchases,
  });
}

/** @throws ProductionPurchaseBlockedError when the call would spend real money from dev. */
export function assertPurchaseAllowed(
  provider: ShippingProviderCode,
  baseUrl: string,
  options: PurchaseGuardOptions,
): void {
  if (isPurchaseAllowed(provider, baseUrl, options)) return;
  throw new ProductionPurchaseBlockedError(
    provider,
    deriveProviderEnvironment(provider, baseUrl),
  );
}
