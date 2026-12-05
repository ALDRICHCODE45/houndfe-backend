/**
 * audit-fixes ENVIOS-06 — every route / stop action records the LOGGED-IN
 * user who performed it (never the assigned driver by default), so the
 * timeline can show who created, started, checked in, skipped, completed
 * or cancelled.
 */
import { DeliveryRoute } from './delivery-route.entity';

const NOW = new Date('2026-12-05T15:00:00.000Z');
const LATER = new Date('2026-12-05T16:00:00.000Z');

const create = (actorUserId?: string) =>
  DeliveryRoute.create({
    tenantId: 'tenant-1',
    driverUserId: 'driver-1',
    saleIds: ['sale-1', 'sale-2'],
    checkSaleEligibility: () =>
      Promise.resolve({
        deliveryStatus: 'PENDING' as const,
        hasShippingAddress: true,
      }),
    now: NOW,
    actorUserId,
  });

describe('DeliveryRoute actors (ENVIOS-06)', () => {
  it('records the creator and the manager who started the route', async () => {
    const route = await create('manager-1');
    route.start({ now: NOW, actorUserId: 'manager-2' });

    const row = route.toPersistence();
    expect(row.createdByUserId).toBe('manager-1');
    expect(row.startedByUserId).toBe('manager-2');
    expect(row.completedByUserId).toBeNull();
    expect(row.cancelledByUserId).toBeNull();
  });

  it('records who checked a stop in and who skipped one; the user resolving the last open stop completes the route', async () => {
    const route = await create('manager-1');
    route.start({ now: NOW, actorUserId: 'manager-1' });

    route.checkInStop({
      stopId: route.stops[0].id,
      now: NOW,
      actorUserId: 'manager-3',
    });
    route.skipStop({
      stopId: route.stops[1].id,
      reason: 'Cliente ausente',
      now: LATER,
      actorUserId: 'driver-1',
    });

    const row = route.toPersistence();
    expect(row.stops[0].checkedInByUserId).toBe('manager-3');
    expect(row.stops[0].skippedByUserId).toBeNull();
    expect(row.stops[1].skippedByUserId).toBe('driver-1');
    expect(row.stops[1].skippedAt).toEqual(LATER);
    expect(row.stops[1].checkedInByUserId).toBeNull();
    expect(row.status).toBe('COMPLETED');
    expect(row.completedByUserId).toBe('driver-1');
  });

  it('records who cancelled the route', async () => {
    const route = await create('manager-1');
    route.cancel({ now: LATER, actorUserId: 'manager-4' });
    expect(route.toPersistence().cancelledByUserId).toBe('manager-4');
  });

  it('keeps null actors when none is given (legacy callers / history)', async () => {
    const route = await create();
    route.start({ now: NOW });
    route.checkInStop({ stopId: route.stops[0].id, now: NOW });

    const row = route.toPersistence();
    expect(row.createdByUserId).toBeNull();
    expect(row.startedByUserId).toBeNull();
    expect(row.stops[0].checkedInByUserId).toBeNull();
  });

  it('round-trips persisted actors', () => {
    const route = DeliveryRoute.fromPersistence({
      id: 'route-1',
      tenantId: 'tenant-1',
      driverUserId: 'driver-1',
      status: 'COMPLETED',
      startedAt: NOW,
      completedAt: LATER,
      cancelledAt: null,
      notes: null,
      createdAt: NOW,
      updatedAt: LATER,
      createdByUserId: 'u-create',
      startedByUserId: 'u-start',
      completedByUserId: 'u-complete',
      cancelledByUserId: null,
      stops: [
        {
          id: 'stop-1',
          tenantId: 'tenant-1',
          routeId: 'route-1',
          saleId: 'sale-1',
          sortOrder: 0,
          status: 'SKIPPED',
          checkedInAt: null,
          completedAt: LATER,
          skippedReason: 'Cliente ausente',
          activeRouteId: null,
          checkedInByUserId: null,
          skippedByUserId: 'u-skip',
          skippedAt: LATER,
          createdAt: NOW,
          updatedAt: LATER,
        },
      ],
    });

    const row = route.toPersistence();
    expect(row).toMatchObject({
      createdByUserId: 'u-create',
      startedByUserId: 'u-start',
      completedByUserId: 'u-complete',
      cancelledByUserId: null,
    });
    expect(row.stops[0]).toMatchObject({
      skippedByUserId: 'u-skip',
      skippedAt: LATER,
      checkedInByUserId: null,
    });
  });
});
