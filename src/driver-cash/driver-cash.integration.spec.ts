/**
 * audit-decisions-r2 / T7 (S9, owner L4) — driver cash custody over REAL
 * PostgreSQL, through the real stop-payment, route, sales, cash-register and
 * driver-cash services.
 *
 *   - a CASH stop payment without a cash session → one IN_HANDS custody row
 *     (tenant, driver, route, stop, sale, payment, amount); card → none;
 *     a mixed payment keeps only the cash part; a replay never doubles it;
 *   - change: the stop path rejects overpayment, so there is never change to
 *     give back — the custody amount is the net cash kept;
 *   - with a cash session the money goes to that register (previous
 *     behavior), no custody;
 *   - route read and route completion return `pendingCashCents` and the
 *     completion is never blocked by custody (L4);
 *   - driver balance and the manager custody list (ordered by amount, per
 *     route, since when), tenant-scoped;
 *   - driver → cashier handover: DRIVER_HANDOVER movement into the cashier's
 *     OPEN session, declared vs received, custody HANDED_OVER; it reaches the
 *     frozen expected cash and the closing snapshot; closing the session is
 *     not blocked by another driver's pending cash (L4);
 *   - Idempotency-Key replay / conflict; two cashiers receiving the same
 *     handover concurrently count it once; tenant isolation;
 *   - a cancellation of a driver-collected sale never reduces custody; the
 *     entry is flagged instead.
 *
 * Every test owns fresh tenants (no truncation of shared rows).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createMongoAbility } from '@casl/ability';
import { PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import type { AppAbility } from '../auth/authorization/domain/permission';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { PrismaSaleRepository } from '../sales/infrastructure/prisma-sale.repository';
import { SalesService } from '../sales/sales.service';
import { PrismaCashRegisterApplication } from '../cash-register/infrastructure/prisma-cash-register';
import type { CashActor } from '../cash-register/cash-application.port';
import { PrismaDeliveryRouteRepository } from '../delivery-routes/infrastructure/prisma-delivery-route.repository';
import { DeliveryStopPaymentsService } from '../delivery-routes/application/delivery-stop-payments.service';
import { DeliveryRoutesService } from '../delivery-routes/application/delivery-routes.service';
import { ManualRouteOptimizer } from '../delivery-routes/infrastructure/manual-route-optimizer';
import { DriverCashService } from './application/driver-cash.service';
import { InsufficientPermissionsError } from '../shared/domain/domain-error';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

const ALL: AppAbility = createMongoAbility<AppAbility>([
  { action: 'manage', subject: 'all' },
]);

/** The factory driver grant: own routes only (`driverUserId` condition). */
const driverAbility = (userId: string): AppAbility =>
  createMongoAbility<AppAbility>([
    {
      action: 'read',
      subject: 'DeliveryRoute',
      conditions: { driverUserId: userId },
    },
    {
      action: 'update',
      subject: 'DeliveryRoute',
      conditions: { driverUserId: userId },
    },
  ]);

/** A route manager: unconditional DeliveryRoute rules. */
const managerAbility: AppAbility = createMongoAbility<AppAbility>([
  { action: 'create', subject: 'DeliveryRoute' },
  { action: 'read', subject: 'DeliveryRoute' },
  { action: 'update', subject: 'DeliveryRoute' },
]);

function httpStatusOf(error: unknown): number | undefined {
  return (error as { getStatus?: () => number }).getStatus?.();
}

function httpCodeOf(error: unknown): string | undefined {
  const response = (error as { getResponse?: () => unknown }).getResponse?.();
  if (response && typeof response === 'object') {
    return (response as { code?: string }).code;
  }
  return (error as { code?: string }).code;
}

