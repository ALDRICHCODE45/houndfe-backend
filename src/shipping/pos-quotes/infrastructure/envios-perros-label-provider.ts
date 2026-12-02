/**
 * pos-orders-shipping / T2 (S3, contract §2.2, §2.3, §10.2) — Envíos Perros
 * behind the POS `ShippingLabelProvider` port; T4 adds the label purchase
 * surface (`ShippingLabelPurchaser`, see below).
 *
 * One quote = `GET /v3/locations?zipCode=` (to match the destination colonia
 * as Sepomex spells it; the label needs that exact text) and
 * `POST /v3/rates`, in parallel, both bound to the caller signal.
 *
 * Shapes come from the v3 public docs (enviosperros.readme.io, read
 * 2026-12-01); first live staging call 2026-12-01 (see below). ASSUMPTIONS,
 * isolated here:
 *   A1 `details.shippingTotal` is the shipping price without insurance; when
 *      absent, `total − insuranceTotal` (docs: total = shipping + insurance).
 *   A2 `details.insuranceTotal` prices the insurance for `contentValue`;
 *      contentValue is sent only inside the documented 20–300000 MXN range;
 *      when it was not sent, every option's insurance is null (an
 *      `insuranceTotal` the provider returns anyway is not a quote for a
 *      declared value the POS can select).
 *   A3 `deliveryCommitment` is free text ("2 a 5 días hábiles"); the ETA is
 *      its largest integer (the conservative end), null without digits.
 *   A4 Rates are not reserved (docs: «consultarlo con frecuencia»): no
 *      validity is set; the purchase re-checks the price (T4).
 *   A5 `extendedZoneCost` not included in `total` is charged by the carrier
 *      apart (informative only); it is not added here. When the rate has a
 *      positive one it is recorded on the option reference
 *      (`extendedZoneCostCents`, `extendedZoneIncludedInTotal`), stored with
 *      the quote and the shipment (EP audit 2026-12-02).
 *   A6 Parcel in whole cm rounded up, `type: "Box"`. Weight in kg with 2
 *      decimals rounded up and at least 1 kg (live staging 2026-12-02:
 *      0.8 → 422 «El campo peso del paquete debe ser de al menos 1.»).
 *      The provider charges max(real, L×W×H/5000) (volumetric weight); the
 *      box builder is not changed for it: the price quoted already is the
 *      provider's own.
 *   A7 `holdAtLocation: false` is always sent (docs default `true` = «sólo
 *      servicios con entrega ocurre»; omitted == false in staging, but the
 *      schema is what binds): every option is home delivery, so the label
 *      is bought with `holdAtLocation: false` too.
 *   A8 Postal codes always 5 digits: a 4-digit code gets its leading zero
 *      (docs: «4460 debe enviarse como 04460»), in rates, locations and
 *      labels.
 *   A9 `details.pickup` decides pickup availability when present; absent →
 *      the documented carrier rule (all but Estafeta and J&T).
 *   Not used: `discountCode` / `applyBestDiscount` (no coupon in v1; the
 *   quoted price is the one bought, Q4).
 *
 * Live staging (2026-12-01): `/v3/rates` may answer 200 with EVERY entry
 * `available:false, details:null` and a Spanish `comment` (unverified
 * account, shipment limit, weight over the carrier maximum). Zero usable
 * options → `NO_RATES` with those rejections; some usable → only those, the
 * refused ones ignored. `/v3/locations` may repeat identical rows
 * (suggestions are deduplicated).
 */
import { parseMxnToCents } from '../../quotes/infrastructure/skydropx/skydropx-rates';
import {
  EnviosPerrosAuthError,
  EnviosPerrosError,
  boundEnviosPerrosText,
  type EnviosPerrosDocumentSize,
  type EnviosPerrosLocation,
  type EnviosPerrosRawResponse,
} from '../../providers/infrastructure/envios-perros/envios-perros.client';
import { PROVIDER_LABEL_FORMATS } from '../../providers/domain/shipping-provider';
import {
  assertPurchaseAllowed,
  type PurchaseGuardOptions,
} from '../domain/purchase-guard';
import {
  boundRejections,
  ProviderActionRejectedError,
  ProviderActionUnknownError,
  ProviderCancelRefusedError,
  ProviderPickupRefusedError,
  ProviderDocumentNotAvailableError,
  ProviderPurchaseRejectedError,
  ProviderPurchaseUnknownError,
  ProviderQuoteUnavailableError,
  PurchaseRequestInvalidError,
  type CartaPorteField,
  type LabelFieldRule,
  type PurchaseDraft,
  type LabelFormat,
  type LabelFormatSupport,
  type ProviderQuoteRequest,
  type ProviderRate,
  type ProviderRateRejection,
  type PurchasedLabel,
  type PurchaseLookupResult,
  type PurchaseParty,
  type PurchaseRequest,
  type ShipmentLookup,
  type ShippingLabelPurchaser,
  type NormalizedTrackingEvent,
  type ShippingTrackingProvider,
  type TrackingLookup,
  type TrackingResult,
  type CancelLabelRequest,
  type CancelLabelResult,
  type PickupLabelRequest,
  type RequestedPickup,
  type ShippingLabelManager,
} from '../domain/shipping-label-provider.port';
import {
  assertReadAllowed,
  FAIL_CLOSED_READ_GUARD,
  type ReadGuardOptions,
} from '../domain/read-guard';
import {
  mapProviderTrackingStatus,
  parseProviderTimestamp,
} from '../domain/tracking-status';
import { enviosPerrosCarrierHasPickup } from '../domain/pos-quote';

