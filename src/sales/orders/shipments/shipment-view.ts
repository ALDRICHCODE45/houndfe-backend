/**
 * pos-orders-shipping / T4 (S5; contract §4.4, §10.3, §10.4) — the shipment
 * response, the list-row summary, the `shipmentStatus` list filter mapping
 * and the reconcile eligibility. Pure: no clock, database or provider.
 *
 * - `labelAvailable` = a private stored copy exists (a failed label download
 *   after the purchase leaves it false; `GET /shipments/:id/label` retries).
 * - `labelUrl` / `insurancePolicyUrl` are backend-relative and need the JWT
 *   (files are streamed, as receipts).
 * - Events come newest first; callers cap them (50 in embeds, all in
 *   `GET /shipments/:id`).
 * - T6 (§10.6) — `pickup.rules`: the selected option's pickup rules
 *   recomputed from the label date by `pickupRulesView`, the same function
 *   `POST /shipments/:id/pickup` validates against. The clock comes from the
 *   caller (`ShipmentPickupContext.now`).
 */
import type {
  ShipmentEventSource,
  ShipmentRefundStatus,
  ShipmentStatus,
  ShippingProviderCode,
} from '@prisma/client';
import type { PickupInfo } from '../../../shipping/pos-quotes/domain/pos-quote';
import { pickupRulesView, type PickupOption } from './shipment-pickup-rules';

export type { ShipmentStatus };

/** T6 (§10.6) — what `pickup.rules` needs besides the shipment. */
export interface ShipmentPickupContext {
  /** The order's selected option when it is the bought service. */
  option: PickupOption | null;
  now: Date;
}

/** Statuses after which a label exists and can be (re)printed. */
export const LABEL_STATUSES: ReadonlySet<ShipmentStatus> = new Set([
  'PURCHASED',
  'PICKUP_REQUESTED',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'EXCEPTION',
  'RETURNED',
]);

/** Not active: the sale may buy again (partial unique index of T4). */
export const INACTIVE_SHIPMENT_STATUSES: readonly ShipmentStatus[] = [
  'CANCELLED',
  'FAILED',
];

/**
 * A PURCHASING row older than this belongs to a request that died between
 * committing the row and recording the outcome: it is treated as
 * PURCHASE_UNKNOWN by reconcile (never retried automatically).
 */
export const PURCHASING_LEASE_MS = 10 * 60 * 1000;

/** Events embedded in sale reads and `GET /sales/:id/shipments`. */
export const EMBEDDED_EVENTS_CAP = 50;

export function isActiveShipmentStatus(status: ShipmentStatus): boolean {
  return !INACTIVE_SHIPMENT_STATUSES.includes(status);
}

export function isReconcilable(
  shipment: { status: ShipmentStatus; createdAt: Date },
  now: Date,
): boolean {
  if (shipment.status === 'PURCHASE_UNKNOWN') return true;
  return (
    shipment.status === 'PURCHASING' &&
    now.getTime() - shipment.createdAt.getTime() >= PURCHASING_LEASE_MS
  );
}

/** §10.3 `shipmentStatus` values other than NONE / CANCELLED. */
export const SHIPMENT_STATUS_FILTER: Readonly<
  Record<
    'PURCHASING' | 'PURCHASE_UNKNOWN' | 'ACTIVE' | 'DELIVERED',
    ShipmentStatus[]
  >
> = {
  PURCHASING: ['PURCHASING'],
  PURCHASE_UNKNOWN: ['PURCHASE_UNKNOWN'],
  ACTIVE: [
    'PURCHASED',
    'PICKUP_REQUESTED',
    'IN_TRANSIT',
    'OUT_FOR_DELIVERY',
    'EXCEPTION',
    'RETURNED',
    'CANCEL_REQUESTED',
  ],
  DELIVERED: ['DELIVERED'],
};

