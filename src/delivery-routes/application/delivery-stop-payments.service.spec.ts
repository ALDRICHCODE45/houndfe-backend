/**
 * D24 (owner, 2026-12-05: «Sí ve los dos y sí cobra; el cobro queda
 * registrado.») / ENVIOS-05 — the driver collects the open balance of a stop
 * of THEIR route, with the driver permission (`update:DeliveryRoute`), and the
 * payment is recorded through the one sale collection core (`addPayment`)
 * with the logged-in user as the collector.
 */
import 'reflect-metadata';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AddSalePaymentDto } from '../../sales/dto/add-sale-payment.dto';
import { DeliveryStopPaymentsService } from './delivery-stop-payments.service';
import { DeliveryRoute } from '../domain/delivery-route.entity';
import {
  DeliveryRouteInvalidTransitionError,
  DeliveryRouteNotFoundError,
} from '../domain/delivery-route.errors';
import { InsufficientPermissionsError } from '../../shared/domain/domain-error';
import type { AppAbility } from '../../auth/authorization/domain/permission';

const TENANT_ID = 'tenant-1';
const DRIVER = 'driver-audit';
const NOW = new Date('2026-12-05T15:00:00.000Z');

const driverAbility = (userId: string): AppAbility => {
  const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
  can('read', 'DeliveryRoute', { driverUserId: userId });
  can('update', 'DeliveryRoute', { driverUserId: userId });
  return build();
};

const managerAbility = (): AppAbility => {
  const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
  can('create', 'DeliveryRoute');
  can('read', 'DeliveryRoute');
  can('update', 'DeliveryRoute');
  return build();
};

const buildRoute = async (
  status: 'DRAFT' | 'ACTIVE' | 'CANCELLED' = 'ACTIVE',
): Promise<DeliveryRoute> => {
  const route = await DeliveryRoute.create({
    tenantId: TENANT_ID,
    driverUserId: DRIVER,
    saleIds: ['sale-24', 'sale-25'],
    checkSaleEligibility: () =>
      Promise.resolve({
        deliveryStatus: 'PENDING' as const,
        hasShippingAddress: true,
      }),
    now: NOW,
  });
  if (status !== 'DRAFT') route.start({ now: NOW });
  if (status === 'CANCELLED') route.cancel({ now: NOW });
  return route;
};

const PAYLOAD = {
  saleId: 'sale-24',
  paidCents: 26400,
  debtCents: 0,
  totalCents: 26400,
  paymentStatus: 'PAID',
  paymentIds: ['pay-1'],
};

const makeService = (route: DeliveryRoute | null) => {
  // D-5 — records the order of the transactional steps.
  const steps: string[] = [];
  let inTx = false;
  const repo = {
    runInTransaction: jest.fn(
      async (work: (tx: unknown) => Promise<unknown>) => {
        inTx = true;
        steps.push('tx:begin');
        try {
          return await work({});
        } finally {
          steps.push('tx:end');
          inTx = false;
        }
      },
    ),
    lockRoutesForShare: jest.fn(() => {
      steps.push(`lock:${inTx}`);
      return Promise.resolve(route ? [] : ['route-x']);
    }),
    findById: jest.fn(() => {
      steps.push(`find:${inTx}`);
      return Promise.resolve(route);
    }),
  };
  const sales = {
    addPayment: jest.fn(() => {
      steps.push(`pay:${inTx}`);
      return Promise.resolve(PAYLOAD);
    }),
  };
  const tenantPrisma = { getTenantId: () => TENANT_ID };
  // S9 — custody recorder, same transaction as the payment.
  const driverCash = {
    recordStopCollection: jest.fn(() => {
      steps.push(`custody:${inTx}`);
      return Promise.resolve();
    }),
  };
  const service = new DeliveryStopPaymentsService(
    repo as never,
    sales as never,
    tenantPrisma as never,
    driverCash as never,
  );
  return { service, repo, sales, steps, driverCash };
};

const DTO = { method: 'cash' as const, amountCents: 16400 };

