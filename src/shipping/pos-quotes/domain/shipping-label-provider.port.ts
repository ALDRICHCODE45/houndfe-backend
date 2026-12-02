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
  /**
   * NO_RATES: the rates the provider refused ([] when none listed).
   * PROVIDER_ERROR (EP audit): the provider's own text and HTTP status, only
   * when it sent one.
   */
  details?:
    | { rejections: ProviderRateRejection[] }
    | { status: number | null; message: string };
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

/** A purchase request before the shipment row exists (no reference yet). */
export type PurchaseDraft = Omit<PurchaseRequest, 'reference'>;

export type PurchaseRequestInvalidCode =
  | 'CONTACT_PHONE_INVALID'
  | 'LABEL_FIELD_INVALID';

/** Which provider limit a label field breaks (LABEL_FIELD_INVALID). */
export type LabelFieldRule = 'MIN_LENGTH' | 'MAX_LENGTH' | 'FORMAT';

/**
 * EP compliance audit (2026-12-02) — our own data cannot be sent as is and
 * truncating it would be wrong (a phone that is not 10 digits, a street
 * shorter than 3, an exterior number / Sepomex colonia over the limit).
 * Raised by `validatePurchase` BEFORE the PURCHASING row or any provider
 * call: nothing was bought, nothing was written.
 */
export class PurchaseRequestInvalidError extends Error {
  override name = 'PurchaseRequestInvalidError';

  constructor(
    readonly code: PurchaseRequestInvalidCode,
    message: string,
    readonly details: {
      party: 'sender' | 'recipient';
      field?: string;
      rule?: LabelFieldRule;
      limit?: number;
    },
  ) {
    super(message);
  }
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
 * T4 / S5 (Log L51) — the provider CREATED the shipment (it answered with
 * its id) and then reported a definite failure (Skydropx: error workflow,
 * `error_detail`, refunded payment) before any label existed. Still a
 * definite rejection (FAILED, the order may buy again), but the provider
 * may have charged: the POS stores `providerShipmentId` and
 * `providerPaymentStatus` on the FAILED shipment, and a `paid` one is
 * picked up by the refund follow-up. A rejection BEFORE any shipment
 * existed (POST 4xx) stays a plain `ProviderPurchaseRejectedError`.
 */
export class ProviderShipmentFailedError extends ProviderPurchaseRejectedError {
  override name = 'ProviderShipmentFailedError';

