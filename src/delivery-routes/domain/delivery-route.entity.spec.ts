/**
 * DOMAIN UNIT SPEC: DeliveryRoute aggregate — delivery-routes / WU2.
 *
 * Covers the lifecycle contract (tasks.md 3.11):
 *   - `create` validation: empty saleIds → 422, ineligible sale → 422
 *   - `start` DRAFT→ACTIVE: stamps startedAt, arms ADR-7 activeRouteId
 *   - `cancel` DRAFT|ACTIVE→CANCELLED; COMPLETED is terminal → 422
 *   - `checkInStop`: stop→COMPLETED, auto-complete on last stop, idempotent
 *     replay on an already-COMPLETED stop, unknown stop → 422
 *   - DRAFT-only `reorderStops` / `assignDriver`; delete precondition via
 *     `canDelete()` (DRAFT + zero stops only)
 *
 * Pure domain — no NestJS, no Prisma. The `checkSaleEligibility` probe is
 * mocked at the port boundary.
 */
import {
  DeliveryRoute,
  type SaleEligibilitySnapshot,
} from './delivery-route.entity';
import type { DeliveryRouteStopProps } from './delivery-route-stop.entity';
import {
  DeliveryRouteInvalidTransitionError,
  DeliveryRouteSaleNotEligibleError,
} from './delivery-route.errors';

const TENANT_ID = 'tenant-1';
const DRIVER_USER_ID = 'driver-1';
const NOW = new Date('2026-08-01T12:00:00.000Z');

/** Default eligible snapshot for a sale id. */
const eligible = (): SaleEligibilitySnapshot => ({
  deliveryStatus: 'PENDING',
  hasShippingAddress: true,
});

/** Build a `checkSaleEligibility` probe from a snapshot map. */
const makeProbe = (
  snapshots: Record<string, SaleEligibilitySnapshot | null>,
): jest.Mock => jest.fn((saleId: string) => snapshots[saleId] ?? null);

/** Probe that answers `eligible()` for every listed sale id. */
const probeForAll = (saleIds: string[]): jest.Mock =>
  makeProbe(Object.fromEntries(saleIds.map((saleId) => [saleId, eligible()])));

const createRoute = async (
  saleIds: string[],
  options: { probe?: jest.Mock; driverUserId?: string } = {},
): Promise<DeliveryRoute> =>
  DeliveryRoute.create({
    tenantId: TENANT_ID,
    driverUserId: options.driverUserId ?? DRIVER_USER_ID,
    saleIds,
    checkSaleEligibility: options.probe ?? probeForAll(saleIds),
    now: NOW,
  });

