/**
 * pos-orders-shipping / T2 (S3, S3b, contract §2.2, §6) — Skydropx behind
 * the POS `ShippingLabelProvider` port; T4 adds the label purchase surface
 * (`ShippingLabelPurchaser`, see below).
 *
 * Reuses the bot adapter's quotation flow as is (`POST /api/v1/quotations`,
 * poll `GET /api/v1/quotations/:id` until complete, the same rate mapping and
 * the same HTTP client with its token cache and 2 req/s limiter) but keeps
 * EVERY priced rate instead of the cheapest (owner D1). The polling stops as
 * soon as the signal aborts (client disconnect, S3b).
 *
 * ASSUMPTIONS (to confirm in sandbox): the PRO quotation answer documents no
 * per-rate insurance price — protection is a post-purchase call
 * (`POST /api/v1/shipments/{id}/protect`) — so `insuranceCostCents` is null
 * and the declared value is not sent; pickup is assumed available for every
 * rate (Skydropx `POST /api/v1/pickups`), with no documented windows; a rate
 * without id cannot be bought later and is dropped.
 */
import {
  LabelFormatNotSupportedError,
  ProviderActionRejectedError,
  ProviderActionUnknownError,
  ProviderCancelRefusedError,
  ProviderPickupRefusedError,
  ProviderDocumentNotAvailableError,
  ProviderLabelPendingError,
  ProviderPurchaseRejectedError,
  ProviderPurchaseUnknownError,
  ProviderShipmentFailedError,
  type CartaPorteField,
  type LabelFormat,
  type LabelFormatSupport,
  type ProviderQuoteRequest,
  type ProviderRate,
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
  type ProviderPaymentStatus,
  toProviderPaymentStatus,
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
import { PROVIDER_LABEL_FORMATS } from '../../providers/domain/shipping-provider';
import {
  assertPurchaseAllowed,
  type PurchaseGuardOptions,
} from '../domain/purchase-guard';
import {
  SkydropxError,
  type FetchLike,
  type SkydropxClock,
  type SkydropxRequester,
  type SkydropxResponse,
  systemClock,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import { parseMxnToCents } from '../../quotes/infrastructure/skydropx/skydropx-rates';
import {
  DEFAULT_SKYDROPX_LABEL_HOSTS,
  safeDownloadPdf,
  SafeDownloadError,
  type HostLookup,
} from './safe-download-pdf';
import {
  SkydropxShippingCarrier,
  type SkydropxQuoteSettings,
} from '../../quotes/infrastructure/skydropx/skydropx-shipping-carrier';

const PREFIX = 'Skydropx/';
const QUOTATIONS_PATH = '/api/v1/quotations';

/** Passes every call through and remembers the created quotation id. */
class QuotationIdRecorder implements SkydropxRequester {
  quotationId: string | null = null;

  constructor(private readonly http: SkydropxRequester) {}

  async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<SkydropxResponse> {
    const response = await this.http.request(
      method,
      path,
      body,
      signal,
      timeoutMs,
    );
    if (method === 'POST' && path === QUOTATIONS_PATH) {
      const id = (response.body as { id?: unknown } | null)?.id;
      this.quotationId = typeof id === 'string' ? id : null;
    }
    return response;
  }
}

// ── T4 — label purchase (OpenAPI sb-pro.skydropx.com/es-MX/api-docs.json,
// read 2026-12-02) ──────────────────────────────────────────────────────────
//
// Documented: `POST /api/v1/shipments` {shipment: {rate_id, unique_shipment,
// printing_format: standard|thermal, address_from, address_to, packages:
// [{package_number, package_protected, consignment_note, package_type}]}} →
// 202 JSON:API `data` (id, workflow_status, total, master_tracking_number)
// + `included` packages (tracking_number, label_url, tracking_url_provider);
// 422 `{errors: "No tienes los créditos suficientes…"}` or `{errors: {field:
// [..]}}`. `unique_shipment: true` replays the original answer for the same
// rate_id (96 h) and answers 409 while a previous request is in process.
// `printing_format` is chosen PER SHIPMENT at creation (the account setting
// `PATCH /api/v1/settings/printing_formats` is only the default); the label is
// one `label_url`, so a bought label cannot be re-downloaded in the other
// format (`reprint: 'purchased_only'`). `GET /api/v1/shipments` lists only
// by `ids` (no reference filter): reconcile works only with a known
// provider shipment id.
//
// ASSUMPTIONS (never called live; to confirm in sandbox):
//   K1 CONFIRMED in sandbox (Log L45, 2026-12-02): label generation is
//      asynchronous and may take 5+ minutes. While the label is not ready
//      the adapter polls `GET /api/v1/shipments/{id}` within the purchase
//      bound; at the bound a «label pending» shipment (table below) is
//      `ProviderLabelPendingError` (bought, not ready) and anything else not
//      ready is UNKNOWN (the id is kept for reconcile / the resolver).
//   K2 See the classification table below (replaces the T4 guess).
//   K3 `label_url` is downloadable without the API token (the token is never
//      sent to that host). T4 verify D1: the URL is untrusted — `https:`
//      only, host allowlist (`SKYDROPX_LABEL_HOSTS`, default
//      `DEFAULT_SKYDROPX_LABEL_HOSTS`: skydropx.com + S3 / CloudFront, to
//      confirm on the first sandbox purchase), public DNS answers only,
//      re-validated redirects (max 3), 10 MB cap, 15 s (`safeDownloadPdf`).
//   K4 POST path without trailing slash (as `/api/v1/quotations`).
//   K5 street1 = street + exterior number (+ "Int. x"), ≤ 45 chars; the
//      origin `reference` (required) falls back to «Sin referencias».
//   K6 Postal code / state / municipality / colonia are inherited from the
//      quotation (docs: «solo se heredarán de la cotización country_code,
//      postal_code y area_level1/2/3»), so they are not resent.

const SHIPMENTS_PATH = '/api/v1/shipments';
const NO_REFERENCES = 'Sin referencias';

// ── S5 async labels (Log L45) — Skydropx shipment classification ──────────
//
// OpenAPI (sb-pro.skydropx.com/es-MX/api-docs.json, read 2026-12-02):
//   - `data.attributes.workflow_status`: string «Estado del envío», NO enum;
//     examples `pending` (POST /api/v1/shipments, GET /api/v1/shipments),
//     `success` (GET /api/v1/shipments/{id}), `completed` (v2 orders).
//   - `data.attributes.payment_status`: string «Estado del pago», NO enum;
//     example `paid`.
//   - `data.attributes.error_detail`: nullable object «Detalles del error
//     cuando el envío falla» {error_code, error_message,
//     error_message_detail}, each nullable.
//   - `included[].attributes` (package): `tracking_number` and `label_url`
//     nullable; `tracking_status` example `created`.
// Observed live (sandbox, L45): `workflow_status: in_progress`,
// `payment_status: paid`, `error_detail: null`, package `tracking_number:
// null`, `tracking_status: in_creation`, `label_url: null` for 5+ minutes
// while the credits were already charged.
//
// | tracking | label_url | workflow / payment / error_detail          | kind          |
// |----------|-----------|--------------------------------------------|---------------|
// | yes      | yes       | no failure signal                          | ready         |
// | no       | any       | workflow failed|error|cancelled|canceled,    | failed        |
// |          |           | or payment refunded|failed|cancelled|        |               |
// |          |           | canceled, or error_detail with any text    |               |
// | yes      | any       | any failure signal (contradictory)         | unknown       |
// | yes      | no        | no failure signal                          | label_pending |
// | no       | -         | workflow pending|in_progress|processing|    | label_pending |
// |          |           | created + payment paid + no error          |               |
// | anything else (e.g. `success` without tracking, unpaid)  | unknown       |
//
// `ready` → purchased; `label_pending` → definitely bought (charged), label
// not ready: never FAILED, never bought again, resolved later; `failed` →
// nothing bought (definite); `unknown` → a person decides (reconcile).
const FAILED_WORKFLOWS = new Set(['failed', 'error', 'cancelled', 'canceled']);
const FAILED_PAYMENTS = new Set([
  'refunded',
  'failed',
  'cancelled',
  'canceled',
]);
const PENDING_WORKFLOWS = new Set([
  'pending',
  'in_progress',
  'processing',
  'created',
]);

export type SkydropxShipmentKind =
  | 'ready'
  | 'label_pending'
  | 'failed'
  | 'unknown';

export interface SkydropxPurchaseOptions {
  guard: PurchaseGuardOptions;
  /** Wait between shipment polls while the label is pending. */
  pollIntervalMs: number;
  /** Bound of the whole purchase (create + polls). */
  deadlineMs: number;
  /** Fetch for `label_url` (no credentials). */
  fetchFile?: FetchLike;
  fileTimeoutMs: number;
  /** `label_url` host allowlist (`SKYDROPX_LABEL_HOSTS`); default when absent. */
  labelHosts?: readonly string[] | null;
  /** DNS resolution of the label host (tests replace it). */
  lookupHost?: HostLookup;
  /** T5 — §11.6 read guard for tracking; absent fails closed. */
  readGuard?: ReadGuardOptions;
}

// ── T5 — tracking (OpenAPI read 2026-12-02) ─────────────────────────────────────
//
// `GET /api/v1/shipments/tracking?tracking_number=&carrier_name=` →
// `{ data: [{ attributes: { status, date, description, event_description,
// location } }] }`; 404 = «este número de guía no cuenta con eventos».
// `carrier_name` is the `carrier_name` of `GET /api/v1/shipments/{id}`
// (example "FEDEX"), read first when the provider shipment id is known.
// ASSUMPTIONS (never called live): T1 without a shipment id (manual
// reconcile) the stored carrier display name is sent as `carrier_name`;
// T2 `date` without offset is Mexico City time; T3 with no tracking events
// the package `tracking_status` of the shipment (same codes) is one event
// timestamped with the shipment `updated_at`; T4 the event description is
// `event_description` («coincide con la enviada por el webhook»), else
// `description`.

const TRACKING_PATH = '/api/v1/shipments/tracking';
const TRACK_TIMEOUT_MS = 15_000;

interface TrackingShipmentFacts {
  carrierName: string | null;
  fallback: NormalizedTrackingEvent | null;
}

/**
 * Title of the fallback event (no carrier events yet): the sandbox never
 * simulates movements, so this is often the only row the POS shows.
 */
function fallbackDescription(raw: string): string {
  return raw === 'created'
    ? 'Guía creada en Skydropx (sin eventos de la paquetería todavía)'
    : `Estado en Skydropx: ${raw} (sin eventos de la paquetería)`;
}

function readTrackingShipment(body: unknown): TrackingShipmentFacts {
  const data = obj(obj(body)?.data);
  const attributes = obj(data?.attributes) ?? {};
  const included = Array.isArray(obj(body)?.included)
    ? (obj(body)!.included as unknown[])
    : [];
  const raw = included
    .map((item) => text(obj(obj(item)?.attributes)?.tracking_status))
    .find((value) => value !== null);
  return {
    carrierName: text(attributes.carrier_name),
    fallback: raw
      ? {
          occurredAt: parseProviderTimestamp(attributes.updated_at),
          status: mapProviderTrackingStatus('SKYDROPX', raw),
          rawStatus: raw,
          description: fallbackDescription(raw),
          location: null,
        }
      : null,
  };
}

export function mapSkydropxTracking(body: unknown): NormalizedTrackingEvent[] {
  const data = obj(body)?.data;
  if (!Array.isArray(data)) return [];
  return (data as unknown[]).flatMap((item) => {
    const attributes = obj(obj(item)?.attributes);
    const raw = text(attributes?.status);
    if (!attributes || !raw) return [];
    return [
      {
        occurredAt: parseProviderTimestamp(attributes.date),
        status: mapProviderTrackingStatus('SKYDROPX', raw),
        rawStatus: raw,
        description:
          text(attributes.event_description) ?? text(attributes.description),
        location: text(attributes.location),
      },
    ];
  });
}

/** Without explicit options only the sandbox host may buy (fail closed). */
const FAIL_CLOSED: SkydropxPurchaseOptions = {
  guard: { nodeEnv: null, allowProductionPurchases: null },
  pollIntervalMs: 2000,
  deadlineMs: 30_000,
  fileTimeoutMs: 15_000,
};

const PRINTING_FORMAT: Record<LabelFormat, 'thermal' | 'standard'> = {
  thermal_4x6: 'thermal',
  letter: 'standard',
};

const cut = (value: string, max: number): string => value.slice(0, max);

function street1(party: PurchaseParty): string {
  const parts = [party.street.trim(), party.exteriorNumber.trim()];
  if (party.interiorNumber?.trim())
    parts.push(`Int. ${party.interiorNumber.trim()}`);
  return cut(parts.filter(Boolean).join(' '), 45);
}

function toAddress(party: PurchaseParty, referenceMax: number) {
  return {
    street1: street1(party),
    name: cut(party.name, 30),
    company: cut(party.company, 60),
    phone: party.phone,
    email: party.email,
    reference: cut(party.references?.trim() || NO_REFERENCES, referenceMax),
    ...(party.rfc ? { tax_id_number: party.rfc } : {}),
  };
}

export function toSkydropxShipmentRequest(request: PurchaseRequest) {
  return {
    shipment: {
      rate_id: String(request.rateRef.rateId ?? ''),
      // Provider-side replay protection for the same rate_id (96 h).
      unique_shipment: true,
      printing_format: PRINTING_FORMAT[request.labelFormat],
      address_from: toAddress(request.origin, 30),
      address_to: toAddress(request.destination, 40),
      packages: [
        {
          package_number: '1',
          // v1: Skydropx protection is a post-purchase call (L13).
          package_protected: false,
          consignment_note: request.cartaPorte.satProductCode,
          package_type: request.cartaPorte.packageType,
        },
      ],
    },
  };
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== ''
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : null;

interface ShipmentState {
  id: string;
  /** `workflow_status` lower-cased; null when absent. */
  workflow: string | null;
  /**
   * FE (2026-12-02) — `payment_status` mapped by `toProviderPaymentStatus`
   * (`paid` | `refunded`, anything else null).
   */
  paymentStatus: ProviderPaymentStatus | null;
  /** See the classification table above. */
  kind: SkydropxShipmentKind;
  failed: boolean;
  errorMessage: string | null;
  /** Set only when `kind` is `ready` (tracking + label_url). */
  label: PurchasedLabel | null;
  labelUrl: string | null;
}

/** JSON:API shipment answer → what the adapter needs; null when unreadable. */
export function readSkydropxShipment(body: unknown): ShipmentState | null {
  const data = obj(obj(body)?.data);
  const id = text(data?.id);
  if (!data || !id) return null;
  const attributes = obj(data.attributes) ?? {};
  const included = Array.isArray(obj(body)?.included)
    ? (obj(body)!.included as unknown[])
    : [];
  const pkg = included
    .map((item) => obj(obj(item)?.attributes))
    .find(
      (attrs) =>
        attrs !== null && ('tracking_number' in attrs || 'label_url' in attrs),
    );
  const tracking =
    text(attributes.master_tracking_number) ?? text(pkg?.tracking_number);
  const workflow = text(attributes.workflow_status)?.toLowerCase() ?? null;
  const payment = text(attributes.payment_status)?.toLowerCase() ?? null;
  const errorDetail = obj(attributes.error_detail);
  const errorMessage =
    text(errorDetail?.error_message) ?? text(errorDetail?.error_message_detail);
  const hasError =
    errorMessage !== null || text(errorDetail?.error_code) !== null;
  const failureSignal =
    hasError ||
    (workflow !== null && FAILED_WORKFLOWS.has(workflow)) ||
    (payment !== null && FAILED_PAYMENTS.has(payment));
  const labelUrl = text(pkg?.label_url);
  const kind: SkydropxShipmentKind = failureSignal
    ? tracking
      ? 'unknown'
      : 'failed'
    : tracking && labelUrl
      ? 'ready'
      : tracking
        ? 'label_pending'
        : workflow !== null &&
            PENDING_WORKFLOWS.has(workflow) &&
            payment === 'paid'
          ? 'label_pending'
          : 'unknown';
  return {
    id,
    workflow,
    paymentStatus: toProviderPaymentStatus(payment),
    kind,
    failed: kind === 'failed',
    errorMessage,
    labelUrl,
    label:
      kind === 'ready' && tracking
        ? {
            providerShipmentId: id,
            trackingNumber: tracking,
            trackingUrl: text(pkg?.tracking_url_provider),
            costCents: parseMxnToCents(attributes.total),
            insuranceCostCents: null,
            policyNumber: null,
          }
        : null,
  };
}

function fieldsOf(errors: unknown): Record<string, string[]> {
  const map = obj(errors);
  if (!map) return {};
  const fields: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(map)) {
    if (Array.isArray(value)) {
      fields[key] = value.filter((v): v is string => typeof v === 'string');
    }
  }
  return fields;
}

function rejection422(body: unknown): ProviderPurchaseRejectedError {
  const errors = obj(body)?.errors;
  if (typeof errors === 'string') {
    if (
      /cr[eé]ditos suficientes|fondos insuficientes|saldo insuficiente/i.test(
        errors,
      )
    ) {
      return new ProviderPurchaseRejectedError(
        'PROVIDER_INSUFFICIENT_BALANCE',
        'Skydropx credits are insufficient',
        { message: errors },
      );
    }
    return new ProviderPurchaseRejectedError(
      'PROVIDER_VALIDATION',
      'Skydropx refused the shipment',
      { fields: {}, message: errors },
    );
  }
  const fields = fieldsOf(errors);
  const first = Object.values(fields).flat()[0] ?? null;
  return new ProviderPurchaseRejectedError(
    'PROVIDER_VALIDATION',
    'Skydropx refused the shipment data',
    { fields, message: first },
  );
}

// ── T6 — cancel + pickup (OpenAPI read 2026-12-02) ──────────────────────────
//
// Cancel: `POST /api/v1/shipments/{shipment_id}/cancellations {reason,
// shipment_id}` → 201 `{id, reason, status: "approved", success}`; 422
// `{error}` «El envío no se puede cancelar»; 404 `{message}`. Cancellations
// must be enabled for the account (help center).
// Pickup: `GET /api/v1/pickups/coverage?shipment_id=` → `{pickupDates:
// [{date, startHour, endHour}]}`; `POST /api/v1/pickups/ {pickup:
// {reference_shipment_id, packages, total_weight, scheduled_from,
// scheduled_to}}` → 201 JSON:API `data.attributes` {status, request_number,
// scheduled_from/to, error_reason}; 422 `{errors}`.
// ASSUMPTIONS (never called live; to confirm in sandbox):
//   X1 `status: approved` means the credits are back on the account
//      (refund REFUNDED, amount not given → the shipment cost);
//      `pending` / `requested` / `in_review` / anything else with success
//      true = not confirmed yet; `rejected` / `denied` / `declined` or
//      `success: false` = refused.
//   X2 422 texts: «habilit… / permit… / disabled» → CANCELLATIONS_DISABLED;
//      «tránsito / recolect… / picked» → IN_TRANSIT; «ya … cancelad…» on a
//      repeated cancel → already cancelled (refund pending); other → refused.
//   X3 Without our provider shipment id (manual reconcile) the tracking
//      number is sent (the body documents «Id o número de rastreo»).
//   X4 The pickup is scheduled inside one coverage window of the date (the
//      requested one when it fits, else the whole offered window); the
//      date / window are validated against the coverage BEFORE the paid
//      call; `total_weight` in kg.

const CANCELLATIONS = (id: string) =>
  `${SHIPMENTS_PATH}/${encodeURIComponent(id)}/cancellations`;
const PICKUP_COVERAGE_PATH = '/api/v1/pickups/coverage';
const PICKUPS_PATH = '/api/v1/pickups/';
const ACTION_TIMEOUT_MS = 20_000;

/**
 * ENVIOS-16 — the provider's own reason in a non-2xx answer (`message`,
 * `error`, or the first `errors` entry), or null. Surfaced to the POS as
 * `details.message` so «Skydropx respondió con un error» can say why.
 */
export function skydropxFailureReason(error: unknown): string | null {
  if (!(error instanceof SkydropxError)) return null;
  const root = obj(error.body);
  if (!root) return null;
  const errors = root.errors;
  return (
    text(root.message) ??
    text(root.error) ??
    (typeof errors === 'string'
      ? text(errors)
      : (Object.values(fieldsOf(errors)).flat()[0] ?? null))
  );
}

/** Status codes / transport failures of a cancel or pickup call. */
function actionFailure(error: unknown, label: string): Error {
  if (error instanceof SkydropxError && error.status !== null) {
    const status = error.status;
    if (status === 401 || status === 403) {
      return new ProviderActionRejectedError(
        'PROVIDER_AUTH_FAILED',
        'Skydropx refused the credentials',
      );
    }
    if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
      return new ProviderActionRejectedError(
        'PROVIDER_ERROR',
        `${label} refused (${status})`,
        skydropxFailureReason(error),
      );
    }
  }
  return new ProviderActionUnknownError(`${label} failed`);
}

export function mapSkydropxCancel(
  status: number,
  body: unknown,
): CancelLabelResult {
  const root = obj(body);
  if (status === 404) {
    throw new ProviderCancelRefusedError(
      'PROVIDER_REFUSED',
      text(root?.message) ?? text(root?.error),
    );
  }
  if (status === 422) {
    const message = text(root?.error) ?? text(root?.message);
    if (message && /\bya\b.*cancelad|already.*cancel/i.test(message)) {
      return {
        kind: 'cancelled',
        refund: { status: 'PENDING', refundedCents: null },
      };
    }
    const reason = !message
      ? 'PROVIDER_REFUSED'
      : /habilit|permit|disabled|activad/i.test(message)
        ? 'CANCELLATIONS_DISABLED'
        : /tr[aá]nsito|recolect|picked|transit/i.test(message)
          ? 'IN_TRANSIT'
          : 'PROVIDER_REFUSED';
    throw new ProviderCancelRefusedError(reason, message);
  }
  const state = text(root?.status)?.toLowerCase() ?? null;
  if (
    root?.success === false ||
    (state && /reject|denied|declin/.test(state))
  ) {
    throw new ProviderCancelRefusedError(
      'PROVIDER_REFUSED',
      text(root?.reason) ?? text(root?.error),
    );
  }
  if (!state) {
    throw new ProviderActionUnknownError(
      'Skydropx cancel answer has no status',
    );
  }
  if (state === 'approved' || state === 'cancelled' || state === 'canceled') {
    return {
      kind: 'cancelled',
      refund: { status: 'REFUNDED', refundedCents: null },
    };
  }
  return { kind: 'pending' };
}

interface CoverageWindow {
  date: string;
  from: string;
  to: string;
}

const hhmm = (value: unknown): string | null => {
  const raw = text(value);
  const match = raw ? /^(\d{1,2}):(\d{2})/.exec(raw) : null;
  return match ? `${match[1].padStart(2, '0')}:${match[2]}` : null;
};

export function readSkydropxCoverage(body: unknown): CoverageWindow[] {
  const dates = obj(body)?.pickupDates;
  if (!Array.isArray(dates)) return [];
  return (dates as unknown[]).flatMap((item) => {
    const row = obj(item);
    const date = text(row?.date);
    const from = hhmm(row?.startHour);
    const to = hhmm(row?.endHour);
    return date && /^\d{4}-\d{2}-\d{2}$/.test(date) && from && to
      ? [{ date, from, to }]
      : [];
  });
}

export function mapSkydropxPickup(
  status: number,
  body: unknown,
  date: string,
  window: { from: string; to: string },
): RequestedPickup {
  if (status === 400 || status === 422) {
    const errors = obj(body)?.errors;
    const first =
      typeof errors === 'string'
        ? errors
        : (Object.values(fieldsOf(errors)).flat()[0] ?? null);
    throw new ProviderActionRejectedError(
      'PROVIDER_VALIDATION',
      'Skydropx refused the pickup data',
      first,
    );
  }
  const data = obj(obj(body)?.data);
  const attributes = obj(data?.attributes);
  const id = text(data?.id) ?? text(attributes?.id);
  if (!data || !attributes || !id) {
    throw new ProviderActionUnknownError(
      'Skydropx pickup answer has no pickup id',
    );
  }
  const state = text(attributes.status)?.toLowerCase() ?? null;
  const errorReason = text(attributes.error_reason);
  if (
    (state && /error|fail|cancel|reject/.test(state)) ||
    (errorReason && state !== 'scheduled')
  ) {
    throw new ProviderActionRejectedError(
      'PROVIDER_VALIDATION',
      'Skydropx could not schedule the pickup',
      errorReason,
    );
  }
  const localTime = (value: unknown): string | null => {
    const raw = text(value);
    const match = raw ? /T(\d{2}):(\d{2})/.exec(raw) : null;
    return match ? `${match[1]}:${match[2]}` : null;
  };
  return {
    ref: text(attributes.request_number) ?? id,
    date,
    windowFrom: localTime(attributes.scheduled_from) ?? window.from,
    windowTo: localTime(attributes.scheduled_to) ?? window.to,
  };
}

export class SkydropxLabelProvider
  implements
    ShippingLabelPurchaser,
    ShippingTrackingProvider,
    ShippingLabelManager
{
  readonly provider = 'SKYDROPX' as const;
  readonly labelFormats: LabelFormatSupport = PROVIDER_LABEL_FORMATS.SKYDROPX;
  /** `consignment_note` + `package_type` (OpenAPI 422 «No puede estar en blanco»). */
  readonly requiredCartaPorte: readonly CartaPorteField[] = [
    'satProductCode',
    'packageType',
  ];
  readonly supportsInsurance = false;
  readonly supportsPickupAtPurchase = false;
  readonly downloadPolicy = null;
  private readonly purchaseOptions: SkydropxPurchaseOptions;

  constructor(
    private readonly http: SkydropxRequester,
    private readonly settings: SkydropxQuoteSettings,
    readonly baseUrl: string,
    private readonly clock: SkydropxClock = systemClock,
    purchaseOptions?: SkydropxPurchaseOptions,
  ) {
    this.purchaseOptions = purchaseOptions ?? FAIL_CLOSED;
  }

  assertPurchaseAllowed(): void {
    assertPurchaseAllowed(
      this.provider,
      this.baseUrl,
      this.purchaseOptions.guard,
    );
  }

  /** T5 — §11.6 read guard (SHIPPING_ALLOW_PRODUCTION_READS). */
  assertReadAllowed(): void {
    assertReadAllowed(
      this.provider,
      this.baseUrl,
      this.purchaseOptions.readGuard ?? FAIL_CLOSED_READ_GUARD,
    );
  }

  /**
   * T5 — tracking events of a bought label. Read guard first: zero HTTP
   * calls (OAuth token included) when it refuses. Every call goes through
   * the shared client (token cache + 2 req/s limiter) and the signal.
   */
  async track(
    lookup: TrackingLookup,
    signal: AbortSignal,
  ): Promise<TrackingResult> {
    this.assertReadAllowed();
    if (signal.aborted) throw new Error('Tracking aborted');
    let facts: TrackingShipmentFacts = { carrierName: null, fallback: null };
    if (lookup.providerShipmentId) {
      try {
        const response = await this.http.request(
          'GET',
          `${SHIPMENTS_PATH}/${encodeURIComponent(lookup.providerShipmentId)}`,
          undefined,
          signal,
          TRACK_TIMEOUT_MS,
        );
        facts = readTrackingShipment(response.body);
      } catch (error) {
        // A failed shipment read only loses the carrier name / fallback.
        if (!(error instanceof SkydropxError)) throw error;
      }
    }
    const query = new URLSearchParams({
      tracking_number: lookup.trackingNumber,
      carrier_name: facts.carrierName ?? lookup.carrier,
    }).toString();
    const response = await this.http.request(
      'GET',
      `${TRACKING_PATH}?${query}`,
      undefined,
      signal,
      TRACK_TIMEOUT_MS,
      [404],
    );
    const events =
      response.status === 404 ? [] : mapSkydropxTracking(response.body);
    return {
      events: events.length === 0 && facts.fallback ? [facts.fallback] : events,
      estimatedDeliveryAt: null,
    };
  }

  async purchase(request: PurchaseRequest): Promise<PurchasedLabel> {
    // S10: before ANY HTTP call, the OAuth token call included.
    this.assertPurchaseAllowed();
    const startedAt = this.clock.now();
    const deadlineAt = startedAt + this.purchaseOptions.deadlineMs;
    let response: SkydropxResponse;
    try {
      response = await this.http.request(
        'POST',
        SHIPMENTS_PATH,
        toSkydropxShipmentRequest(request),
        undefined,
        this.purchaseOptions.deadlineMs,
        [409, 422],
      );
    } catch (error) {
      throw this.failure(error);
    }
    if (response.status === 422) throw rejection422(response.body);
    if (response.status === 409) {
      throw new ProviderPurchaseUnknownError(
        'Skydropx: a previous request for this rate is still in process',
      );
    }
    const first = readSkydropxShipment(response.body);
    if (!first) {
      throw new ProviderPurchaseUnknownError(
        'Skydropx answered success without a shipment id',
      );
    }
    let state: ShipmentState = first;
    // K1 — poll until the label is ready (tracking + label_url) or the
    // shipment definitely failed, within the bound.
    while (state.kind !== 'ready' && state.kind !== 'failed') {
      if (
        this.clock.now() + this.purchaseOptions.pollIntervalMs >=
        deadlineAt
      ) {
        // L45 — bought (charged) but not ready: an UNKNOWN subtype the POS
        // stores as «label pending»; anything else stays plain UNKNOWN.
        if (state.kind === 'label_pending') {
          throw new ProviderLabelPendingError(state.id, state.workflow);
        }
        throw new ProviderPurchaseUnknownError(
          'Skydropx label still pending at the purchase bound',
          state.id,
        );
      }
      await this.clock.sleep(this.purchaseOptions.pollIntervalMs);
      const next = await this.readShipment(state.id, deadlineAt).catch(
        () => null,
      );
      if (next) state = next;
    }
    if (state.failed || !state.label) {
      // L51 — the shipment exists (POST gave its id) and then failed:
      // Skydropx may have charged, so the id + payment state ride along
      // (stored on the FAILED shipment; `paid` → refund follow-up).
      throw new ProviderShipmentFailedError(
        'PROVIDER_VALIDATION',
        'Skydropx could not create the shipment',
        { fields: {}, message: state.errorMessage },
        state.id,
        state.paymentStatus,
      );
    }
    return state.label;
  }

  /**
   * T6 — cancel the label (credits back to our Skydropx account). Money
   * moves: the purchase guard runs first, ZERO calls (token included) when
   * it refuses.
   */
  async cancel(request: CancelLabelRequest): Promise<CancelLabelResult> {
    this.assertPurchaseAllowed();
    const id = request.providerShipmentId ?? request.trackingNumber;
    if (!id) throw new ProviderCancelRefusedError('PROVIDER_REFUSED', null);
    let response: SkydropxResponse;
    try {
      response = await this.http.request(
        'POST',
        CANCELLATIONS(id),
        { reason: request.reason, shipment_id: id },
        undefined,
        ACTION_TIMEOUT_MS,
        [404, 422],
      );
    } catch (error) {
      throw actionFailure(error, 'Skydropx cancel');
    }
    return mapSkydropxCancel(response.status, response.body);
  }

  /**
   * T6 — schedule a pickup. Treated as money-moving: guard first. The
   * coverage (read) is checked before the paid call: a date / window it
   * does not offer is refused with the offered range and nothing is
   * scheduled.
   */
  async requestPickup(request: PickupLabelRequest): Promise<RequestedPickup> {
    this.assertPurchaseAllowed();
    const id = request.providerShipmentId;
    if (!id) {
      throw new ProviderPickupRefusedError('PICKUP_NOT_AVAILABLE', null);
    }
    let coverage: CoverageWindow[];
    try {
      const response = await this.http.request(
        'GET',
        `${PICKUP_COVERAGE_PATH}?${new URLSearchParams({ shipment_id: id }).toString()}`,
        undefined,
        undefined,
        ACTION_TIMEOUT_MS,
      );
      coverage = readSkydropxCoverage(response.body);
    } catch (error) {
      // Nothing was scheduled: a failed coverage read is always definite.
      const failure = actionFailure(error, 'Skydropx pickup coverage');
      throw failure instanceof ProviderActionRejectedError
        ? failure
        : new ProviderActionRejectedError(
            'PROVIDER_ERROR',
            'Skydropx pickup coverage failed',
            skydropxFailureReason(error),
          );
    }
    if (coverage.length === 0) {
      throw new ProviderPickupRefusedError('PICKUP_NOT_AVAILABLE', null);
    }
    const dates = coverage.map((c) => c.date).sort();
    const windows = [
      ...new Map(
        coverage.map((c) => [`${c.from}-${c.to}`, { from: c.from, to: c.to }]),
      ).values(),
    ];
    const rules = {
      earliestDate: dates[0],
      latestDate: dates[dates.length - 1],
      windows,
    };
    const from = request.windowFrom;
    const to = request.windowTo;
    const slot = coverage.find(
      (c) =>
        c.date === request.date &&
        (from === null || (from >= c.from && from < c.to)) &&
        (to === null || (to > c.from && to <= c.to)),
    );
    if (!slot) {
      throw new ProviderPickupRefusedError(
        'PICKUP_DATE_OUT_OF_RANGE',
        null,
        rules,
      );
    }
    const window = { from: from ?? slot.from, to: to ?? slot.to };
    let response: SkydropxResponse;
    try {
      response = await this.http.request(
        'POST',
        PICKUPS_PATH,
        {
          pickup: {
            reference_shipment_id: id,
            packages: request.packages,
            total_weight: String(
              Math.max(1, Math.ceil(request.totalWeightGrams)) / 1000,
            ),
            scheduled_from: `${request.date} ${window.from}:00`,
            scheduled_to: `${request.date} ${window.to}:00`,
          },
        },
        undefined,
        ACTION_TIMEOUT_MS,
        [400, 422],
      );
    } catch (error) {
      throw actionFailure(error, 'Skydropx pickup');
    }
    return mapSkydropxPickup(
      response.status,
      response.body,
      request.date,
      window,
    );
  }

  async findPurchase(lookup: ShipmentLookup): Promise<PurchaseLookupResult> {
    if (!lookup.providerShipmentId) return { kind: 'unknown' };
    const state = await this.readShipment(
      lookup.providerShipmentId,
      this.clock.now() + this.purchaseOptions.deadlineMs,
    ).catch(() => null);
    if (!state) return { kind: 'unknown' };
    switch (state.kind) {
      case 'ready':
        return state.label
          ? { kind: 'purchased', label: state.label }
          : { kind: 'unknown' };
      case 'failed':
        // FE — the payment state rides along (paid = refund pending).
        return state.errorMessage
          ? {
              kind: 'not_purchased',
              message: state.errorMessage,
              providerPaymentStatus: state.paymentStatus,
            }
          : {
              kind: 'not_purchased',
              providerPaymentStatus: state.paymentStatus,
            };
      case 'label_pending':
        return {
          kind: 'label_pending',
          providerShipmentId: state.id,
          workflowStatus: state.workflow,
        };
      default:
        return { kind: 'unknown' };
    }
  }

  async downloadLabel(
    lookup: ShipmentLookup,
    format: LabelFormat,
  ): Promise<Buffer> {
    if (format !== lookup.labelFormat) {
      throw new LabelFormatNotSupportedError([lookup.labelFormat]);
    }
    if (!lookup.providerShipmentId) {
      throw new ProviderDocumentNotAvailableError('No Skydropx shipment id');
    }
    const state = await this.readShipment(
      lookup.providerShipmentId,
      this.clock.now() + this.purchaseOptions.fileTimeoutMs,
    );
    if (!state?.labelUrl) {
      throw new ProviderDocumentNotAvailableError('Label not ready');
    }
    // K3 — plain GET, never the API token; D1 — untrusted URL.
    try {
      return await safeDownloadPdf(state.labelUrl, {
        allowedHosts:
          this.purchaseOptions.labelHosts ?? DEFAULT_SKYDROPX_LABEL_HOSTS,
        fetch: this.purchaseOptions.fetchFile,
        lookup: this.purchaseOptions.lookupHost,
        timeoutMs: this.purchaseOptions.fileTimeoutMs,
      });
    } catch (error) {
      if (
        error instanceof SafeDownloadError &&
        error.reason === 'HTTP_STATUS' &&
        error.status === 404
      ) {
        throw new ProviderDocumentNotAvailableError('Label file not found');
      }
      throw error;
    }
  }

  private async readShipment(
    id: string,
    deadlineAt: number,
  ): Promise<ShipmentState | null> {
    const remaining = Math.max(1, deadlineAt - this.clock.now());
    const response = await this.http.request(
      'GET',
      `${SHIPMENTS_PATH}/${encodeURIComponent(id)}`,
      undefined,
      undefined,
      remaining,
    );
    return readSkydropxShipment(response.body);
  }

  private failure(error: unknown): Error {
    if (error instanceof SkydropxError && error.status !== null) {
      const status = error.status;
      if (status === 401 || status === 403) {
        return new ProviderPurchaseRejectedError(
          'PROVIDER_AUTH_FAILED',
          'Skydropx refused the credentials',
        );
      }
      // T4 verify D4 — 408: the provider gave up mid-request; it may have
      // created the shipment, so it is uncertain, never a definite refusal.
      if (status >= 400 && status < 500 && status !== 408) {
        return new ProviderPurchaseRejectedError(
          'PROVIDER_ERROR',
          `Skydropx refused the shipment (${status})`,
        );
      }
    }
    // 408, 5xx, deadline, network, unreadable success: may have been bought.
    return new ProviderPurchaseUnknownError('Skydropx shipment call failed');
  }

  async quoteAll(
    request: ProviderQuoteRequest,
    signal: AbortSignal,
  ): Promise<ProviderRate[]> {
    // One recorder per quote: concurrent quotes never share the id.
    const recorder = new QuotationIdRecorder(this.http);
    const carrier = new SkydropxShippingCarrier(
      recorder,
      this.settings,
      this.clock,
    );
    const options = await carrier.quote(
      {
        tenantId: request.tenantId,
        origin: request.origin,
        destination: request.destination,
        parcel: request.parcel,
      },
      signal,
    );
    return options.flatMap((option) =>
      option.rateId
        ? [
            {
              carrier: option.carrier.startsWith(PREFIX)
                ? option.carrier.slice(PREFIX.length)
                : option.carrier,
              service: option.service,
              etaDays: option.etaDays,
              costCents: option.totalCents,
              insuranceCostCents: null,
              validUntil: option.validUntil,
              pickupAvailable: true,
              pickupRequiredAtPurchase: false,
              providerRef: {
                rateId: option.rateId,
                quotationId: recorder.quotationId,
              },
            },
          ]
        : [],
    );
  }
}
