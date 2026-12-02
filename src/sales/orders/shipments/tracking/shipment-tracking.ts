/**
 * pos-orders-shipping / T5 (S6; contract §4.4, §5.1) — the rules of tracking
 * ingestion. Pure: no clock, database or provider.
 *
 * Shipment status is MONOTONIC:
 *   - only a bought, non-terminal shipment moves (PURCHASED, PICKUP_REQUESTED,
 *     IN_TRANSIT, OUT_FOR_DELIVERY, EXCEPTION); PURCHASING, PURCHASE_UNKNOWN
 *     and FAILED keep their status (events are still stored);
 *   - T6: CANCEL_REQUESTED (cancel not confirmed by the provider) is polled
 *     too and moves ONLY to CANCELLED, when the provider reports it; any
 *     other movement leaves it for a person (a later cancel call reconciles);
 *   - DELIVERED / RETURNED / CANCELLED are terminal: nothing moves them back,
 *     and a terminal event always applies (even if reported late);
 *   - forward progress by rank (PURCHASED < PICKUP_REQUESTED < IN_TRANSIT <
 *     OUT_FOR_DELIVERY); an older forward event never lowers the status;
 *   - EXCEPTION applies only when it is the newest event known, and a NEWER
 *     forward event recovers from it (whatever its rank);
 *   - an unknown raw status (null) keeps the previous status.
 *
 * Sale mapping (§5.1): IN_TRANSIT / OUT_FOR_DELIVERY / EXCEPTION → SHIPPED,
 * DELIVERED → DELIVERED, RETURNED / CANCELLED → PENDING; earlier statuses
 * leave the sale as it is (PENDING since the charge).
 */
import { createHash } from 'node:crypto';
import type { TrackingStatus } from '../../../../shipping/pos-quotes/domain/tracking-status';
import type { ShipmentStatus } from '../shipment-view';

export const TRACKABLE_SHIPMENT_STATUSES: readonly ShipmentStatus[] = [
  'PURCHASED',
  'PICKUP_REQUESTED',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'EXCEPTION',
  // T6 — must match the partial index `shipments_tracking_due_idx`.
  'CANCEL_REQUESTED',
];

export const TERMINAL_SHIPMENT_STATUSES: readonly ShipmentStatus[] = [
  'DELIVERED',
  'RETURNED',
  'CANCELLED',
];

const RANK: Partial<Record<ShipmentStatus, number>> = {
  PURCHASED: 1,
  PICKUP_REQUESTED: 2,
  IN_TRANSIT: 3,
  OUT_FOR_DELIVERY: 4,
};

export function isTrackableShipment(shipment: {
  status: ShipmentStatus;
  trackingNumber: string | null;
}): boolean {
  return (
    shipment.trackingNumber !== null &&
    TRACKABLE_SHIPMENT_STATUSES.includes(shipment.status)
  );
}

export interface DedupeInput {
  /** Null when the provider gave no timestamp. */
  occurredAt: Date | null;
  rawStatus: string;
  description: string | null;
  location: string | null;
}

/**
 * Stable per-shipment key of a provider event: occurredAt + rawStatus +
 * description + location. Without a provider timestamp the time is left out,
 * so the same webhook delivered again (Skydropx retries) collapses.
 */
export function trackingDedupeHash(event: DedupeInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'provider-event:v1',
        event.occurredAt ? event.occurredAt.toISOString() : null,
        event.rawStatus,
        event.description,
        event.location,
      ]),
    )
    .digest('hex');
}

export interface PlannedEvent {
  status: TrackingStatus | null;
  occurredAt: Date;
}

/**
 * The shipment status after `events` (only the NEW ones), given the current
 * status and the newest provider event time already stored.
 */
export function planShipmentStatus(
  current: ShipmentStatus,
  lastKnownAt: Date | null,
  events: readonly PlannedEvent[],
): ShipmentStatus {
  if (!TRACKABLE_SHIPMENT_STATUSES.includes(current)) return current;
  if (current === 'CANCEL_REQUESTED') {
    return events.some((event) => event.status === 'CANCELLED')
      ? 'CANCELLED'
      : current;
  }
  let status: ShipmentStatus = current;
  let newest = lastKnownAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const ordered = [...events].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );
  for (const event of ordered) {
    const time = event.occurredAt.getTime();
    const isNewest = time >= newest;
    newest = Math.max(newest, time);
    const next = event.status;
    if (next === null) continue;
    if (TERMINAL_SHIPMENT_STATUSES.includes(status)) break;
    if (TERMINAL_SHIPMENT_STATUSES.includes(next)) {
      status = next;
      continue;
    }
    if (next === 'EXCEPTION') {
      if (isNewest) status = 'EXCEPTION';
      continue;
    }
    if (status === 'EXCEPTION') {
      if (isNewest) status = next;
      continue;
    }
    if ((RANK[next] ?? 0) > (RANK[status] ?? 0)) status = next;
  }
  return status;
}

export type SaleDeliveryTarget = 'SHIPPED' | 'DELIVERED' | 'PENDING';

export function saleDeliveryFor(
  status: ShipmentStatus,
): SaleDeliveryTarget | null {
  switch (status) {
    case 'IN_TRANSIT':
    case 'OUT_FOR_DELIVERY':
    case 'EXCEPTION':
      return 'SHIPPED';
    case 'DELIVERED':
      return 'DELIVERED';
    case 'RETURNED':
    case 'CANCELLED':
      return 'PENDING';
    default:
      return null;
  }
}