/** What this adapter needs from `EnviosPerrosClient`; tests fake it. */
export interface EnviosPerrosQuoteClient {
  locations(
    zipCode: string,
    signal?: AbortSignal,
  ): Promise<EnviosPerrosLocation[]>;
  rates(body: unknown, signal?: AbortSignal): Promise<unknown>;
}

/** T4 — the label surface of `EnviosPerrosClient`. */
export interface EnviosPerrosLabelClient extends EnviosPerrosQuoteClient {
  createLabel(body: unknown): Promise<EnviosPerrosRawResponse>;
  downloadLabel(
    trackingNumber: string,
    documentSize: EnviosPerrosDocumentSize,
  ): Promise<EnviosPerrosRawResponse>;
  downloadPolicy(trackingNumber: string): Promise<EnviosPerrosRawResponse>;
}

/** T6 — the cancel / pickup surface of `EnviosPerrosClient`. */
export interface EnviosPerrosActionsClient {
  cancelLabels(trackingNumbers: string[]): Promise<EnviosPerrosRawResponse>;
  requestPickup(
    trackingNumber: string,
    body: { pickupAt: string },
  ): Promise<EnviosPerrosRawResponse>;
}

/** T5 — the tracking surface of `EnviosPerrosClient`. */
export interface EnviosPerrosTrackingClient {
  tracking(
    trackingNumber: string,
    signal?: AbortSignal,
  ): Promise<EnviosPerrosRawResponse>;
}

/** Without explicit options the guard allows only the staging host. */
const FAIL_CLOSED_GUARD: PurchaseGuardOptions = {
  nodeEnv: null,
  allowProductionPurchases: null,
};

const CONTENT_VALUE_MIN_CENTS = 20 * 100;
const CONTENT_VALUE_MAX_CENTS = 300_000 * 100;
const PICKUP_AT_PURCHASE_SERVICE = 'económica con recolección';

const normalize = (value: string | null | undefined): string =>
  (value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Accent- and case-insensitive, exact otherwise; no fuzzy auto-pick. */
export function matchNeighborhood(
  locations: readonly EnviosPerrosLocation[],
  neighborhood: string | null,
): string | null {
  const wanted = normalize(neighborhood);
  if (wanted === '') return null;
  return (
    locations.find((location) => normalize(location.neighborhood) === wanted)
      ?.neighborhood ?? null
  );
}

/** A2 — `contentValue` is sent only inside 20–300000 MXN. */
export function isInsurableDeclaredValue(
  declared: number | null,
): declared is number {
  return (
    declared !== null &&
    declared >= CONTENT_VALUE_MIN_CENTS &&
    declared <= CONTENT_VALUE_MAX_CENTS
  );
}

/** A8 — 5-digit postal code: a 4-digit one gets its leading zero. */
export function toEnviosPerrosZipCode(code: string): string {
  const value = code.trim();
  return /^\d{4}$/.test(value) ? `0${value}` : value;
}

/** A6 — kg with 2 decimals rounded up, at least 1 kg (provider minimum). */
export function toEnviosPerrosWeightKg(weightG: number): number {
  return Math.max(1, Math.ceil(Math.max(0, weightG) / 10) / 100);
}

export function toEnviosPerrosRateRequest(request: ProviderQuoteRequest) {
  const cm = (value: number) => Math.max(1, Math.ceil(value));
  const declared = request.declaredValueCents;
  const insurable = isInsurableDeclaredValue(declared);
  return {
    package: {
      type: 'Box',
      depth: cm(request.parcel.lengthCm),
      width: cm(request.parcel.widthCm),
      height: cm(request.parcel.heightCm),
      weight: toEnviosPerrosWeightKg(request.parcel.weightG),
      ...(insurable ? { contentValue: declared / 100 } : {}),
    },
    originZipCode: toEnviosPerrosZipCode(request.origin.postalCode),
    destinationZipCode: toEnviosPerrosZipCode(request.destination.postalCode),
    // A7 — home delivery only (the documented default is ocurre only).
    holdAtLocation: false,
  };
}

/** A3 — the largest whole number in the commitment text. */
export function parseDeliveryDays(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  const numbers = (text.match(/\d+/g) ?? []).map(Number);
  return numbers.length > 0 ? Math.max(...numbers) : null;
}

const label = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

const cents = (value: unknown): number | null =>
  value === null || value === undefined ? null : parseMxnToCents(value);

function mapRate(
  raw: unknown,
  neighborhood: string,
  insured: boolean,
): ProviderRate | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const quote = raw as Record<string, unknown>;
  if (quote.available !== true) return null;
  const details = quote.details;
  if (typeof details !== 'object' || details === null) return null;
  const d = details as Record<string, unknown>;
  const courier = label(d.courier);
  const service = label(d.service);
  if (!courier || !service) return null;
  if (
    d.currency !== undefined &&
    d.currency !== null &&
    (typeof d.currency !== 'string' || d.currency.toUpperCase() !== 'MXN')
  ) {
    return null;
  }
  const insurance = cents(d.insuranceTotal);
  let cost = cents(d.shippingTotal);
  if (cost === null) {
    const total = cents(d.total);
    cost = total === null ? null : total - (insurance ?? 0);
  }
  if (cost === null || cost < 0) return null;
  const zoneCost = cents(d.extendedZoneCost);
  return {
    carrier: courier,
    service,
    etaDays: parseDeliveryDays(d.deliveryCommitment),
    costCents: cost,
    insuranceCostCents: insured ? insurance : null,
    validUntil: null,
    // A9 — the rate's own flag when present, else the documented rule.
    pickupAvailable:
      typeof d.pickup === 'boolean'
        ? d.pickup
        : enviosPerrosCarrierHasPickup(courier),
    pickupRequiredAtPurchase:
      normalize(service) === normalize(PICKUP_AT_PURCHASE_SERVICE),
    providerRef: {
      courier,
      service,
      neighborhood,
      // A5 — recorded (informative), never added to the cost.
      ...(zoneCost !== null && zoneCost > 0
        ? {
            extendedZoneCostCents: zoneCost,
            extendedZoneIncludedInTotal:
              typeof d.extendedZoneIncludedInTotal === 'boolean'
                ? d.extendedZoneIncludedInTotal
                : null,
          }
        : {}),
    },
  };
}

