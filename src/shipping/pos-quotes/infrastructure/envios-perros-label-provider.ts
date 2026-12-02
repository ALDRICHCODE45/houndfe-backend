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
 *      apart (informative only); it is not added here.
 *   A6 Parcel in whole cm rounded up and kg with gram precision (as the
 *      Skydropx adapter), `type: "Box"`.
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
  type CartaPorteField,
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
      weight: Math.max(1, Math.ceil(request.parcel.weightG)) / 1000,
      ...(insurable ? { contentValue: declared / 100 } : {}),
    },
    originZipCode: request.origin.postalCode,
    destinationZipCode: request.destination.postalCode,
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
  return {
    carrier: courier,
    service,
    etaDays: parseDeliveryDays(d.deliveryCommitment),
    costCents: cost,
    insuranceCostCents: insured ? insurance : null,
    validUntil: null,
    pickupAvailable: d.pickup === true,
    pickupRequiredAtPurchase:
      normalize(service) === normalize(PICKUP_AT_PURCHASE_SERVICE),
    providerRef: { courier, service, neighborhood },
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
//   P1 Text limits are applied by truncation (company/name 30, phone 10
//      digits — the last 10 of any formatted number —, exteriorNumber 16,
//      neighborhood 35, references 25, description 25), so a long store
//      name or reference never fails the purchase.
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
//      validation. Other 4xx → definite PROVIDER_ERROR.
//   P6 No label listing exists in v3: reconcile is manual only.

const NO_REFERENCES = 'Sin referencias';

const cut = (value: string, max: number): string => value.slice(0, max);

const digits10 = (phone: string): string => phone.replace(/\D/g, '').slice(-10);

function toParty(party: PurchaseParty, neighborhood: string) {
  return {
    company: cut(party.company, 30),
    name: cut(party.name, 30),
    phone: digits10(party.phone),
    email: party.email,
    street: party.street,
    exteriorNumber: cut(party.exteriorNumber, 16),
    interiorNumber: party.interiorNumber ? cut(party.interiorNumber, 16) : null,
    neighborhood: cut(neighborhood, 35),
    zipCode: party.postalCode,
    references: cut(party.references?.trim() || NO_REFERENCES, 25),
    ...(party.rfc ? { rfc: party.rfc } : {}),
    save: false,
  };
}

const refText = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() !== '' ? value : fallback;

export function toEnviosPerrosLabelRequest(request: PurchaseRequest) {
  const cm = (value: number) => Math.max(1, Math.ceil(value));
  const { cartaPorte, insurance } = request;
  return {
    courier: refText(request.rateRef.courier, request.carrier),
    service: refText(request.rateRef.service, request.service),
    origin: toParty(request.origin, request.origin.neighborhood),
    // The Sepomex colonia matched at quote time (§2.3), verbatim.
    destination: toParty(
      request.destination,
      refText(request.rateRef.neighborhood, request.destination.neighborhood),
    ),
    package: {
      type: 'Box',
      description: cut(request.contentDescription, 25),
      depth: cm(request.parcel.lengthCm),
      width: cm(request.parcel.widthCm),
      height: cm(request.parcel.heightCm),
      weight: Math.max(1, Math.ceil(request.parcel.weightG)) / 1000,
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
// errors: { <tn>: "<texto>" } }`; 422 `{message, errors}` (unknown label).
// The label is void at once; the refund reaches the balance «después de un
// periodo de gracia» (no endpoint reports it) → refund PENDING. Only within
// 3 calendar days of the label. «Si una guía ya está cancelada, se devolverá
// la información actual» → a repeated cancel is safe.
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
    throw new ProviderCancelRefusedError('PROVIDER_REFUSED', messageOf(body));
  }
  const root = asObject(body);
  const errors = asObject(root?.errors);
  const errorText = errors ? verbatim(errors[trackingNumber]) : null;
  if (errorText !== null) {
    throw new ProviderCancelRefusedError(
      IN_TRANSIT_TEXT.test(errorText) ? 'IN_TRANSIT' : 'PROVIDER_REFUSED',
      errorText,
    );
  }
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
    return {
      kind: 'cancelled',
      refund: { status: 'PENDING', refundedCents: null },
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

  async purchase(request: PurchaseRequest): Promise<PurchasedLabel> {
    // S10: before ANY HTTP call (single choke point for money).
    this.assertPurchaseAllowed();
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
   * may be charged): guard first, ZERO calls when it refuses. The window
   * start is the requested `windowFrom`, else 11:00 (documented windows
   * Mon–Fri 11:00–19:00).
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
      this.client.locations(request.destination.postalCode, signal),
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
