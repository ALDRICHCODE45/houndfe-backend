/**
 * pos-orders-shipping / T2 (S3, contract §6) — PORT: one shipping provider
 * the POS buys labels from (Skydropx, Envíos Perros).
 *
 * Slice 2 implements only `quoteAll`: EVERY priced rate of the provider for
 * one package (owner D1: the POS shows them all; the bot keeps its own
 * cheapest-only `ShippingCarrier` port, untouched). T4 adds the purchase
 * surface as `ShippingLabelPurchaser` (purchase, findPurchase, downloadLabel,
 * downloadPolicy, guarded by the production-money guard); tracking, cancel
 * and pickup join in T5–T6.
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

export type { CarrierParcel };
import type { ShippingProviderCode } from '../../providers/domain/shipping-provider';
import type { TrackingStatus } from './tracking-status';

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
  | 'NO_RATES'
  | 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION';

/**
 * One rate the provider listed but refused (Envíos Perros `available:false`
 * with `summary` + `comment`, e.g. «Tu cuenta no está verificada…»). Texts
 * pass through verbatim; null when the provider sent none.
 */
export interface ProviderRateRejection {
  service: string | null;
  message: string | null;
}

/** At most this many rejections are reported per provider. */
export const MAX_RATE_REJECTIONS = 10;

/** Exact-duplicate pairs removed, first occurrence kept, bounded. */
export function boundRejections(
  rejections: readonly ProviderRateRejection[],
): ProviderRateRejection[] {
  const seen = new Set<string>();
  const out: ProviderRateRejection[] = [];
  for (const { service, message } of rejections) {
    const key = JSON.stringify([service, message]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ service, message });
    if (out.length === MAX_RATE_REJECTIONS) break;
  }
  return out;
}

/** One provider that gave no options, and why (contract §2.2, §10.2). */
export interface UnavailableProvider {
  provider: ShippingProviderCode;
  reason: ProviderUnavailableReason;
  /** NEIGHBORHOOD_NOT_RECOGNIZED only: the colonia that did not match. */
  neighborhood?: string | null;
  /** NEIGHBORHOOD_NOT_RECOGNIZED only: the provider's colonias for the CP. */
  suggestions?: string[];
  /** NO_RATES only: the rates the provider refused ([] when none listed). */
  details?: { rejections: ProviderRateRejection[] };
}

export interface NeighborhoodNotRecognizedDetails {
  neighborhood: string | null;
  suggestions: string[];
}

export interface NoRatesDetails {
  rejections: ProviderRateRejection[];
}

/** A provider answered but cannot quote this destination (not a failure). */
export class ProviderQuoteUnavailableError extends Error {
  override name = 'ProviderQuoteUnavailableError';