const makeStopProps = (
  index: number,
  overrides: Partial<DeliveryRouteStopProps> = {},
): DeliveryRouteStopProps => ({
  id: `stop-${index}`,
  tenantId: TENANT_ID,
  routeId: 'route-1',
  saleId: `sale-${index}`,
  sortOrder: index,
  status: 'PENDING',
  checkedInAt: null,
  completedAt: null,
  skippedReason: null,
  activeRouteId: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const routeFromPersistence = (
  overrides: {
    status?: 'DRAFT' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
    stops?: DeliveryRouteStopProps[];
  } = {},
): DeliveryRoute =>
  DeliveryRoute.fromPersistence({
    id: 'route-1',
    tenantId: TENANT_ID,
    driverUserId: DRIVER_USER_ID,
    status: overrides.status ?? 'DRAFT',
    startedAt: overrides.status === 'ACTIVE' ? NOW : null,
    completedAt: overrides.status === 'COMPLETED' ? NOW : null,
    cancelledAt: overrides.status === 'CANCELLED' ? NOW : null,
    notes: null,
    createdAt: NOW,
    updatedAt: NOW,
    stops: overrides.stops ?? [makeStopProps(0), makeStopProps(1)],
  });

describe('DeliveryRoute (delivery-routes / WU2)', () => {
  describe('create — input validation', () => {
    it('Given an empty saleIds payload, when the route is created, then it throws DeliveryRouteInvalidTransitionError (EMPTY_SALE_IDS)', async () => {
      await expect(createRoute([])).rejects.toMatchObject({
        code: 'DELIVERY_ROUTE_INVALID_TRANSITION',
        details: { reason: 'EMPTY_SALE_IDS' },
      });
    });

    it('Given a sale whose deliveryStatus is not PENDING/SHIPPED, when the route is created, then it throws DeliveryRouteSaleNotEligibleError (INELIGIBLE_SALE)', async () => {
      const probe = makeProbe({
        'sale-1': { deliveryStatus: 'DELIVERED', hasShippingAddress: true },
      });
      await expect(createRoute(['sale-1'], { probe })).rejects.toMatchObject({
        code: 'DELIVERY_ROUTE_STOP_SALE_NOT_ELIGIBLE',
        details: {
          reason: 'INELIGIBLE_SALE',
          saleId: 'sale-1',
          deliveryStatus: 'DELIVERED',
        },
      });
    });

    it('Given a PENDING sale without a shipping snapshot, when the route is created, then it throws DeliveryRouteSaleNotEligibleError (INELIGIBLE_SALE)', async () => {
      const probe = makeProbe({
        'sale-1': { deliveryStatus: 'PENDING', hasShippingAddress: false },
      });
      await expect(createRoute(['sale-1'], { probe })).rejects.toMatchObject({
        code: 'DELIVERY_ROUTE_STOP_SALE_NOT_ELIGIBLE',
        details: {
          reason: 'INELIGIBLE_SALE',
          saleId: 'sale-1',
          hasShippingAddress: false,
        },
      });
    });

    it('Given a sale id the tenant does not own (probe resolves null), when the route is created, then it throws DeliveryRouteSaleNotEligibleError', async () => {
      const probe = makeProbe({});
      await expect(
        createRoute(['sale-missing'], { probe }),
      ).rejects.toBeInstanceOf(DeliveryRouteSaleNotEligibleError);
    });

    it('Given eligible saleIds, when the route is created, then it is a DRAFT route with ordered PENDING stops whose sale reservations are armed at assignment time (S2)', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      expect(route.status).toBe('DRAFT');
      expect(route.startedAt).toBeNull();
      expect(route.stops.map((s) => s.saleId)).toEqual(['sale-1', 'sale-2']);
      expect(route.stops.map((s) => s.sortOrder)).toEqual([0, 1]);
      expect(route.stops.every((s) => s.status === 'PENDING')).toBe(true);
      // S2 — the reservation marker is armed from DRAFT assignment, not only
      // when the route starts, so a second route cannot claim the sale.
      expect(route.stops.every((s) => s.activeRouteId === route.id)).toBe(true);
      expect(route.stops.every((s) => s.routeId === route.id)).toBe(true);
    });
  });

  // ── pos-orders-shipping T3 — only own-route deliveries may be routed ──

  describe('delivery method eligibility (create + addStop)', () => {
    const withMethod = (
      deliveryMethod: SaleEligibilitySnapshot['deliveryMethod'],
    ): SaleEligibilitySnapshot => ({ ...eligible(), deliveryMethod });

    it.each(['CARRIER', 'STORE_PICKUP'] as const)(
      'Given a PENDING %s sale with an address, when the route is created, then it throws DeliveryRouteSaleNotEligibleError (DELIVERY_METHOD_NOT_OWN_ROUTE)',
      async (deliveryMethod) => {
        const probe = makeProbe({ 'sale-1': withMethod(deliveryMethod) });
        const error: unknown = await createRoute(['sale-1'], { probe }).catch(
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(DeliveryRouteSaleNotEligibleError);
        expect(error).toMatchObject({
          code: 'DELIVERY_ROUTE_STOP_SALE_NOT_ELIGIBLE',
          details: {
            reason: 'DELIVERY_METHOD_NOT_OWN_ROUTE',
            saleId: 'sale-1',
            deliveryMethod,
          },
        });
      },
    );

    it.each(['CARRIER', 'STORE_PICKUP'] as const)(
      'Given a DRAFT route, when a PENDING %s sale is appended, then it throws DeliveryRouteSaleNotEligibleError (DELIVERY_METHOD_NOT_OWN_ROUTE) and no stop is added',
      async (deliveryMethod) => {
        const route = await createRoute(['sale-1']);
        const error: unknown = await route
          .addStop({
            saleId: 'sale-2',
            checkSaleEligibility: makeProbe({
              'sale-2': withMethod(deliveryMethod),
            }),
            now: NOW,
          })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(DeliveryRouteSaleNotEligibleError);
        expect(error).toMatchObject({
          code: 'DELIVERY_ROUTE_STOP_SALE_NOT_ELIGIBLE',
          details: {
            reason: 'DELIVERY_METHOD_NOT_OWN_ROUTE',
            saleId: 'sale-2',
            deliveryMethod,
          },
        });
        expect(route.stops.map((stop) => stop.saleId)).toEqual(['sale-1']);
      },
    );

    it.each([
      ['OWN_ROUTE', 'OWN_ROUTE' as const],
      ['legacy null', null],
      ['legacy absent', undefined],
    ])(
      'Given a PENDING sale with an address and a %s delivery method, when it is routed (create + addStop), then it is accepted',
      async (_label, deliveryMethod) => {
        const route = await createRoute(['sale-1'], {
          probe: makeProbe({ 'sale-1': withMethod(deliveryMethod) }),
        });
        await route.addStop({
          saleId: 'sale-2',
          checkSaleEligibility: makeProbe({
            'sale-2': withMethod(deliveryMethod),
          }),
          now: NOW,
        });
        expect(route.stops.map((stop) => stop.saleId)).toEqual([
          'sale-1',
          'sale-2',
        ]);
      },
    );

    it('Given a DELIVERED CARRIER sale, when the route is created, then the status/address rule keeps reporting INELIGIBLE_SALE', async () => {
      const probe = makeProbe({
        'sale-1': {
          deliveryStatus: 'DELIVERED',
          hasShippingAddress: true,
          deliveryMethod: 'CARRIER',
        },
      });
      await expect(createRoute(['sale-1'], { probe })).rejects.toMatchObject({
        details: { reason: 'INELIGIBLE_SALE', saleId: 'sale-1' },
      });
    });
  });

  describe('start — DRAFT → ACTIVE', () => {
    it('Given a DRAFT route, when it is started, then it becomes ACTIVE, stamps startedAt, and sets activeRouteId on every stop (ADR-7)', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      const result = route.start({ now: NOW });

      expect(result).toBe(route);
      expect(route.status).toBe('ACTIVE');
      expect(route.startedAt).toEqual(NOW);
      for (const stop of route.stops) {
        expect(stop.activeRouteId).toBe(route.id);
      }
    });

    it('Given an ACTIVE route, when it is started again, then it throws DeliveryRouteInvalidTransitionError', async () => {
      const route = await createRoute(['sale-1']);
      route.start({ now: NOW });
      expect(() => route.start({ now: NOW })).toThrow(
        DeliveryRouteInvalidTransitionError,
      );
    });
  });

  describe('cancel — DRAFT | ACTIVE → CANCELLED', () => {
    it('Given a DRAFT route, when it is cancelled, then it becomes CANCELLED, stamps cancelledAt, and releases every sale reservation', async () => {
      const route = await createRoute(['sale-1']);
      expect(route.stops[0].activeRouteId).toBe(route.id);
      route.cancel({ now: NOW });

      expect(route.status).toBe('CANCELLED');
      expect(route.cancelledAt).toEqual(NOW);
      expect(route.stops[0].activeRouteId).toBeNull();
    });

    it('Given an ACTIVE route, when it is cancelled, then it becomes CANCELLED and every stop activeRouteId is cleared (ADR-7)', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      route.start({ now: NOW });
      route.cancel({ now: NOW });

      expect(route.status).toBe('CANCELLED');
      expect(route.cancelledAt).toEqual(NOW);
      for (const stop of route.stops) {
        expect(stop.activeRouteId).toBeNull();
      }
    });

    it('Given a COMPLETED route, when it is cancelled, then it throws DeliveryRouteInvalidTransitionError (terminal state)', () => {
      const route = routeFromPersistence({
        status: 'COMPLETED',
        stops: [
          makeStopProps(0, {
            status: 'COMPLETED',
            checkedInAt: NOW,
            completedAt: NOW,
          }),
        ],
      });
      expect(() => route.cancel({ now: NOW })).toThrow(
        DeliveryRouteInvalidTransitionError,
      );
    });
  });

  describe('checkInStop — atomic per-stop completion', () => {
    it('Given an ACTIVE route with a next stop, when a stop is checked in, then the stop becomes COMPLETED, the route stays ACTIVE, and the next PENDING stop is returned', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      route.start({ now: NOW });

      const result = route.checkInStop({ stopId: route.stops[0].id, now: NOW });

      expect(route.stops[0].status).toBe('COMPLETED');
      expect(route.stops[0].checkedInAt).toEqual(NOW);
      expect(route.stops[0].completedAt).toEqual(NOW);
      expect(route.status).toBe('ACTIVE');
      expect(result.nextStop?.id).toBe(route.stops[1].id);
      expect(result.nextStop?.saleId).toBe('sale-2');
      expect(result.completedStop.id).toBe(route.stops[0].id);
    });

    it('Given an ACTIVE route, when the last PENDING stop is checked in, then the route auto-completes, stamps completedAt, and clears activeRouteId on every stop', async () => {
      const route = await createRoute(['sale-1']);
      route.start({ now: NOW });
      expect(route.stops[0].activeRouteId).toBe(route.id);

      const result = route.checkInStop({ stopId: route.stops[0].id, now: NOW });

      expect(route.status).toBe('COMPLETED');
      expect(route.completedAt).toEqual(NOW);
      expect(result.nextStop).toBeNull();
      expect(route.stops[0].status).toBe('COMPLETED');
      expect(route.stops[0].activeRouteId).toBeNull();
    });

    it('Given an ACTIVE route, when an already-COMPLETED stop is checked in again, then it is an idempotent no-op returning the same completed stop and next stop', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      route.start({ now: NOW });

      const first = route.checkInStop({ stopId: route.stops[0].id, now: NOW });
      const replay = route.checkInStop({ stopId: route.stops[0].id, now: NOW });

      expect(replay.completedStop.id).toBe(first.completedStop.id);
      expect(replay.nextStop?.id).toBe(first.nextStop?.id);
      expect(replay.route.status).toBe('ACTIVE');
      // No double-marking: timestamps are untouched by the replay.
      expect(replay.completedStop.checkedInAt).toEqual(
        first.completedStop.checkedInAt,
      );
      expect(replay.completedStop.completedAt).toEqual(
        first.completedStop.completedAt,
      );
    });

    it('Given a COMPLETED route, when its completed stop is checked in again (replayed final check-in), then it is an idempotent no-op', async () => {
      const route = await createRoute(['sale-1']);
      route.start({ now: NOW });
      const first = route.checkInStop({ stopId: route.stops[0].id, now: NOW });
      expect(first.route.status).toBe('COMPLETED');

      const replay = route.checkInStop({ stopId: route.stops[0].id, now: NOW });

      expect(replay.route.status).toBe('COMPLETED');
      expect(replay.nextStop).toBeNull();
      expect(replay.completedStop.id).toBe(route.stops[0].id);
    });

    it('Given an ACTIVE route, when a stop id that does not belong to the route is checked in, then it throws DeliveryRouteInvalidTransitionError (UNKNOWN_STOP_ID)', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      route.start({ now: NOW });

      expect(() =>
        route.checkInStop({ stopId: 'stop-not-in-route', now: NOW }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });

    it('Given a DRAFT route, when a stop is checked in, then it throws DeliveryRouteInvalidTransitionError (CHECKIN_NOT_ACTIVE)', async () => {
      const route = await createRoute(['sale-1']);
      expect(() =>
        route.checkInStop({ stopId: route.stops[0].id, now: NOW }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });
  });

  describe('canDelete — DRAFT-only hard-delete precondition', () => {
    it('Given a DRAFT route with zero stops, then canDelete() returns true', () => {
      const route = routeFromPersistence({ status: 'DRAFT', stops: [] });
      expect(route.canDelete()).toBe(true);
    });

    it('Given a DRAFT route with stops, then canDelete() returns false', async () => {
      const route = await createRoute(['sale-1']);
      expect(route.canDelete()).toBe(false);
    });

    it('Given an ACTIVE route, then canDelete() returns false (delete rejected)', async () => {
      const route = await createRoute(['sale-1']);
      route.start({ now: NOW });
      expect(route.canDelete()).toBe(false);
    });
  });

  describe('reorderStops — DRAFT-only', () => {
    it('Given a DRAFT route, when the stops are reordered, then the stop order and sortOrder reflect the new sequence', async () => {
      const route = await createRoute(['sale-1', 'sale-2', 'sale-3']);
      const [a, b, c] = route.stops;

      route.reorderStops({ orderedStopIds: [c.id, a.id, b.id], now: NOW });

      expect(route.stops.map((s) => s.id)).toEqual([c.id, a.id, b.id]);
      expect(route.stops.map((s) => s.saleId)).toEqual([
        'sale-3',
        'sale-1',
        'sale-2',
      ]);
      expect(route.stops.map((s) => s.sortOrder)).toEqual([0, 1, 2]);
    });

    it('Given a DRAFT route, when reorderStops references a stop id outside the route, then it throws DeliveryRouteInvalidTransitionError', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      expect(() =>
        route.reorderStops({
          orderedStopIds: [route.stops[0].id, 'stop-foreign'],
        }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });

    it('Given an ACTIVE route, when the stops are reordered, then it throws DeliveryRouteInvalidTransitionError (DRAFT-only)', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      route.start({ now: NOW });
      expect(() =>
        route.reorderStops({
          orderedStopIds: [route.stops[1].id, route.stops[0].id],
        }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });
  });

  describe('assignDriver — DRAFT-only', () => {
    it('Given a DRAFT route, when the driver is reassigned, then the route exposes the new driverUserId (and the persistence projection carries it)', async () => {
      const route = await createRoute(['sale-1']);
      route.assignDriver({ driverUserId: 'driver-2', now: NOW });

      expect(route.driverUserId).toBe('driver-2');
      expect(route.toPersistence().driverUserId).toBe('driver-2');
    });

    it('Given an ACTIVE route, when the driver is reassigned, then it throws DeliveryRouteInvalidTransitionError (DRAFT-only, ADR Q4)', async () => {
      const route = await createRoute(['sale-1']);
      route.start({ now: NOW });
      expect(() =>
        route.assignDriver({ driverUserId: 'driver-2', now: NOW }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });
  });

  // ── S2 — DRAFT assignment reserves the sale ──────────────────────────

  describe('sale reservation (S2)', () => {
    it('Given a DRAFT route, when a sale is appended, then its reservation marker is armed for this route', async () => {
      const route = await createRoute(['sale-1']);

      await route.addStop({
        saleId: 'sale-2',
        checkSaleEligibility: probeForAll(['sale-2']),
        now: NOW,
      });

      expect(route.stops.map((stop) => stop.activeRouteId)).toEqual([
        route.id,
        route.id,
      ]);
      expect(route.stops.every((stop) => stop.routeId === route.id)).toBe(true);
    });

    it('Given a DRAFT route, when it starts, then the reservation survives the DRAFT→ACTIVE transition', async () => {
      const route = await createRoute(['sale-1', 'sale-2']);
      route.start({ now: NOW });

      expect(route.status).toBe('ACTIVE');
      expect(route.stops.every((stop) => stop.activeRouteId === route.id)).toBe(
        true,
      );
    });

    it('Given an ACTIVE route, when its last stop is checked in (terminal), then every reservation is released', async () => {
      const route = await createRoute(['sale-1']);
      route.start({ now: NOW });
      route.checkInStop({ stopId: route.stops[0].id, now: NOW });

      expect(route.status).toBe('COMPLETED');
      expect(route.stops[0].activeRouteId).toBeNull();
    });
  });

  // ── S3 — explicit DRAFT→DRAFT stop transfer ──────────────────────────

  describe('transferStopTo — DRAFT→DRAFT explicit move', () => {
    it('Given two DRAFT routes, when a stop is transferred, then it is appended last in the destination, removed from the origin, and re-reserved for the destination', async () => {
      const origin = await createRoute(['sale-1', 'sale-2']);
      const destination = await createRoute(['sale-3']);
      const movedStopId = origin.stops[0].id;

      const relocated = origin.transferStopTo({
        stopId: movedStopId,
        destination,
        now: NOW,
      });

      // Origin: adapts the remaining stop order to a contiguous sequence and
      // releases its own reservation for the moved sale.
      expect(origin.stops.map((stop) => stop.saleId)).toEqual(['sale-2']);
      expect(origin.stops.map((stop) => stop.sortOrder)).toEqual([0]);
      expect(
        origin.stops.every((stop) => stop.activeRouteId === origin.id),
      ).toBe(true);

      // Destination: append at the end, reserved for the destination route,
      // PENDING with no check-in/completion stamps.
      expect(destination.stops.map((stop) => stop.saleId)).toEqual([
        'sale-3',
        'sale-1',
      ]);
      expect(destination.stops.map((stop) => stop.sortOrder)).toEqual([0, 1]);
      expect(destination.stops[1].activeRouteId).toBe(destination.id);
      expect(relocated.id).toBe(movedStopId);
      expect(relocated.status).toBe('PENDING');
      expect(relocated.checkedInAt).toBeNull();
      expect(relocated.completedAt).toBeNull();
    });

    it('Given a single-stop DRAFT origin, when its only stop is transferred, then the origin is left empty and is not activatable', async () => {
      const origin = await createRoute(['sale-1']);
      const destination = await createRoute(['sale-2']);

      origin.transferStopTo({
        stopId: origin.stops[0].id,
        destination,
        now: NOW,
      });

      expect(origin.stops).toHaveLength(0);
      expect(origin.status).toBe('DRAFT');
      expect(() => origin.start({ now: NOW })).toThrow(
        DeliveryRouteInvalidTransitionError,
      );
      expect(origin.status).toBe('DRAFT');
    });

    it('Given a stop id that does not belong to the origin, when a transfer is attempted, then it throws DeliveryRouteInvalidTransitionError (UNKNOWN_STOP_ID)', async () => {
      const origin = await createRoute(['sale-1']);
      const destination = await createRoute(['sale-2']);

      expect(() =>
        origin.transferStopTo({
          stopId: 'stop-foreign',
          destination,
          now: NOW,
        }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });

    it('Given the same route as origin and destination, when a transfer is attempted, then it throws DeliveryRouteInvalidTransitionError (SAME_ROUTE_TRANSFER)', async () => {
      const route = await createRoute(['sale-1']);

      expect(() =>
        route.transferStopTo({
          stopId: route.stops[0].id,
          destination: route,
          now: NOW,
        }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });

    it('Given a destination that already owns the sale, when a transfer is attempted, then it throws DeliveryRouteInvalidTransitionError (DESTINATION_ALREADY_HAS_SALE)', async () => {
      const origin = await createRoute(['sale-1']);
      const destination = await createRoute(['sale-1']);

      expect(() =>
        origin.transferStopTo({
          stopId: origin.stops[0].id,
          destination,
          now: NOW,
        }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
    });

    it('Given an ACTIVE origin, when a transfer is attempted, then it throws DeliveryRouteInvalidTransitionError (NOT_DRAFT) and nothing moves', async () => {
      const origin = await createRoute(['sale-1']);
      origin.start({ now: NOW });
      const destination = await createRoute(['sale-2']);

      expect(() =>
        origin.transferStopTo({
          stopId: origin.stops[0].id,
          destination,
          now: NOW,
        }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
      expect(destination.stops.map((stop) => stop.saleId)).toEqual(['sale-2']);
    });

    it('Given an ACTIVE destination, when a transfer is attempted, then it throws DeliveryRouteInvalidTransitionError (NOT_DRAFT) and nothing moves', async () => {
      const origin = await createRoute(['sale-1']);
      const destination = await createRoute(['sale-2']);
      destination.start({ now: NOW });

      expect(() =>
        origin.transferStopTo({
          stopId: origin.stops[0].id,
          destination,
          now: NOW,
        }),
      ).toThrow(DeliveryRouteInvalidTransitionError);
      expect(origin.stops.map((stop) => stop.saleId)).toEqual(['sale-1']);
    });
  });
});
