/**
 * ENVIOS-01 (audit 2026-12-05, Crítico) — assignment ownership on every
 * route-scoped use case, enforced in the service (defense in depth behind
 * the `PermissionsGuard` instance check, which only covers `:id` routes).
 *
 * A driver-only caller (abilities conditioned on `{ driverUserId }`) may
 * read and act only on the routes assigned to them; a route manager
 * (unconditional DeliveryRoute rules — permission-derived, never a role
 * name) may act on any route of the tenant. A denied call is 403
 * (`InsufficientPermissionsError`) and writes nothing.
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { Prisma } from '@prisma/client';
import type { ClsService } from 'nestjs-cls';
import { DeliveryRoutesService } from './delivery-routes.service';
import { DeliveryRoute } from '../domain/delivery-route.entity';
import type {
  DeliveryRouteReadModel,
  IDeliveryRouteRepository,
} from '../domain/delivery-route.repository';
import type { IRouteOptimizer } from '../domain/ports/route-optimizer.port';
import { InsufficientPermissionsError } from '../../shared/domain/domain-error';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type { OutboxWriterService } from '../../shared/outbox/outbox-writer.service';

const TENANT_ID = 'tenant-1';
const ASSIGNED_DRIVER = 'driver-luis';
const OTHER_DRIVER = 'driver-audit';
const MANAGER = 'manager-1';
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
  can('delete', 'DeliveryRoute');
  return build();
};

const buildRoute = async (
  status: 'DRAFT' | 'ACTIVE',
  saleIds = ['sale-1', 'sale-2'],
): Promise<DeliveryRoute> => {
  const route = await DeliveryRoute.create({
    tenantId: TENANT_ID,
    driverUserId: ASSIGNED_DRIVER,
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

const readModelFor = (route: DeliveryRoute): DeliveryRouteReadModel => ({
  id: route.id,
  tenantId: route.tenantId,
  driverUserId: route.driverUserId,
  status: route.status,
  startedAt: route.startedAt,
  completedAt: route.completedAt,
  cancelledAt: route.cancelledAt,
  notes: route.notes,
  createdAt: route.createdAt,
  updatedAt: route.updatedAt,
  driver: { id: route.driverUserId, name: 'Luis Hernández', email: 'l@x.mx' },
  stops: route.stops.map((stop) => ({
    id: stop.id,
    saleId: stop.saleId,
    saleFolio: null,
    sortOrder: stop.sortOrder,
    status: stop.status,
    checkedInAt: stop.checkedInAt,
    completedAt: stop.completedAt,
    skippedReason: stop.skippedReason,
    customer: null,
    shippingAddress: null,
    balance: null,
  })),
});

const makeService = (route: DeliveryRoute) => {
  const txPrisma = {
    sale: { findFirst: jest.fn(() => Promise.resolve(null)) },
  };
  const repo = {
    save: jest.fn((r: DeliveryRoute) => Promise.resolve(r)),
    delete: jest.fn(() => Promise.resolve()),
    commitTransition: jest.fn(() =>
      Promise.resolve({ kind: 'committed' as const }),
    ),
    findById: jest.fn(() => Promise.resolve(route)),
    findOneWithStops: jest.fn(() => Promise.resolve(readModelFor(route))),
    list: jest.fn(() => Promise.resolve([])),
    loadPendingCashByRoute: jest.fn(() => Promise.resolve(new Map())),
    lockRoutesForUpdate: jest.fn(() => Promise.resolve([] as string[])),
    runInTransaction: jest.fn(
      (work: (t: Prisma.TransactionClient) => Promise<unknown>) =>
        work(txPrisma as unknown as Prisma.TransactionClient),
    ),
  } as unknown as jest.Mocked<IDeliveryRouteRepository>;
  const saleRepo = {
    markSaleDelivered: jest.fn(() =>
      Promise.resolve({ kind: 'delivered' as const }),
    ),
  };
  const outboxWriter = { publish: jest.fn(() => Promise.resolve()) };
  const service = new DeliveryRoutesService(
    repo,
    saleRepo as never,
    { optimize: jest.fn() } as unknown as IRouteOptimizer,
    { getClient: () => txPrisma } as unknown as TenantPrismaService,
    {
      get: () => ({ tenantId: TENANT_ID, isSuperAdmin: false }),
    } as unknown as ClsService<TenantClsStore>,
    outboxWriter as unknown as OutboxWriterService,
  );
  return { service, repo, saleRepo, outboxWriter };
};

const writesOf = (
  repo: jest.Mocked<IDeliveryRouteRepository>,
  saleRepo: { markSaleDelivered: jest.Mock },
) =>
  repo.save.mock.calls.length +
  repo.delete.mock.calls.length +
  repo.commitTransition.mock.calls.length +
  saleRepo.markSaleDelivered.mock.calls.length;

describe('DeliveryRoutesService — assignment ownership (ENVIOS-01)', () => {
  const foreign = {
    userId: OTHER_DRIVER,
    ability: driverAbility(OTHER_DRIVER),
  };
  const owner = {
    userId: ASSIGNED_DRIVER,
    ability: driverAbility(ASSIGNED_DRIVER),
  };
  const manager = { userId: MANAGER, ability: managerAbility() };

  it('Given a driver who is not assigned, when they open the route detail, then 403', async () => {
    const route = await buildRoute('ACTIVE');
    const { service } = makeService(route);
    await expect(service.getById(foreign, route.id)).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
  });

  it('Given a driver who is not assigned, when they check in a stop, then 403 and nothing is written (no route, sale or outbox write)', async () => {
    const route = await buildRoute('ACTIVE');
    const { service, repo, saleRepo, outboxWriter } = makeService(route);
    await expect(
      service.checkInStop(foreign, route.id, route.stops[0].id),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    expect(writesOf(repo, saleRepo)).toBe(0);
    expect(outboxWriter.publish).not.toHaveBeenCalled();
  });

  it.each([
    ['start', 'DRAFT'],
    ['cancel', 'ACTIVE'],
    ['update', 'DRAFT'],
    ['addStop', 'DRAFT'],
    ['reorderStops', 'DRAFT'],
    ['delete', 'DRAFT'],
  ] as const)(
    'Given a driver who is not assigned, when they call %s, then 403 and nothing is written',
    async (action, status) => {
      const route = await buildRoute(status);
      const { service, repo, saleRepo } = makeService(route);
      const calls: Record<typeof action, () => Promise<unknown>> = {
        start: () => service.start(foreign, route.id),
        cancel: () => service.cancel(foreign, route.id),
        update: () => service.update(foreign, route.id, { notes: 'x' }),
        addStop: () => service.addStop(foreign, route.id, { saleId: 'sale-9' }),
        reorderStops: () =>
          service.reorderStops(foreign, route.id, {
            orderedStopIds: route.stops.map((s) => s.id).reverse(),
          }),
        delete: () => service.delete(foreign, route.id),
      };
      await expect(calls[action]()).rejects.toBeInstanceOf(
        InsufficientPermissionsError,
      );
      expect(writesOf(repo, saleRepo)).toBe(0);
    },
  );

  it('Given the assigned driver, when they open the detail and check in, then both succeed', async () => {
    const route = await buildRoute('ACTIVE');
    const { service, saleRepo } = makeService(route);
    await expect(service.getById(owner, route.id)).resolves.toMatchObject({
      id: route.id,
    });
    await service.checkInStop(owner, route.id, route.stops[0].id);
    expect(saleRepo.markSaleDelivered).toHaveBeenCalledTimes(1);
  });

  it('Given a route a manager started, when the detail is read, then the activity never attributes the start or a check-in to the assigned driver (ENVIOS-06)', async () => {
    const route = await buildRoute('ACTIVE');
    route.checkInStop({ stopId: route.stops[0].id, now: NOW });
    const { service } = makeService(route);
    const detail = await service.getById(manager, route.id);
    const attributed = detail.timeline.filter(
      (event) => event.actor?.id === ASSIGNED_DRIVER,
    );
    expect(attributed).toEqual([]);
    expect(detail.timeline.map((event) => event.type)).toEqual(
      expect.arrayContaining(['ROUTE_STARTED', 'STOP_CHECKED_IN']),
    );
  });

  it('Given a route manager (unconditional DeliveryRoute permissions), when they act on any driver route, then it is allowed', async () => {
    const route = await buildRoute('ACTIVE');
    const { service, saleRepo } = makeService(route);
    await expect(service.getById(manager, route.id)).resolves.toMatchObject({
      id: route.id,
    });
    await service.checkInStop(manager, route.id, route.stops[0].id);
    expect(saleRepo.markSaleDelivered).toHaveBeenCalledTimes(1);
  });
});

describe('DeliveryRoutesService — driver stop view (D24)', () => {
  const withMoney = async (canReadPhone: boolean) => {
    const route = await buildRoute('ACTIVE', ['sale-1']);
    const { service, repo } = makeService(route);
    const base = readModelFor(route);
    repo.findOneWithStops.mockResolvedValue({
      ...base,
      stops: base.stops.map((stop) => ({
        ...stop,
        customer: {
          id: 'c1',
          name: 'Audit Cliente Envios 2',
          email: null,
          phoneCountryCode: '+52',
          phone: '5512345678',
        },
        balance: { totalCents: 26400, paidCents: 10000, debtCents: 16400 },
      })),
    });
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    can('read', 'DeliveryRoute', { driverUserId: ASSIGNED_DRIVER });
    if (canReadPhone) can('read', 'CustomerPhone');
    return service.getById(
      { userId: ASSIGNED_DRIVER, ability: build() },
      route.id,
    );
  };

  it('Given the assigned driver, when they open their route, then each stop shows the balance to collect', async () => {
    const detail = await withMoney(false);
    expect(detail.stops[0].balance).toEqual({
      totalCents: 26400,
      paidCents: 10000,
      debtCents: 16400,
    });
  });

  it('Given a driver without read:CustomerPhone, when they open their route, then the phone is masked by the shared staff serializer', async () => {
    const detail = await withMoney(false);
    expect(detail.stops[0].customer?.phone).toBe('55 **** 5678');
  });

  it('Given a driver granted read:CustomerPhone, when they open their route, then the full E.164 phone is returned (call button)', async () => {
    const detail = await withMoney(true);
    expect(detail.stops[0].customer?.phone).toBe('+525512345678');
  });
});

describe('DeliveryRoutesService.skipStop (D25)', () => {
  it('Given a driver who is not assigned, when they skip a stop, then 403 and nothing is written', async () => {
    const route = await buildRoute('ACTIVE');
    const { service, repo, saleRepo } = makeService(route);
    await expect(
      service.skipStop(
        { userId: OTHER_DRIVER, ability: driverAbility(OTHER_DRIVER) },
        route.id,
        route.stops[0].id,
        { reason: 'Cliente ausente' },
      ),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    expect(writesOf(repo, saleRepo)).toBe(0);
  });

  it('Given the assigned driver, when they skip a stop with a reason, then the conditional commit persists it, the sale is NOT delivered, no notification is queued and the detail shows STOP_SKIPPED', async () => {
    const route = await buildRoute('ACTIVE');
    const { service, repo, saleRepo, outboxWriter } = makeService(route);
    const stopId = route.stops[0].id;

    const detail = await service.skipStop(
      { userId: ASSIGNED_DRIVER, ability: driverAbility(ASSIGNED_DRIVER) },
      route.id,
      stopId,
      { reason: 'Cliente ausente' },
    );

    const commits = repo.commitTransition.mock.calls;
    expect(commits).toHaveLength(1);
    const next = commits[0][0].next;
    expect(next.stops.find((stop) => stop.id === stopId)).toMatchObject({
      status: 'SKIPPED',
      skippedReason: 'Cliente ausente',
    });
    expect(saleRepo.markSaleDelivered).not.toHaveBeenCalled();
    expect(outboxWriter.publish).not.toHaveBeenCalled();
    expect(detail.stops[0]).toMatchObject({
      status: 'SKIPPED',
      skippedReason: 'Cliente ausente',
    });
    expect(detail.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'STOP_SKIPPED',
          stopId,
          reason: 'Cliente ausente',
        }),
      ]),
    );
  });
});

/**
 * D-4 (verifier, 2026-12-05) — route MANAGEMENT needs the route-manager
 * permission (`create:DeliveryRoute`), even on the caller's own route. A
 * driver-only caller keeps: read of their routes, check-in, skip and stop
 * payments. Drivers never start routes in the UI (findings/envios.md: the
 * manager creates and starts; the driver menu only has «Ver historial» /
 * «Actualizar ruta»), so `start` is management too.
 */