const verbatim = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/**
 * What the provider listed but did not price as an option (`available:false`
 * or no usable details): `summary` + `comment` verbatim, deduplicated, at
 * most 10. Rows carrying neither text are skipped.
 */
export function enviosPerrosRejections(
  body: unknown,
  neighborhood: string,
): ProviderRateRejection[] {
  if (!Array.isArray(body)) return [];
  const rejected = (body as unknown[]).flatMap((raw) => {
    if (typeof raw !== 'object' || raw === null) return [];
    if (mapRate(raw, neighborhood, false)) return [];
    const row = raw as Record<string, unknown>;
    const service = verbatim(row.summary);
    const message = verbatim(row.comment);
    return service === null && message === null ? [] : [{ service, message }];
  });
  return boundRejections(rejected);
}

/**
 * Available, priced MXN rates only; anything malformed is dropped.
 * Unavailable entries (`available !== true`) are never options.
 * `insured` false (no `contentValue` sent) nulls every insurance price.
 */
export function mapEnviosPerrosRates(
  body: unknown,
  neighborhood: string,
  insured = true,
): ProviderRate[] {
  if (!Array.isArray(body)) {
    throw new EnviosPerrosError(
      'Envíos Perros rates answer is not a list',
      200,
    );
  }
  return (body as unknown[]).flatMap((raw) => {
    const rate = mapRate(raw, neighborhood, insured);
    return rate ? [rate] : [];
  });
}

// ── T4 — label purchase (createlabelv3, read 2026-12-02) ─────────────────────
//
// ASSUMPTIONS (docs only, never called live; to confirm in staging):
//   P1 Field limits (createlabelv3 `AddressBase` / `ShipmentPackage`, EP
//      audit 2026-12-02). Truncated where a shorter text is still right:
//      company / name ≤ 30 (company «Particular» when there is none, as the
//      docs suggest), references ≤ 25, package description ≤ 25 (required:
//      «Mercancía» when empty). REFUSED before anything is written or
//      called where truncating would be wrong (`validatePurchase`,
//      `PurchaseRequestInvalidError`): phone not exactly 10 digits after
//      normalizing (+52 / 521 / 0052 prefixes, spaces, dashes, brackets) →
//      CONTACT_PHONE_INVALID; street < 3, exteriorNumber / interiorNumber
//      > 16, neighborhood > 35 (it must be the Sepomex text verbatim), zip
//      code not 4–5 digits → LABEL_FIELD_INVALID. Lengths count characters
//      (code points), not bytes. `email` is always sent (the sender's is
//      required by the service; the recipient falls back to it) and
//      `notifyEmail` is never sent.
//   P2 `references` is required for the destination; when the address has
//      none, «Sin referencias» is sent (also for the origin).
//   P3 `shippingTotal` is the real shipping cost (insurance excluded);
//      `insuranceTotal` the insurance; the tracking number is the only
//      provider id (no shipment id).
//   P4 Any 2xx whose body has no tracking number may still have spent the
//      balance → UNKNOWN, never FAILED. 5xx / timeout / network → UNKNOWN.
//   P5 422 texts: «Saldo insuficiente …» → insufficient balance; an `rfc`
//      field or an «RFC … seguro» message → insurance RFC; anything else →
//      validation with the provider's own fields/message. 403 («Tu cuenta
//      tiene una limitación de seguridad») is a definite refusal reported as
//      validation. Other 4xx → definite PROVIDER_ERROR with the provider
//      text.
//   P6 No label listing exists in v3: reconcile is manual only.
//   P7 `holdAtLocation: false` (A7) at the top level: never ocurre.

const NO_REFERENCES = 'Sin referencias';
const NO_COMPANY = 'Particular';
const NO_DESCRIPTION = 'Mercancía';

const chars = (value: string): string[] => Array.from(value);

/** At most `max` characters (code points), trimmed. */
const cut = (value: string, max: number): string =>
  chars(value.trim()).slice(0, max).join('').trim();

/**
 * A Mexican phone as the 10 digits Envíos Perros takes, or null: spaces,
 * dashes, brackets and dots are dropped; a `00` international prefix, the
 * country code 52 and the old mobile `1` after it are removed.
 */
export function normalizeMxPhone(
  raw: string | null | undefined,
): string | null {
  let digits = (raw ?? '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 13 && digits.startsWith('521')) {
    digits = digits.slice(3);
  } else if (digits.length === 12 && digits.startsWith('52')) {
    digits = digits.slice(2);
  }
  return /^\d{10}$/.test(digits) ? digits : null;
}

type PartyRole = 'sender' | 'recipient';

