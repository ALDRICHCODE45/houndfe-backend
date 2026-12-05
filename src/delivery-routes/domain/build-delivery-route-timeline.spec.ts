/**
 * DOMAIN UNIT SPEC: buildDeliveryRouteTimeline — delivery-routes / WU3 (3.14).
 *
 * Pure-function coverage mirroring the WU2 entity spec style:
 *   - ROUTE_CREATED is always emitted at createdAt with actor=null.
 *   - ROUTE_STARTED is emitted at startedAt.
 *   - ENVIOS-06 — an event's actor is the user who performed it when that is
 *     persisted, otherwise null; it is NEVER inferred from the assigned
 *     driver (a manager starting the route was shown as the driver).
 *   - D25 — a SKIPPED stop emits STOP_SKIPPED with its reason.
 *   - STOP_CHECKED_IN is emitted per stop with non-null checkedInAt.
 *   - ROUTE_COMPLETED / ROUTE_CANCELLED are emitted mutually exclusive.
 *   - Final sort is ascending by `at`.
 *
 * Spec: design.md §7.3 + spec scenario *DeliveryRoute Timeline Mirrors
 * buildSaleTimeline*.
 */
import { buildDeliveryRouteTimeline } from './build-delivery-route-timeline';
import type { DeliveryRouteTimelineEventDto } from '../dto/delivery-route-response.dto';

