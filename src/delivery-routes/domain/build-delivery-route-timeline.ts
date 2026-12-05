/**
 * Timeline builder — delivery-routes / WU3 (design §7.3).
 *
 * Pure function that assembles the `timeline: DeliveryRouteTimelineEventDto[]`
 * array returned by `GET /delivery-routes/:id`. Mirrors the
 * `buildSaleTimeline` style (`src/sales/domain/build-sale-timeline.ts`):
 * no I/O, no Prisma, no NestJS. The service layer hands in the
 * already-projected read model + driver identity and gets back a
 * deterministically-sorted array of timeline events.
 *
 * **Event ordering.** All events are sorted by `at` ascending so the
 * caller does not need to rely on the projection order. The function
 * emits the canonical events (created / started / stopCompleted /
 * cancelled / completed) in the order the aggregate lifecycle dictates;
 * the final sort step normalizes ordering for cross-event types (e.g.
 * a stop check-in after the route completes is not possible, but the
 * sort would handle the edge case correctly).
 *
 * **Actor attribution (ENVIOS-06, audit 2026-12-05).** An event's actor is
 * the user who PERFORMED it, and only when that user is persisted
 * (`DeliveryRoute.createdByUserId / startedByUserId / completedByUserId /
 * cancelledByUserId`, `DeliveryRouteStop.checkedInByUserId /
 * skippedByUserId`, migration 20261213000000). History written before those
 * columns existed (or whose user was deleted) stays `actor: null`. The
 * previous default — attributing every event to the route's assigned
 * driver — was wrong whenever a manager started/cancelled the route or
 * checked a stop in, and is intentionally gone.
 *
 * **Skipped stops (D25).** A SKIPPED stop emits `STOP_SKIPPED` with its
 * reason at `skippedAt`, falling back to `completedAt` (the resolution
 * instant older rows carry).
 *
 * Spec: design.md §7.3 + spec scenario *DeliveryRoute Timeline
 * Mirrors buildSaleTimeline*.
 */
import type { DeliveryRouteTimelineEventDto } from '../dto/delivery-route-response.dto';

type TimelineActor = { id: string; name: string } | null;

export interface BuildDeliveryRouteTimelineInput {
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  /** ENVIOS-06 — persisted per-action actors; omitted ⇒ null. */
  actors?: {
    createdBy?: TimelineActor;
    startedBy?: TimelineActor;
    completedBy?: TimelineActor;
    cancelledBy?: TimelineActor;
  };
  stops: ReadonlyArray<{
    id: string;
    sortOrder: number;
    status?: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'SKIPPED';
    checkedInAt: Date | null;
    completedAt?: Date | null;
    skippedReason?: string | null;
    /** ENVIOS-06 — skip instant; older rows only have `completedAt`. */
    skippedAt?: Date | null;
    checkedInBy?: TimelineActor;
    skippedBy?: TimelineActor;
  }>;
}

export function buildDeliveryRouteTimeline(
  input: BuildDeliveryRouteTimelineInput,
): DeliveryRouteTimelineEventDto[] {
  const actors = input.actors ?? {};
  const events: DeliveryRouteTimelineEventDto[] = [];

  events.push({
    type: 'ROUTE_CREATED',
    at: input.createdAt.toISOString(),
    actor: actors.createdBy ?? null,
  });

  if (input.startedAt) {
    events.push({
      type: 'ROUTE_STARTED',
      at: input.startedAt.toISOString(),
      actor: actors.startedBy ?? null,
    });
  }

  for (const stop of input.stops) {
    if (stop.status === 'SKIPPED') {
      const at = stop.skippedAt ?? stop.completedAt ?? null;
      if (!at) continue;
      events.push({
        type: 'STOP_SKIPPED',
        at: at.toISOString(),
        stopId: stop.id,
        sortOrder: stop.sortOrder,
        reason: stop.skippedReason ?? null,
        actor: stop.skippedBy ?? null,
      });
      continue;
    }
    if (!stop.checkedInAt) continue;
    events.push({
      type: 'STOP_CHECKED_IN',
      at: stop.checkedInAt.toISOString(),
      stopId: stop.id,
      sortOrder: stop.sortOrder,
      actor: stop.checkedInBy ?? null,
    });
  }

  // ROUTE_COMPLETED / ROUTE_CANCELLED are mutually exclusive (aggregate).
  if (input.completedAt) {
    events.push({
      type: 'ROUTE_COMPLETED',
      at: input.completedAt.toISOString(),
      actor: actors.completedBy ?? null,
    });
  }
  if (input.cancelledAt) {
    events.push({
      type: 'ROUTE_CANCELLED',
      at: input.cancelledAt.toISOString(),
      actor: actors.cancelledBy ?? null,
    });
  }

  // ISO-8601 strings sort lexicographically.
  events.sort((a, b) => a.at.localeCompare(b.at));
  return events;
}