describe('DeliveryRoutesService — route management needs create:DeliveryRoute (D-4)', () => {
  const owner = {
    userId: ASSIGNED_DRIVER,
    ability: driverAbility(ASSIGNED_DRIVER),
  };

  it.each([
    ['start', 'DRAFT'],
    ['cancel', 'ACTIVE'],
    ['cancel', 'DRAFT'],
    ['update', 'DRAFT'],
    ['reassign', 'DRAFT'],
    ['addStop', 'DRAFT'],
    ['reorderStops', 'DRAFT'],
    ['delete', 'DRAFT'],
    ['transferStop', 'DRAFT'],
  ] as const)(
    'Given the ASSIGNED driver without route-manager permission, when they call %s on their %s route, then 403 and nothing is written',
    async (action, status) => {
      const route = await buildRoute(status);
      const { service, repo, saleRepo } = makeService(route);
      const calls: Record<typeof action, () => Promise<unknown>> = {
        start: () => service.start(owner, route.id),
        cancel: () => service.cancel(owner, route.id),
        update: () => service.update(owner, route.id, { notes: 'x' }),
        reassign: () =>
          service.update(owner, route.id, { driverUserId: OTHER_DRIVER }),
        addStop: () => service.addStop(owner, route.id, { saleId: 'sale-9' }),
        reorderStops: () =>
          service.reorderStops(owner, route.id, {
            orderedStopIds: route.stops.map((s) => s.id).reverse(),
          }),
        delete: () => service.delete(owner, route.id),
        transferStop: () =>
          service.transferStop(owner, route.id, route.stops[0].id, {
            destinationRouteId: route.id,
          }),
      };
      await expect(calls[action]()).rejects.toBeInstanceOf(
        InsufficientPermissionsError,
      );
      expect(writesOf(repo, saleRepo)).toBe(0);
    },
  );

  it('Given the assigned driver, when they check in and skip on their ACTIVE route, then both are still allowed', async () => {
    const route = await buildRoute('ACTIVE');
    const { service, repo } = makeService(route);
    await service.skipStop(owner, route.id, route.stops[0].id, {
      reason: 'Cliente ausente',
    });
    await service.checkInStop(owner, route.id, route.stops[1].id);
    expect(repo.commitTransition.mock.calls).toHaveLength(2);
  });

  it('Given a route manager, when they start a DRAFT route, then it is allowed', async () => {
    const route = await buildRoute('DRAFT');
    const { service, repo } = makeService(route);
    await service.start(
      { userId: MANAGER, ability: managerAbility() },
      route.id,
    );
    expect(repo.save.mock.calls).toHaveLength(1);
  });
});

