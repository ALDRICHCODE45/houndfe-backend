/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
/**
 * bot-sale-cancel / T4 (S11 store credit, owner L5;
 * docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §5.1, §5.5, §7, §8,
 * §10; docs/chatbot-handoff/sale-cancel-bot-contract.md §4.3, §4.6, §8)
 * against PostgreSQL, over HTTP:
 *
 *   POST /customers/:id/store-credit/adjustments  update:CustomerStoreCredit,
 *                                                 reason, Idempotency-Key
 *   GET  /customers/:id/store-credit/movements    read:CustomerStoreCredit
 *   storeCreditBalanceCents on GET /customers/:id, the listing, drafts,
 *   the sale detail and the bot's by-phone read
 *   POST /sales/drafts/:id/charge                 the fixed `store_credit` tender
 *   POST /chatbot-api/checkouts                   sale.storeCreditCents
 *   STORE_CREDIT refund destination (bot / POS / approval / PATCH) settles at
 *   once; cancelling a sale paid with store credit gives that part back
 *   T3 verifier follow-ups: refund.settled when PATCH deductions leaves the net
 *   at exactly what was settled; a bank_transfer settlement bound to a cash
 *   session is a `transfer` cash movement.
 *
 * Boots the REAL ChatbotRequestsModule (ChatbotApiModule → SalesModule …) and
 * CustomersModule behind the real JWT → tenant → permissions guards. Only the
 * credential repository and the bot audit log are in-memory fixtures.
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
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { PrismaCashRegisterApplication } from '../../cash-register/infrastructure/prisma-cash-register';
import { buildClosingExtras } from '../../cash-register/infrastructure/cash-adapter-closing-extras';
import { resolveMovementSales } from '../../cash-register/infrastructure/cash-adapter-sale-refs';
import { ChatbotRequestsModule } from '../../chatbot-requests/chatbot-requests.module';
import { CustomersModule } from '../../customers/customers.module';
import {
  BotCredentials,
  disconnectWorldPrisma,
  worldPrisma,
} from '../../delivery-zones/test-support/delivery-zone-world';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../infrastructure/prisma-bot-audit-log.repository';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'bot-sale-cancel-t4-test-secret';
const PRICE = 89800;
const SHIPPING = 9900;
const ITEM_PRICE = 45000;
const CLABE_BBVA = '012180001234567899';
const HOLDER = 'Rosa Pérez López';
const BANK_DEST = {
  type: 'BANK_TRANSFER',
  clabe: CLABE_BBVA,
  holderName: HOLDER,
};
const SCOPES = [
  'customers:read',
  'customers:write',
  'sales:create',
  'sales:write',
  'requests:read',
  'requests:cancel',
  'feed:read',
];
const MANAGER_GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:delete',
  'Sale:update',
  'Customer:read',
  'Customer:update',
  'PosSettings:read',
  'PosSettings:update',
  'ChatbotRequest:read',
  'ChatbotRequest:update',
  'SaleCancellation:approve',
  'RefundDeduction:update',
  'SaleRefund:read',
  'SaleRefund:update',
  'RefundBankDetails:read',
  'CustomerStoreCredit:read',
  'CustomerStoreCredit:update',
];
/** A cashier: sells and reads customers, no store credit permission. */
const CLERK_GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Sale:delete',
  'Customer:read',
  'SaleRefund:read',
];