/** P1 — what cannot be truncated; the first violation, or null. */
function partyViolation(
  role: PartyRole,
  party: PurchaseParty,
  neighborhood: string,
): PurchaseRequestInvalidError | null {
  if (normalizeMxPhone(party.phone) === null) {
    return new PurchaseRequestInvalidError(
      'CONTACT_PHONE_INVALID',
      `The ${role} phone must be a 10-digit Mexican number`,
      { party: role, field: 'phone' },
    );
  }
  const field = (
    name: string,
    rule: LabelFieldRule,
    limit?: number,
  ): PurchaseRequestInvalidError =>
    new PurchaseRequestInvalidError(
      'LABEL_FIELD_INVALID',
      `The ${role} ${name} does not fit the Envíos Perros label (${rule}${limit === undefined ? '' : ` ${limit}`})`,
      {
        party: role,
        field: name,
        rule,
        ...(limit === undefined ? {} : { limit }),
      },
    );
  if (!/^\d{5}$/.test(toEnviosPerrosZipCode(party.postalCode))) {
    return field('zipCode', 'FORMAT');
  }
  if (chars(party.street.trim()).length < 3) {
    return field('street', 'MIN_LENGTH', 3);
  }
  if (chars(party.exteriorNumber.trim()).length > 16) {
    return field('exteriorNumber', 'MAX_LENGTH', 16);
  }
  if (party.interiorNumber && chars(party.interiorNumber.trim()).length > 16) {
    return field('interiorNumber', 'MAX_LENGTH', 16);
  }
  if (chars(neighborhood.trim()).length > 35) {
    return field('neighborhood', 'MAX_LENGTH', 35);
  }
  return null;
}

/** The Sepomex colonia sent for the destination (matched at quote time). */
const destinationNeighborhood = (request: PurchaseDraft): string =>
  refText(request.rateRef.neighborhood, request.destination.neighborhood);

/**
 * P1 — Envíos Perros label limits that truncation cannot fix. Pure; the
 * first violation (sender first) is thrown.
 * @throws PurchaseRequestInvalidError
 */
export function assertEnviosPerrosLabelRequest(request: PurchaseDraft): void {
  const violation =
    partyViolation('sender', request.origin, request.origin.neighborhood) ??
    partyViolation(
      'recipient',
      request.destination,
      destinationNeighborhood(request),
    );
  if (violation) throw violation;
}

function toParty(party: PurchaseParty, neighborhood: string) {
  return {
    company: cut(party.company, 30) || NO_COMPANY,
    name: cut(party.name, 30),
    phone: normalizeMxPhone(party.phone) ?? '',
    email: party.email,
    street: party.street.trim(),
    exteriorNumber: party.exteriorNumber.trim(),
    interiorNumber: party.interiorNumber?.trim() || null,
    neighborhood: neighborhood.trim(),
    zipCode: toEnviosPerrosZipCode(party.postalCode),
    references: cut(party.references?.trim() || NO_REFERENCES, 25),
    ...(party.rfc ? { rfc: party.rfc } : {}),
    save: false,
  };
}

const refText = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() !== '' ? value : fallback;

export function toEnviosPerrosLabelRequest(request: PurchaseDraft) {
  const cm = (value: number) => Math.max(1, Math.ceil(value));
  const { cartaPorte, insurance } = request;
  return {
    courier: refText(request.rateRef.courier, request.carrier),
    service: refText(request.rateRef.service, request.service),
    origin: toParty(request.origin, request.origin.neighborhood),
    // The Sepomex colonia matched at quote time (§2.3), verbatim.
    destination: toParty(request.destination, destinationNeighborhood(request)),
    package: {
      type: 'Box',
      description: cut(request.contentDescription, 25) || NO_DESCRIPTION,
      depth: cm(request.parcel.lengthCm),
      width: cm(request.parcel.widthCm),
      height: cm(request.parcel.heightCm),
      weight: toEnviosPerrosWeightKg(request.parcel.weightG),
      ...(insurance
        ? { contentValue: insurance.declaredValueCents / 100 }
        : {}),
      ...(cartaPorte.satProductCode
        ? { satProductCode: cartaPorte.satProductCode }
        : {}),
      ...(cartaPorte.satUnitCode
        ? { satUnitCode: cartaPorte.satUnitCode }
        : {}),
    } as {
      type: 'Box';
      description: string;
      depth: number;
      width: number;
      height: number;
      weight: number;
      contentValue?: number;
      satProductCode?: string;
      satUnitCode?: string;
    },
    ...(insurance
      ? {
          insurance: {
            beneficiary: insurance.beneficiary,
            commodityId: insurance.commodityId,
            commodityDescription: insurance.commodityDescription,
            condition: insurance.condition,
            ...(insurance.nationality
              ? { nationality: insurance.nationality }
              : {}),
          },
        }
      : {}),
    // P7 — never ocurre (documented default true).
    holdAtLocation: false,
  };
}

const DOCUMENT_SIZE: Record<LabelFormat, EnviosPerrosDocumentSize> = {
  thermal_4x6: 'thermal',
  letter: 'letter',
};

function messageOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const message = (body as Record<string, unknown>).message;
  return typeof message === 'string' ? message : null;
}

function fieldsOf(body: unknown): Record<string, string[]> {
  if (typeof body !== 'object' || body === null) return {};
  const errors = (body as Record<string, unknown>).errors;
  if (typeof errors !== 'object' || errors === null || Array.isArray(errors)) {
    return {};
  }
  const fields: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(errors)) {
    if (!Array.isArray(value)) continue;
    fields[key] = value.filter((v): v is string => typeof v === 'string');
  }
  return fields;
}

