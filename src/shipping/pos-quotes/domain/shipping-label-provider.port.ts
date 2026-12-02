/**
 * pos-orders-shipping / T2 (S3, contract §6) — PORT: one shipping provider
 * the POS buys labels from (Skydropx, Envíos Perros).
 *
 * Slice 2 implements only `quoteAll`: EVERY priced rate of the provider for
 * one package (owner D1: the POS shows them all; the bot keeps its own
 * cheapest-only `ShippingCarrier` port, untouched). Purchase, tracking,
 * cancel and pickup join this port in T4–T6.
 *
 * `quoteAll` must stop every HTTP call and poll as soon as `signal` aborts
 * (S3b: a cancelled POS request must not keep consuming the Skydropx rate
 * limit).
 */
import type {
  CarrierAddress,
  CarrierOriginAddress,
  CarrierParcel,
} from '../../quotes/domain/shipping-carrier.port';
import type { ShippingProviderCode } from '../../providers/domain/shipping-provider';

export interface ProviderQuoteRequest {
  tenantId: string;
  origin: CarrierOriginAddress;
  destination: CarrierAddress;
  parcel: CarrierParcel;
  /** Asks the provider to price insurance; null → no insurance price. */
  declaredValueCents: number | null;
}

/**
 * What the provider needs later to buy exactly this rate (Skydropx
 * `rateId`; Envíos Perros courier + service + the Sepomex colonia text).
 */
export type ProviderRateRef = Record<string, string | number | boolean | null>;

export interface ProviderRate {
  /** Carrier as shown to the cashier (e.g. "Estafeta"). */
  carrier: string;
  service: string;
  etaDays: number | null;
  /** Shipping cost in MXN cents, taxes included, insurance excluded. */
  costCents: number;
  /** Insurance price for the declared value; null when not priced. */
  insuranceCostCents: number | null;
  /** End of the price validity; null when the provider does not say. */
  validUntil: Date | null;
  pickupAvailable: boolean;
  pickupRequiredAtPurchase: boolean;
  providerRef: ProviderRateRef;
}

export type ProviderUnavailableReason =
  | 'PROVIDER_NOT_CONNECTED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_ERROR'
  | 'NEIGHBORHOOD_NOT_RECOGNIZED'
  | 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION';

/** One provider that gave no options, and why (contract §2.2, §10.2). */
export interface UnavailableProvider {
  provider: ShippingProviderCode;
  reason: ProviderUnavailableReason;
  /** NEIGHBORHOOD_NOT_RECOGNIZED only: the colonia that did not match. */
  neighborhood?: string | null;
  /** NEIGHBORHOOD_NOT_RECOGNIZED only: the provider's colonias for the CP. */
  suggestions?: string[];
}

/** A provider answered but cannot quote this destination (not a failure). */
export class ProviderQuoteUnavailableError extends Error {
  override name = 'ProviderQuoteUnavailableError';

  constructor(
    readonly reason: 'NEIGHBORHOOD_NOT_RECOGNIZED',
    readonly details: { neighborhood: string | null; suggestions: string[] },
  ) {
    super(reason);
  }
}

export interface ShippingLabelProvider {
  readonly provider: ShippingProviderCode;
  /** Validated API base URL: feeds the environment / production guard. */
  readonly baseUrl: string;
  quoteAll(
    request: ProviderQuoteRequest,
    signal: AbortSignal,
  ): Promise<ProviderRate[]>;
}

/** Every CONFIGURED provider; a missing one is PROVIDER_NOT_CONNECTED. */
export const SHIPPING_LABEL_PROVIDERS = Symbol('SHIPPING_LABEL_PROVIDERS');

/** Every provider the POS knows, in display order. */
export const POS_SHIPPING_PROVIDERS: readonly ShippingProviderCode[] = [
  'SKYDROPX',
  'ENVIOS_PERROS',
];