describe('DeliveryStopPaymentsService.collect (D24)', () => {
  it('Given the assigned driver on an ACTIVE route, when they collect a stop balance, then the sale payment is recorded with them as the collector', async () => {
    const route = await buildRoute();
    const { service, sales } = makeService(route);

    const result = await service.collect(
      { userId: DRIVER, ability: driverAbility(DRIVER) },
      route.id,
      route.stops[0].id,
      DTO,
      'idem-1',
    );

    // S13 — the route-ownership checks above are the control, so the call
    // uses the `route-stop` mode (skips ONLY the cashier-ownership rule).
    expect(sales.addPayment).toHaveBeenCalledWith(
      'sale-24',
      DRIVER,
      DTO,
      'idem-1',
      'route-stop',
    );
    expect(result).toEqual({
      ...PAYLOAD,
      routeId: route.id,
      stopId: route.stops[0].id,
    });
  });

  it('Given a collection, when it runs, then the route row is FOR SHARE locked and the ownership read + payment happen in the SAME transaction (D-5)', async () => {
    const route = await buildRoute();
    const { service, repo, steps } = makeService(route);
    await service.collect(
      { userId: DRIVER, ability: driverAbility(DRIVER) },
      route.id,
      route.stops[0].id,
      DTO,
      'idem-1',
    );
    expect(steps).toEqual([
      'tx:begin',
      'lock:true',
      'find:true',
      'pay:true',
      'custody:true',
      'tx:end',
    ]);
    expect(repo.lockRoutesForShare).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, routeIds: [route.id] }),
    );
  });

  it('S9 — Given no cash session, when the driver collects, then the payment ids go to the custody ledger in the SAME transaction', async () => {
    const route = await buildRoute();
    const { service, driverCash } = makeService(route);
    await service.collect(
      { userId: DRIVER, ability: driverAbility(DRIVER) },
      route.id,
      route.stops[0].id,
      DTO,
      'idem-1',
    );
    expect(driverCash.recordStopCollection).toHaveBeenCalledWith({
      routeId: route.id,
      stopId: route.stops[0].id,
      saleId: 'sale-24',
      collectorUserId: DRIVER,
      paymentIds: ['pay-1'],
    });
  });

  it('S9 — Given a cash session, when the driver collects, then the money goes to that register and never to custody', async () => {
    const route = await buildRoute();
    const { service, driverCash, steps } = makeService(route);
    await service.collect(
      { userId: DRIVER, ability: driverAbility(DRIVER) },
      route.id,
      route.stops[0].id,
      { ...DTO, cashSessionId: 'session-1' },
      'idem-1',
    );
    expect(driverCash.recordStopCollection).not.toHaveBeenCalled();
    expect(steps).toEqual([
      'tx:begin',
      'lock:true',
      'find:true',
      'pay:true',
      'tx:end',
    ]);
  });

  it('R1-001 — Given cashSessionId null reaches the service, when the driver collects, then it is treated as NO session and the cash enters custody (nullish check)', async () => {
    const route = await buildRoute();
    const { service, driverCash } = makeService(route);
    await service.collect(
      { userId: DRIVER, ability: driverAbility(DRIVER) },
      route.id,
      route.stops[0].id,
      // SAFETY: the HTTP DTO rejects null (pinned below); this proves the
      // service never silently skips custody if a null ever got through.
      { ...DTO, cashSessionId: null as unknown as string },
      'idem-1',
    );
    expect(driverCash.recordStopCollection).toHaveBeenCalledTimes(1);
  });

  it('R1-001 — the stop-payment HTTP DTO rejects cashSessionId: null (only omission means «no session»)', async () => {
    const errors = await validate(
      plainToInstance(AddSalePaymentDto, { ...DTO, cashSessionId: null }),
    );
    expect(errors.map((error) => error.property)).toContain('cashSessionId');
    expect(
      await validate(plainToInstance(AddSalePaymentDto, { ...DTO })),
    ).toEqual([]);
  });

  it('Given a driver who is not assigned, when they collect, then 403 and no payment is recorded', async () => {
    const route = await buildRoute();
    const { service, sales } = makeService(route);
    await expect(
      service.collect(
        { userId: 'driver-other', ability: driverAbility('driver-other') },
        route.id,
        route.stops[0].id,
        DTO,
        'idem-1',
      ),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    expect(sales.addPayment).not.toHaveBeenCalled();
  });

  it('S13 — the collected sale is always the stop row sale, never a client-supplied id', async () => {
    const route = await buildRoute();
    const { service, sales, driverCash } = makeService(route);
    await service.collect(
      { userId: DRIVER, ability: driverAbility(DRIVER) },
      route.id,
      route.stops[0].id,
      // SAFETY: simulates a hostile extra body field; the input type has no
      // saleId and the service must ignore it.
      { ...DTO, saleId: 'sale-elsewhere' } as unknown as typeof DTO,
      'idem-1',
    );
    expect(sales.addPayment).toHaveBeenCalledWith(
      'sale-24',
      DRIVER,
      expect.anything(),
      'idem-1',
      'route-stop',
    );
    expect(driverCash.recordStopCollection).toHaveBeenCalledWith(
      expect.objectContaining({ saleId: 'sale-24' }),
    );
  });

  it('Given a route manager, when they collect on any route, then it is allowed', async () => {
    const route = await buildRoute();
    const { service, sales } = makeService(route);
    await service.collect(
      { userId: 'manager-1', ability: managerAbility() },
      route.id,
      route.stops[1].id,
      DTO,
      'idem-2',
    );
    expect(sales.addPayment).toHaveBeenCalledWith(
      'sale-25',
      'manager-1',
      DTO,
      'idem-2',
      'route-stop',
    );
  });

  it.each(['DRAFT', 'CANCELLED'] as const)(
    'Given a %s route, when the driver collects, then 422 and no payment',
    async (status) => {
      const route = await buildRoute(status);
      const { service, sales } = makeService(route);
      await expect(
        service.collect(
          { userId: DRIVER, ability: driverAbility(DRIVER) },
          route.id,
          route.stops[0].id,
          DTO,
          'idem-1',
        ),
      ).rejects.toBeInstanceOf(DeliveryRouteInvalidTransitionError);
      expect(sales.addPayment).not.toHaveBeenCalled();
    },
  );

  it('Given a skipped stop, when the driver collects, then 422 STOP_SKIPPED and no payment', async () => {
    const route = await buildRoute();
    route.skipStop({ stopId: route.stops[0].id, reason: 'Cliente ausente' });
    const { service, sales } = makeService(route);
    await expect(
      service.collect(
        { userId: DRIVER, ability: driverAbility(DRIVER) },
        route.id,
        route.stops[0].id,
        DTO,
        'idem-1',
      ),
    ).rejects.toMatchObject({
      code: 'DELIVERY_ROUTE_INVALID_TRANSITION',
      details: { reason: 'STOP_SKIPPED' },
    });
    expect(sales.addPayment).not.toHaveBeenCalled();
  });

  it('Given a stop of another route, when the driver collects, then 422 UNKNOWN_STOP_ID', async () => {
    const route = await buildRoute();
    const { service, sales } = makeService(route);
    await expect(
      service.collect(
        { userId: DRIVER, ability: driverAbility(DRIVER) },
        route.id,
        'stop-elsewhere',
        DTO,
        'idem-1',
      ),
    ).rejects.toBeInstanceOf(DeliveryRouteInvalidTransitionError);
    expect(sales.addPayment).not.toHaveBeenCalled();
  });

  it('Given a missing route, when the driver collects, then 404', async () => {
    const { service } = makeService(null);
    await expect(
      service.collect(
        { userId: DRIVER, ability: driverAbility(DRIVER) },
        'route-x',
        'stop-x',
        DTO,
        'idem-1',
      ),
    ).rejects.toBeInstanceOf(DeliveryRouteNotFoundError);
  });
});