function rejection422(
  body: unknown,
  request: PurchaseRequest,
): ProviderPurchaseRejectedError {
  const message = messageOf(body);
  const fields = fieldsOf(body);
  if (message && /saldo insuficiente/i.test(message)) {
    return new ProviderPurchaseRejectedError(
      'PROVIDER_INSUFFICIENT_BALANCE',
      'Envíos Perros balance is insufficient',
      { message },
    );
  }
  const rfcField = Object.keys(fields).some((key) => /(^|\.)rfc$/i.test(key));
  if (
    rfcField ||
    (message && /\bRFC\b/.test(message) && /seguro/i.test(message))
  ) {
    return new ProviderPurchaseRejectedError(
      'INSURANCE_RFC_REQUIRED',
      'Envíos Perros needs a real RFC for the insurance beneficiary',
      { beneficiary: request.insurance?.beneficiary ?? 'sender', message },
    );
  }
  return new ProviderPurchaseRejectedError(
    'PROVIDER_VALIDATION',
    'Envíos Perros refused the label data',
    { fields, message },
  );
}

function toPurchasedLabel(body: unknown): PurchasedLabel | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const tracking =
    typeof b.trackingNumber === 'string' ? b.trackingNumber.trim() : '';
  if (tracking === '') return null;
  const insurance = cents(b.insuranceTotal);
  let cost = cents(b.shippingTotal);
  if (cost === null) {
    const total = cents(b.total);
    cost = total === null ? null : total - (insurance ?? 0);
  }
  return {
    providerShipmentId: tracking,
    trackingNumber: tracking,
    trackingUrl: null,
    costCents: cost !== null && cost >= 0 ? cost : null,
    insuranceCostCents: insurance,
    policyNumber:
      typeof b.insurancePolicy === 'string' && b.insurancePolicy.trim() !== ''
        ? b.insurancePolicy.trim()
        : null,
  };
}

/** `{ document: <base64 PDF> }` → bytes; anything else is malformed. */
export function decodeBase64Pdf(body: unknown, label: string): Buffer {
  const document =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).document
      : undefined;
  const bytes =
    typeof document === 'string' ? Buffer.from(document, 'base64') : null;
  if (!bytes || bytes.subarray(0, 4).toString('latin1') !== '%PDF') {
    throw new EnviosPerrosError(`${label} answered no PDF document`, 200);
  }
  return bytes;
}

// ── T5 — tracking (trackLabelV3, read 2026-12-02) ───────────────────────────────
//
// `{ status: {code,label,description}, estimated_delivery_date,
// current_location: {city}, events: [{ occurred_at, status, location }] }`;
// 404 = unknown tracking number or no events yet. ASSUMPTIONS (never called
// live): the event description is `status.description`, else its `label`;
// an answer without `events` but with a main `status` is one event without
// timestamp (the main status «summarizes the last movement»).

type JsonObject = Record<string, unknown>;
const asObject = (value: unknown): JsonObject | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;

function trackingEvent(
  status: unknown,
  location: unknown,
  occurredAt: unknown,
): NormalizedTrackingEvent | null {
  const s = asObject(status);
  const raw = label(s?.code);
  if (!s || !raw) return null;
  return {
    occurredAt: parseProviderTimestamp(occurredAt),
    status: mapProviderTrackingStatus('ENVIOS_PERROS', raw),
    rawStatus: raw,
    description: label(s.description) ?? label(s.label),
    location: label(asObject(location)?.city),
  };
}

export function mapEnviosPerrosTracking(body: unknown): TrackingResult {
  const root = asObject(body);
  if (!root) return { events: [], estimatedDeliveryAt: null };
  const list = Array.isArray(root.events) ? (root.events as unknown[]) : [];
  let events = list.flatMap((item) => {
    const row = asObject(item);
    const event = row
      ? trackingEvent(row.status, row.location, row.occurred_at)
      : null;
    return event ? [event] : [];
  });
  if (list.length === 0) {
    const main = trackingEvent(root.status, root.current_location, null);
    events = main ? [main] : [];
  }
  return {
    events,
    estimatedDeliveryAt: parseProviderTimestamp(root.estimated_delivery_date),
  };
}

// ── T6 — cancel (cancelLabelsV3) and pickup (requestPickupV3), read 2026-12-02 ──
//
// Cancel: `DELETE /v3/labels {trackingNumbers}` → 200 `{ cancelations:
// [{reference, status: "ACCEPTED", cancelationStarted, daysRemaining}],
// errors: { <tn>: "<texto>" } }`; 422 `{message, errors}` (unknown label);
// 500 `{error}` (uncertain → UNKNOWN). The label is void at once; the refund
// reaches the balance «después de un periodo de gracia» (no endpoint
// reports it) → refund PENDING, with `daysRemaining` when the answer has it.
// Only within 3 calendar days of the label (`cancelWindowDays`, pre-checked
// by the service; the provider text «pasados 3 días» →
// CANCEL_WINDOW_EXPIRED). «Si una guía ya está cancelada, se devolverá la
// información actual» → a repeated cancel is safe.
// Pickup: `POST /v3/labels/{tn}/pickup {pickupAt: "YYYY-MM-DDTHH:MM"}` →
// 200 `{folio, pickups: [{reference, windowStartAt, windowEndAt}]}`; 403
// business refusals (texts mapped below); 404 unknown label; 422 format.
// ASSUMPTIONS (never called live): C1 `reference` of a cancelation is the
// tracking number (the docs example uses the same value in both); a single
// cancelation without a matching reference is ours (one label per call).
// C2 a status other than ACCEPTED / CANCELED is «not confirmed yet». P1 the
// pickup window of the answer is the LAST `pickups` row (the docs: «devuelve
// todas las solicitudes … incluyendo la solicitada»).

const IN_TRANSIT_TEXT = /recolect|tr[aá]nsito|en camino|entregad/i;
/** «La guía no puede ser cancelada pasados 3 días de su creación». */
const CANCEL_WINDOW_TEXT =
  /pasad[oa]s?\s+\d+\s+d[ií]as|d[ií]as\s+de\s+su\s+creaci[oó]n/i;