d('bot sale cancel T4 — store credit (PostgreSQL)', () => {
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
  const createdPriceListIds: string[] = [];
  let defaultListId: string;
  let phoneSeq = 0;

  beforeAll(async () => {
    const existingDefault = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      defaultListId = existingDefault.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-t4-${randomUUID()}`, isDefault: true },
      });
      createdPriceListIds.push(created.id);
      defaultListId = created.id;
    }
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
              JWT_REFRESH_SECRET: 'bot-sale-cancel-t4-test-refresh',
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
    if (createdPriceListIds.length > 0) {
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: createdPriceListIds } },
      });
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
        email: `${userId}@cancel-t4.invalid`,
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
      email: `${userId}@cancel-t4.invalid`,
      tenantId,
      tenantSlug: `cancel-t4-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, token };
  }

  async function sucursal() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: { id: tenantId, name: 'Centro', slug: `cancel-t4-${tenantId}` },
    });
    const cashier = await user(tenantId, 'Bot cashier', []);
    const manager = await user(tenantId, 'Gerente', MANAGER_GRANTS);
    const clerk = await user(tenantId, 'Cajero', CLERK_GRANTS);
    const phone = `5514${String(100_000 + ++phoneSeq).padStart(6, '0')}`;
    const customerId = randomUUID();
    await prisma.customer.create({
      data: {
        id: customerId,
        tenantId,
        firstName: 'Rosa',
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone,
      },
    });
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        name: 'Croquetas',
        useStock: true,
        quantity: 100,
      },
    });
    await prisma.priceList.create({
      data: {
        tenantId,
        productId,
        globalPriceListId: defaultListId,
        priceCents: ITEM_PRICE,
      },
    });
    await prisma.shippingOrigin.create({
      data: {
        tenantId,
        addressLine1: 'Av. Juárez 2',
        neighborhood: 'Centro',
        municipality: 'Cuauhtémoc',
        state: 'Ciudad de México',
        postalCode: '06000',
        contactPhone: '5512345678',
      },
    });
    const token = credentials.register(tenantId, SCOPES);
    return {
      tenantId,
      cashierUserId: cashier.userId,
      manager,
      clerk,
      customerId,
      phone,
      productId,
      token,
    };
  }
  type Sucursal = Awaited<ReturnType<typeof sucursal>>;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => `Bearer ${token}`;

  const adjust = (
    token: string,
    customerId: string,
    body: Record<string, unknown>,
    key: string | null = randomUUID(),
  ) => {
    const req = http()
      .post(`/customers/${customerId}/store-credit/adjustments`)
      .set('Authorization', bearer(token));
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };

  async function credit(s: Sucursal, amountCents: number) {
    await adjust(s.manager.token, s.customerId, {
      amountCents,
      reason: 'Saldo inicial de prueba',
    }).expect(200);
  }

  const movements = (
    token: string,
    customerId: string,
    query: Record<string, unknown> = {},
  ) =>
    http()
      .get(`/customers/${customerId}/store-credit/movements`)
      .query(query)
      .set('Authorization', bearer(token));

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

  /** A confirmed sale paid with `payments` (bot ONLINE DELIVERY by default). */
  async function paidSale(
    s: Sucursal,
    payments: Array<{
      method: 'TRANSFER' | 'STORE_CREDIT';
      amountCents: number;
    }> = [{ method: 'TRANSFER', amountCents: PRICE }],
    overrides: Record<string, unknown> = {},
  ): Promise<string> {
    const id = randomUUID();
    const paid = payments.reduce((sum, p) => sum + p.amountCents, 0);
    await prisma.sale.create({
      data: {
        id,
        tenantId: s.tenantId,
        userId: s.cashierUserId,
        customerId: s.customerId,
        status: 'CONFIRMED',
        channel: 'ONLINE',
        fulfillmentMode: 'DELIVERY',
        deliveryMethod: 'OWN_ROUTE',
        deliveryStatus: 'PENDING',
        paymentStatus:
          paid >= PRICE ? 'PAID' : paid === 0 ? 'CREDIT' : 'PARTIAL',
        subtotalCents: PRICE - SHIPPING,
        shippingChargeCents: SHIPPING,
        shippingApprovalId: randomUUID(),
        totalCents: PRICE,
        debtCents: PRICE - paid,
        paidCents: paid,
        confirmedAt: new Date(),
        folio: `A-${id.slice(0, 8)}`,
        ...overrides,
      },
    });
    for (const payment of payments) {
      await prisma.salePayment.create({
        data: {
          saleId: id,
          tenantId: s.tenantId,
          userId: s.cashierUserId,
          method: payment.method,
          amountCents: payment.amountCents,
        },
      });
    }
    return id;
  }

  const settings = (s: Sucursal, body: Record<string, unknown>) =>
    http()
      .put(`/tenants/${s.tenantId}/pos-settings`)
      .set('Authorization', bearer(s.manager.token))
      .send({ manualPriceManagerApprovalPercent: null, ...body });

  const botCancel = (
    s: Sucursal,
    saleId: string,
    body: Record<string, unknown> = {},
  ) =>
    http()
      .post(`/chatbot-api/sales/${saleId}/cancel`)
      .set('Authorization', bearer(s.token))
      .send({
        phoneCountryCode: '52',
        phone: s.phone,
        reason: 'CUSTOMER_REQUEST',
        ...body,
      });

  const posCancel = (
    s: Sucursal,
    saleId: string,
    body: Record<string, unknown> = {},
  ) =>
    http()
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', bearer(s.manager.token))
      .send({ reason: 'OUT_OF_STOCK', ...body });

  const settle = (
    token: string,
    refundId: string,
    body: Record<string, unknown>,
  ) =>
    http()
      .post(`/sales/refunds/${refundId}/settlements`)
      .set('Authorization', bearer(token))
      .set('Idempotency-Key', randomUUID())
      .send({
        method: 'bank_transfer',
        settledAt: '2026-12-10T22:00:00.000Z',
        ...body,
      });

  const refundOf = async (saleId: string) => {
    const rows = await prisma.saleRefund.findMany({
      where: { saleId },
      include: { settlements: { orderBy: { createdAt: 'asc' } } },
    });
    expect(rows).toHaveLength(1);
    return rows[0];
  };
  /** The `refund.bot_cancel_pending` staff notices (outbox rows) of a sale. */
  const refundNotices = async (saleId: string) =>
    (
      await prisma.outboxEvent.findMany({
        where: { aggregateId: saleId },
      })
    )
      .map((row) => row.payload as any)
      .filter((p) => p?.type === 'refund.bot_cancel_pending');
  const feedTypes = async (saleId: string) =>
    (
      await prisma.chatbotFeedItem.findMany({
        where: { saleId },
        orderBy: { cursor: 'asc' },
      })
    ).map((row) => row.type);

  /** A POS DRAFT of `s.clerk` (custom price, no catalog check), optional customer. */
  async function draft(
    s: Sucursal,
    totalCents: number,
    withCustomer = true,
  ): Promise<string> {
    const saleId = randomUUID();
    await prisma.sale.create({
      data: {
        id: saleId,
        tenantId: s.tenantId,
        userId: s.clerk.userId,
        status: 'DRAFT',
        ...(withCustomer ? { customerId: s.customerId } : {}),
      },
    });
    await prisma.saleItem.create({
      data: {
        tenantId: s.tenantId,
        saleId,
        productId: s.productId,
        productName: 'Croquetas',
        quantity: 1,
        unitPriceCents: totalCents,
        priceSource: 'CUSTOM',
        customPriceCents: totalCents,
      },
    });
    return saleId;
  }

  const charge = (s: Sucursal, saleId: string, body: Record<string, unknown>) =>
    http()
      .post(`/sales/drafts/${saleId}/charge`)
      .set('Authorization', bearer(s.clerk.token))
      .set('Idempotency-Key', randomUUID())
      .send(body);

  /** An OPEN cash session of `userId` through the real cash application. */
  async function openSession(tenantId: string, userId: string) {
    const store = new Map<string, unknown>([
      ['tenantId', tenantId],
      ['isSuperAdmin', false],
    ]);
    const cls = {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
    } as unknown as ClsService<TenantClsStore>;
    const cash = new PrismaCashRegisterApplication(
      new TenantPrismaService(
        prisma as unknown as ConstructorParameters<
          typeof TenantPrismaService
        >[0],
        cls,
      ),
    );
    const actor = {
      userId,
      ability: createMongoAbility<AppAbility>([
        { action: 'manage', subject: 'all' },
      ]),
    };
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

  const checkout = (
    s: Sucursal,
    sale: Record<string, unknown> = {},
    customer: Record<string, unknown> = {
      mode: 'existing',
      customerId: s.customerId,
    },
    phone = s.phone,
    key = `co-${randomUUID()}`,
  ) =>
    http()
      .post('/chatbot-api/checkouts')
      .set('Authorization', bearer(s.token))
      .set('X-Idempotency-Key', key)
      .send({
        phoneCountryCode: '52',
        phone,
        customer,
        sale: {
          cashierUserId: s.cashierUserId,
          items: [
            {
              productId: s.productId,
              productName: 'Croquetas',
              quantity: 1,
              unitPriceCents: ITEM_PRICE,
            },
          ],
          expectedTotalCents: ITEM_PRICE,
          shipping: { mode: 'pickup' },
          ...sale,
        },
      });

  // ─────────────────────────────────────────── ledger, adjustments, reads ──

  describe('manual adjustments, movements and reads (doc 74 §7, §8.1, §8.2)', () => {
    it('add and subtract with a reason; insufficient → 422 {availableCents}; balance on customer reads; history newest first with cursor', async () => {
      const s = await sucursal();
      const added = await adjust(s.manager.token, s.customerId, {
        amountCents: 12500,
        reason: 'Cortesía',
      }).expect(200);
      expect(added.body).toMatchObject({
        balanceCents: 12500,
        movement: {
          kind: 'MANUAL_ADD',
          amountCents: 12500,
          balanceAfterCents: 12500,
          reason: 'Cortesía',
          sale: null,
          refundId: null,
          byUser: { id: s.manager.userId, name: 'Gerente' },
        },
      });
      expect(typeof added.body.movement.id).toBe('string');
      expect(typeof added.body.movement.at).toBe('string');

      const sub = await adjust(s.manager.token, s.customerId, {
        amountCents: -2500,
        reason: 'Corrección: se abonó dos veces',
      }).expect(200);
      expect(sub.body).toMatchObject({
        balanceCents: 10000,
        movement: { kind: 'MANUAL_SUBTRACT', amountCents: -2500 },
      });

      const tooMuch = await adjust(s.manager.token, s.customerId, {
        amountCents: -10001,
        reason: 'Demasiado',
      }).expect(422);
      expect(tooMuch.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 10000,
        details: { availableCents: 10000 },
      });
      expect(await balanceOf(s.customerId)).toBe(10000);

      // Body rules: reason required (1–500), amount ≠ 0 integer, key required.
      await adjust(s.manager.token, s.customerId, { amountCents: 100 }).expect(
        400,
      );
      await adjust(s.manager.token, s.customerId, {
        amountCents: 100,
        reason: '   ',
      }).expect(400);
      await adjust(s.manager.token, s.customerId, {
        amountCents: 0,
        reason: 'x',
      }).expect(400);
      await adjust(
        s.manager.token,
        s.customerId,
        { amountCents: 100, reason: 'x' },
        null,
      ).expect(400);
      await adjust(s.manager.token, randomUUID(), {
        amountCents: 100,
        reason: 'x',
      }).expect(404);

      // Reads: detail and listing carry the balance (read:Customer only).
      const detail = await http()
        .get(`/customers/${s.customerId}`)
        .set('Authorization', bearer(s.clerk.token))
        .expect(200);
      expect(detail.body.storeCreditBalanceCents).toBe(10000);
      const listing = await http()
        .get('/customers/listing')
        .set('Authorization', bearer(s.clerk.token))
        .expect(200);
      const row = listing.body.data.find((r: any) => r.id === s.customerId);
      expect(row.storeCreditBalanceCents).toBe(10000);

      // History: newest first, cursor.
      const page1 = await movements(s.manager.token, s.customerId, {
        limit: 1,
      }).expect(200);
      expect(page1.body.items).toHaveLength(1);
      expect(page1.body.items[0]).toMatchObject({
        kind: 'MANUAL_SUBTRACT',
        balanceAfterCents: 10000,
      });
      expect(typeof page1.body.nextCursor).toBe('string');
      const page2 = await movements(s.manager.token, s.customerId, {
        limit: 1,
        cursor: page1.body.nextCursor,
      }).expect(200);
      expect(page2.body.items.map((m: any) => m.kind)).toEqual(['MANUAL_ADD']);
      expect(page2.body.nextCursor).toBeNull();
      await movements(s.manager.token, s.customerId, { limit: 51 }).expect(400);
      await movements(s.manager.token, s.customerId, {
        cursor: 'not-a-cursor',
      }).expect(400);
    });

    it('Idempotency-Key: same key + body replays (one movement); another body → 409 IDEMPOTENCY_KEY_CONFLICT', async () => {
      const s = await sucursal();
      const key = randomUUID();
      const first = await adjust(
        s.manager.token,
        s.customerId,
        { amountCents: 5000, reason: 'Cortesía' },
        key,
      ).expect(200);
      const again = await adjust(
        s.manager.token,
        s.customerId,
        { amountCents: 5000, reason: 'Cortesía' },
        key,
      ).expect(200);
      expect(again.body).toEqual(first.body);
      expect(await balanceOf(s.customerId)).toBe(5000);
      expect(await ledgerOf(s.customerId)).toHaveLength(1);
      const conflict = await adjust(
        s.manager.token,
        s.customerId,
        { amountCents: 6000, reason: 'Cortesía' },
        key,
      ).expect(409);
      expect(conflict.body.error).toBe('IDEMPOTENCY_KEY_CONFLICT');
    });

    it('permissions: adjustments need update:CustomerStoreCredit, movements read:CustomerStoreCredit; another sucursal sees nothing', async () => {
      const s = await sucursal();
      await credit(s, 1000);
      await adjust(s.clerk.token, s.customerId, {
        amountCents: 100,
        reason: 'x',
      }).expect(403);
      await movements(s.clerk.token, s.customerId).expect(403);
      const other = await sucursal();
      await movements(other.manager.token, s.customerId).expect(404);
      await adjust(other.manager.token, s.customerId, {
        amountCents: 100,
        reason: 'x',
      }).expect(404);
      expect(await balanceOf(s.customerId)).toBe(1000);
    });

    it('the balance never goes negative under concurrent debits', async () => {
      const s = await sucursal();
      await credit(s, 10000);
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          adjust(s.manager.token, s.customerId, {
            amountCents: -3000,
            reason: 'Retiro concurrente',
          }),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 200, 422, 422, 422]);
      expect(await balanceOf(s.customerId)).toBe(1000);
      const ledger = await ledgerOf(s.customerId);
      expect(ledger.map((m) => m.balanceAfterCents)).toEqual([
        10000, 7000, 4000, 1000,
      ]);
    });
  });

  // ────────────────────────────────────────────────────────── POS tender ──

  describe('POS charge with store_credit (doc 74 §8.4)', () => {
    it('partial and combined with cash: SALE_DEBIT in the charge, no cash movement for it, balance on draft and sale detail', async () => {
      const s = await sucursal();
      await credit(s, 12500);
      const saleId = await draft(s, 30000);
      const draftRead = await http()
        .get(`/sales/drafts/${saleId}`)
        .set('Authorization', bearer(s.clerk.token))
        .expect(200);
      expect(draftRead.body.customer.storeCreditBalanceCents).toBe(12500);

      const sessionId = await openSession(s.tenantId, s.clerk.userId);
      const res = await charge(s, saleId, {
        payments: [
          { method: 'store_credit', amountCents: 12500 },
          { method: 'cash', amountCents: 20000 },
        ],
        cashSessionId: sessionId,
      }).expect(201);
      expect(res.body).toMatchObject({
        totalCents: 30000,
        paidCents: 30000,
        debtCents: 0,
        changeDueCents: 2500,
        paymentStatus: 'PAID',
      });
      expect(await balanceOf(s.customerId)).toBe(0);
      const ledger = await ledgerOf(s.customerId);
      expect(ledger.at(-1)).toMatchObject({
        type: 'SALE_DEBIT',
        amountCents: -12500,
        balanceAfterCents: 0,
        saleId,
      });
      const payments = await prisma.salePayment.findMany({
        where: { saleId },
        orderBy: { createdAt: 'asc' },
      });
      expect(payments.map((p) => [p.method, p.amountCents]).sort()).toEqual(
        [
          ['CASH', 20000],
          ['STORE_CREDIT', 12500],
        ].sort(),
      );
      // The cash session records the cash and the change only.
      const cash = await prisma.cashMovement.findMany({
        where: { sessionId },
      });
      expect(cash.map((m) => m.method).sort()).toEqual(['CASH', 'CASH']);

      const detail = await http()
        .get(`/sales/${saleId}`)
        .set('Authorization', bearer(s.clerk.token))
        .expect(200);
      expect(detail.body.customer.storeCreditBalanceCents).toBe(0);
      expect(
        detail.body.payments
          .map((p: any) => String(p.method).toLowerCase())
          .sort(),
      ).toEqual(['cash', 'store_credit']);

      const history = await movements(s.manager.token, s.customerId).expect(
        200,
      );
      expect(history.body.items[0]).toMatchObject({
        kind: 'SALE_PAYMENT',
        amountCents: -12500,
        sale: { id: saleId },
        byUser: { id: s.clerk.userId },
      });
    });

    it('a partial store_credit alone leaves debt; refusals write nothing: no customer, above the balance, above the total', async () => {
      const s = await sucursal();
      await credit(s, 5000);
      const partial = await draft(s, 30000);
      const ok = await charge(s, partial, {
        payments: [{ method: 'store_credit', amountCents: 5000 }],
      }).expect(201);
      expect(ok.body).toMatchObject({
        paidCents: 5000,
        debtCents: 25000,
        paymentStatus: 'PARTIAL',
      });

      await credit(s, 4000);
      const noCustomer = await draft(s, 3000, false);
      const r1 = await charge(s, noCustomer, {
        payments: [{ method: 'store_credit', amountCents: 3000 }],
      }).expect(422);
      expect(r1.body.error).toBe('STORE_CREDIT_CUSTOMER_REQUIRED');

      const sale = await draft(s, 10000);
      const r2 = await charge(s, sale, {
        payments: [
          { method: 'store_credit', amountCents: 4001 },
          { method: 'cash', amountCents: 6000 },
        ],
      }).expect(422);
      expect(r2.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 4000,
      });
      const r3 = await charge(s, sale, {
        payments: [
          { method: 'store_credit', amountCents: 3000 },
          { method: 'card_debit', amountCents: 8000 },
        ],
      }).expect(422);
      expect(r3.body.error).toBe('PAYMENT_AMOUNT_INVALID');
      expect(await balanceOf(s.customerId)).toBe(4000);
      const row = await prisma.sale.findUniqueOrThrow({ where: { id: sale } });
      expect(row.status).toBe('DRAFT');
      expect(await prisma.salePayment.count({ where: { saleId: sale } })).toBe(
        0,
      );
    });

    it('two concurrent charges cannot spend the same balance', async () => {
      const s = await sucursal();
      await credit(s, 10000);
      const a = await draft(s, 8000);
      const b = await draft(s, 8000);
      const results = await Promise.all([
        charge(s, a, {
          payments: [{ method: 'store_credit', amountCents: 8000 }],
        }),
        charge(s, b, {
          payments: [{ method: 'store_credit', amountCents: 8000 }],
        }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
      expect(await balanceOf(s.customerId)).toBe(2000);
    });
  });

  // ───────────────────────────────────────────── STORE_CREDIT destination ──

  describe('STORE_CREDIT refund destination settles at once (doc 74 §5.1, §5.5)', () => {
    it('bot cancel: refund SETTLED by an automatic store_credit settlement, REFUND_CREDIT movement, never pending, no staff notice; by-phone shows the balance', async () => {
      const s = await sucursal();
      await settings(s, {
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);
      const res = await botCancel(s, saleId, {
        refundDestination: { type: 'STORE_CREDIT' },
      }).expect(200);
      const refund = await refundOf(saleId);
      const net = PRICE - SHIPPING;
      expect(res.body.refund).toEqual({
        refundId: refund.id,
        paidCents: PRICE,
        deductions: [
          { kind: 'SHIPPING', amountCents: SHIPPING, percent: null },
        ],
        netCents: net,
        storeCreditedCents: net,
        refundPendingCents: 0,
        destination: { type: 'STORE_CREDIT' },
      });
      expect(refund).toMatchObject({
        destinationType: 'STORE_CREDIT',
        amountCents: net,
        settledCents: net,
        storeCreditedCents: net,
      });
      expect(
        refund.settlements.map((x) => [
          x.method,
          x.amountCents,
          x.settledByUserId,
        ]),
      ).toEqual([['STORE_CREDIT', net, null]]);
      expect(await balanceOf(s.customerId)).toBe(net);
      expect((await ledgerOf(s.customerId)).map((m) => m.type)).toEqual([
        'REFUND_CREDIT',
      ]);
      // Not pending: not in the OPEN list, no staff notice, no feed item.
      const open = await http()
        .get('/sales/refunds')
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      expect(open.body.data).toHaveLength(0);
      const view = await http()
        .get(`/sales/refunds/${refund.id}`)
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      expect(view.body).toMatchObject({
        status: 'SETTLED',
        remainingCents: 0,
        destination: { type: 'STORE_CREDIT' },
        settlements: [{ method: 'store_credit', byUser: null }],
      });
      expect(view.body.history.map((h: any) => h.action)).toEqual([
        'STORE_CREDITED',
        'CREATED',
      ]);
      expect(view.body.history[0].after).toMatchObject({
        amountCents: net,
        movement: 'REFUND_CREDIT',
      });
      expect(await refundNotices(saleId)).toEqual([]);
      expect(await feedTypes(saleId)).toEqual([]);

      const lookup = await http()
        .get('/chatbot-api/customers/by-phone')
        .query({ phoneCountryCode: '52', phone: s.phone })
        .set('Authorization', bearer(s.token))
        .expect(200);
      expect(lookup.body.customer.storeCreditBalanceCents).toBe(net);
    });

    it('POS cancel: STORE_CREDIT settles at once; a sale without customer → 422 STORE_CREDIT_CUSTOMER_REQUIRED, nothing written', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s, undefined, { channel: 'POS' });
      const res = await posCancel(s, saleId, {
        refundDestination: { type: 'STORE_CREDIT' },
      }).expect(200);
      expect(res.body.refund).toMatchObject({
        netCents: PRICE,
        remainingCents: 0,
        destination: { type: 'STORE_CREDIT' },
      });
      expect(await balanceOf(s.customerId)).toBe(PRICE);

      const anonymous = await paidSale(s, undefined, {
        channel: 'POS',
        customerId: null,
      });
      const refused = await posCancel(s, anonymous, {
        refundDestination: { type: 'STORE_CREDIT' },
      }).expect(422);
      expect(refused.body.error).toBe('STORE_CREDIT_CUSTOMER_REQUIRED');
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: anonymous } }))
          .status,
      ).toBe('CONFIRMED');
      // The fixed cancel key was released: the corrected retry runs.
      await posCancel(s, anonymous).expect(200);
    });

    it('approval: the STORE_CREDIT destination of the request settles when approved; sale.cancel_approved says it', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s);
      const pending = await botCancel(s, saleId, {
        refundDestination: { type: 'STORE_CREDIT' },
      }).expect(202);
      expect(pending.body.refundPreview.destination).toEqual({
        type: 'STORE_CREDIT',
      });
      await http()
        .post(`/chatbot-requests/${pending.body.requestId}/resolve`)
        .set('Authorization', bearer(s.manager.token))
        .set('Idempotency-Key', randomUUID())
        .send({ expectedVersion: 1, action: 'APPROVE_CANCELLATION' })
        .expect(200);
      const refund = await refundOf(saleId);
      expect(refund).toMatchObject({
        destinationType: 'STORE_CREDIT',
        settledCents: PRICE,
      });
      expect(await balanceOf(s.customerId)).toBe(PRICE);
      const item = await prisma.chatbotFeedItem.findFirstOrThrow({
        where: { saleId, type: 'sale.cancel_approved' },
      });
      expect((item.payload as any).refund).toMatchObject({
        storeCreditedCents: PRICE,
        refundPendingCents: 0,
        destination: { type: 'STORE_CREDIT' },
      });
      expect(await refundNotices(saleId)).toEqual([]);
    });

    it('PATCH destination → STORE_CREDIT credits the remainder after a partial transfer and sends refund.settled (bot sale)', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s);
      await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(200);
      const refund = await refundOf(saleId);
      await settle(s.manager.token, refund.id, {
        amountCents: 40000,
        reference: 'SPEI 1',
      }).expect(200);
      const patched = await http()
        .patch(`/sales/refunds/${refund.id}/destination`)
        .set('Authorization', bearer(s.manager.token))
        .send({
          expectedVersion: 2,
          reason: 'Prefiere saldo a favor',
          destination: { type: 'STORE_CREDIT' },
        })
        .expect(200);
      expect(patched.body).toMatchObject({
        status: 'SETTLED',
        remainingCents: 0,
        destination: { type: 'STORE_CREDIT' },
      });
      expect(await balanceOf(s.customerId)).toBe(PRICE - 40000);
      expect(await feedTypes(saleId)).toEqual(['refund.settled']);
      const item = await prisma.chatbotFeedItem.findFirstOrThrow({
        where: { saleId, type: 'refund.settled' },
      });
      expect(item.payload).toMatchObject({
        amountCents: PRICE,
        method: 'STORE_CREDIT',
        reference: null,
        destination: { type: 'STORE_CREDIT' },
      });
      // Settled: no more changes.
      await settle(s.manager.token, refund.id, { amountCents: 1 }).expect(409);
    });
  });

  // ─────────────────────────────────────── cancelling a store-credit sale ──

  describe('cancelling a sale paid with store credit (doc 74 §5.1, §13-11)', () => {
    it('the store credit part goes back (SALE_CANCEL_RESTORE) whatever the destination; only the rest is pending', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s, [
        { method: 'STORE_CREDIT', amountCents: 30000 },
        { method: 'TRANSFER', amountCents: PRICE - 30000 },
      ]);
      const res = await botCancel(s, saleId, {
        refundDestination: BANK_DEST,
      }).expect(200);
      expect(res.body.refund).toMatchObject({
        paidCents: PRICE,
        netCents: PRICE,
        storeCreditedCents: 30000,
        refundPendingCents: PRICE - 30000,
      });
      const refund = await refundOf(saleId);
      expect(refund.settledCents).toBe(30000);
      expect(refund.settlements.map((x) => [x.method, x.amountCents])).toEqual([
        ['STORE_CREDIT', 30000],
      ]);
      expect(await balanceOf(s.customerId)).toBe(30000);
      expect((await ledgerOf(s.customerId)).map((m) => m.type)).toEqual([
        'SALE_CANCEL_RESTORE',
      ]);
      // store-credit-followups — the history speaks the movements API name
      // (`SALE_PAYMENT_RETURN`), never the DB type; the stored row keeps the
      // DB type (as rows written before this fix do) and is mapped on read.
      const view = await http()
        .get(`/sales/refunds/${refund.id}`)
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      const credited = view.body.history.find(
        (h: any) => h.action === 'STORE_CREDITED',
      );
      expect(credited.after).toMatchObject({
        amountCents: 30000,
        movement: 'SALE_PAYMENT_RETURN',
        balanceAfterCents: 30000,
      });
      const stored = await prisma.saleRefundEvent.findFirstOrThrow({
        where: { saleRefundId: refund.id, action: 'STORE_CREDITED' },
      });
      expect((stored.after as any).movement).toBe('SALE_CANCEL_RESTORE');
      // The movements endpoint names the same movement the same way.
      const movements = await http()
        .get(`/customers/${s.customerId}/store-credit/movements`)
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      expect(movements.body.items.map((m: any) => m.kind)).toEqual([
        'SALE_PAYMENT_RETURN',
      ]);
      // The staff notice is about the pending part only.
      const notices = await refundNotices(saleId);
      expect(notices).toHaveLength(1);
      expect(notices[0].amountCents).toBe(PRICE - 30000);
    });

    it('deductions come out of the non-store-credit part first; beyond it, from the store credit part', async () => {
      const s = await sucursal();
      await settings(s, {
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      // Shipping 99.00 ≤ the transfer part: the store credit comes back whole.
      const a = await paidSale(s, [
        { method: 'STORE_CREDIT', amountCents: 70000 },
        { method: 'TRANSFER', amountCents: PRICE - 70000 },
      ]);
      const ra = await botCancel(s, a, {
        refundDestination: BANK_DEST,
      }).expect(200);
      expect(ra.body.refund).toMatchObject({
        netCents: PRICE - SHIPPING,
        storeCreditedCents: 70000,
        refundPendingCents: PRICE - SHIPPING - 70000,
      });
      // Shipping above the transfer part (98.00): 1.00 comes out of the
      // store credit part; nothing is pending.
      const c = await paidSale(s, [
        { method: 'STORE_CREDIT', amountCents: 80000 },
        { method: 'TRANSFER', amountCents: PRICE - 80000 },
      ]);
      const rc = await botCancel(s, c, {}).expect(200);
      expect(rc.body.refund).toMatchObject({
        netCents: PRICE - SHIPPING,
        storeCreditedCents: PRICE - SHIPPING,
        refundPendingCents: 0,
      });
      // All paid with store credit: the deduction reduces what comes back.
      const b = await paidSale(s, [
        { method: 'STORE_CREDIT', amountCents: PRICE },
      ]);
      const rb = await botCancel(s, b, {}).expect(200);
      expect(rb.body.refund).toMatchObject({
        netCents: PRICE - SHIPPING,
        storeCreditedCents: PRICE - SHIPPING,
        refundPendingCents: 0,
      });
      expect((await refundOf(b)).settledCents).toBe(PRICE - SHIPPING);
      expect(await balanceOf(s.customerId)).toBe(
        70000 + 2 * (PRICE - SHIPPING),
      );
    });
  });

  // ─────────────────────────────────────────────────────── bot checkout ──

  describe('bot checkout with sale.storeCreditCents (bot contract §8.2)', () => {
    it('partial: a STORE_CREDIT payment and a SALE_DEBIT in the checkout; the response says what was applied; a replay does not debit twice', async () => {
      const s = await sucursal();
      await credit(s, 20000);
      const key = `co-${randomUUID()}`;
      const res = await checkout(
        s,
        { storeCreditCents: 15000 },
        undefined,
        undefined,
        key,
      ).expect(201);
      expect(res.body.sale).toMatchObject({
        totalCents: ITEM_PRICE,
        paidCents: 15000,
        debtCents: ITEM_PRICE - 15000,
        paymentStatus: 'PARTIAL',
        storeCreditAppliedCents: 15000,
        storeCreditBalanceCents: 5000,
      });
      const saleId = res.body.sale.saleId as string;
      const payments = await prisma.salePayment.findMany({ where: { saleId } });
      expect(payments.map((p) => [p.method, p.amountCents])).toEqual([
        ['STORE_CREDIT', 15000],
      ]);
      expect((await ledgerOf(s.customerId)).at(-1)).toMatchObject({
        type: 'SALE_DEBIT',
        amountCents: -15000,
        saleId,
        byUserId: null,
      });
      const replay = await checkout(
        s,
        { storeCreditCents: 15000 },
        undefined,
        undefined,
        key,
      ).expect(201);
      expect(replay.body).toEqual(res.body);
      expect(await balanceOf(s.customerId)).toBe(5000);

      const history = await http()
        .get(`/chatbot-api/customers/by-phone/${s.phone}/orders`)
        .query({ phoneCountryCode: '52' })
        .set('Authorization', bearer(s.token))
        .expect(200);
      const order = (history.body.orders ?? history.body).find(
        (o: any) => o.saleId === saleId,
      );
      expect(order.payments.map((p: any) => p.method)).toEqual([
        'STORE_CREDIT',
      ]);
    });

    it('covering the whole total: PAID without a payment deadline; refusals: above the total, above the balance, a new customer', async () => {
      const s = await sucursal();
      await credit(s, ITEM_PRICE + 1000);
      const full = await checkout(s, { storeCreditCents: ITEM_PRICE }).expect(
        201,
      );
      expect(full.body.sale).toMatchObject({
        paidCents: ITEM_PRICE,
        debtCents: 0,
        paymentStatus: 'PAID',
        storeCreditBalanceCents: 1000,
      });
      const row = await prisma.sale.findUniqueOrThrow({
        where: { id: full.body.sale.saleId },
      });
      expect(row.paymentDueAt).toBeNull();

      const above = await checkout(s, {
        storeCreditCents: ITEM_PRICE + 1,
      }).expect(422);
      expect(above.body).toMatchObject({
        error: 'STORE_CREDIT_EXCEEDS_TOTAL',
        totalCents: ITEM_PRICE,
      });
      const short = await checkout(s, { storeCreditCents: 1001 }).expect(422);
      expect(short.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 1000,
      });
      const fresh = await checkout(
        s,
        { storeCreditCents: 100 },
        { mode: 'createIfAbsent', firstName: 'Nuevo' },
        '5519999999',
      ).expect(422);
      expect(fresh.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 0,
      });
      expect(await balanceOf(s.customerId)).toBe(1000);
      expect(
        await prisma.customer.count({
          where: { tenantId: s.tenantId, phone: '5519999999' },
        }),
      ).toBe(0);
    });

    it('cancelling a bot sale paid in full with store credit gives it all back (no destination needed)', async () => {
      const s = await sucursal();
      await credit(s, ITEM_PRICE);
      const res = await checkout(s, { storeCreditCents: ITEM_PRICE }).expect(
        201,
      );
      const saleId = res.body.sale.saleId as string;
      const cancel = await botCancel(s, saleId).expect(200);
      expect(cancel.body.refund).toMatchObject({
        paidCents: ITEM_PRICE,
        storeCreditedCents: ITEM_PRICE,
        refundPendingCents: 0,
      });
      expect(await balanceOf(s.customerId)).toBe(ITEM_PRICE);
    });
  });

  // ─────────────────────────────────────── payouts (doc 74 §8.3) ──

  describe('store credit payout to a bank transfer (doc 74 §8.3)', () => {
    const payout = (
      token: string,
      customerId: string,
      body: Record<string, unknown>,
      key: string | null = randomUUID(),
    ) => {
      const req = http()
        .post(`/customers/${customerId}/store-credit/payouts`)
        .set('Authorization', bearer(token));
      if (key !== null) req.set('Idempotency-Key', key);
      return req.send(body);
    };
    const BODY = {
      amountCents: 50000,
      reason: 'El cliente pidió su dinero',
      destination: BANK_DEST,
    };

    it('debits the balance (PAYOUT) and creates a PENDING bank-transfer refund without sale; replay is idempotent; insufficient → 422', async () => {
      const s = await sucursal();
      await credit(s, 87400);
      const key = randomUUID();
      const res = await payout(s.manager.token, s.customerId, BODY, key).expect(
        200,
      );
      expect(res.body.balanceCents).toBe(37400);
      expect(res.body.movement).toMatchObject({
        kind: 'PAYOUT',
        amountCents: -50000,
        balanceAfterCents: 37400,
        reason: 'El cliente pidió su dinero',
        sale: null,
        byUser: { id: s.manager.userId },
      });
      const refundId = res.body.refund.id as string;
      expect(res.body.movement.refundId).toBe(refundId);
      expect(res.body.refund).toMatchObject({
        id: refundId,
        version: 1,
        origin: 'STORE_CREDIT_PAYOUT',
        status: 'PENDING',
        grossCents: 50000,
        deductions: [],
        netCents: 50000,
        settledCents: 0,
        remainingCents: 50000,
        canceledVia: null,
        cancelReason: null,
        sale: null,
        saleId: null,
        customer: { id: s.customerId, name: 'Rosa Pérez' },
        destination: {
          type: 'BANK_TRANSFER',
          holderName: HOLDER,
          bankName: 'BBVA MEXICO',
          clabeLast4: '7899',
        },
        originalMethods: [],
        settlements: [],
      });
      expect(JSON.stringify(res.body)).not.toContain(CLABE_BBVA);
      expect(await balanceOf(s.customerId)).toBe(37400);

      const again = await payout(
        s.manager.token,
        s.customerId,
        BODY,
        key,
      ).expect(200);
      expect(again.body).toEqual(res.body);
      expect(
        await prisma.saleRefund.count({
          where: { tenantId: s.tenantId, origin: 'STORE_CREDIT_PAYOUT' },
        }),
      ).toBe(1);
      expect(await balanceOf(s.customerId)).toBe(37400);
      await payout(
        s.manager.token,
        s.customerId,
        { ...BODY, amountCents: 1000 },
        key,
      ).expect(409);

      const short = await payout(s.manager.token, s.customerId, {
        ...BODY,
        amountCents: 37401,
      }).expect(422);
      expect(short.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        availableCents: 37400,
      });
      const badClabe = await payout(s.manager.token, s.customerId, {
        ...BODY,
        destination: { ...BANK_DEST, clabe: '012180001234567890' },
      }).expect(422);
      expect(badClabe.body.error).toBe('CLABE_INVALID');
      await payout(s.manager.token, s.customerId, {
        ...BODY,
        destination: { type: 'STORE_CREDIT' },
      }).expect(400);
      await payout(s.manager.token, s.customerId, {
        ...BODY,
        reason: ' ',
      }).expect(400);
      await payout(s.manager.token, s.customerId, BODY, null).expect(400);
      await payout(s.clerk.token, s.customerId, BODY).expect(403);
      expect(await balanceOf(s.customerId)).toBe(37400);
    });

    it('appears in the refunds list (filters, q by customer), detail with history, reveal; PATCH destination keeps BANK_TRANSFER; settled with saleId null; no refund.settled', async () => {
      const s = await sucursal();
      await credit(s, 60000);
      const created = await payout(s.manager.token, s.customerId, BODY).expect(
        200,
      );
      const refundId = created.body.refund.id as string;
      // A sale refund next to it: both list, filters still work.
      const saleId = await paidSale(s);
      await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(200);

      const list = (query: Record<string, unknown> = {}) =>
        http()
          .get('/sales/refunds')
          .query(query)
          .set('Authorization', bearer(s.manager.token))
          .expect(200);
      const ids = async (query: Record<string, unknown> = {}) =>
        (await list(query)).body.data.map((r: any) => r.id);
      expect(await ids()).toContain(refundId);
      expect((await list()).body.data).toHaveLength(2);
      expect(await ids({ destination: 'BANK_TRANSFER' })).toContain(refundId);
      expect(await ids({ destination: 'NONE' })).toEqual([]);
      expect(await ids({ canceledVia: 'BOT' })).not.toContain(refundId);
      expect(await ids({ q: 'rosa' })).toContain(refundId);
      expect(await ids({ q: s.phone.slice(-6) })).toContain(refundId);
      expect((await list()).body.counts).toMatchObject({ pending: 2 });

      const detail = await http()
        .get(`/sales/refunds/${refundId}`)
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      expect(detail.body).toMatchObject({
        origin: 'STORE_CREDIT_PAYOUT',
        sale: null,
      });
      expect(detail.body.history).toEqual([
        expect.objectContaining({
          action: 'CREATED',
          reason: 'El cliente pidió su dinero',
          byUser: { id: s.manager.userId, name: 'Gerente' },
        }),
      ]);
      const reveal = await http()
        .post(`/sales/refunds/${refundId}/bank-details/reveal`)
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      expect(reveal.body.clabe).toBe(CLABE_BBVA);

      const patch = (body: Record<string, unknown>) =>
        http()
          .patch(`/sales/refunds/${refundId}/destination`)
          .set('Authorization', bearer(s.manager.token))
          .send(body);
      const toCredit = await patch({
        expectedVersion: 1,
        reason: 'Mejor saldo',
        destination: { type: 'STORE_CREDIT' },
      }).expect(422);
      expect(toCredit.body.error).toBe('REFUND_DESTINATION_NOT_ALLOWED');
      await patch({
        expectedVersion: 1,
        reason: 'Otra cuenta',
        destination: { ...BANK_DEST, clabe: '002180700123456788' },
      }).expect(200);
      const deductions = await http()
        .patch(`/sales/refunds/${refundId}/deductions`)
        .set('Authorization', bearer(s.manager.token))
        .send({
          expectedVersion: 2,
          reason: 'x',
          deductions: [{ kind: 'MANUAL', amountCents: 100 }],
        })
        .expect(422);
      expect(deductions.body.error).toBe('REFUND_DEDUCTIONS_NOT_APPLICABLE');

      const settled = await settle(s.manager.token, refundId, {
        amountCents: 50000,
        reference: 'SPEI 55',
      }).expect(200);
      expect(settled.body).toMatchObject({
        refundId,
        saleId: null,
        status: 'SETTLED',
        outstandingCents: 0,
      });
      expect(
        await prisma.chatbotFeedItem.count({
          where: { tenantId: s.tenantId, type: 'refund.settled' },
        }),
      ).toBe(0);
      expect(await ids({ status: 'SETTLED' })).toEqual([refundId]);
    });

    it('a payout settled in cash is a cash movement of the session but no sale line of the closing; the legacy pending list carries saleId null', async () => {
      const s = await sucursal();
      await credit(s, 20000);
      const created = await payout(s.manager.token, s.customerId, {
        ...BODY,
        amountCents: 20000,
      }).expect(200);
      const refundId = created.body.refund.id as string;
      const pending = await http()
        .get('/sales/refunds/pending')
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      expect(
        pending.body.data.find((r: any) => r.id === refundId),
      ).toMatchObject({ saleId: null, outstandingCents: 20000 });
      // T4 follow-up (doc 74 T3-5) — every refund response is no-store.
      expect(pending.headers['cache-control']).toBe('no-store');

      const sessionId = await openSession(s.tenantId, s.manager.userId);
      const res = await settle(s.manager.token, refundId, {
        amountCents: 20000,
        method: 'cash',
        cashSessionId: sessionId,
      }).expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const moves = await prisma.cashMovement.findMany({
        where: { sessionId },
      });
      expect(moves).toHaveLength(1);
      expect(moves[0]).toMatchObject({
        kind: 'REFUND_SETTLEMENT',
        method: 'CASH',
        deltaCents: -20000,
        sourceId: res.body.settlementId,
      });
      const refs = await resolveMovementSales(
        prisma as never,
        s.tenantId,
        moves,
      );
      expect(refs.get(moves[0].id)).toEqual({ saleId: null, saleFolio: null });
      const extras = await buildClosingExtras(
        prisma as never,
        s.tenantId,
        sessionId,
      );
      expect(JSON.stringify(extras)).not.toContain(refundId);
    });
  });

  // ───────────────────────────────────────────── T3 verifier follow-ups ──

  describe('T3 verifier follow-ups', () => {
    it('PATCH deductions that leave the net at exactly what was settled → SETTLED and refund.settled (once)', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s);
      await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(200);
      const refund = await refundOf(saleId);
      await settle(s.manager.token, refund.id, {
        amountCents: PRICE - 10000,
        reference: 'SPEI 9',
      }).expect(200);
      expect(await feedTypes(saleId)).toEqual([]);
      const patched = await http()
        .patch(`/sales/refunds/${refund.id}/deductions`)
        .set('Authorization', bearer(s.manager.token))
        .send({
          expectedVersion: 2,
          reason: 'Se acordó descontar 100.00',
          deductions: [{ kind: 'MANUAL', amountCents: 10000 }],
        })
        .expect(200);
      expect(patched.body).toMatchObject({
        status: 'SETTLED',
        netCents: PRICE - 10000,
        remainingCents: 0,
      });
      expect(await feedTypes(saleId)).toEqual(['refund.settled']);
      const item = await prisma.chatbotFeedItem.findFirstOrThrow({
        where: { saleId, type: 'refund.settled' },
      });
      expect(item.payload).toMatchObject({
        amountCents: PRICE - 10000,
        method: 'BANK_TRANSFER',
        reference: 'SPEI 9',
      });
    });

    it('a bank_transfer settlement bound to a cash session is a `transfer` cash movement', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s);
      await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(200);
      const refund = await refundOf(saleId);
      const sessionId = await openSession(s.tenantId, s.manager.userId);
      const res = await settle(s.manager.token, refund.id, {
        amountCents: 30000,
        reference: 'SPEI 7',
        cashSessionId: sessionId,
      }).expect(200);
      const moves = await prisma.cashMovement.findMany({
        where: { sessionId },
      });
      expect(moves).toHaveLength(1);
      expect(moves[0]).toMatchObject({
        kind: 'REFUND_SETTLEMENT',
        method: 'TRANSFER',
        deltaCents: -30000,
        sourceType: 'REFUND',
        sourceId: res.body.settlementId,
      });
    });
  });
});
