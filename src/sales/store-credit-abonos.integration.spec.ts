/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
/**
 * bot-sale-cancel / S11 follow-ups (owner decisions 2026-12-10;
 * docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §8.4, §13-12, §13-16;
 * docs/frontend-handoff/30-customer-collection.md) against PostgreSQL, over
 * HTTP:
 *
 *   DELETE /customers/:id                409 CUSTOMER_HAS_STORE_CREDIT
 *                                        {balanceCents} while the balance > 0
 *   POST /sales/:id/payments             the fixed `store_credit` tender
 *                                        («Registrar pago»)
 *   POST /customers/:id/collections(/preview)  `store_credit` in «Cobrar
 *                                        todo», combinable with other tenders
 *   cancelling a sale gives back what was paid with store credit through
 *   abonos too (SALE_CANCEL_RESTORE).
 *
 * Same harness as bot-sale-cancel-t4.integration.spec.ts: the REAL
 * ChatbotRequestsModule (→ SalesModule …) and CustomersModule behind the
 * real JWT → tenant → permissions guards.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { createMongoAbility } from '@casl/ability';
import { randomUUID } from 'node:crypto';
import { ClsModule, type ClsService } from 'nestjs-cls';
import request from 'supertest';
import type { AppAbility } from '../auth/authorization/domain/permission';
import { PrismaCashRegisterApplication } from '../cash-register/infrastructure/prisma-cash-register';
import { ChatbotRequestsModule } from '../chatbot-requests/chatbot-requests.module';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../chatbot-api/domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../chatbot-api/infrastructure/prisma-bot-audit-log.repository';
import { CustomersModule } from '../customers/customers.module';
import {
  BotCredentials,
  disconnectWorldPrisma,
  worldPrisma,
} from '../delivery-zones/test-support/delivery-zone-world';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'store-credit-abonos-test-secret';
const PRICE = 50000;
const BANK_DEST = {
  type: 'BANK_TRANSFER',
  clabe: '012180001234567899',
  holderName: 'Rosa Pérez López',
};
const MANAGER_GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:delete',
  'Sale:update',
  'Customer:read',
  'Customer:update',
  'Customer:delete',
  'SaleRefund:read',
  'SaleRefund:update',
  'CustomerStoreCredit:read',
  'CustomerStoreCredit:update',
];
const CLERK_GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Customer:read',
];

d('store credit on abonos and customer delete guard (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const credentials = new BotCredentials();
  const audit = { append: jest.fn(() => Promise.resolve()) };
  const jwt = new JwtService({
    secret: JWT_SECRET,
    signOptions: { expiresIn: '1h' },
  });
  let app: INestApplication;
  const tenantIds: string[] = [];
  const userIds: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
              BOT_SHIPPING_CHARGE_MAX_CENTS: 50000,
              JWT_SECRET,
              JWT_REFRESH_SECRET: 'store-credit-abonos-test-refresh',
              SPACES_BUCKET: 'unused',
              SPACES_ENDPOINT: 'https://unused.invalid',
              SPACES_REGION: 'unused',
              SPACES_ACCESS_KEY_ID: 'unused',
              SPACES_SECRET_ACCESS_KEY: 'unused',
              SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
              SPACES_UPLOAD_MAX_MB: '5',
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
        ChatbotRequestsModule,
        CustomersModule,
      ],
    })
      .overrideProvider(SERVICE_CREDENTIAL_REPOSITORY)
      .useValue(credentials.repository)
      .overrideProvider(BOT_AUDIT_LOG_REPOSITORY)
      .useValue(audit)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new PrismaExceptionFilter(),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (tenantIds.length > 0) {
      await prisma.outboxEvent.deleteMany({
        where: { tenantId: { in: tenantIds } },
      });
      await prisma.notification.deleteMany({
        where: { tenantId: { in: tenantIds } },
      });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await disconnectWorldPrisma();
  });

  async function user(tenantId: string, name: string, grants: string[]) {
    const userId = randomUUID();
    userIds.push(userId);
    await prisma.user.create({
      data: {
        id: userId,
        name,
        email: `${userId}@sc-abonos.invalid`,
        hashedPassword: 'unused-test-fixture',
      },
    });
    const role = await prisma.role.create({
      data: { tenantId, name: `${name} ${userId}` },
    });
    for (const grant of grants) {
      const [subject, action] = grant.split(':');
      const permission = await prisma.permission.upsert({
        where: { subject_action: { subject, action } },
        update: {},
        create: { subject, action, description: `${action} ${subject}` },
      });
      await prisma.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    await prisma.tenantMembership.create({
      data: { tenantId, userId, roleId: role.id },
    });
    const token = jwt.sign({
      sub: userId,
      email: `${userId}@sc-abonos.invalid`,
      tenantId,
      tenantSlug: `sc-abonos-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, token };
  }

  async function sucursal() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: { id: tenantId, name: 'Centro', slug: `sc-abonos-${tenantId}` },
    });
    const cashier = await user(tenantId, 'Bot cashier', []);
    const manager = await user(tenantId, 'Gerente', MANAGER_GRANTS);
    const clerk = await user(tenantId, 'Cajero', CLERK_GRANTS);
    const customerId = randomUUID();
    await prisma.customer.create({
      data: {
        id: customerId,
        tenantId,
        firstName: 'Rosa',
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone: `5515${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
      },
    });
    return {
      tenantId,
      cashierUserId: cashier.userId,
      manager,
      clerk,
      customerId,
    };
  }
  type Sucursal = Awaited<ReturnType<typeof sucursal>>;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => `Bearer ${token}`;

  const adjust = (s: Sucursal, amountCents: number) =>
    http()
      .post(`/customers/${s.customerId}/store-credit/adjustments`)
      .set('Authorization', bearer(s.manager.token))
      .set('Idempotency-Key', randomUUID())
      .send({ amountCents, reason: 'Saldo de prueba' })
      .expect(200);

  const balanceOf = async (customerId: string) =>
    (
      await prisma.customer.findUniqueOrThrow({
        where: { id: customerId },
        select: { storeCreditBalanceCents: true },
      })
    ).storeCreditBalanceCents;

  const ledgerOf = (customerId: string) =>
    prisma.customerStoreCreditMovement.findMany({
      where: { customerId },
      orderBy: { seq: 'asc' },
    });

  /** A CONFIRMED ONLINE sale (any staff may collect it) on credit. */
  async function creditSale(
    s: Sucursal,
    opts: { withCustomer?: boolean; dueDate?: Date; totalCents?: number } = {},
  ): Promise<string> {
    const id = randomUUID();
    const total = opts.totalCents ?? PRICE;
    await prisma.sale.create({
      data: {
        id,
        tenantId: s.tenantId,
        userId: s.cashierUserId,
        customerId: opts.withCustomer === false ? null : s.customerId,
        status: 'CONFIRMED',
        channel: 'ONLINE',
        fulfillmentMode: 'PICKUP',
        deliveryStatus: 'PENDING',
        paymentStatus: 'CREDIT',
        subtotalCents: total,
        totalCents: total,
        debtCents: total,
        paidCents: 0,
        confirmedAt: new Date(),
        dueDate: opts.dueDate ?? null,
        folio: `A-${id.slice(0, 8)}`,
      },
    });
    return id;
  }

  const pay = (
    token: string,
    saleId: string,
    body: Record<string, unknown>,
    key = randomUUID(),
  ) =>
    http()
      .post(`/sales/${saleId}/payments`)
      .set('Authorization', bearer(token))
      .set('Idempotency-Key', key)
      .send(body);

  /** The real cash application on a tenant-scoped client (outside HTTP). */
  function cashApp(tenantId: string) {
    const store = new Map<string, unknown>([
      ['tenantId', tenantId],
      ['isSuperAdmin', false],
    ]);
    const cls = {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
    } as unknown as ClsService<TenantClsStore>;
    return new PrismaCashRegisterApplication(
      new TenantPrismaService(
        prisma as unknown as ConstructorParameters<
          typeof TenantPrismaService
        >[0],
        cls,
      ),
    );
  }

  const cashActor = (userId: string) => ({
    userId,
    ability: createMongoAbility<AppAbility>([
      { action: 'manage', subject: 'all' },
    ]),
  });

  async function openSession(tenantId: string, userId: string) {
    const cash = cashApp(tenantId);
    const actor = cashActor(userId);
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
        openingCents: 0,
        openingConfirmed: true,
      },
      randomUUID(),
    );
    return (opened.session as { id: string }).id;
  }

  // ─────────────────────────────────────────────── customer delete guard ──

  describe('DELETE /customers/:id while the customer has store credit (§13-16)', () => {
    it('409 CUSTOMER_HAS_STORE_CREDIT {balanceCents} and nothing deleted; once the balance is 0 the delete works', async () => {
      const s = await sucursal();
      await adjust(s, 12500);

      const res = await http()
        .delete(`/customers/${s.customerId}`)
        .set('Authorization', bearer(s.manager.token))
        .expect(409);
      expect(res.body).toMatchObject({
        statusCode: 409,
        error: 'CUSTOMER_HAS_STORE_CREDIT',
        balanceCents: 12500,
        details: { balanceCents: 12500 },
      });
      expect(typeof res.body.message).toBe('string');
      expect(await prisma.customer.count({ where: { id: s.customerId } })).toBe(
        1,
      );
      expect(await balanceOf(s.customerId)).toBe(12500);

      await adjust(s, -12500);
      await http()
        .delete(`/customers/${s.customerId}`)
        .set('Authorization', bearer(s.manager.token))
        .expect(204);
      expect(await prisma.customer.count({ where: { id: s.customerId } })).toBe(
        0,
      );
    });
  });

  // ─────────────────────────────────────────── POST /sales/:id/payments ──

  describe('«Registrar pago» with store_credit (§13-12)', () => {
    it('partial abono with store credit + cash: SALE_DEBIT movement, STORE_CREDIT payment row, only the cash in the session', async () => {
      const s = await sucursal();
      await adjust(s, 20000);
      const saleId = await creditSale(s);
      const sessionId = await openSession(s.tenantId, s.clerk.userId);

      const res = await pay(s.clerk.token, saleId, {
        payments: [
          { method: 'store_credit', amountCents: 15000 },
          { method: 'cash', amountCents: 5000 },
        ],
        cashSessionId: sessionId,
      }).expect(201);
      expect(res.body).toMatchObject({
        saleId,
        paidCents: 20000,
        debtCents: PRICE - 20000,
        paymentStatus: 'PARTIAL',
        storeCreditAppliedCents: 15000,
        storeCreditBalanceCents: 5000,
      });
      expect(await balanceOf(s.customerId)).toBe(5000);
      expect((await ledgerOf(s.customerId)).at(-1)).toMatchObject({
        type: 'SALE_DEBIT',
        amountCents: -15000,
        balanceAfterCents: 5000,
        saleId,
        byUserId: s.clerk.userId,
      });
      const payments = await prisma.salePayment.findMany({ where: { saleId } });
      expect(payments.map((p) => [p.method, p.amountCents]).sort()).toEqual(
        [
          ['CASH', 5000],
          ['STORE_CREDIT', 15000],
        ].sort(),
      );
      const cash = await prisma.cashMovement.findMany({
        where: { sessionId },
      });
      expect(cash.map((m) => [m.method, m.deltaCents])).toEqual([
        ['CASH', 5000],
      ]);
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: saleId },
      });
      expect(sale).toMatchObject({
        paidCents: 20000,
        debtCents: PRICE - 20000,
      });
    });

    it('a store credit abono that pays the whole debt; a replay does not debit twice', async () => {
      const s = await sucursal();
      await adjust(s, PRICE + 1000);
      const saleId = await creditSale(s);
      const key = randomUUID();
      const body = { method: 'store_credit', amountCents: PRICE };
      const first = await pay(s.clerk.token, saleId, body, key).expect(201);
      expect(first.body).toMatchObject({
        paymentStatus: 'PAID',
        debtCents: 0,
      });
      await pay(s.clerk.token, saleId, body, key).expect(201);
      expect(await balanceOf(s.customerId)).toBe(1000);
      expect(
        (await ledgerOf(s.customerId)).filter((m) => m.type === 'SALE_DEBIT'),
      ).toHaveLength(1);
    });

    it('refusals write nothing: above the balance, above the debt, a sale without customer, with paymentMethodId, on the pickup handover', async () => {
      const s = await sucursal();
      await adjust(s, 8000);
      const saleId = await creditSale(s, { totalCents: 10000 });

      const r1 = await pay(s.clerk.token, saleId, {
        payments: [
          { method: 'store_credit', amountCents: 8001 },
          { method: 'cash', amountCents: 1000 },
        ],
      }).expect(422);
      expect(r1.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 8000,
        details: { availableCents: 8000 },
      });

      await adjust(s, 5000);
      const r2 = await pay(s.clerk.token, saleId, {
        method: 'store_credit',
        amountCents: 10001,
      }).expect(422);
      expect(r2.body.error).toBe('PAYMENT_EXCEEDS_DEBT');

      const noCustomer = await creditSale(s, { withCustomer: false });
      const r3 = await pay(s.clerk.token, noCustomer, {
        method: 'store_credit',
        amountCents: 1000,
      }).expect(422);
      expect(r3.body.error).toBe('STORE_CREDIT_CUSTOMER_REQUIRED');

      const r4 = await pay(s.clerk.token, saleId, {
        method: 'store_credit',
        amountCents: 1000,
        paymentMethodId: randomUUID(),
      }).expect(422);
      expect(r4.body.error).toBe('PAYMENT_METHOD_NOT_SUPPORTED');

      // The pickup handover shares the tender DTO but not store credit.
      const r5 = await http()
        .post(`/sales/${saleId}/handover`)
        .set('Authorization', bearer(s.clerk.token))
        .set('Idempotency-Key', randomUUID())
        .send({ payments: [{ method: 'store_credit', amountCents: 10000 }] })
        .expect(422);
      expect(r5.body.error).toBe('PAYMENT_METHOD_NOT_SUPPORTED');

      expect(await balanceOf(s.customerId)).toBe(13000);
      expect(
        await prisma.salePayment.count({
          where: { saleId: { in: [saleId, noCustomer] } },
        }),
      ).toBe(0);
      expect(
        (await ledgerOf(s.customerId)).filter((m) => m.type === 'SALE_DEBIT'),
      ).toHaveLength(0);
    });

    it('two concurrent abonos cannot spend the same balance', async () => {
      const s = await sucursal();
      await adjust(s, 10000);
      const a = await creditSale(s);
      const b = await creditSale(s);
      const results = await Promise.all([
        pay(s.clerk.token, a, { method: 'store_credit', amountCents: 8000 }),
        pay(s.clerk.token, b, { method: 'store_credit', amountCents: 8000 }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
      expect(await balanceOf(s.customerId)).toBe(2000);
    });

    it('cancelling the sale gives back what was paid with store credit through abonos (SALE_CANCEL_RESTORE); only the rest is pending', async () => {
      const s = await sucursal();
      await adjust(s, 30000);
      const saleId = await creditSale(s);
      await pay(s.clerk.token, saleId, {
        method: 'store_credit',
        amountCents: 20000,
      }).expect(201);
      await pay(s.clerk.token, saleId, {
        method: 'transfer',
        amountCents: 5000,
      }).expect(201);
      await pay(s.clerk.token, saleId, {
        method: 'store_credit',
        amountCents: 10000,
      }).expect(201);
      expect(await balanceOf(s.customerId)).toBe(0);

      const res = await http()
        .post(`/sales/${saleId}/cancel`)
        .set('Authorization', bearer(s.manager.token))
        .send({ reason: 'OUT_OF_STOCK', refundDestination: BANK_DEST });
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      expect(res.body.refund).toMatchObject({
        grossCents: 35000,
        netCents: 35000,
        remainingCents: 5000,
      });
      const refund = await prisma.saleRefund.findFirstOrThrow({
        where: { saleId },
        include: { settlements: true },
      });
      expect(refund.settledCents).toBe(30000);
      expect(refund.settlements.map((x) => [x.method, x.amountCents])).toEqual([
        ['STORE_CREDIT', 30000],
      ]);
      expect(await balanceOf(s.customerId)).toBe(30000);
      expect((await ledgerOf(s.customerId)).at(-1)).toMatchObject({
        type: 'SALE_CANCEL_RESTORE',
        amountCents: 30000,
        saleId,
      });
    });
  });

  // ───────────────────────────────────────────────────── «Cobrar todo» ──

  describe('«Cobrar todo» with store_credit (doc 30)', () => {
    const preview = (s: Sucursal, body: Record<string, unknown>) =>
      http()
        .post(`/customers/${s.customerId}/collections/preview`)
        .set('Authorization', bearer(s.clerk.token))
        .send(body);
    const collect = (s: Sucursal, body: Record<string, unknown>) =>
      http()
        .post(`/customers/${s.customerId}/collections`)
        .set('Authorization', bearer(s.clerk.token))
        .set('Idempotency-Key', randomUUID())
        .send(body);

    it('store credit + cash over two sales: one SALE_DEBIT per sale, STORE_CREDIT rows, the session gets the cash only; the receipt read parses it', async () => {
      const s = await sucursal();
      await adjust(s, 70000);
      const older = await creditSale(s, {
        dueDate: new Date('2026-12-01T12:00:00.000Z'),
      });
      const newer = await creditSale(s, {
        dueDate: new Date('2026-12-20T12:00:00.000Z'),
      });
      const sessionId = await openSession(s.tenantId, s.clerk.userId);
      const payments = [
        { method: 'store_credit', amountCents: 70000 },
        { method: 'cash', amountCents: 40000 },
      ];

      const pv = await preview(s, { payments }).expect(200);
      expect(pv.body).toMatchObject({
        debtCents: 2 * PRICE,
        tenderedCents: 110000,
        appliedCents: 2 * PRICE,
        changeDueCents: 10000,
      });

      const res = await collect(s, {
        payments,
        cashSessionId: sessionId,
      }).expect(201);
      expect(res.body).toMatchObject({
        appliedCents: 2 * PRICE,
        changeDueCents: 10000,
        remainingCustomerDebtCents: 0,
      });
      expect(res.body.payments.map((p: any) => p.method)).toEqual([
        'store_credit',
        'cash',
      ]);
      expect(await balanceOf(s.customerId)).toBe(0);
      const debits = (await ledgerOf(s.customerId)).filter(
        (m) => m.type === 'SALE_DEBIT',
      );
      expect(debits.map((m) => [m.saleId, m.amountCents])).toEqual([
        [older, -PRICE],
        [newer, -20000],
      ]);
      const rows = await prisma.salePayment.findMany({
        where: { saleId: { in: [older, newer] } },
      });
      expect(
        rows.map((p) => [p.saleId, p.method, p.amountCents]).sort(),
      ).toEqual(
        [
          [older, 'STORE_CREDIT', PRICE],
          [newer, 'STORE_CREDIT', 20000],
          [newer, 'CASH', 30000],
        ].sort(),
      );
      const cash = await prisma.cashMovement.findMany({
        where: { sessionId },
      });
      expect(cash.every((m) => m.method === 'CASH')).toBe(true);
      // +40000 tendered cash − 10000 change = 30000 applied cash.
      expect(cash.reduce((sum, m) => sum + m.deltaCents, 0)).toBe(30000);

      const read = await http()
        .get(`/collections/${res.body.collectionId}`)
        .set('Authorization', bearer(s.clerk.token))
        .expect(200);
      expect(read.body.payments.map((p: any) => p.method)).toEqual([
        'store_credit',
        'cash',
      ]);
    });

    it('refusals: above the balance (preview and apply), with paymentMethodId; nothing written', async () => {
      const s = await sucursal();
      await adjust(s, 5000);
      const saleId = await creditSale(s);
      const sessionId = await openSession(s.tenantId, s.clerk.userId);
      const payments = [{ method: 'store_credit', amountCents: 5001 }];

      const pv = await preview(s, { payments }).expect(422);
      expect(pv.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 5000,
      });
      const ap = await collect(s, {
        payments,
        cashSessionId: sessionId,
      }).expect(422);
      expect(ap.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 5000,
        details: { availableCents: 5000 },
      });
      const withId = await collect(s, {
        payments: [
          {
            method: 'store_credit',
            amountCents: 1000,
            paymentMethodId: randomUUID(),
          },
        ],
        cashSessionId: sessionId,
      }).expect(422);
      expect(withId.body.error).toBe('PAYMENT_METHOD_NOT_SUPPORTED');

      expect(await balanceOf(s.customerId)).toBe(5000);
      expect(await prisma.salePayment.count({ where: { saleId } })).toBe(0);
      expect(
        await prisma.saleCollection.count({
          where: { customerId: s.customerId },
        }),
      ).toBe(0);
    });
  });
  // ──────────────────────── cash session detail: card tenders (FE report) ──

  describe('card tenders in the cash session (store-credit-followups, doc 30 §10)', () => {
    it("POS charge, «Registrar pago» and «Cobrar todo» by card are each a SALE_PAYMENT card movement; the cashier's own read is blind (movements []) until declaring; the card channel comes from those movements", async () => {
      const s = await sucursal();
      const sessionId = await openSession(s.tenantId, s.clerk.userId);

      // 1. POS charge by card of a 1000-cent draft.
      const productId = randomUUID();
      await prisma.product.create({
        data: {
          id: productId,
          tenantId: s.tenantId,
          name: 'Croquetas',
          quantity: 10,
          useStock: true,
        },
      });
      const draftId = randomUUID();
      await prisma.sale.create({
        data: {
          id: draftId,
          tenantId: s.tenantId,
          userId: s.clerk.userId,
          status: 'DRAFT',
        },
      });
      await prisma.saleItem.create({
        data: {
          tenantId: s.tenantId,
          saleId: draftId,
          productId,
          productName: 'Croquetas',
          quantity: 1,
          unitPriceCents: 1000,
          priceSource: 'CUSTOM',
          customPriceCents: 1000,
        },
      });
      await http()
        .post(`/sales/drafts/${draftId}/charge`)
        .set('Authorization', bearer(s.clerk.token))
        .set('Idempotency-Key', randomUUID())
        .send({
          cashSessionId: sessionId,
          payments: [{ method: 'card_debit', amountCents: 1000 }],
        })
        .expect(201);

      // 2. «Registrar pago» by card that pays a 2000-cent credit sale.
      const abono = await creditSale(s, { totalCents: 2000 });
      await pay(s.clerk.token, abono, {
        payments: [{ method: 'card_debit', amountCents: 2000 }],
        cashSessionId: sessionId,
      }).expect(201);

      // 3. «Cobrar todo» by card for the customer's remaining debt ($149).
      await creditSale(s, { totalCents: 14900 });
      await http()
        .post(`/customers/${s.customerId}/collections`)
        .set('Authorization', bearer(s.clerk.token))
        .set('Idempotency-Key', randomUUID())
        .send({
          payments: [{ method: 'card_debit', amountCents: 14900 }],
          cashSessionId: sessionId,
          expectedDebtCents: 14900,
        })
        .expect(201);

      const cash = cashApp(s.tenantId);
      const sorted = (doc: any) =>
        (doc.movements as any[])
          .map((m) => [m.kind, m.method, m.deltaCents, m.sourceType])
          .sort((a, b) => a[2] - b[2]);
      const expected = [
        ['SALE_PAYMENT', 'CARD_DEBIT', 1000, 'PAYMENT'],
        ['SALE_PAYMENT', 'CARD_DEBIT', 2000, 'PAYMENT'],
        ['SALE_PAYMENT', 'CARD_DEBIT', 14900, 'PAYMENT'],
      ];

      // The session's own cashier, before declaring: the blind count hides
      // every movement (cash or not) and the expected values.
      const own = await cash.query(cashActor(s.clerk.userId), {
        kind: 'SESSION',
        id: sessionId,
      });
      expect((own.session as any).blind).toBe(true);
      expect(own.movements).toEqual([]);
      expect(own.channelSnapshot).toBeNull();

      // Anyone else with audit visibility sees the three card movements.
      const audit = await cash.query(cashActor(s.manager.userId), {
        kind: 'SESSION',
        id: sessionId,
      });
      expect((audit.session as any).blind).toBe(false);
      expect(sorted(audit)).toEqual(expected);

      // Starting the count freezes the expected channels from the movements:
      // the cashier learns the card channel to declare (no amounts).
      await cash.execute(
        cashActor(s.clerk.userId),
        { kind: 'START_COUNT', sessionId },
        randomUUID(),
      );
      const counting = await cash.query(cashActor(s.clerk.userId), {
        kind: 'SESSION',
        id: sessionId,
      });
      expect(counting.movements).toEqual([]);
      expect(
        (counting.requiredChannels as any[]).map((c) => c.method).sort(),
      ).toEqual(['CARD_DEBIT', 'CASH']);
      const frozen = await cash.query(cashActor(s.manager.userId), {
        kind: 'SESSION',
        id: sessionId,
      });
      expect(
        (frozen.channelSnapshot as any[]).map((c) => [
          c.method,
          c.expectedCents,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['CASH', 0],
          ['CARD_DEBIT', 1000 + 2000 + 14900],
        ]),
      );
    });
  });
});