  constructor(
    reason: 'NEIGHBORHOOD_NOT_RECOGNIZED',
    details: NeighborhoodNotRecognizedDetails,
  );
  constructor(reason: 'NO_RATES', details: NoRatesDetails);
  constructor(
    readonly reason: 'NEIGHBORHOOD_NOT_RECOGNIZED' | 'NO_RATES',
    readonly details: NeighborhoodNotRecognizedDetails | NoRatesDetails,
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

// ── T4 (S5, S10; contract §4.2–§4.4, §6, §11.6) — label purchase ─────────

/** Label paper (owner D8 / Q9): thermal 4x6 in or letter («carta»). */
export type LabelFormat = 'thermal_4x6' | 'letter';

export const LABEL_FORMATS: readonly LabelFormat[] = ['thermal_4x6', 'letter'];

/**
 * Which formats a provider can produce: `purchase` lists the formats the
 * label can be bought in; `reprint` says whether a bought label can be
 * downloaded again in ANOTHER format (`any`) or only in the format it was
 * bought in (`purchased_only`).
 */
export interface LabelFormatSupport {
  purchase: readonly LabelFormat[];
  reprint: 'any' | 'purchased_only';
}

/** One party of the label (sender = the sucursal, recipient = customer). */
export interface PurchaseParty {
  company: string;
  name: string;
  phone: string;
  email: string;
  street: string;
  exteriorNumber: string;
  interiorNumber: string | null;
  /** Colonia (Envíos Perros: the Sepomex text matched at quote time). */
  neighborhood: string;
  municipality: string;
  state: string;
  postalCode: string;
  references: string | null;
  rfc: string | null;
}

export type CartaPorteField = 'satProductCode' | 'satUnitCode' | 'packageType';

export interface CartaPorte {
  satProductCode: string | null;
  satUnitCode: string | null;
  /** Skydropx packaging catalog code (e.g. "4G"). */
  packageType: string | null;
}

export interface PurchaseInsurance {
  declaredValueCents: number;
  commodityId: number;
  commodityDescription: string;
  beneficiary: 'sender' | 'recipient';
  condition: 'new' | 'used';
  nationality: string | null;
}

export interface PurchaseRequest {
  tenantId: string;
  /** Our shipment id (never sent where the provider has no reference). */
  reference: string;
  /** The rate to buy, from the re-quote made just before (§4.2). */
  rateRef: ProviderRateRef;
  carrier: string;
  service: string;
  origin: PurchaseParty;
  destination: PurchaseParty;
  parcel: CarrierParcel;
  /** Short content description printed on the label. */
  contentDescription: string;
  labelFormat: LabelFormat;
  cartaPorte: CartaPorte;
  insurance: PurchaseInsurance | null;
}

/** A label the provider confirmed as bought. */
export interface PurchasedLabel {
  /** Skydropx shipment id; Envíos Perros uses the tracking number. */
  providerShipmentId: string;
  trackingNumber: string;
  trackingUrl: string | null;
  /** Real shipping cost the provider charged, insurance excluded. */
  costCents: number | null;
  insuranceCostCents: number | null;
  policyNumber: string | null;
}

export type PurchaseRejectionCode =
  | 'PROVIDER_INSUFFICIENT_BALANCE'
  | 'PROVIDER_VALIDATION'
  | 'INSURANCE_RFC_REQUIRED'
  | 'PROVIDER_AUTH_FAILED'
  | 'PROVIDER_ERROR';

/**
 * The provider definitely did NOT buy the label (documented 4xx). The
 * shipment becomes FAILED and the order may buy again. `fields` / `message`
 * are the provider's own validation texts (Spanish from Envíos Perros).
 */
export class ProviderPurchaseRejectedError extends Error {
  override name = 'ProviderPurchaseRejectedError';

  constructor(
    readonly code: PurchaseRejectionCode,
    message: string,
    readonly details: {
      fields?: Record<string, string[]>;
      message?: string | null;
      beneficiary?: 'sender' | 'recipient';
    } = {},
  ) {
    super(message);
  }
}

/**
 * The outcome is uncertain (timeout, network error, 5xx, an unreadable 2xx
 * answer, or a label still not confirmed when the poll bound ran out): the
 * label MAY have been bought. Never retried automatically (§4.3).
 * `providerShipmentId` is set when the provider already gave an id.
 */
export class ProviderPurchaseUnknownError extends Error {
  override name = 'ProviderPurchaseUnknownError';

  constructor(
    message: string,
    readonly providerShipmentId: string | null = null,
  ) {
    super(message);
  }
}

/** The provider cannot produce this format for this label. */
export class LabelFormatNotSupportedError extends Error {
  override name = 'LabelFormatNotSupportedError';

  constructor(readonly supported: readonly LabelFormat[]) {
    super('Label format not supported');
  }
}

/** The provider has no document (yet) for this label / policy. */
export class ProviderDocumentNotAvailableError extends Error {
  override name = 'ProviderDocumentNotAvailableError';
}

export interface ShipmentLookup {
  providerShipmentId: string | null;
  trackingNumber: string | null;
  /** Format the label was bought in (reprint rules). */
  labelFormat: LabelFormat;
}

/** `findPurchase` answer for reconcile (§4.3 step 5). */
export type PurchaseLookupResult =
  | { kind: 'purchased'; label: PurchasedLabel }
  | { kind: 'not_purchased' }
  /** The provider cannot tell (no listing / no id): manual reconcile. */
  | { kind: 'unknown' };

/**
 * A provider the POS can BUY labels from. Every money-spending method checks
 * the purchase guard first and makes zero HTTP calls when it refuses.
 */
export interface ShippingLabelPurchaser extends ShippingLabelProvider {
  readonly labelFormats: LabelFormatSupport;
  /** Carta Porte fields the provider refuses to buy without. */
  readonly requiredCartaPorte: readonly CartaPorteField[];
  readonly supportsInsurance: boolean;
  /** Can pickup data ride on the label call itself? */
  readonly supportsPickupAtPurchase: boolean;
  /** @throws ProductionPurchaseBlockedError (no HTTP call). */
  assertPurchaseAllowed(): void;
  /**
   * Buys the label. @throws ProductionPurchaseBlockedError before any call,
   * ProviderPurchaseRejectedError (definite), ProviderPurchaseUnknownError.
   */
  purchase(request: PurchaseRequest): Promise<PurchasedLabel>;
  /** Reconcile lookup; never buys. */
  findPurchase(lookup: ShipmentLookup): Promise<PurchaseLookupResult>;
  /** PDF bytes. @throws LabelFormatNotSupportedError, ProviderDocumentNotAvailableError. */
  downloadLabel(lookup: ShipmentLookup, format: LabelFormat): Promise<Buffer>;
  /** Insurance policy PDF; null when the provider has no policy download. */
  downloadPolicy: ((lookup: ShipmentLookup) => Promise<Buffer>) | null;
}

/** Same instances as SHIPPING_LABEL_PROVIDERS, with the purchase surface. */
export const SHIPPING_LABEL_PURCHASERS = Symbol('SHIPPING_LABEL_PURCHASERS');

// ── T5 (S6; contract §4.4, §5) — tracking ─────────────────────────────────

/** What a provider needs to track one bought label. */
export interface TrackingLookup {
  /** Skydropx shipment id (null after a manual reconcile by tracking number). */
  providerShipmentId: string | null;
  trackingNumber: string;
  /** Carrier as stored on the shipment (e.g. "FedEx", "Estafeta"). */
  carrier: string;
}

/** One provider event, normalized (contract §4.4 `shipment_tracking_events`). */
export interface NormalizedTrackingEvent {
  /** Null when the provider gave no usable timestamp (filled at ingestion). */
  occurredAt: Date | null;
  /** Normalized status; null = raw status not in the provider table. */
  status: TrackingStatus | null;
  /** The provider's own status code, verbatim (trimmed). */
  rawStatus: string;
  description: string | null;
  location: string | null;
}

export interface TrackingResult {
  /** Oldest first is not guaranteed; ingestion sorts. */
  events: NormalizedTrackingEvent[];
  /** Carrier delivery estimate when the provider gives one. */
  estimatedDeliveryAt: Date | null;
}

/**
 * A provider the backend can READ tracking from. `track` checks the
 * production READ guard (§11.6, `SHIPPING_ALLOW_PRODUCTION_READS`) first and
 * makes zero HTTP calls when it refuses (`ProductionReadBlockedError`); it
 * stops as soon as `signal` aborts.
 */
export interface ShippingTrackingProvider {
  readonly provider: ShippingProviderCode;
  readonly baseUrl: string;
  /** @throws ProductionReadBlockedError (no HTTP call). */
  assertReadAllowed(): void;
  track(lookup: TrackingLookup, signal: AbortSignal): Promise<TrackingResult>;
}

/** Same adapter instances as SHIPPING_LABEL_PURCHASERS, tracking surface. */
export const SHIPPING_TRACKERS = Symbol('SHIPPING_TRACKERS');

/** Every provider the POS knows, in display order. */
export const POS_SHIPPING_PROVIDERS: readonly ShippingProviderCode[] = [
  'SKYDROPX',
  'ENVIOS_PERROS',
];