/** Verify D2 — the refusal text is trimmed + capped like every EP text. */
function cancelRefusal(raw: string): ProviderCancelRefusedError {
  const text = boundEnviosPerrosText(raw);
  if (text === null) {
    return new ProviderCancelRefusedError('PROVIDER_REFUSED', null);
  }
  return new ProviderCancelRefusedError(
    CANCEL_WINDOW_TEXT.test(text)
      ? 'CANCEL_WINDOW_EXPIRED'
      : IN_TRANSIT_TEXT.test(text)
        ? 'IN_TRANSIT'
        : 'PROVIDER_REFUSED',
    text,
  );
}

function isActionsClient(client: unknown): client is EnviosPerrosActionsClient {
  const c = client as Partial<EnviosPerrosActionsClient>;
  return (
    typeof c.cancelLabels === 'function' &&
    typeof c.requestPickup === 'function'
  );
}

/** Client failures of a cancel / pickup call: definite vs uncertain. */
function actionFailure(error: unknown, label: string): Error {
  if (error instanceof EnviosPerrosAuthError) {
    return new ProviderActionRejectedError(
      'PROVIDER_AUTH_FAILED',
      'Envíos Perros refused the API token',
    );
  }
  if (error instanceof EnviosPerrosError) {
    const status = error.status;
    if (
      status === null ||
      status === 408 ||
      status === 409 ||
      status >= 500 ||
      (status >= 200 && status < 300)
    ) {
      return new ProviderActionUnknownError(`${label}: ${error.message}`);
    }
    return new ProviderActionRejectedError(
      'PROVIDER_ERROR',
      `${label} refused (${status})`,
      error.providerMessage,
    );
  }
  return new ProviderActionUnknownError(`${label} failed`);
}

export function mapEnviosPerrosCancel(
  status: number,
  body: unknown,
  trackingNumber: string,
): CancelLabelResult {
  if (status === 422) {
    throw cancelRefusal(messageOf(body) ?? '');
  }
  const root = asObject(body);
  const errors = asObject(root?.errors);
  const errorEntries = errors
    ? Object.entries(errors).flatMap(([key, value]) => {
        const text =
          verbatim(value) ?? (Array.isArray(value) ? verbatim(value[0]) : null);
        return text === null ? [] : [[key, text] as const];
      })
    : [];
  const hasCancelations =
    Array.isArray(root?.cancelations) && root.cancelations.length > 0;
  // C1 — keyed by our tracking number; one label per call, so a single
  // error without cancelations is ours whatever its key.
  const errorText =
    errorEntries.find(([key]) => key === trackingNumber)?.[1] ??
    (errorEntries.length === 1 && !hasCancelations ? errorEntries[0][1] : null);
  if (errorText !== null) throw cancelRefusal(errorText);
  const list = Array.isArray(root?.cancelations)
    ? (root.cancelations as unknown[]).flatMap((row) => {
        const item = asObject(row);
        return item ? [item] : [];
      })
    : [];
  const mine =
    list.find((item) => label(item.reference) === trackingNumber) ??
    (list.length === 1 ? list[0] : undefined);
  if (!mine) {
    throw new ProviderActionUnknownError(
      'Envíos Perros cancel answer does not name the label',
    );
  }
  const state = (label(mine.status) ?? '').toUpperCase();
  if (state === 'ACCEPTED' || state === 'CANCELED' || state === 'CANCELLED') {
    const days = mine.daysRemaining;
    return {
      kind: 'cancelled',
      refund: {
        status: 'PENDING',
        refundedCents: null,
        // EP audit item 7 — when the answer says it.
        ...(typeof days === 'number' && Number.isFinite(days) && days >= 0
          ? { daysRemaining: Math.ceil(days) }
          : {}),
      },
    };
  }
  return { kind: 'pending' };
}

const PICKUP_TEXTS: Array<
  [
    RegExp,
    (
      | 'PICKUP_ALREADY_REQUESTED'
      | 'PICKUP_DATE_OUT_OF_RANGE'
      | 'PICKUP_NOT_AVAILABLE'
    ),
  ]
> = [
  [/l[ií]mite/i, 'PICKUP_ALREADY_REQUESTED'],
  [
    /expir|lunes a viernes|ya ha pasado|debe estar entre|anticipaci[oó]n|fecha/i,
    'PICKUP_DATE_OUT_OF_RANGE',
  ],
  [/no disponible/i, 'PICKUP_NOT_AVAILABLE'],
];

const hhmm = (value: unknown): string | null => {
  const text = label(value);
  const match = text ? /(\d{2}):(\d{2})(?::\d{2})?$/.exec(text) : null;
  return match ? `${match[1]}:${match[2]}` : null;
};

export function mapEnviosPerrosPickup(
  status: number,
  body: unknown,
  date: string,
): RequestedPickup {
  if (status === 403 || status === 404) {
    const message = messageOf(body);
    const code =
      status === 404
        ? 'PICKUP_NOT_AVAILABLE'
        : (PICKUP_TEXTS.find(
            ([pattern]) => message && pattern.test(message),
          )?.[1] ?? 'PICKUP_NOT_AVAILABLE');
    throw new ProviderPickupRefusedError(code, message);
  }
  if (status === 422) {
    throw new ProviderActionRejectedError(
      'PROVIDER_VALIDATION',
      'Envíos Perros refused the pickup data',
      messageOf(body),
    );
  }
  const root = asObject(body);
  const pickups = Array.isArray(root?.pickups)
    ? (root.pickups as unknown[]).flatMap((row) => {
        const item = asObject(row);
        return item ? [item] : [];
      })
    : [];
  const last = pickups.at(-1);
  const ref = label(root?.folio) ?? label(last?.reference);
  if (!ref) {
    throw new ProviderActionUnknownError(
      'Envíos Perros pickup answer has no folio',
    );
  }
  return {
    ref,
    date,
    windowFrom: hhmm(last?.windowStartAt),
    windowTo: hhmm(last?.windowEndAt),
  };
}