/**
 * audit-decisions-r2 / T1 (S3) — `start:DeliveryRoute` «Iniciar mis rutas
 * asignadas»: a driver holding it starts ONLY a route assigned to them.
 * Route managers keep starting any route through `create:DeliveryRoute` +
 * `update:DeliveryRoute` (previous behavior, pinned by the D-4 block above).
 */
describe('DeliveryRoutesService — start:DeliveryRoute starts own routes only (S3)', () => {
  const starterAbility = (userId: string): AppAbility => {
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    can('read', 'DeliveryRoute', { driverUserId: userId });
    can('update', 'DeliveryRoute', { driverUserId: userId });
    can('start', 'DeliveryRoute', { driverUserId: userId });
    return build();
  };

  it('Given the assigned driver holding start, when they start their DRAFT route, then it is allowed', async () => {
    const route = await buildRoute('DRAFT');
    const { service, repo } = makeService(route);
    await service.start(
      { userId: ASSIGNED_DRIVER, ability: starterAbility(ASSIGNED_DRIVER) },
      route.id,
    );
    expect(repo.save.mock.calls).toHaveLength(1);
    expect(route.status).toBe('ACTIVE');
  });

  it('Given another driver holding start, when they start a route assigned to someone else, then 403 and nothing is written', async () => {
    const route = await buildRoute('DRAFT');
    const { service, repo, saleRepo } = makeService(route);
    await expect(
      service.start(
        { userId: OTHER_DRIVER, ability: starterAbility(OTHER_DRIVER) },
        route.id,
      ),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    expect(writesOf(repo, saleRepo)).toBe(0);
  });

  it('Given the assigned driver holding start, when they try any other management action, then it is still 403', async () => {
    const route = await buildRoute('DRAFT');
    const { service, repo, saleRepo } = makeService(route);
    const owner = {
      userId: ASSIGNED_DRIVER,
      ability: starterAbility(ASSIGNED_DRIVER),
    };
    await expect(
      service.update(owner, route.id, { notes: 'x' }),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    await expect(service.cancel(owner, route.id)).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
    expect(writesOf(repo, saleRepo)).toBe(0);
  });

  it('Given a route manager WITHOUT start, when they start another driver route, then it is still allowed (previous behavior)', async () => {
    const route = await buildRoute('DRAFT');
    const { service, repo } = makeService(route);
    await service.start({ userId: MANAGER, ability: managerAbility() }, route.id);
    expect(repo.save.mock.calls).toHaveLength(1);
  });

  // R3-start-gate-create-without-update / R1-002 — `create` alone is not the
  // route-manager start path: starting any route needs create + update.
  const createWithoutUpdate = (startOwnAs?: string): AppAbility => {
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    can('create', 'DeliveryRoute');
    can('read', 'DeliveryRoute');
    if (startOwnAs) {
      can('start', 'DeliveryRoute', { driverUserId: startOwnAs });
    }
    return build();
  };

  it.each([
    ['another driver route', MANAGER],
    ['a route assigned to them', ASSIGNED_DRIVER],
  ])(
    'Given create:DeliveryRoute WITHOUT update nor start, when they start %s, then 403 and nothing is written',
    async (_case, userId) => {
      const route = await buildRoute('DRAFT');
      const { service, repo, saleRepo } = makeService(route);
      await expect(
        service.start({ userId, ability: createWithoutUpdate() }, route.id),
      ).rejects.toBeInstanceOf(InsufficientPermissionsError);
      expect(writesOf(repo, saleRepo)).toBe(0);
      expect(route.status).toBe('DRAFT');
    },
  );

  it('Given create + start WITHOUT update, when they start another driver route, then 403 and nothing is written', async () => {
    const route = await buildRoute('DRAFT');
    const { service, repo, saleRepo } = makeService(route);
    await expect(
      service.start(
        { userId: OTHER_DRIVER, ability: createWithoutUpdate(OTHER_DRIVER) },
        route.id,
      ),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    expect(writesOf(repo, saleRepo)).toBe(0);
  });

  it('Given create + start WITHOUT update, when they start a route assigned to them, then the own-route start applies (allowed)', async () => {
    const route = await buildRoute('DRAFT');
    const { service, repo } = makeService(route);
    await service.start(
      {
        userId: ASSIGNED_DRIVER,
        ability: createWithoutUpdate(ASSIGNED_DRIVER),
      },
      route.id,
    );
    expect(repo.save.mock.calls).toHaveLength(1);
    expect(route.status).toBe('ACTIVE');
  });
});