  constructor(
    code: PurchaseRejectionCode,
    message: string,
    details: ProviderPurchaseRejectedError['details'],
    readonly providerShipmentId: string,
    /** `toProviderPaymentStatus` of the provider answer; null = unknown. */
    readonly providerPaymentStatus: ProviderPaymentStatus | null,
  ) {
    super(code, message, details);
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

/**
 * S5 async labels (Log L45) — the provider DEFINITELY bought the label (it
 * charged: Skydropx `payment_status: paid`, generation in progress, no
 * error) but the label is not ready when the purchase bound runs out. A
 * subtype of the uncertain outcome on purpose: every caller that does not
 * know it still treats it as PURCHASE_UNKNOWN (never FAILED, never bought
 * again); the POS service stores it as «label pending» and the tracking tick
 * resolves it automatically.
 */
export class ProviderLabelPendingError extends ProviderPurchaseUnknownError {
  override name = 'ProviderLabelPendingError';

  constructor(
    providerShipmentId: string,
    /** Provider workflow status verbatim (e.g. `in_progress`); may be null. */
    readonly workflowStatus: string | null,
  ) {
    super(
      'Label bought, still being generated by the provider',
      providerShipmentId,
    );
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

/**
 * FE request (2026-12-02) — what the provider says about the money of a
 * shipment it did NOT generate: `paid` = it charged and has not refunded
 * yet (POS: «Reembolso pendiente en {proveedor}»), `refunded` = the charge
 * went back to the balance. Null = not charged / unknown (POS: «No se
 * cobró»).
 */
export type ProviderPaymentStatus = 'paid' | 'refunded';

/**
 * Raw provider payment string → `ProviderPaymentStatus`. Skydropx
 * `payment_status` is a free string in the OpenAPI (example `paid`; live L49
 * `refunded`): `refunded` → refunded, `paid` → paid (trimmed, any case);
 * anything else (`pending`, `failed`, `cancelled`, absent, non-string) →
 * null, never guessed.
 */
export function toProviderPaymentStatus(
  raw: unknown,
): ProviderPaymentStatus | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value === 'paid' || value === 'refunded' ? value : null;
}

/** `findPurchase` answer for reconcile (§4.3 step 5). */
export type PurchaseLookupResult =
  | { kind: 'purchased'; label: PurchasedLabel }
  /**
   * Definitely not bought; `message` = the provider text when it sent one.
   * `providerPaymentStatus` (Skydropx) = the provider payment state of the
   * failed shipment (`toProviderPaymentStatus`); absent / null = unknown.
   */
  | {
      kind: 'not_purchased';
      message?: string | null;
      providerPaymentStatus?: ProviderPaymentStatus | null;
    }
  /**
   * S5 (L45) — definitely bought (charged), label still being generated:
   * never FAILED, never bought again; ask again later.
   */
  | {
      kind: 'label_pending';
      providerShipmentId: string;
      workflowStatus: string | null;
    }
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
   * Provider field limits checked before anything is written or called.
   * @throws PurchaseRequestInvalidError. Optional: providers without own
   * limits omit it.
   */
  validatePurchase?(draft: PurchaseDraft): void;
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

// ── T6 (S7, S10; contract §4.5, §4.6, §10.5, §10.6, §11.6) — cancel + pickup ──

/** What a provider needs to cancel one bought label (refund to our balance). */
export interface CancelLabelRequest {
  /** Skydropx shipment id; Envíos Perros uses the tracking number. */
  providerShipmentId: string | null;
  trackingNumber: string | null;
  /** The cashier's reason (sent where the provider takes one). */
  reason: string;
}

/**
 * `cancelled`: the provider confirmed the label is void; the refund to our
 * provider balance may still be pending (Envíos Perros: after a grace
 * period). `pending`: the provider took the request but did not confirm it
 * yet (stays CANCEL_REQUESTED; tracking or a later cancel reconciles).
 */
export type CancelLabelResult =
  | {
      kind: 'cancelled';
      refund: {
        status: 'PENDING' | 'REFUNDED';
        refundedCents: number | null;
        /** Days until the refund reaches the balance, when the provider says. */
        daysRemaining?: number | null;
      };
    }
  | { kind: 'pending' };

export type CancelRefusalReason =
  | 'IN_TRANSIT'
  | 'PROVIDER_REFUSED'
  | 'CANCELLATIONS_DISABLED'
  | 'CANCEL_WINDOW_EXPIRED';

/** The provider definitely refused to cancel (the label stays valid). */
export class ProviderCancelRefusedError extends Error {
  override name = 'ProviderCancelRefusedError';

  constructor(
    readonly reason: CancelRefusalReason,
    /** Provider text verbatim (Spanish from both providers); may be null. */
    readonly providerMessage: string | null,
  ) {
    super(`Cancel refused: ${reason}`);
  }
}

export interface PickupLabelRequest {
  providerShipmentId: string | null;
  trackingNumber: string | null;
  /** YYYY-MM-DD, Mexico City calendar day. */
  date: string;
  /** HH:MM (24 h) or null for the provider default window. */
  windowFrom: string | null;
  windowTo: string | null;
  packages: number;
  totalWeightGrams: number;
}

export interface RequestedPickup {
  /** Provider folio / request number; null when it gave none. */
  ref: string | null;
  date: string;
  windowFrom: string | null;
  windowTo: string | null;
}

export type PickupRefusalCode =
  | 'PICKUP_NOT_AVAILABLE'
  | 'PICKUP_DATE_OUT_OF_RANGE'
  | 'PICKUP_ALREADY_REQUESTED';

/** The provider definitely refused the pickup for a business rule. */
export class ProviderPickupRefusedError extends Error {
  override name = 'ProviderPickupRefusedError';

  constructor(
    readonly code: PickupRefusalCode,
    readonly providerMessage: string | null,
    readonly rules: {
      earliestDate: string | null;
      latestDate: string | null;
      windows: Array<{ from: string; to: string }> | null;
    } | null = null,
  ) {
    super(`Pickup refused: ${code}`);
  }
}

export type ProviderActionRejectionCode =
  | 'PROVIDER_VALIDATION'
  | 'PROVIDER_AUTH_FAILED'
  | 'PROVIDER_ERROR';

/**
 * A cancel / pickup call the provider definitely did NOT perform for a
 * technical reason (credentials, a documented 4xx, validation).
 */
export class ProviderActionRejectedError extends Error {
  override name = 'ProviderActionRejectedError';

  constructor(
    readonly code: ProviderActionRejectionCode,
    message: string,
    readonly providerMessage: string | null = null,
  ) {
    super(message);
  }
}

/**
 * The outcome is uncertain (timeout, network, 5xx, 408/409, an unreadable
 * success): the provider MAY have acted. Never retried automatically.
 */
export class ProviderActionUnknownError extends Error {
  override name = 'ProviderActionUnknownError';
}

/**
 * Cancel and pickup of a bought label. Both move money (refund to our
 * provider balance; a pickup may be charged), so both check the purchase
 * guard first and make zero HTTP calls when it refuses (§11.6).
 */
export interface ShippingLabelManager {
  readonly provider: ShippingProviderCode;
  readonly baseUrl: string;
  /**
   * Calendar days (Mexico City) after the label purchase during which the
   * provider still cancels it; null / absent = no documented limit.
   */
  readonly cancelWindowDays?: number | null;
  /** @throws ProductionPurchaseBlockedError (no HTTP call). */
  assertPurchaseAllowed(): void;
  /**
   * @throws ProductionPurchaseBlockedError, ProviderCancelRefusedError,
   * ProviderActionRejectedError (definite), ProviderActionUnknownError.
   */
  cancel(request: CancelLabelRequest): Promise<CancelLabelResult>;
  /**
   * @throws ProductionPurchaseBlockedError, ProviderPickupRefusedError,
   * ProviderActionRejectedError (definite), ProviderActionUnknownError.
   */
  requestPickup(request: PickupLabelRequest): Promise<RequestedPickup>;
}

/** Same adapter instances as SHIPPING_LABEL_PURCHASERS, cancel / pickup. */
export const SHIPPING_LABEL_MANAGERS = Symbol('SHIPPING_LABEL_MANAGERS');

/** Every provider the POS knows, in display order. */
export const POS_SHIPPING_PROVIDERS: readonly ShippingProviderCode[] = [
  'SKYDROPX',
  'ENVIOS_PERROS',
];