describe('buildDeliveryRouteTimeline (delivery-routes / WU3)', () => {
  it('Given a freshly created DRAFT route (no stops), when the timeline is built, then it contains ONLY ROUTE_CREATED at createdAt with actor=null', () => {
    const createdAt = new Date('2026-08-01T10:00:00.000Z');
    const events = buildDeliveryRouteTimeline({
      createdAt,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      stops: [],
    });
    expect(events).toEqual([
      {
        type: 'ROUTE_CREATED',
        at: createdAt.toISOString(),
        actor: null,
      },
    ]);
  });

  it('Given a started route with no stop check-ins, when the timeline is built, then it contains ROUTE_CREATED + ROUTE_STARTED with actor=null (not the assigned driver — ENVIOS-06)', () => {
    const createdAt = new Date('2026-08-01T10:00:00.000Z');
    const startedAt = new Date('2026-08-01T11:00:00.000Z');
    const events = buildDeliveryRouteTimeline({
      createdAt,
      startedAt,
      completedAt: null,
      cancelledAt: null,
      stops: [],
    });
    expect(events.map((e) => e.type)).toEqual([
      'ROUTE_CREATED',
      'ROUTE_STARTED',
    ]);
    expect(events[1]).toMatchObject({ actor: null });
    expect(events[1].at).toBe(startedAt.toISOString());
  });

  it('Given a started route with two checked-in stops, when the timeline is built, then it contains ROUTE_CREATED + ROUTE_STARTED + 2× STOP_CHECKED_IN', () => {
    const createdAt = new Date('2026-08-01T10:00:00.000Z');
    const startedAt = new Date('2026-08-01T11:00:00.000Z');
    const checkedInA = new Date('2026-08-01T11:30:00.000Z');
    const checkedInB = new Date('2026-08-01T12:30:00.000Z');
    const events = buildDeliveryRouteTimeline({
      createdAt,
      startedAt,
      completedAt: null,
      cancelledAt: null,
      stops: [
        { id: 'stop-a', sortOrder: 0, checkedInAt: checkedInA },
        { id: 'stop-b', sortOrder: 1, checkedInAt: null },
        { id: 'stop-c', sortOrder: 2, checkedInAt: checkedInB },
      ],
    });
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'ROUTE_CREATED',
      'ROUTE_STARTED',
      'STOP_CHECKED_IN',
      'STOP_CHECKED_IN',
    ]);
    // PENDING stop (stop-b) is skipped — no STOP_CHECKED_IN event.
    const stopCheckIns = events.filter(
      (
        e,
      ): e is Extract<
        DeliveryRouteTimelineEventDto,
        { type: 'STOP_CHECKED_IN' }
      > => e.type === 'STOP_CHECKED_IN',
    );
    expect(stopCheckIns.map((e) => e.stopId)).toEqual(['stop-a', 'stop-c']);
    expect(stopCheckIns[0].sortOrder).toBe(0);
    expect(stopCheckIns[1].sortOrder).toBe(2);
  });

  it('Given a COMPLETED route, when the timeline is built, then it ends with ROUTE_COMPLETED with actor=null (not the assigned driver — ENVIOS-06)', () => {
    const createdAt = new Date('2026-08-01T10:00:00.000Z');
    const startedAt = new Date('2026-08-01T11:00:00.000Z');
    const completedAt = new Date('2026-08-01T12:00:00.000Z');
    const events = buildDeliveryRouteTimeline({
      createdAt,
      startedAt,
      completedAt,
      cancelledAt: null,
      stops: [{ id: 'stop-a', sortOrder: 0, checkedInAt: completedAt }],
    });
    expect(events[events.length - 1].type).toBe('ROUTE_COMPLETED');
    expect(events[events.length - 1]).toMatchObject({ actor: null });
    expect(
      events.find((event) => event.type === 'STOP_CHECKED_IN'),
    ).toMatchObject({ actor: null });
  });

  it('Given a CANCELLED route, when the timeline is built, then the timeline ends with ROUTE_CANCELLED and contains NO ROUTE_COMPLETED', () => {
    const createdAt = new Date('2026-08-01T10:00:00.000Z');
    const cancelledAt = new Date('2026-08-01T11:30:00.000Z');
    const events = buildDeliveryRouteTimeline({
      createdAt,
      startedAt: null,
      completedAt: null,
      cancelledAt,
      stops: [],
    });
    const types = events.map((e) => e.type);
    expect(types[types.length - 1]).toBe('ROUTE_CANCELLED');
    expect(types).not.toContain('ROUTE_COMPLETED');
  });

  it('Given a SKIPPED stop, when the timeline is built, then STOP_SKIPPED carries the stop, its reason and when it was resolved (D25)', () => {
    const createdAt = new Date('2026-08-01T10:00:00.000Z');
    const startedAt = new Date('2026-08-01T11:00:00.000Z');
    const skippedAt = new Date('2026-08-01T11:45:00.000Z');
    const events = buildDeliveryRouteTimeline({
      createdAt,
      startedAt,
      completedAt: null,
      cancelledAt: null,
      stops: [
        {
          id: 'stop-a',
          sortOrder: 0,
          status: 'SKIPPED',
          checkedInAt: null,
          completedAt: skippedAt,
          skippedReason: 'Cliente ausente',
        },
      ],
    });
    expect(events.map((e) => e.type)).toEqual([
      'ROUTE_CREATED',
      'ROUTE_STARTED',
      'STOP_SKIPPED',
    ]);
    expect(events[2]).toEqual({
      type: 'STOP_SKIPPED',
      at: skippedAt.toISOString(),
      stopId: 'stop-a',
      sortOrder: 0,
      reason: 'Cliente ausente',
      actor: null,
    });
  });

  it('Given events with mixed `at` timestamps, when the timeline is built, then the result is sorted ascending by `at`', () => {
    const createdAt = new Date('2026-08-01T10:00:00.000Z');
    const startedAt = new Date('2026-08-01T09:00:00.000Z'); // intentionally before createdAt for the sort test
    const events = buildDeliveryRouteTimeline({
      createdAt,
      startedAt,
      completedAt: null,
      cancelledAt: null,
      stops: [],
    });
    const ats = events.map((e) => e.at);
    expect(ats).toEqual([...ats].sort());
  });
  it('Given persisted actors (ENVIOS-06), when the timeline is built, then each event carries the user who performed it and a skip is dated by skippedAt', () => {
    const t0 = new Date('2026-12-05T10:00:00.000Z');
    const t1 = new Date('2026-12-05T11:00:00.000Z');
    const t2 = new Date('2026-12-05T12:00:00.000Z');
    const t3 = new Date('2026-12-05T13:00:00.000Z');
    const manager = { id: 'mgr-1', name: 'Gerente' };
    const driver = { id: 'drv-1', name: 'Chofer' };
    const events = buildDeliveryRouteTimeline({
      createdAt: t0,
      startedAt: t1,
      completedAt: t3,
      cancelledAt: null,
      actors: {
        createdBy: manager,
        startedBy: manager,
        completedBy: driver,
        cancelledBy: null,
      },
      stops: [
        {
          id: 'stop-a',
          sortOrder: 0,
          status: 'COMPLETED',
          checkedInAt: t2,
          completedAt: t2,
          checkedInBy: manager,
        },
        {
          id: 'stop-b',
          sortOrder: 1,
          status: 'SKIPPED',
          checkedInAt: null,
          completedAt: t2,
          skippedAt: t3,
          skippedReason: 'Cliente ausente',
          skippedBy: driver,
        },
      ],
    });
    expect(events.map((e) => [e.type, e.actor?.id ?? null, e.at])).toEqual([
      ['ROUTE_CREATED', 'mgr-1', t0.toISOString()],
      ['ROUTE_STARTED', 'mgr-1', t1.toISOString()],
      ['STOP_CHECKED_IN', 'mgr-1', t2.toISOString()],
      ['STOP_SKIPPED', 'drv-1', t3.toISOString()],
      ['ROUTE_COMPLETED', 'drv-1', t3.toISOString()],
    ]);
  });
});