describeDb('Driver cash custody (PostgreSQL, S9 / L4)', () => {
  let db: PrismaClient;
  let cls: ClsService<TenantClsStore>;
  let stopPayments: DeliveryStopPaymentsService;
  let routes: DeliveryRoutesService;
  let cash: PrismaCashRegisterApplication;
  let driverCash: DriverCashService;
  let sales: SalesService;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[driver-cash]');
    db = new PrismaClient();
    cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
    // SAFETY: TenantPrismaService only needs the root Prisma client API.
    const tenantPrisma = new TenantPrismaService(db as PrismaService, cls);
    const saleRepo = new PrismaSaleRepository(tenantPrisma);
    cash = new PrismaCashRegisterApplication(tenantPrisma);
    const outbox = { publish: () => Promise.resolve() } as never;
    sales = new SalesService(
      saleRepo,
      undefined as never,
      { emit: () => true } as never,
      outbox,
      tenantPrisma,
      undefined,
      undefined as never,
      undefined as never,
      undefined as never,
      cash,
    );
    const routeRepo = new PrismaDeliveryRouteRepository(tenantPrisma);
    driverCash = new DriverCashService(tenantPrisma, cash);
    stopPayments = new DeliveryStopPaymentsService(
      routeRepo,
      sales,
      tenantPrisma,
      driverCash,
    );
    routes = new DeliveryRoutesService(
      routeRepo,
      saleRepo,
      new ManualRouteOptimizer(),
      tenantPrisma,
      cls,
      outbox,
    );
  });

  afterAll(async () => {
    for (const tenantId of ownedTenants) {
      await db.tenant.deleteMany({ where: { id: tenantId } });
    }
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.$disconnect();
  });

  // ── Fixtures ───────────────────────────────────────────────────────────

  async function newTenant(): Promise<string> {
    const tenantId = randomUUID();
    ownedTenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'S9 driver cash', slug: tenantId },
    });
    return tenantId;
  }

  async function member(tenantId: string, name: string): Promise<string> {
    const userId = randomUUID();
    ownedUsers.push(userId);
    await db.user.create({
      data: {
        id: userId,
        name,
        email: `${userId}@driver-cash.invalid`,
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { name: `role-${randomUUID()}`, tenantId },
    });
    await db.tenantMembership.create({
      data: { tenantId, userId, roleId: role.id },
    });
    return userId;
  }

  const run = <T>(
    tenantId: string,
    userId: string,
    work: () => Promise<T>,
  ): Promise<T> =>
    cls.runWith({ tenantId, userId, isSuperAdmin: false }, work);

  /** An ACTIVE route of `driverId` with one stop per sale total. */
  async function activeRoute(
    tenantId: string,
    driverId: string,
    totals: number[],
  ): Promise<{ routeId: string; stops: { stopId: string; saleId: string }[] }> {
    const routeId = randomUUID();
    await db.deliveryRoute.create({
      data: {
        id: routeId,
        tenantId,
        driverUserId: driverId,
        status: 'ACTIVE',
        startedAt: new Date(),
      },
    });
    const stops: { stopId: string; saleId: string }[] = [];
    for (const [index, totalCents] of totals.entries()) {
      const saleId = randomUUID();
      await db.sale.create({
        data: {
          id: saleId,
          tenantId,
          userId: driverId,
          status: 'CONFIRMED',
          channel: 'POS',
          deliveryMethod: 'OWN_ROUTE',
          fulfillmentMode: 'DELIVERY',
          deliveryStatus: 'PENDING',
          totalCents,
          subtotalCents: totalCents,
          paidCents: 0,
          debtCents: totalCents,
          paymentStatus: 'CREDIT',
          folio: `R-${index}-${saleId.slice(0, 6)}`,
        },
      });
      const stopId = randomUUID();
      await db.deliveryRouteStop.create({
        data: {
          id: stopId,
          tenantId,
          routeId,
          saleId,
          sortOrder: index,
          status: 'PENDING',
          activeRouteId: routeId,
        },
      });
      stops.push({ stopId, saleId });
    }
    return { routeId, stops };
  }

  function collect(
    tenantId: string,
    driverId: string,
    routeId: string,
    stopId: string,
    dto: Parameters<DeliveryStopPaymentsService['collect']>[3],
    key: string = randomUUID(),
  ) {
    return run(tenantId, driverId, () =>
      stopPayments.collect(
        { userId: driverId, ability: ALL },
        routeId,
        stopId,
        dto,
        key,
      ),
    );
  }

  async function openSession(
    tenantId: string,
    cashierId: string,
    openingCents = 0,
  ): Promise<string> {
    const actor: CashActor = { userId: cashierId, ability: ALL };
    return run(tenantId, cashierId, async () => {
      const register = await cash.execute(
        actor,
        { kind: 'CREATE_REGISTER', name: `Caja ${randomUUID()}` },
        randomUUID(),
      );
      const opened = await cash.execute(
        actor,
        {
          kind: 'OPEN_SESSION',
          registerId: register.id as string,
          openingCents,
          openingConfirmed: true,
        },
        randomUUID(),
      );
      return (opened.session as { id: string }).id;
    });
  }

  /** Driver with cash in hands on one stop of an ACTIVE route. */
  async function driverHolding(tenantId: string, amounts: number[]) {
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const route = await activeRoute(tenantId, driverId, amounts);
    for (const [index, amount] of amounts.entries()) {
      await collect(tenantId, driverId, route.routeId, route.stops[index].stopId, {
        method: 'cash',
        amountCents: amount,
      });
    }
    return { driverId, ...route };
  }

  // ── Custody creation ──────────────────────────────────────────────────

  it('a CASH stop payment without a session creates one IN_HANDS custody row with every link', async () => {
    const tenantId = await newTenant();
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const { routeId, stops } = await activeRoute(tenantId, driverId, [30_000]);

    const result = await collect(tenantId, driverId, routeId, stops[0].stopId, {
      method: 'cash',
      amountCents: 30_000,
    });

    const rows = await db.driverCashCustody.findMany({ where: { tenantId } });
    expect(rows).toEqual([
      expect.objectContaining({
        tenantId,
        driverUserId: driverId,
        routeId,
        stopId: stops[0].stopId,
        saleId: stops[0].saleId,
        salePaymentId: result.paymentIds[0],
        amountCents: 30_000,
        status: 'IN_HANDS',
        handoverId: null,
        handedOverAt: null,
      }),
    ]);
  });

  it('card never enters custody; a mixed payment keeps only the cash part', async () => {
    const tenantId = await newTenant();
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const { routeId, stops } = await activeRoute(tenantId, driverId, [
      10_000, 25_000,
    ]);

    await collect(tenantId, driverId, routeId, stops[0].stopId, {
      method: 'card_debit',
      amountCents: 10_000,
    });
    expect(await db.driverCashCustody.count({ where: { tenantId } })).toBe(0);

    const mixed = await collect(tenantId, driverId, routeId, stops[1].stopId, {
      payments: [
        { method: 'transfer', amountCents: 5_000 },
        { method: 'cash', amountCents: 20_000 },
      ],
    });
    const rows = await db.driverCashCustody.findMany({ where: { tenantId } });
    expect(rows).toHaveLength(1);
    const cashPayment = await db.salePayment.findFirstOrThrow({
      where: { id: { in: mixed.paymentIds }, method: 'CASH' },
    });
    expect(rows[0]).toMatchObject({
      salePaymentId: cashPayment.id,
      amountCents: 20_000,
    });
  });

  it('a replayed Idempotency-Key never doubles the custody row', async () => {
    const tenantId = await newTenant();
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const { routeId, stops } = await activeRoute(tenantId, driverId, [30_000]);
    const key = randomUUID();
    const dto = { method: 'cash' as const, amountCents: 12_000 };

    const first = await collect(tenantId, driverId, routeId, stops[0].stopId, dto, key);
    const replay = await collect(tenantId, driverId, routeId, stops[0].stopId, dto, key);

    expect(replay.paymentIds).toEqual(first.paymentIds);
    expect(await db.driverCashCustody.count({ where: { tenantId } })).toBe(1);
  });

  it('change: the stop path rejects overpayment, so custody always holds the net cash kept', async () => {
    const tenantId = await newTenant();
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const { routeId, stops } = await activeRoute(tenantId, driverId, [30_000]);

    await expect(
      collect(tenantId, driverId, routeId, stops[0].stopId, {
        method: 'cash',
        amountCents: 50_000,
      }),
    ).rejects.toMatchObject({ code: 'PAYMENT_EXCEEDS_DEBT' });
    expect(await db.driverCashCustody.count({ where: { tenantId } })).toBe(0);
    expect(await db.salePayment.count({ where: { tenantId } })).toBe(0);

    await collect(tenantId, driverId, routeId, stops[0].stopId, {
      method: 'cash',
      amountCents: 30_000,
    });
    const [row] = await db.driverCashCustody.findMany({ where: { tenantId } });
    expect(row.amountCents).toBe(30_000);
  });

  it('previous behavior: with a cash session the payment goes to that register, no custody', async () => {
    const tenantId = await newTenant();
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const sessionId = await openSession(tenantId, driverId);
    const { routeId, stops } = await activeRoute(tenantId, driverId, [30_000]);

    const result = await collect(tenantId, driverId, routeId, stops[0].stopId, {
      method: 'cash',
      amountCents: 30_000,
      cashSessionId: sessionId,
    });

    expect(result).toMatchObject({
      routeId,
      stopId: stops[0].stopId,
      saleId: stops[0].saleId,
      paidCents: 30_000,
      debtCents: 0,
      paymentStatus: 'PAID',
    });
    expect(await db.driverCashCustody.count({ where: { tenantId } })).toBe(0);
    const movements = await db.cashMovement.findMany({
      where: { tenantId, sessionId },
    });
    expect(movements.map((m) => [m.kind, m.deltaCents])).toEqual([
      ['SALE_PAYMENT', 30_000],
    ]);
  });

  // ── Route read / close warning (L4) ───────────────────────────────────

  it('route read returns pendingCashCents; completing the route is not blocked and returns it', async () => {
    const tenantId = await newTenant();
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const { routeId, stops } = await activeRoute(tenantId, driverId, [30_000]);
    const ctx = { userId: driverId, ability: ALL };

    const before = await run(tenantId, driverId, () =>
      routes.getById(ctx, routeId),
    );
    // Previous behavior holds: same read model, nothing pending yet.
    expect(before).toMatchObject({
      id: routeId,
      status: 'ACTIVE',
      pendingCashCents: 0,
      stops: [
        expect.objectContaining({
          id: stops[0].stopId,
          balance: { totalCents: 30_000, paidCents: 0, debtCents: 30_000 },
        }),
      ],
    });

    await collect(tenantId, driverId, routeId, stops[0].stopId, {
      method: 'cash',
      amountCents: 30_000,
    });
    const completed = await run(tenantId, driverId, () =>
      routes.checkInStop(ctx, routeId, stops[0].stopId),
    );
    expect(completed).toMatchObject({
      status: 'COMPLETED',
      pendingCashCents: 30_000,
    });
    const read = await run(tenantId, driverId, () =>
      routes.getById(ctx, routeId),
    );
    expect(read.pendingCashCents).toBe(30_000);
  });

  // ── Balances ──────────────────────────────────────────────────────────

  it('driver balance and the manager custody list (by amount, per route, since), tenant-scoped', async () => {
    const tenantId = await newTenant();
    const small = await driverHolding(tenantId, [5_000]);
    const big = await driverHolding(tenantId, [20_000, 15_000]);
    // A second route of the big driver.
    const second = await activeRoute(tenantId, big.driverId, [1_000]);
    await collect(tenantId, big.driverId, second.routeId, second.stops[0].stopId, {
      method: 'cash',
      amountCents: 1_000,
    });
    // Another tenant's pending cash never shows up.
    const foreign = await newTenant();
    await driverHolding(foreign, [99_000]);
    const managerId = await member(tenantId, 'Gina Gerente');

    const mine = await run(tenantId, big.driverId, () =>
      driverCash.getMyBalance(big.driverId),
    );
    expect(mine).toMatchObject({
      driverUserId: big.driverId,
      pendingCents: 36_000,
      availableCents: 36_000,
      inPendingHandoverCents: 0,
    });
    expect(mine.entries).toHaveLength(3);

    const list = await run(tenantId, managerId, () => driverCash.listCustody());
    expect(list.totalPendingCents).toBe(41_000);
    expect(list.items.map((item) => [item.driver.id, item.pendingCents])).toEqual(
      [
        [big.driverId, 36_000],
        [small.driverId, 5_000],
      ],
    );
    expect(list.items[0].driver.name).toBe('Rafa Repartidor');
    expect(typeof list.items[0].since).toBe('string');
    expect(
      list.items[0].routes
        .map((route) => [route.routeId, route.pendingCents])
        .sort((a, b) => Number(b[1]) - Number(a[1])),
    ).toEqual([
      [big.routeId, 35_000],
      [second.routeId, 1_000],
    ]);
  });

  // ── Handover ──────────────────────────────────────────────────────────

  async function handover(
    tenantId: string,
    driverId: string,
    declaredCents: number,
    key: string = randomUUID(),
  ) {
    return run(tenantId, driverId, () =>
      driverCash.createHandover(driverId, { declaredCents }, key),
    );
  }

  function receive(
    tenantId: string,
    cashierId: string,
    handoverId: string,
    body: { cashSessionId: string; receivedCents: number; notes?: string },
    key: string = randomUUID(),
  ) {
    return run(tenantId, cashierId, () =>
      driverCash.receiveHandover(cashierId, handoverId, body, key),
    );
  }

  it('receiving a handover writes DRIVER_HANDOVER into the cashier OPEN session and hands the custody over', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000, 15_000]);
    const cashierId = await member(tenantId, 'Carla Cajera');
    const sessionId = await openSession(tenantId, cashierId, 50_000);

    const created = await handover(tenantId, driver.driverId, 35_000);
    expect(created).toMatchObject({
      status: 'PENDING',
      expectedCents: 35_000,
      declaredCents: 35_000,
      receivedCents: null,
      entryCount: 2,
    });
    const pending = await run(tenantId, driver.driverId, () =>
      driverCash.getMyBalance(driver.driverId),
    );
    expect(pending).toMatchObject({
      pendingCents: 35_000,
      availableCents: 0,
      inPendingHandoverCents: 35_000,
    });

    // Exact receipt (received = declared = expected): no notes needed and
    // the whole custody is cleared (previous behavior).
    const received = await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: 35_000,
    });
    expect(received).toMatchObject({
      id: created.id,
      status: 'RECEIVED',
      expectedCents: 35_000,
      declaredCents: 35_000,
      receivedCents: 35_000,
      differenceCents: 0,
      expectedDifferenceCents: 0,
      shortfallCents: 0,
      cashSessionId: sessionId,
      receivedBy: { id: cashierId, name: 'Carla Cajera' },
    });

    const movements = await db.cashMovement.findMany({
      where: { tenantId, sessionId },
    });
    expect(
      movements.map((m) => [m.kind, m.deltaCents, m.method, m.sourceType, m.sourceId]),
    ).toEqual([['DRIVER_HANDOVER', 35_000, 'CASH', 'DRIVER_HANDOVER', created.id]]);
    const custody = await db.driverCashCustody.findMany({ where: { tenantId } });
    expect(custody).toHaveLength(2);
    expect(custody.every((row) => row.status === 'HANDED_OVER')).toBe(true);
    expect(custody.every((row) => row.handoverId === created.id)).toBe(true);
    const after = await run(tenantId, driver.driverId, () =>
      driverCash.getMyBalance(driver.driverId),
    );
    expect(after.pendingCents).toBe(0);
    const route = await run(tenantId, driver.driverId, () =>
      routes.getById({ userId: driver.driverId, ability: ALL }, driver.routeId),
    );
    expect(route.pendingCashCents).toBe(0);
  });

  /**
   * START_COUNT through the real command, then declaration, verification,
   * withdrawal and drawer release as in the other closing specs, leaving the
   * session SUBMITTED and ready for the real CLOSE command.
   */
  async function submitForClose(
    tenantId: string,
    sessionId: string,
    cashierId: string,
    supervisorId: string,
    cashCents: number,
  ): Promise<void> {
    const cashier: CashActor = { userId: cashierId, ability: ALL };
    await run(tenantId, cashierId, () =>
      cash.execute(cashier, { kind: 'START_COUNT', sessionId }, randomUUID()),
    );
    const lines = [{ channelKey: 'CASH', amountCents: cashCents }];
    await db.cashCount.createMany({
      data: [
        {
          tenantId,
          sessionId,
          kind: 'DECLARATION',
          revision: 1,
          actorUserId: cashierId,
          linesJson: lines,
        },
        {
          tenantId,
          sessionId,
          kind: 'VERIFICATION',
          revision: 1,
          actorUserId: supervisorId,
          linesJson: lines,
        },
      ],
    });
    await db.cashHandover.create({
      data: {
        tenantId,
        sourceSessionId: sessionId,
        kind: 'WITHDRAWAL',
        recipientUserId: supervisorId,
        createdByUserId: cashierId,
        declaredCents: cashCents,
        receivedCents: cashCents,
        receivedAt: new Date(),
        receivedByUserId: supervisorId,
      },
    });
    await db.cashSession.update({
      where: { id: sessionId },
      data: {
        status: 'SUBMITTED',
        submittedAt: new Date(),
        drawerReleasedAt: new Date(),
      },
    });
  }

  it('the handover reaches the frozen expected cash and the closing snapshot; another driver pending cash never blocks the close', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000]);
    // Still IN_HANDS while the session closes (L4: never blocks).
    await driverHolding(tenantId, [7_000]);
    const cashierId = await member(tenantId, 'Carla Cajera');
    const supervisorId = await member(tenantId, 'Sergio Supervisor');
    const sessionId = await openSession(tenantId, cashierId, 10_000);
    const created = await handover(tenantId, driver.driverId, 20_000);
    await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: 20_000,
    });

    const supervisor: CashActor = { userId: supervisorId, ability: ALL };
    await submitForClose(tenantId, sessionId, cashierId, supervisorId, 30_000);
    const frozen = await db.cashSession.findUniqueOrThrow({
      where: { id: sessionId },
    });
    expect(
      (frozen.expectedJson as { cashExpectedCents: number }).cashExpectedCents,
    ).toBe(30_000);

    // LOW-4 — the session read used before closing warns the tenant-wide
    // driver cash still in hands (the other driver's 7 000).
    const before = await run(tenantId, supervisorId, () =>
      cash.query(supervisor, { kind: 'SESSION', id: sessionId }),
    );
    expect(before.pendingDriverCashCents).toBe(7_000);

    const closed = await run(tenantId, supervisorId, () =>
      cash.execute(supervisor, { kind: 'CLOSE', sessionId }, randomUUID()),
    );
    // …and so does the CLOSE response, which is never blocked by it.
    expect(closed.pendingDriverCashCents).toBe(7_000);
    const snapshot = closed.snapshot as Record<string, unknown>;
    expect(snapshot.expectedCents).toBe(30_000);
    expect(snapshot.driverHandovers).toEqual([
      expect.objectContaining({
        handoverId: created.id,
        driverUserId: driver.driverId,
        driverName: 'Rafa Repartidor',
        expectedCents: 20_000,
        declaredCents: 20_000,
        receivedCents: 20_000,
      }),
    ]);
    expect(
      await db.driverCashCustody.count({
        where: { tenantId, status: 'IN_HANDS' },
      }),
    ).toBe(1);
  });

  it('R3-001: an idempotent CLOSE replay with the same key returns the STORED pendingDriverCashCents, not the live total', async () => {
    const tenantId = await newTenant();
    await driverHolding(tenantId, [7_000]);
    const cashierId = await member(tenantId, 'Carla Cajera');
    const supervisorId = await member(tenantId, 'Sergio Supervisor');
    const sessionId = await openSession(tenantId, cashierId, 10_000);
    await submitForClose(tenantId, sessionId, cashierId, supervisorId, 10_000);
    const supervisor: CashActor = { userId: supervisorId, ability: ALL };
    const key = randomUUID();

    const closed = await run(tenantId, supervisorId, () =>
      cash.execute(supervisor, { kind: 'CLOSE', sessionId }, key),
    );
    expect(closed.pendingDriverCashCents).toBe(7_000);

    // The live total moves after the close (another driver collects)…
    await driverHolding(tenantId, [5_000]);

    // …and the replay still answers the stored CLOSE response.
    const replay = await run(tenantId, supervisorId, () =>
      cash.execute(supervisor, { kind: 'CLOSE', sessionId }, key),
    );
    expect(replay.pendingDriverCashCents).toBe(7_000);
    expect(replay.id).toBe(closed.id);
    expect(await db.cashClosing.count({ where: { tenantId } })).toBe(1);
    const live = await run(tenantId, supervisorId, () =>
      cash.query(supervisor, { kind: 'SESSION', id: sessionId }),
    );
    expect(live.pendingDriverCashCents).toBe(12_000);
  });

  it('R4-001: a broken driver-cash aggregate never fails the session read nor aborts the CLOSE transaction (PostgreSQL savepoint)', async () => {
    const tenantId = await newTenant();
    const cashierId = await member(tenantId, 'Carla Cajera');
    const supervisorId = await member(tenantId, 'Sergio Supervisor');
    const sessionId = await openSession(tenantId, cashierId, 10_000);
    await submitForClose(tenantId, sessionId, cashierId, supervisorId, 10_000);
    const supervisor: CashActor = { userId: supervisorId, ability: ALL };
    const key = randomUUID();

    // The custody table is unreachable (e.g. the migration is missing): the
    // aggregate raises 42P01 inside the CLOSE transaction. Integration runs
    // in band, so no other spec sees the rename; `finally` restores it.
    await db.$executeRawUnsafe(
      'ALTER TABLE "driver_cash_custody" RENAME TO "driver_cash_custody_r4_off"',
    );
    let before: Awaited<ReturnType<typeof cash.query>>;
    let closed: Awaited<ReturnType<typeof cash.execute>>;
    try {
      before = await run(tenantId, supervisorId, () =>
        cash.query(supervisor, { kind: 'SESSION', id: sessionId }),
      );
      closed = await run(tenantId, supervisorId, () =>
        cash.execute(supervisor, { kind: 'CLOSE', sessionId }, key),
      );
    } finally {
      await db.$executeRawUnsafe(
        'ALTER TABLE "driver_cash_custody_r4_off" RENAME TO "driver_cash_custody"',
      );
    }

    // null = unknown; the read still answers the session.
    expect((before.session as { id: string }).id).toBe(sessionId);
    expect(before.pendingDriverCashCents).toBeNull();
    // The close committed: session CLOSED, closing row and command log row.
    expect(closed.pendingDriverCashCents).toBeNull();
    expect(
      (await db.cashSession.findUniqueOrThrow({ where: { id: sessionId } }))
        .status,
    ).toBe('CLOSED');
    expect(await db.cashClosing.count({ where: { tenantId } })).toBe(1);
    expect(await db.cashCommand.count({ where: { tenantId, key } })).toBe(1);
    // The replay returns the stored (null) value.
    const replay = await run(tenantId, supervisorId, () =>
      cash.execute(supervisor, { kind: 'CLOSE', sessionId }, key),
    );
    expect(replay.pendingDriverCashCents).toBeNull();
  });

  it('Idempotency-Key: a replay returns the same receipt with one movement; another body under the key is a conflict', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000]);
    const cashierId = await member(tenantId, 'Carla Cajera');
    const sessionId = await openSession(tenantId, cashierId);
    const createKey = randomUUID();
    const created = await handover(tenantId, driver.driverId, 20_000, createKey);
    const createReplay = await handover(
      tenantId,
      driver.driverId,
      20_000,
      createKey,
    );
    expect(createReplay.id).toBe(created.id);
    expect(await db.driverCashHandover.count({ where: { tenantId } })).toBe(1);

    const key = randomUUID();
    const body = { cashSessionId: sessionId, receivedCents: 20_000 };
    const first = await receive(tenantId, cashierId, created.id, body, key);
    const replay = await receive(tenantId, cashierId, created.id, body, key);
    expect(replay).toEqual(first);
    expect(await db.cashMovement.count({ where: { tenantId, sessionId } })).toBe(1);

    const conflict = await receive(
      tenantId,
      cashierId,
      created.id,
      { ...body, receivedCents: 19_000, notes: 'faltó' },
      key,
    ).catch((error: unknown) => error);
    expect(httpStatusOf(conflict)).toBe(409);
    expect(httpCodeOf(conflict)).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('two cashiers receiving the same handover concurrently count it once', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000]);
    const cashierA = await member(tenantId, 'Carla Cajera');
    const cashierB = await member(tenantId, 'Beto Cajero');
    const sessionA = await openSession(tenantId, cashierA);
    const sessionB = await openSession(tenantId, cashierB);
    const created = await handover(tenantId, driver.driverId, 20_000);

    const results = await Promise.allSettled([
      receive(tenantId, cashierA, created.id, {
        cashSessionId: sessionA,
        receivedCents: 20_000,
      }),
      receive(tenantId, cashierB, created.id, {
        cashSessionId: sessionB,
        receivedCents: 20_000,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(httpStatusOf(rejected[0].reason)).toBe(409);
    expect(httpCodeOf(rejected[0].reason)).toBe(
      'DRIVER_CASH_HANDOVER_ALREADY_RECEIVED',
    );
    const movements = await db.cashMovement.findMany({
      where: { tenantId, kind: 'DRIVER_HANDOVER' },
    });
    expect(movements).toHaveLength(1);
    expect(movements[0].deltaCents).toBe(20_000);
  });

  it('tenant isolation: another sucursal cannot receive the handover nor see the custody', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000]);
    const created = await handover(tenantId, driver.driverId, 20_000);
    const foreign = await newTenant();
    const foreignCashier = await member(foreign, 'Otra Cajera');
    const foreignSession = await openSession(foreign, foreignCashier);

    const error = await receive(foreign, foreignCashier, created.id, {
      cashSessionId: foreignSession,
      receivedCents: 20_000,
    }).catch((caught: unknown) => caught);
    expect(httpStatusOf(error)).toBe(404);
    expect(httpCodeOf(error)).toBe('DRIVER_CASH_HANDOVER_NOT_FOUND');
    expect(
      await db.cashMovement.count({ where: { tenantId: foreign } }),
    ).toBe(0);
    const list = await run(foreign, foreignCashier, () =>
      driverCash.listCustody(),
    );
    expect(list).toEqual({ totalPendingCents: 0, items: [] });
  });

  it('guards: nothing to hand over (422), self receipt (422), a difference needs notes (422) and nothing is written', async () => {
    const tenantId = await newTenant();
    const empty = await member(tenantId, 'Sin efectivo');
    const nothing = await handover(tenantId, empty, 0).catch((e: unknown) => e);
    expect(httpStatusOf(nothing)).toBe(422);
    expect(httpCodeOf(nothing)).toBe('DRIVER_CASH_NOTHING_TO_HAND_OVER');

    const driver = await driverHolding(tenantId, [20_000]);
    const created = await handover(tenantId, driver.driverId, 20_000);
    const ownSession = await openSession(tenantId, driver.driverId);
    const self = await receive(tenantId, driver.driverId, created.id, {
      cashSessionId: ownSession,
      receivedCents: 20_000,
    }).catch((e: unknown) => e);
    expect(httpStatusOf(self)).toBe(422);
    expect(httpCodeOf(self)).toBe('DRIVER_CASH_SELF_RECEIPT');

    const cashierId = await member(tenantId, 'Carla Cajera');
    const sessionId = await openSession(tenantId, cashierId);
    const noNotes = await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: 19_000,
    }).catch((e: unknown) => e);
    expect(httpStatusOf(noNotes)).toBe(422);
    expect(httpCodeOf(noNotes)).toBe('DRIVER_CASH_RECEIPT_NOTES_REQUIRED');

    expect(await db.cashMovement.count({ where: { tenantId, kind: 'DRIVER_HANDOVER' } })).toBe(0);
    const still = await db.driverCashHandover.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(still.status).toBe('PENDING');

    const withNotes = await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: 19_000,
      notes: 'Faltaron 10 pesos',
    });
    expect(withNotes).toMatchObject({
      status: 'RECEIVED',
      differenceCents: -1_000,
      receiptNotes: 'Faltaron 10 pesos',
    });
  });

  it("a cashier cannot receive into another cashier's session", async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000]);
    const created = await handover(tenantId, driver.driverId, 20_000);
    const owner = await member(tenantId, 'Carla Cajera');
    const other = await member(tenantId, 'Beto Cajero');
    const sessionId = await openSession(tenantId, owner);

    await expect(
      receive(tenantId, other, created.id, {
        cashSessionId: sessionId,
        receivedCents: 20_000,
      }),
    ).rejects.toMatchObject({ code: 'CASH_SESSION_NOT_OWNED' });
    expect(await db.cashMovement.count({ where: { tenantId } })).toBe(0);
  });

  // ── Shortfall rule (owner L21) and notes rule (verify MEDIUM-1) ───────

  /** The three reads the owner named: driver balance, manager list, route. */
  async function pendingEverywhere(
    tenantId: string,
    managerId: string,
    driverId: string,
    routeId: string,
  ) {
    const mine = await run(tenantId, driverId, () =>
      driverCash.getMyBalance(driverId),
    );
    const list = await run(tenantId, managerId, () => driverCash.listCustody());
    const route = await run(tenantId, driverId, () =>
      routes.getById({ userId: driverId, ability: ALL }, routeId),
    );
    return {
      mine,
      list,
      listed:
        list.items.find((item) => item.driver.id === driverId)?.pendingCents ??
        0,
      route: route.pendingCashCents,
    };
  }

  it('L21: a short receipt keeps the shortfall IN_HANDS with the driver in /me, the manager list and the route', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000, 15_000]);
    const cashierId = await member(tenantId, 'Carla Cajera');
    const managerId = await member(tenantId, 'Gina Gerente');
    const sessionId = await openSession(tenantId, cashierId);
    const created = await handover(tenantId, driver.driverId, 34_500);

    const received = await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: 34_500,
      notes: 'Faltaron 5 pesos',
    });

    expect(received).toMatchObject({
      status: 'RECEIVED',
      expectedCents: 35_000,
      declaredCents: 34_500,
      receivedCents: 34_500,
      differenceCents: 0,
      expectedDifferenceCents: -500,
      shortfallCents: 500,
      receiptNotes: 'Faltaron 5 pesos',
    });
    // Only what was counted enters the session.
    const movements = await db.cashMovement.findMany({
      where: { tenantId, sessionId },
    });
    expect(movements.map((m) => [m.kind, m.deltaCents])).toEqual([
      ['DRIVER_HANDOVER', 34_500],
    ]);
    // Audit trail: the handed entries stay HANDED_OVER under the handover,
    // and ONE new SHORTFALL entry (expected − received) is IN_HANDS, linked
    // to the handover that produced it and to the entry it remains from.
    const rows = await db.driverCashCustody.findMany({ where: { tenantId } });
    const handed = rows.filter((row) => row.kind === 'COLLECTION');
    expect(handed).toHaveLength(2);
    expect(handed.every((row) => row.status === 'HANDED_OVER')).toBe(true);
    const shortfall = rows.filter((row) => row.kind === 'SHORTFALL');
    expect(shortfall).toEqual([
      expect.objectContaining({
        status: 'IN_HANDS',
        driverUserId: driver.driverId,
        routeId: driver.routeId,
        amountCents: 500,
        originHandoverId: created.id,
        handoverId: null,
        salePaymentId: null,
      }),
    ]);
    expect(handed.map((row) => row.id)).toContain(shortfall[0].sourceEntryId);
    expect(received.receivedCents! + 500).toBe(received.expectedCents);

    const reads = await pendingEverywhere(
      tenantId,
      managerId,
      driver.driverId,
      driver.routeId,
    );
    expect(reads.mine).toMatchObject({
      pendingCents: 500,
      availableCents: 500,
      inPendingHandoverCents: 0,
    });
    expect(reads.mine.entries).toEqual([
      expect.objectContaining({
        kind: 'SHORTFALL',
        amountCents: 500,
        originHandoverId: created.id,
        salePaymentId: null,
      }),
    ]);
    expect(reads.listed).toBe(500);
    expect(reads.list.totalPendingCents).toBe(500);
    expect(reads.route).toBe(500);

    // A later handover takes the shortfall; an exact receipt clears it.
    const second = await handover(tenantId, driver.driverId, 500);
    expect(second).toMatchObject({ expectedCents: 500, entryCount: 1 });
    await receive(tenantId, cashierId, second.id, {
      cashSessionId: sessionId,
      receivedCents: 500,
    });
    const cleared = await pendingEverywhere(
      tenantId,
      managerId,
      driver.driverId,
      driver.routeId,
    );
    expect(cleared.mine.pendingCents).toBe(0);
    expect(cleared.listed).toBe(0);
    expect(cleared.route).toBe(0);
  });

  it('notes are required on ANY difference: received = declared but ≠ expected, and received > expected (the surplus enters the session)', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000]);
    const cashierId = await member(tenantId, 'Carla Cajera');
    const sessionId = await openSession(tenantId, cashierId);

    const short = await handover(tenantId, driver.driverId, 19_000);
    const noNotes = await receive(tenantId, cashierId, short.id, {
      cashSessionId: sessionId,
      receivedCents: 19_000,
    }).catch((e: unknown) => e);
    expect(httpStatusOf(noNotes)).toBe(422);
    expect(httpCodeOf(noNotes)).toBe('DRIVER_CASH_RECEIPT_NOTES_REQUIRED');
    expect(
      (noNotes as { getResponse: () => { details: unknown } }).getResponse()
        .details,
    ).toEqual({
      expectedCents: 20_000,
      declaredCents: 19_000,
      receivedCents: 19_000,
    });
    expect(await db.cashMovement.count({ where: { tenantId } })).toBe(0);
    expect(
      (await db.driverCashHandover.findUniqueOrThrow({ where: { id: short.id } }))
        .status,
    ).toBe('PENDING');
    // Received (19 000) still short: the cashier explains it, 1 000 stays.
    await receive(tenantId, cashierId, short.id, {
      cashSessionId: sessionId,
      receivedCents: 19_000,
      notes: 'Se le cayó un billete',
    });

    // Over: the driver brings 1 500 against 1 000 expected.
    const over = await handover(tenantId, driver.driverId, 1_500);
    expect(over.expectedCents).toBe(1_000);
    const overNoNotes = await receive(tenantId, cashierId, over.id, {
      cashSessionId: sessionId,
      receivedCents: 1_500,
    }).catch((e: unknown) => e);
    expect(httpCodeOf(overNoNotes)).toBe('DRIVER_CASH_RECEIPT_NOTES_REQUIRED');
    const overReceived = await receive(tenantId, cashierId, over.id, {
      cashSessionId: sessionId,
      receivedCents: 1_500,
      notes: 'Sobraron 5 pesos, no se dio cambio',
    });
    expect(overReceived).toMatchObject({
      expectedDifferenceCents: 500,
      shortfallCents: 0,
    });
    const movements = await db.cashMovement.findMany({
      where: { tenantId, sessionId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(movements.map((m) => m.deltaCents)).toEqual([19_000, 1_500]);
    expect(
      await db.driverCashCustody.count({
        where: { tenantId, status: 'IN_HANDS' },
      }),
    ).toBe(0);
  });

  it('declare 0 / receive 0: allowed with notes, leaves a RECEIVED record with no movement and the WHOLE amount stays in custody', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000, 5_000]);
    const cashierId = await member(tenantId, 'Carla Cajera');
    const managerId = await member(tenantId, 'Gina Gerente');
    const sessionId = await openSession(tenantId, cashierId);
    const created = await handover(tenantId, driver.driverId, 0);
    expect(created).toMatchObject({ expectedCents: 25_000, declaredCents: 0 });

    const noNotes = await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: 0,
    }).catch((e: unknown) => e);
    expect(httpCodeOf(noNotes)).toBe('DRIVER_CASH_RECEIPT_NOTES_REQUIRED');

    const received = await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: 0,
      notes: 'Llegó sin el efectivo',
    });
    expect(received).toMatchObject({
      status: 'RECEIVED',
      receivedCents: 0,
      shortfallCents: 25_000,
      receiptNotes: 'Llegó sin el efectivo',
    });
    expect(await db.cashMovement.count({ where: { tenantId } })).toBe(0);
    const reads = await pendingEverywhere(
      tenantId,
      managerId,
      driver.driverId,
      driver.routeId,
    );
    expect(reads.mine.pendingCents).toBe(25_000);
    expect(reads.listed).toBe(25_000);
    expect(reads.route).toBe(25_000);
    const received0 = await run(tenantId, cashierId, () =>
      driverCash.listHandovers('RECEIVED'),
    );
    expect(received0.items.map((item) => item.id)).toEqual([created.id]);
  });

  // ── Concurrency on PostgreSQL (verify MEDIUM-2) ───────────────────────

  /**
   * Holds FOR UPDATE on every IN_HANDS row of the driver from a SEPARATE
   * connection, waits until `waiters` other backends are blocked behind it,
   * then releases. This forces the two contenders to genuinely overlap.
   */
  async function withCustodyBlocked<T>(
    tenantId: string,
    driverId: string,
    waiters: number,
    contenders: () => Promise<T>,
  ): Promise<T> {
    const blocker = new PrismaClient();
    try {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: (pid: number) => void;
      const lockedPid = new Promise<number>((resolve) => {
        locked = resolve;
      });
      const holding = blocker.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid`;
          await tx.$queryRaw`
            SELECT "id" FROM "driver_cash_custody"
            WHERE "tenantId" = ${tenantId} AND "driverUserId" = ${driverId}
              AND "status" = 'IN_HANDS'
            FOR UPDATE`;
          locked(pid);
          await released;
        },
        { timeout: 25_000, maxWait: 10_000 },
      );
      const pid = await lockedPid;
      const work = contenders();
      let blocked = 0;
      for (let i = 0; i < 200 && blocked < waiters; i++) {
        // A second waiter queues behind the first one's tuple lock, so count
        // every backend blocked on a custody row lock, not only the blocker's
        // direct waiters.
        const [row] = await db.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE pid <> ${pid}::int
            AND cardinality(pg_blocking_pids(pid)) > 0
            AND query ILIKE '%driver_cash_custody%FOR UPDATE%'`;
        blocked = row.n;
        if (blocked < waiters) await new Promise((r) => setTimeout(r, 25));
      }
      expect(blocked).toBeGreaterThanOrEqual(waiters);
      release();
      await holding;
      return await work;
    } finally {
      await blocker.$disconnect();
    }
  }

  it('two concurrent handovers of the same driver never claim the same entries (PostgreSQL)', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000, 15_000, 5_000]);

    const results = await withCustodyBlocked(
      tenantId,
      driver.driverId,
      2,
      () =>
        Promise.allSettled([
          handover(tenantId, driver.driverId, 40_000),
          handover(tenantId, driver.driverId, 40_000),
        ]),
    );

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof handover>>> =>
        r.status === 'fulfilled',
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value).toMatchObject({
      expectedCents: 40_000,
      entryCount: 3,
    });
    expect(rejected).toHaveLength(1);
    expect(httpStatusOf(rejected[0].reason)).toBe(422);
    expect(httpCodeOf(rejected[0].reason)).toBe(
      'DRIVER_CASH_NOTHING_TO_HAND_OVER',
    );
    expect(await db.driverCashHandover.count({ where: { tenantId } })).toBe(1);
    const rows = await db.driverCashCustody.findMany({ where: { tenantId } });
    expect(rows.every((row) => row.handoverId === fulfilled[0].value.id)).toBe(
      true,
    );
  });

  it('a stop payment racing a handover: no entry is lost or double-claimed (PostgreSQL)', async () => {
    const tenantId = await newTenant();
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const route = await activeRoute(tenantId, driverId, [20_000, 7_000]);
    await collect(tenantId, driverId, route.routeId, route.stops[0].stopId, {
      method: 'cash',
      amountCents: 20_000,
    });

    // The handover blocks on the row lock; the payment of the second stop
    // commits a NEW custody row meanwhile (inserts take no row lock).
    const [created] = await withCustodyBlocked(tenantId, driverId, 1, () =>
      Promise.all([
        handover(tenantId, driverId, 20_000),
        collect(tenantId, driverId, route.routeId, route.stops[1].stopId, {
          method: 'cash',
          amountCents: 7_000,
        }),
      ]),
    );

    const rows = await db.driverCashCustody.findMany({ where: { tenantId } });
    expect(rows).toHaveLength(2);
    const claimed = rows.filter((row) => row.handoverId === created.id);
    const free = rows.filter((row) => row.handoverId === null);
    // Each row is either in THIS handover or still available — never both,
    // never lost; the handover expects exactly what it claimed.
    expect(claimed.length + free.length).toBe(2);
    expect(created.expectedCents).toBe(
      claimed.reduce((total, row) => total + row.amountCents, 0),
    );
    expect(created.entryCount).toBe(claimed.length);
    const mine = await run(tenantId, driverId, () =>
      driverCash.getMyBalance(driverId),
    );
    expect(mine.pendingCents).toBe(27_000);
    expect(mine.availableCents).toBe(
      free.reduce((total, row) => total + row.amountCents, 0),
    );

    // Everything is eventually handed over exactly once.
    const cashierId = await member(tenantId, 'Carla Cajera');
    const sessionId = await openSession(tenantId, cashierId);
    await receive(tenantId, cashierId, created.id, {
      cashSessionId: sessionId,
      receivedCents: created.expectedCents,
      notes: created.expectedCents === 20_000 ? undefined : 'ajuste',
    });
    if (free.length > 0) {
      const rest = await handover(tenantId, driverId, mine.availableCents);
      await receive(tenantId, cashierId, rest.id, {
        cashSessionId: sessionId,
        receivedCents: rest.expectedCents,
      });
    }
    const movements = await db.cashMovement.findMany({
      where: { tenantId, sessionId, kind: 'DRIVER_HANDOVER' },
    });
    expect(movements.reduce((total, m) => total + m.deltaCents, 0)).toBe(
      27_000,
    );
    expect(
      await db.driverCashCustody.count({
        where: { tenantId, status: 'IN_HANDS' },
      }),
    ).toBe(0);
  });

  it('refund rule: cancelling a driver-collected sale never reduces custody; the entry is flagged', async () => {
    const tenantId = await newTenant();
    const driver = await driverHolding(tenantId, [20_000]);
    await db.sale.update({
      where: { id: driver.stops[0].saleId },
      data: { status: 'CANCELED', canceledAt: new Date() },
    });

    const mine = await run(tenantId, driver.driverId, () =>
      driverCash.getMyBalance(driver.driverId),
    );
    expect(mine.pendingCents).toBe(20_000);
    expect(mine.entries[0]).toMatchObject({
      amountCents: 20_000,
      saleStatus: 'CANCELED',
      flagged: true,
    });
    const managerId = await member(tenantId, 'Gina Gerente');
    const list = await run(tenantId, managerId, () => driverCash.listCustody());
    expect(list.items[0]).toMatchObject({
      pendingCents: 20_000,
      flaggedEntries: 1,
    });
  });

  // ── S13: «El repartidor cobra todo lo de su ruta» (T8) ────────────────

  /** One route of `driverId` with ONE stop whose sale another cashier rang
   *  up; `deliveryMethod: null` is the legacy POS delivery routes accept. */
  async function routeWithCashierSale(
    tenantId: string,
    driverId: string,
    cashierId: string,
    opts: {
      routeStatus?: 'DRAFT' | 'ACTIVE';
      stopStatus?: 'PENDING' | 'SKIPPED';
      deliveryMethod?: 'OWN_ROUTE' | null;
    } = {},
  ): Promise<{ routeId: string; stopId: string; saleId: string }> {
    const routeStatus = opts.routeStatus ?? 'ACTIVE';
    const routeId = randomUUID();
    await db.deliveryRoute.create({
      data: {
        id: routeId,
        tenantId,
        driverUserId: driverId,
        status: routeStatus,
        startedAt: routeStatus === 'ACTIVE' ? new Date() : null,
      },
    });
    const saleId = randomUUID();
    await db.sale.create({
      data: {
        id: saleId,
        tenantId,
        userId: cashierId,
        status: 'CONFIRMED',
        channel: 'POS',
        deliveryMethod: opts.deliveryMethod ?? null,
        fulfillmentMode: 'DELIVERY',
        deliveryStatus: 'PENDING',
        totalCents: 30_000,
        subtotalCents: 30_000,
        paidCents: 0,
        debtCents: 30_000,
        paymentStatus: 'CREDIT',
        folio: `L-${saleId.slice(0, 8)}`,
      },
    });
    const stopId = randomUUID();
    const skipped = opts.stopStatus === 'SKIPPED';
    await db.deliveryRouteStop.create({
      data: {
        id: stopId,
        tenantId,
        routeId,
        saleId,
        sortOrder: 0,
        status: opts.stopStatus ?? 'PENDING',
        activeRouteId: routeId,
        ...(skipped
          ? { skippedReason: 'Cliente ausente', skippedAt: new Date() }
          : {}),
      },
    });
    return { routeId, stopId, saleId };
  }

  const collectAs = (
    tenantId: string,
    userId: string,
    ability: AppAbility,
    routeId: string,
    stopId: string,
    amountCents = 30_000,
  ) =>
    run(tenantId, userId, () =>
      stopPayments.collect(
        { userId, ability },
        routeId,
        stopId,
        { method: 'cash', amountCents },
        randomUUID(),
      ),
    );

  it('S13: the assigned driver collects cash on their stop for a null-deliveryMethod POS sale another cashier rang up; payment and custody are recorded', async () => {
    const tenantId = await newTenant();
    const cashierId = await member(tenantId, 'Carla Cajera');
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const stop = await routeWithCashierSale(tenantId, driverId, cashierId);

    const result = await collectAs(
      tenantId,
      driverId,
      driverAbility(driverId),
      stop.routeId,
      stop.stopId,
    );

    expect(result).toMatchObject({
      routeId: stop.routeId,
      stopId: stop.stopId,
      saleId: stop.saleId,
      paidCents: 30_000,
      debtCents: 0,
      paymentStatus: 'PAID',
    });
    const payments = await db.salePayment.findMany({ where: { tenantId } });
    expect(payments).toEqual([
      expect.objectContaining({
        id: result.paymentIds[0],
        saleId: stop.saleId,
        userId: driverId,
        method: 'CASH',
        amountCents: 30_000,
      }),
    ]);
    const custody = await db.driverCashCustody.findMany({
      where: { tenantId },
    });
    expect(custody).toEqual([
      expect.objectContaining({
        driverUserId: driverId,
        routeId: stop.routeId,
        stopId: stop.stopId,
        saleId: stop.saleId,
        salePaymentId: result.paymentIds[0],
        amountCents: 30_000,
        status: 'IN_HANDS',
      }),
    ]);
  });

  it('S13: a driver of ANOTHER route still gets 403 on that stop (and 422 UNKNOWN_STOP_ID through their own route); nothing is written', async () => {
    const tenantId = await newTenant();
    const cashierId = await member(tenantId, 'Carla Cajera');
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const otherDriverId = await member(tenantId, 'Otto Repartidor');
    const stop = await routeWithCashierSale(tenantId, driverId, cashierId);
    const otherRoute = await routeWithCashierSale(
      tenantId,
      otherDriverId,
      cashierId,
    );

    await expect(
      collectAs(
        tenantId,
        otherDriverId,
        driverAbility(otherDriverId),
        stop.routeId,
        stop.stopId,
      ),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    await expect(
      collectAs(
        tenantId,
        otherDriverId,
        driverAbility(otherDriverId),
        otherRoute.routeId,
        stop.stopId,
      ),
    ).rejects.toMatchObject({ details: { reason: 'UNKNOWN_STOP_ID' } });

    expect(await db.salePayment.count({ where: { tenantId } })).toBe(0);
    expect(await db.driverCashCustody.count({ where: { tenantId } })).toBe(0);
  });

  it('S13: POST /sales/:id/payments (default owner mode) by a non-cashier on the same null-method sale is still 404 SALE_NOT_FOUND', async () => {
    const tenantId = await newTenant();
    const cashierId = await member(tenantId, 'Carla Cajera');
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const stop = await routeWithCashierSale(tenantId, driverId, cashierId);

    // Exactly the controller call: four arguments, no mode.
    await expect(
      run(tenantId, driverId, () =>
        sales.addPayment(
          stop.saleId,
          driverId,
          { method: 'cash', amountCents: 30_000 },
          randomUUID(),
        ),
      ),
    ).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
    expect(await db.salePayment.count({ where: { tenantId } })).toBe(0);
  });

  it('S13 pins: an OWN_ROUTE sale and a route manager collect as before; a SKIPPED stop and a DRAFT route stay rejected', async () => {
    const tenantId = await newTenant();
    const cashierId = await member(tenantId, 'Carla Cajera');
    const driverId = await member(tenantId, 'Rafa Repartidor');
    const managerId = await member(tenantId, 'Gina Gerente');

    const ownRoute = await routeWithCashierSale(tenantId, driverId, cashierId, {
      deliveryMethod: 'OWN_ROUTE',
    });
    await expect(
      collectAs(
        tenantId,
        driverId,
        driverAbility(driverId),
        ownRoute.routeId,
        ownRoute.stopId,
      ),
    ).resolves.toMatchObject({ paymentStatus: 'PAID' });

    const managed = await routeWithCashierSale(tenantId, driverId, cashierId);
    await expect(
      collectAs(
        tenantId,
        managerId,
        managerAbility,
        managed.routeId,
        managed.stopId,
        10_000,
      ),
    ).resolves.toMatchObject({ paidCents: 10_000, debtCents: 20_000 });

    const skipped = await routeWithCashierSale(tenantId, driverId, cashierId, {
      stopStatus: 'SKIPPED',
    });
    await expect(
      collectAs(
        tenantId,
        driverId,
        driverAbility(driverId),
        skipped.routeId,
        skipped.stopId,
      ),
    ).rejects.toMatchObject({ details: { reason: 'STOP_SKIPPED' } });

    const draft = await routeWithCashierSale(tenantId, driverId, cashierId, {
      routeStatus: 'DRAFT',
    });
    await expect(
      collectAs(
        tenantId,
        driverId,
        driverAbility(driverId),
        draft.routeId,
        draft.stopId,
      ),
    ).rejects.toMatchObject({
      details: { reason: 'PAYMENT_ROUTE_NOT_ACTIVE' },
    });

    const paidSales = await db.salePayment.findMany({
      where: { tenantId },
      select: { saleId: true, userId: true },
    });
    expect(paidSales).toHaveLength(2);
    expect(new Set(paidSales.map((p) => p.saleId))).toEqual(
      new Set([ownRoute.saleId, managed.saleId]),
    );
  });
});