function isTrackingClient(
  client: unknown,
): client is EnviosPerrosTrackingClient {
  return (
    typeof (client as Partial<EnviosPerrosTrackingClient>).tracking ===
    'function'
  );
}

function isLabelClient(
  client: EnviosPerrosQuoteClient,
): client is EnviosPerrosLabelClient {
  const c = client as Partial<EnviosPerrosLabelClient>;
  return (
    typeof c.createLabel === 'function' &&
    typeof c.downloadLabel === 'function' &&
    typeof c.downloadPolicy === 'function'
  );
}

export class EnviosPerrosLabelProvider
  implements
    ShippingLabelPurchaser,
    ShippingTrackingProvider,
    ShippingLabelManager
{
  readonly provider = 'ENVIOS_PERROS' as const;
  readonly labelFormats: LabelFormatSupport =
    PROVIDER_LABEL_FORMATS.ENVIOS_PERROS;
  /** Carta Porte is optional at Envíos Perros (docs «Carta Porte»). */
  readonly requiredCartaPorte: readonly CartaPorteField[] = [];
  readonly supportsInsurance = true;
  /**
   * `POST /v3/labels` has no pickup field: «Económica con Recolección»
   * cannot carry a pickup date in the label call.
   */
  readonly supportsPickupAtPurchase = false;
  /** cancelLabelsV3: «no deben haber transcurrido más de 3 días naturales». */
  readonly cancelWindowDays = 3;
  readonly downloadPolicy: (lookup: ShipmentLookup) => Promise<Buffer>;

  constructor(
    private readonly client:
      | EnviosPerrosQuoteClient
      | EnviosPerrosLabelClient
      | (EnviosPerrosQuoteClient & EnviosPerrosTrackingClient)
      | (EnviosPerrosQuoteClient & EnviosPerrosActionsClient),
    readonly baseUrl: string,
    private readonly guard: PurchaseGuardOptions = FAIL_CLOSED_GUARD,
    private readonly readGuard: ReadGuardOptions = FAIL_CLOSED_READ_GUARD,
  ) {
    this.downloadPolicy = (lookup) => this.policy(lookup);
  }

  /** T5 — §11.6 read guard (SHIPPING_ALLOW_PRODUCTION_READS). */
  assertReadAllowed(): void {
    assertReadAllowed(this.provider, this.baseUrl, this.readGuard);
  }

  /**
   * T5 — `GET /v3/labels/{tn}/tracking`. Read guard first (zero calls when
   * it refuses); 404 → no events; other failures throw the client error.
   */
  async track(
    lookup: TrackingLookup,
    signal: AbortSignal,
  ): Promise<TrackingResult> {
    this.assertReadAllowed();
    if (!isTrackingClient(this.client)) {
      throw new Error('This Envíos Perros client cannot track');
    }
    const response = await this.client.tracking(lookup.trackingNumber, signal);
    if (response.status === 404) {
      return { events: [], estimatedDeliveryAt: null };
    }
    return mapEnviosPerrosTracking(response.body);
  }

  assertPurchaseAllowed(): void {
    assertPurchaseAllowed(this.provider, this.baseUrl, this.guard);
  }

  /**
   * EP audit P1 — the limits truncation cannot fix, before the PURCHASING
   * row (the service calls it first) and again inside `purchase`.
   * @throws PurchaseRequestInvalidError
   */
  validatePurchase(draft: PurchaseDraft): void {
    assertEnviosPerrosLabelRequest(draft);
  }

  async purchase(request: PurchaseRequest): Promise<PurchasedLabel> {
    // S10: before ANY HTTP call (single choke point for money).
    this.assertPurchaseAllowed();
    try {
      this.validatePurchase(request);
    } catch (error) {
      if (!(error instanceof PurchaseRequestInvalidError)) throw error;
      // Nothing was called: a definite rejection (never UNKNOWN).
      const prefix =
        error.details.party === 'sender' ? 'origin' : 'destination';
      throw new ProviderPurchaseRejectedError(
        'PROVIDER_VALIDATION',
        'The label data does not fit the Envíos Perros limits',
        {
          fields: {
            [`${prefix}.${error.details.field ?? 'unknown'}`]: [error.message],
          },
          message: error.message,
        },
      );
    }
    const client = this.labelClient();
    let response: EnviosPerrosRawResponse;
    try {
      response = await client.createLabel(toEnviosPerrosLabelRequest(request));
    } catch (error) {
      throw this.purchaseFailure(error);
    }
    if (response.status === 422) throw rejection422(response.body, request);
    if (response.status === 403) {
      throw new ProviderPurchaseRejectedError(
        'PROVIDER_VALIDATION',
        'Envíos Perros refused to create the label for this account',
        { fields: {}, message: messageOf(response.body) },
      );
    }
    const label = toPurchasedLabel(response.body);
    if (!label) {
      throw new ProviderPurchaseUnknownError(
        'Envíos Perros answered success without a tracking number',
      );
    }
    return label;
  }

  /**
   * T6 — `DELETE /v3/labels`. Moves money (refund to our balance): the
   * purchase guard runs first and refuses with ZERO calls.
   */
  async cancel(request: CancelLabelRequest): Promise<CancelLabelResult> {
    this.assertPurchaseAllowed();
    const tracking = request.trackingNumber ?? request.providerShipmentId;
    if (!tracking) {
      throw new ProviderCancelRefusedError('PROVIDER_REFUSED', null);
    }
    const client = this.actionsClient();
    let response: EnviosPerrosRawResponse;
    try {
      response = await client.cancelLabels([tracking]);
    } catch (error) {
      throw actionFailure(error, 'Envíos Perros cancel');
    }
    return mapEnviosPerrosCancel(response.status, response.body, tracking);
  }

  /**
   * T6 — `POST /v3/labels/{tn}/pickup`. Treated as money-moving (a pickup
   * may be charged): guard first, ZERO calls when it refuses. `pickupAt` is
   * the requested `windowFrom`, else 11:00 (documented windows 11–16,
   * 12–17, 13–18, 14–19, Mon–Fri; validated by the service).
   */
  async requestPickup(request: PickupLabelRequest): Promise<RequestedPickup> {
    this.assertPurchaseAllowed();
    const tracking = request.trackingNumber ?? request.providerShipmentId;
    if (!tracking) {
      throw new ProviderPickupRefusedError('PICKUP_NOT_AVAILABLE', null);
    }
    const client = this.actionsClient();
    let response: EnviosPerrosRawResponse;
    try {
      response = await client.requestPickup(tracking, {
        pickupAt: `${request.date}T${request.windowFrom ?? '11:00'}`,
      });
    } catch (error) {
      throw actionFailure(error, 'Envíos Perros pickup');
    }
    return mapEnviosPerrosPickup(response.status, response.body, request.date);
  }

  private actionsClient(): EnviosPerrosActionsClient {
    if (!isActionsClient(this.client)) {
      throw new Error('This Envíos Perros client cannot cancel or pick up');
    }
    return this.client;
  }

  /** v3 has no label listing: only a person can tell (P6). */
  findPurchase(): Promise<PurchaseLookupResult> {
    return Promise.resolve({ kind: 'unknown' });
  }

  async downloadLabel(
    lookup: ShipmentLookup,
    format: LabelFormat,
  ): Promise<Buffer> {
    const tracking = this.trackingOf(lookup);
    const response = await this.labelClient().downloadLabel(
      tracking,
      DOCUMENT_SIZE[format],
    );
    if (response.status === 404) {
      throw new ProviderDocumentNotAvailableError('Label not found');
    }
    return decodeBase64Pdf(response.body, 'Envíos Perros label download');
  }

  private async policy(lookup: ShipmentLookup): Promise<Buffer> {
    const tracking = this.trackingOf(lookup);
    const response = await this.labelClient().downloadPolicy(tracking);
    if (response.status === 403 || response.status === 404) {
      throw new ProviderDocumentNotAvailableError('Policy not found');
    }
    return decodeBase64Pdf(response.body, 'Envíos Perros policy download');
  }

  private trackingOf(lookup: ShipmentLookup): string {
    const tracking = lookup.trackingNumber ?? lookup.providerShipmentId;
    if (!tracking) {
      throw new ProviderDocumentNotAvailableError('No tracking number');
    }
    return tracking;
  }

  private purchaseFailure(error: unknown): Error {
    if (error instanceof EnviosPerrosAuthError) {
      return new ProviderPurchaseRejectedError(
        'PROVIDER_AUTH_FAILED',
        'Envíos Perros refused the API token',
      );
    }
    if (error instanceof EnviosPerrosError) {
      const status = error.status;
      // P4: no answer, a server error or an unreadable success may have
      // spent the balance. T4 verify D4: so may a 408 (the provider gave up
      // mid-request) or a 409 (a concurrent / replayed request).
      if (
        status === null ||
        status === 408 ||
        status === 409 ||
        status >= 500 ||
        (status >= 200 && status < 300)
      ) {
        return new ProviderPurchaseUnknownError(error.message);
      }
      return new ProviderPurchaseRejectedError(
        'PROVIDER_ERROR',
        `Envíos Perros refused the label (${status})`,
        { message: error.providerMessage },
      );
    }
    return new ProviderPurchaseUnknownError('Envíos Perros label call failed');
  }

  private labelClient(): EnviosPerrosLabelClient {
    if (!isLabelClient(this.client)) {
      throw new Error('This Envíos Perros client cannot buy labels');
    }
    return this.client;
  }

  async quoteAll(
    request: ProviderQuoteRequest,
    signal: AbortSignal,
  ): Promise<ProviderRate[]> {
    const [locations, body] = await Promise.all([
      this.client.locations(
        toEnviosPerrosZipCode(request.destination.postalCode),
        signal,
      ),
      this.client.rates(toEnviosPerrosRateRequest(request), signal),
    ]);
    const matched = matchNeighborhood(
      locations,
      request.destination.neighborhood,
    );
    if (!matched) {
      throw new ProviderQuoteUnavailableError('NEIGHBORHOOD_NOT_RECOGNIZED', {
        neighborhood: request.destination.neighborhood,
        suggestions: [...new Set(locations.map((l) => l.neighborhood))],
      });
    }
    const rates = mapEnviosPerrosRates(
      body,
      matched,
      isInsurableDeclaredValue(request.declaredValueCents),
    );
    if (rates.length === 0) {
      // Live 2026-12-01: HTTP 200 with every rate `available:false`
      // (unverified account, shipment limit, weight) — never silent.
      throw new ProviderQuoteUnavailableError('NO_RATES', {
        rejections: enviosPerrosRejections(body, matched),
      });
    }
    return rates;
  }
}
