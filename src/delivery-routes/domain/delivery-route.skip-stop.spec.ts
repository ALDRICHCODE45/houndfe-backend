/**
 * D25 (owner, 2026-12-05: «Parada no entregada con motivo: Sí.») /
 * ENVIOS-17 — an ACTIVE route's stop can be marked «no entregada / omitida»
 * with a mandatory reason, instead of cancelling the whole route or
 * pretending it was delivered.
 */
import { DeliveryRoute } from './delivery-route.entity';
import { DeliveryRouteInvalidTransitionError } from './delivery-route.errors';
import { InvalidArgumentError } from '../../shared/domain/domain-error';

const NOW = new Date('2026-12-05T15:00:00.000Z');
const LATER = new Date('2026-12-05T16:00:00.000Z');

const build = async (
  saleIds: string[],
  status: 'DRAFT' | 'ACTIVE' = 'ACTIVE',
): Promise<DeliveryRoute> => {
  const route = await DeliveryRoute.create({
    tenantId: 'tenant-1',
    driverUserId: 'driver-1',
    saleIds,
    checkSaleEligibility: () =>
      Promise.resolve({
        deliveryStatus: 'PENDING' as const,
        hasShippingAddress: true,
      }),
    now: NOW,
  });
  if (status === 'ACTIVE') route.start({ now: NOW });
  return route;
};

describe('DeliveryRoute.skipStop (D25)', () => {
  it('Given an ACTIVE route with pending stops, when a stop is skipped with a reason, then it becomes SKIPPED with the trimmed reason, is resolved now, releases its sale and the route stays ACTIVE', async () => {
    const route = await build(['sale-1', 'sale-2']);
    const stopId = route.stops[0].id;

    const result = route.skipStop({
      stopId,
      reason: '  Cliente ausente  ',
      now: LATER,
    });

    const stop = route.stops[0];
    expect(stop.status).toBe('SKIPPED');
    expect(stop.skippedReason).toBe('Cliente ausente');
    expect(stop.completedAt).toEqual(LATER);
    expect(stop.checkedInAt).toBeNull();
    // The sale returns to the pool so it can be re-scheduled.
    expect(stop.activeRouteId).toBeNull();
    expect(route.stops[1].activeRouteId).toBe(route.id);
    expect(route.status).toBe('ACTIVE');
    expect(result.skippedStop.id).toBe(stopId);
    expect(result.nextStop?.id).toBe(route.stops[1].id);
  });

  it('Given the last open stop, when it is skipped, then the route auto-completes and every reservation is released', async () => {
    const route = await build(['sale-1', 'sale-2']);
    route.checkInStop({ stopId: route.stops[0].id, now: NOW });

    const result = route.skipStop({
      stopId: route.stops[1].id,
      reason: 'Dirección incorrecta',
      now: LATER,
    });

    expect(route.status).toBe('COMPLETED');
    expect(route.completedAt).toEqual(LATER);
    expect(route.stops.every((stop) => stop.activeRouteId === null)).toBe(true);
    expect(result.nextStop).toBeNull();
  });

  it.each(['', '   ', 'ab'])(
    'Given a missing or too-short reason (%j), when the stop is skipped, then 400 SKIP_REASON_REQUIRED and nothing changes',
    async (reason) => {
      const route = await build(['sale-1']);
      let thrown: unknown = null;
      try {
        route.skipStop({ stopId: route.stops[0].id, reason, now: LATER });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(InvalidArgumentError);
      expect(thrown).toMatchObject({ code: 'SKIP_REASON_REQUIRED' });
      expect(route.stops[0].status).toBe('PENDING');
    },
  );

  it('Given an already delivered stop, when it is skipped, then 422 STOP_INVALID_TRANSITION', async () => {
    const route = await build(['sale-1', 'sale-2']);
    route.checkInStop({ stopId: route.stops[0].id, now: NOW });
    expect(() =>
      route.skipStop({
        stopId: route.stops[0].id,
        reason: 'Cliente ausente',
      }),
    ).toThrow(DeliveryRouteInvalidTransitionError);
  });

  it('Given a DRAFT route, when a stop is skipped, then 422 (only an ACTIVE route can skip)', async () => {
    const route = await build(['sale-1'], 'DRAFT');
    expect(() =>
      route.skipStop({ stopId: route.stops[0].id, reason: 'Cliente ausente' }),
    ).toThrow(DeliveryRouteInvalidTransitionError);
  });

  it('Given an unknown stop id, when it is skipped, then 422 UNKNOWN_STOP_ID', async () => {
    const route = await build(['sale-1']);
    expect(() =>
      route.skipStop({ stopId: 'nope', reason: 'Cliente ausente' }),
    ).toThrow(DeliveryRouteInvalidTransitionError);
  });
});
