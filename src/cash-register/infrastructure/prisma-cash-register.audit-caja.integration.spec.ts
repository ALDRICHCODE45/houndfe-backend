/**
 * audit-fixes-backend W2 (caja) over real PostgreSQL:
 *   - CAJA-11: GET session movements carry `saleId`/`saleFolio` resolved
 *     from the real `sale_payments` / `sales` rows, and the cut freezes the
 *     session sales and manual movements;
 *   - CAJA-08: the cut freezes every declaration note revision;
 *   - CAJA-14: the RECEIVED_HANDOVERS query lists what the actor received.
 */
import { randomUUID } from 'node:crypto';
import { createMongoAbility } from '@casl/ability';
import type { PrismaClient } from '@prisma/client';
import type { ClsService } from 'nestjs-cls';
import {
  BASELINE_TENANT_ID,
  disconnectIntegrationPrisma,
  integrationPrisma,
  resetAndSeedBaseline,
} from '../../../test/integration/reset-db';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import type { CashActor } from '../cash-application.port';
import { PrismaCashRegisterApplication } from './prisma-cash-register';

const TENANT = BASELINE_TENANT_ID;

describe('cash audit fixes CAJA-08/11/14 (PostgreSQL)', () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = integrationPrisma();
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetAndSeedBaseline();
  });

  afterAll(async () => {
    await resetAndSeedBaseline();
    await disconnectIntegrationPrisma();
  });

  function application(): PrismaCashRegisterApplication {
    const store = new Map<string, unknown>([
      ['tenantId', TENANT],
      ['isSuperAdmin', false],
    ]);
    // SAFETY: TenantPrismaService uses only get/set on the CLS store.
    const cls = {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
    } as unknown as ClsService<TenantClsStore>;
    // SAFETY: PrismaService extends PrismaClient; no Nest lifecycle needed.
    const tenant = new TenantPrismaService(
      prisma as unknown as ConstructorParameters<typeof TenantPrismaService>[0],
      cls,
    );
    return new PrismaCashRegisterApplication(tenant);
  }

  async function member(name: string): Promise<CashActor> {
    const userId = randomUUID();
    await prisma.user.create({
      data: {
        id: userId,
        email: `${userId}@audit-caja.invalid`,
        name,
        hashedPassword: 'not-a-password',
      },
    });
    const role = await prisma.role.create({
      data: { name: `role-${randomUUID()}`, tenantId: TENANT },
    });
    await prisma.tenantMembership.create({
      data: { tenantId: TENANT, userId, roleId: role.id },
    });
    return {
      userId,
      ability: createMongoAbility<AppAbility>([
        { action: 'manage', subject: 'all' },
      ]),
    };
  }

  it('resolves movement sales, freezes sales + every declaration note, and lists received handovers', async () => {
    const cashier = await member('Audit Cajero');
    const supervisor = await member('Audit Supervisor');
    const register = await prisma.cashRegister.create({
      data: { tenantId: TENANT, name: `Audit Caja ${randomUUID()}` },
    });
    const session = await prisma.cashSession.create({
      data: {
        tenantId: TENANT,
        registerId: register.id,
        cashierUserId: cashier.userId,
        openingCents: 0,
        status: 'SUBMITTED',
        openedAt: new Date('2026-12-05T14:00:00.000Z'),
        frozenAt: new Date('2026-12-05T20:00:00.000Z'),
        submittedAt: new Date('2026-12-05T20:05:00.000Z'),
        drawerReleasedAt: new Date('2026-12-05T20:10:00.000Z'),
        expectedJson: {
          cashExpectedCents: 32400,
          frozenAt: '2026-12-05T20:00:00.000Z',
          channels: [
            {
              channelKey: 'CASH',
              channelLabel: 'Efectivo',
              method: 'CASH',
              expectedCents: 32400,
            },
          ],
        },
      },
    });
    const sale = await prisma.sale.create({
      data: {
        tenantId: TENANT,
        userId: cashier.userId,
        status: 'CONFIRMED',
        channel: 'POS',
        folio: 'A-202612-000011',
      },
    });
    const payment = await prisma.salePayment.create({
      data: {
        tenantId: TENANT,
        saleId: sale.id,
        method: 'CASH',
        amountCents: 20000,
      },
    });
    const base = {
      tenantId: TENANT,
      sessionId: session.id,
      method: 'CASH' as const,
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      actorUserId: cashier.userId,
    };
    await prisma.cashMovement.createMany({
      data: [
        {
          ...base,
          kind: 'SALE_PAYMENT',
          deltaCents: 20000,
          sourceType: 'PAYMENT',
          sourceId: payment.id,
          occurredAt: new Date('2026-12-05T15:00:00.000Z'),
        },
        {
          ...base,
          kind: 'SALE_CHANGE',
          deltaCents: -7600,
          sourceType: 'SALE',
          sourceId: sale.id,
          occurredAt: new Date('2026-12-05T15:00:00.000Z'),
        },
        {
          ...base,
          kind: 'CASH_IN',
          deltaCents: 20000,
          sourceType: 'MANUAL',
          sourceId: randomUUID(),
          reason: 'Cambio adicional del banco',
          occurredAt: new Date('2026-12-05T16:00:00.000Z'),
        },
      ],
    });
    const lines = [{ channelKey: 'CASH', amountCents: 32400 }];
    await prisma.cashCount.createMany({
      data: [
        {
          tenantId: TENANT,
          sessionId: session.id,
          kind: 'DECLARATION',
          revision: 1,
          actorUserId: cashier.userId,
          linesJson: lines,
          notes: 'Nota original',
          createdAt: new Date('2026-12-05T20:05:00.000Z'),
        },
        {
          tenantId: TENANT,
          sessionId: session.id,
          kind: 'DECLARATION',
          revision: 2,
          actorUserId: cashier.userId,
          linesJson: lines,
          notes: 'Nota posterior',
          createdAt: new Date('2026-12-05T20:06:00.000Z'),
        },
        {
          tenantId: TENANT,
          sessionId: session.id,
          kind: 'VERIFICATION',
          revision: 1,
          actorUserId: supervisor.userId,
          linesJson: lines,
        },
      ],
    });
    await prisma.cashHandover.create({
      data: {
        tenantId: TENANT,
        sourceSessionId: session.id,
        kind: 'WITHDRAWAL',
        recipientUserId: supervisor.userId,
        createdByUserId: cashier.userId,
        declaredCents: 32400,
        receivedCents: 32400,
        receivedAt: new Date('2026-12-05T20:08:00.000Z'),
        receivedByUserId: supervisor.userId,
        createdAt: new Date('2026-12-05T20:07:00.000Z'),
      },
    });
    const app = application();

    const detail = await app.query(supervisor, {
      kind: 'SESSION',
      id: session.id,
    });
    const movements = detail.movements as Array<Record<string, unknown>>;
    expect(
      movements.map((m) => [m.kind, m.saleId ?? null, m.saleFolio ?? null]),
    ).toEqual([
      ['SALE_PAYMENT', sale.id, 'A-202612-000011'],
      ['SALE_CHANGE', sale.id, 'A-202612-000011'],
      ['CASH_IN', null, null],
    ]);

    const received = await app.query(supervisor, {
      kind: 'RECEIVED_HANDOVERS',
      page: { page: 1, limit: 25 },
    });
    expect(received.total).toBe(1);
    expect((received.items as Array<Record<string, unknown>>)[0]).toMatchObject(
      {
        kind: 'WITHDRAWAL',
        receivedCents: 32400,
        senderDisplayName: 'Audit Cajero',
        sourceRegisterName: register.name,
      },
    );

    const closed = await app.execute(
      supervisor,
      { kind: 'CLOSE', sessionId: session.id },
      `close-${randomUUID()}`,
    );
    const snapshot = closed.snapshot as Record<string, unknown>;
    expect(snapshot.sales).toEqual([
      expect.objectContaining({
        saleId: sale.id,
        saleFolio: 'A-202612-000011',
        paymentsCents: 20000,
        changeCents: 7600,
        cashNetCents: 12400,
      }),
    ]);
    expect(snapshot.manualMovements).toEqual([
      expect.objectContaining({
        kind: 'CASH_IN',
        deltaCents: 20000,
        actorName: 'Audit Cajero',
      }),
    ]);
    expect(
      (snapshot.declarationNoteHistory as Array<Record<string, unknown>>).map(
        (entry) => entry.notes,
      ),
    ).toEqual(['Nota original', 'Nota posterior']);
  }, 60_000);

  it('SMOKE-03: marks a cancelled sale with its pending refund in the cut, cash math unchanged', async () => {
    const cashier = await member('Audit Cajero');
    const supervisor = await member('Audit Supervisor');
    const register = await prisma.cashRegister.create({
      data: { tenantId: TENANT, name: `Audit Caja ${randomUUID()}` },
    });
    // Cash: +200.00 paid, −50.00 refund settled here → 150.00 expected.
    const session = await prisma.cashSession.create({
      data: {
        tenantId: TENANT,
        registerId: register.id,
        cashierUserId: cashier.userId,
        openingCents: 0,
        status: 'SUBMITTED',
        openedAt: new Date('2026-12-05T14:00:00.000Z'),
        frozenAt: new Date('2026-12-05T20:00:00.000Z'),
        submittedAt: new Date('2026-12-05T20:05:00.000Z'),
        drawerReleasedAt: new Date('2026-12-05T20:10:00.000Z'),
        expectedJson: {
          cashExpectedCents: 15000,
          frozenAt: '2026-12-05T20:00:00.000Z',
          channels: [
            {
              channelKey: 'CASH',
              channelLabel: 'Efectivo',
              method: 'CASH',
              expectedCents: 15000,
            },
          ],
        },
      },
    });
    const sale = await prisma.sale.create({
      data: {
        tenantId: TENANT,
        userId: cashier.userId,
        status: 'CANCELED',
        channel: 'POS',
        folio: 'A-202612-000028',
        canceledAt: new Date('2026-12-05T16:00:00.000Z'),
        cancelReason: 'CUSTOMER_REQUEST',
      },
    });
    const payment = await prisma.salePayment.create({
      data: {
        tenantId: TENANT,
        saleId: sale.id,
        method: 'CASH',
        amountCents: 20000,
      },
    });
    const refund = await prisma.saleRefund.create({
      data: {
        tenantId: TENANT,
        saleId: sale.id,
        salePaymentId: payment.id,
        method: 'CASH',
        amountCents: 20000,
        reason: 'CUSTOMER_REQUEST',
        settledCents: 5000,
      },
    });
    const settlement = await prisma.saleRefundSettlement.create({
      data: {
        tenantId: TENANT,
        saleRefundId: refund.id,
        settledByUserId: cashier.userId,
        amountCents: 5000,
        method: 'CASH',
        settledAt: new Date('2026-12-05T16:05:00.000Z'),
      },
    });
    const base = {
      tenantId: TENANT,
      sessionId: session.id,
      method: 'CASH' as const,
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      actorUserId: cashier.userId,
    };
    await prisma.cashMovement.createMany({
      data: [
        {
          ...base,
          kind: 'SALE_PAYMENT',
          deltaCents: 20000,
          sourceType: 'PAYMENT',
          sourceId: payment.id,
          occurredAt: new Date('2026-12-05T15:00:00.000Z'),
        },
        {
          ...base,
          kind: 'REFUND_SETTLEMENT',
          deltaCents: -5000,
          sourceType: 'REFUND',
          sourceId: settlement.id,
          occurredAt: new Date('2026-12-05T16:05:00.000Z'),
        },
      ],
    });
    const lines = [{ channelKey: 'CASH', amountCents: 15000 }];
    await prisma.cashCount.createMany({
      data: [
        {
          tenantId: TENANT,
          sessionId: session.id,
          kind: 'DECLARATION',
          revision: 1,
          actorUserId: cashier.userId,
          linesJson: lines,
        },
        {
          tenantId: TENANT,
          sessionId: session.id,
          kind: 'VERIFICATION',
          revision: 1,
          actorUserId: supervisor.userId,
          linesJson: lines,
        },
      ],
    });
    await prisma.cashHandover.create({
      data: {
        tenantId: TENANT,
        sourceSessionId: session.id,
        kind: 'WITHDRAWAL',
        recipientUserId: supervisor.userId,
        createdByUserId: cashier.userId,
        declaredCents: 15000,
        receivedCents: 15000,
        receivedAt: new Date('2026-12-05T20:08:00.000Z'),
        receivedByUserId: supervisor.userId,
        createdAt: new Date('2026-12-05T20:07:00.000Z'),
      },
    });

    const closed = await application().execute(
      supervisor,
      { kind: 'CLOSE', sessionId: session.id },
      `close-${randomUUID()}`,
    );
    const snapshot = closed.snapshot as Record<string, unknown>;

    expect(snapshot.sales).toEqual([
      {
        saleId: sale.id,
        saleFolio: 'A-202612-000028',
        paymentsCents: 20000,
        changeCents: 0,
        refundsCents: 5000,
        cashNetCents: 15000,
        firstOccurredAt: '2026-12-05T15:00:00.000Z',
        saleStatus: 'CANCELED',
        pendingRefundCents: 15000,
      },
    ]);
    // Regression: the money is counted exactly as before (frozen expected).
    expect(snapshot).toMatchObject({
      openingCents: 0,
      expectedCents: 15000,
      declaredCents: 15000,
      verifiedCents: 15000,
    });
  }, 60_000);
});