export interface ShipmentRecord {
  id: string;
  saleId: string;
  provider: ShippingProviderCode;
  providerShipmentId: string | null;
  carrier: string;
  service: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  status: ShipmentStatus;
  quotedCostCents: number;
  costCents: number | null;
  insuranceCostCents: number | null;
  declaredValueCents: number | null;
  policyNumber: string | null;
  labelFormat: string;
  labelStorageKey: string | null;
  policyStorageKey: string | null;
  insurance: unknown;
  pickupStatus: string | null;
  pickupDate: Date | null;
  /** T6 — optional so earlier fixtures / selects stay valid. */
  pickupRef?: string | null;
  pickupWindowFrom?: string | null;
  pickupWindowTo?: string | null;
  refundStatus: ShipmentRefundStatus;
  refundedCents: number | null;
  failureCode: string | null;
  failureMessage: string | null;
  purchasedAt: Date | null;
  reconcileResolution: string | null;
  reconcileReason: string | null;
  reconciledByUserId: string | null;
  reconciledAt: Date | null;
  /** T6 (§4.5) — cancel audit; optional like the pickup fields. */
  cancelReason?: string | null;
  cancelledByUserId?: string | null;
  cancelFromStatus?: ShipmentStatus | null;
  cancelRequestedAt?: Date | null;
  cancelledAt?: Date | null;
  /** T6 (FE) — last provider tracking pull (poll or refresh). */
  lastTrackedAt?: Date | null;
  /**
   * The rate reference stored at purchase (JSON); EP audit: also
   * `refundDaysRemaining` once a cancel answered it. Optional for fixtures.
   */
  providerRef?: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface ShipmentEventRecord {
  status: string;
  description: string | null;
  location: string | null;
  occurredAt: Date;
  source: ShipmentEventSource;
}

export interface ShipmentLastEventView {
  status: string;
  description: string | null;
  occurredAt: string;
}

export interface ShipmentView {
  id: string;
  saleId: string;
  provider: ShippingProviderCode;
  carrier: string;
  service: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  status: ShipmentStatus;
  labelFormat: string;
  labelAvailable: boolean;
  quotedCostCents: number;
  costCents: number | null;
  insurance: {
    declaredValueCents: number;
    costCents: number | null;
    policyNumber: string | null;
    policyAvailable: boolean;
  } | null;
  /**
   * Null when no pickup was asked and the option's pickup rules are unknown.
   * `status` is null while none was asked (only `rules` known).
   */
  pickup: {
    status: string | null;
    date: string | null;
    /** T6 — HH:MM (Mexico City) asked / confirmed; null when unknown. */
    windowFrom: string | null;
    windowTo: string | null;
    /** T6 — provider folio / request number. */
    ref: string | null;
    /**
     * T6 (§10.6) — the option's rules recomputed from the label date; null
     * when the option has no pickup info.
     */
    rules: PickupInfo | null;
  } | null;
  refund: {
    status: ShipmentRefundStatus;
    refundedCents: number | null;
    /**
     * EP audit — days until a PENDING refund reaches the provider balance:
     * the provider's answer at cancel time minus the whole days since
     * `cancelledAt` (never below 0); null when unknown or not pending.
     */
    daysRemaining: number | null;
  } | null;
  /** T6 (§4.5) — set once a cancel was requested. */
  cancellation: {
    reason: string | null;
    userId: string | null;
    requestedAt: string | null;
    cancelledAt: string | null;
  } | null;
  /**
   * On FAILED. `providerPaymentStatus` (FE, 2026-12-02; key always present):
   * `paid` = the provider charged and has not refunded yet (Skydropx async
   * failure; POS «Reembolso pendiente en {proveedor}», re-checked until
   * refunded); `refunded` = the charge went back; null = nothing charged
   * (synchronous rejection) or unknown (manual reconcile, other values).
   */
  failure: {
    code: string;
    message: string | null;
    providerPaymentStatus: 'paid' | 'refunded' | null;
  } | null;
  /**
   * S5 async labels (Log L45) — why an uncertain purchase is still open:
   * `LABEL_PENDING` = the provider confirmed the purchase (charged) and is
   * still generating the label (show «Generando guía en Skydropx», resolved
   * automatically); null otherwise (`PURCHASE_UNKNOWN` without it = truly
   * uncertain, «Resultado incierto»).
   */
  pendingReason: 'LABEL_PENDING' | null;
  reconciliation: {
    resolution: string;
    reason: string | null;
    userId: string | null;
    at: string | null;
  } | null;
  lastEvent: ShipmentLastEventView | null;
  labelUrl: string | null;
  insurancePolicyUrl: string | null;
  events: Array<{
    status: string;
    description: string | null;
    location: string | null;
    occurredAt: string;
    source: ShipmentEventSource;
  }>;
  purchasedAt: string | null;
  /**
   * T6 (FE) — the last time the provider was asked (poll or refresh), even
   * when it returned no new event; null before the first pull.
   */
  lastTrackedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ShipmentSummaryView {
  id: string;
  status: ShipmentStatus;
  provider: ShippingProviderCode;
  carrier: string;
  trackingNumber: string | null;
  lastEvent: ShipmentLastEventView | null;
  /** T6 (FE) — as `ShipmentView.lastTrackedAt`. */
  lastTrackedAt: string | null;
}

const iso = (date: Date | null): string | null =>
  date ? date.toISOString() : null;

function lastEventView(
  event: ShipmentEventRecord | null | undefined,
): ShipmentLastEventView | null {
  return event
    ? {
        status: event.status,
        description: event.description,
        occurredAt: event.occurredAt.toISOString(),
      }
    : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** EP audit item 7 — see `ShipmentView.refund.daysRemaining`. */
function refundDaysRemaining(
  record: ShipmentRecord,
  now: Date | undefined,
): number | null {
  if (record.refundStatus !== 'PENDING') return null;
  const ref = record.providerRef;
  const reported =
    typeof ref === 'object' && ref !== null && !Array.isArray(ref)
      ? (ref as Record<string, unknown>).refundDaysRemaining
      : undefined;
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return null;
  const since = record.cancelledAt ?? null;
  if (!now || !since) return Math.max(0, reported);
  const elapsed = Math.floor((now.getTime() - since.getTime()) / DAY_MS);
  return Math.max(0, reported - Math.max(0, elapsed));
}

/**
 * FE — `ShipmentView.failure.providerPaymentStatus` from the stored
 * `providerRef.providerPaymentStatus` (only `paid` / `refunded` survive).
 */
export function shipmentProviderPaymentStatus(
  record: Pick<ShipmentRecord, 'providerRef'>,
): 'paid' | 'refunded' | null {
  const ref = record.providerRef;
  const value =
    typeof ref === 'object' && ref !== null && !Array.isArray(ref)
      ? (ref as Record<string, unknown>).providerPaymentStatus
      : null;
  return value === 'paid' || value === 'refunded' ? value : null;
}

/** S5 (L45) — `ShipmentView.pendingReason`. */
export function shipmentPendingReason(
  record: Pick<ShipmentRecord, 'status' | 'providerRef'>,
): 'LABEL_PENDING' | null {
  if (record.status !== 'PURCHASE_UNKNOWN' && record.status !== 'PURCHASING') {
    return null;
  }
  const ref = record.providerRef;
  return typeof ref === 'object' &&
    ref !== null &&
    !Array.isArray(ref) &&
    (ref as Record<string, unknown>).labelPending === true
    ? 'LABEL_PENDING'
    : null;
}

/** `events` newest first. */
export function toShipmentView(
  record: ShipmentRecord,
  events: readonly ShipmentEventRecord[],
  pickupContext?: ShipmentPickupContext,
): ShipmentView {
  const hasLabel = LABEL_STATUSES.has(record.status);
  const rules = pickupContext
    ? pickupRulesView(record, pickupContext.option, pickupContext.now)
    : null;
  const insured =
    record.declaredValueCents !== null && record.insurance !== null;
  return {
    id: record.id,
    saleId: record.saleId,
    provider: record.provider,
    carrier: record.carrier,
    service: record.service,
    trackingNumber: record.trackingNumber,
    trackingUrl: record.trackingUrl,
    status: record.status,
    labelFormat: record.labelFormat,
    labelAvailable: record.labelStorageKey !== null,
    quotedCostCents: record.quotedCostCents,
    costCents: record.costCents,
    insurance: insured
      ? {
          declaredValueCents: record.declaredValueCents!,
          costCents: record.insuranceCostCents,
          policyNumber: record.policyNumber,
          policyAvailable: record.policyStorageKey !== null,
        }
      : null,
    pickup:
      record.pickupStatus || rules
        ? {
            status: record.pickupStatus ?? null,
            date: record.pickupDate
              ? record.pickupDate.toISOString().slice(0, 10)
              : null,
            windowFrom: record.pickupWindowFrom ?? null,
            windowTo: record.pickupWindowTo ?? null,
            ref: record.pickupRef ?? null,
            rules,
          }
        : null,
    refund:
      record.refundStatus === 'NONE'
        ? null
        : {
            status: record.refundStatus,
            refundedCents: record.refundedCents,
            daysRemaining: refundDaysRemaining(record, pickupContext?.now),
          },
    cancellation: record.cancelRequestedAt
      ? {
          reason: record.cancelReason ?? null,
          userId: record.cancelledByUserId ?? null,
          requestedAt: iso(record.cancelRequestedAt),
          cancelledAt: iso(record.cancelledAt ?? null),
        }
      : null,
    failure: record.failureCode
      ? {
          code: record.failureCode,
          message: record.failureMessage,
          providerPaymentStatus: shipmentProviderPaymentStatus(record),
        }
      : null,
    pendingReason: shipmentPendingReason(record),
    reconciliation: record.reconcileResolution
      ? {
          resolution: record.reconcileResolution,
          reason: record.reconcileReason,
          userId: record.reconciledByUserId,
          at: iso(record.reconciledAt),
        }
      : null,
    lastEvent: lastEventView(events[0]),
    labelUrl: hasLabel ? `/shipments/${record.id}/label` : null,
    insurancePolicyUrl:
      hasLabel && record.policyNumber
        ? `/shipments/${record.id}/insurance-policy`
        : null,
    events: events.map((event) => ({
      status: event.status,
      description: event.description,
      location: event.location,
      occurredAt: event.occurredAt.toISOString(),
      source: event.source,
    })),
    purchasedAt: iso(record.purchasedAt),
    lastTrackedAt: iso(record.lastTrackedAt ?? null),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export function toShipmentSummary(
  record: Pick<
    ShipmentRecord,
    | 'id'
    | 'status'
    | 'provider'
    | 'carrier'
    | 'trackingNumber'
    | 'lastTrackedAt'
  >,
  lastEvent: ShipmentEventRecord | null | undefined,
): ShipmentSummaryView {
  return {
    id: record.id,
    status: record.status,
    provider: record.provider,
    carrier: record.carrier,
    trackingNumber: record.trackingNumber,
    lastEvent: lastEventView(lastEvent),
    lastTrackedAt: iso(record.lastTrackedAt ?? null),
  };
}
