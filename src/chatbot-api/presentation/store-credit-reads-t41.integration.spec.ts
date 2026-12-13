/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
/**
 * bot-sale-cancel / T4.1 — additive store credit read fields (follow-ups of
 * the frontend and the chatbot to S11; doc 74 «Adiciones (T4.1)», bot
 * contract «Adiciones (T4.1)») against PostgreSQL, over HTTP:
 *
 *   GET /sales                       row customer.storeCreditBalanceCents
 *   GET /chatbot-requests/:id        a resolved CANCELLATION keeps
 *                                    decision.refundPreview.destination
 *   GET /chatbot-api/checkouts/status  the receipt of a storeCreditCents
 *                                    checkout (storeCreditAppliedCents,
 *                                    paymentStatus, debtCents)
 *   refund.settled of a split refund (STORE_CREDIT + BANK_TRANSFER)
 *   202 refundPreview                expectedStoreCreditedCents /
 *                                    expectedRefundPendingCents
 *
 * Same harness as bot-sale-scr-t41.integration.spec.ts.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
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
import { SERVICE_CREDENTIAL_REPOSITORY } from '../domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../infrastructure/prisma-bot-audit-log.repository';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'store-credit-reads-t41-test-secret';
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

d('store credit reads T4.1 (PostgreSQL)', () => {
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
        data: { name: `PUBLICO-t41-${randomUUID()}`, isDefault: true },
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
              JWT_REFRESH_SECRET: 'store-credit-reads-t41-test-refresh',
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
        email: `${userId}@scr-t41.invalid`,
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
      email: `${userId}@scr-t41.invalid`,
      tenantId,
      tenantSlug: `scr-t41-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, token };
  }

  async function sucursal() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: { id: tenantId, name: 'Centro', slug: `scr-t41-${tenantId}` },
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
        // Settled when recorded (after the cancel): the automatic store credit
        // settlement is stamped with the real clock at cancel time and
        // `settlements[]` is ordered by `settledAt`, so a fixed past date here
        // would flip the order once the calendar passes it.
        settledAt: new Date().toISOString(),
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

  const inboxDetail = (s: Sucursal, requestId: string) =>
    http()
      .get(`/chatbot-requests/${requestId}`)
      .set('Authorization', bearer(s.manager.token))
      .expect(200);

  const approve = (s: Sucursal, requestId: string) =>
    http()
      .post(`/chatbot-requests/${requestId}/resolve`)
      .set('Authorization', bearer(s.manager.token))
      .set('Idempotency-Key', randomUUID())
      .send({ expectedVersion: 1, action: 'APPROVE_CANCELLATION' })
      .expect(200);

  // ───────────────────────────────────────────── FE 1: GET /sales rows ──

  describe('GET /sales rows (doc 74 Adiciones T4.1-1)', () => {
    it('customer.storeCreditBalanceCents on every row with a customer; customer null without one', async () => {
      const s = await sucursal();
      await credit(s, 12500);
      const withCustomer = await paidSale(s);
      const walkIn = await paidSale(s, undefined, {
        customerId: null,
        channel: 'POS',
      });
      const res = await http()
        .get('/sales')
        .query({ limit: 100 })
        .set('Authorization', bearer(s.manager.token))
        .expect(200);
      const row = (id: string) => res.body.data.find((r: any) => r.id === id);
      expect(row(withCustomer).customer).toEqual({
        id: s.customerId,
        name: 'Rosa Pérez',
        storeCreditBalanceCents: 12500,
      });
      expect(row(walkIn).customer).toBeNull();
    });
  });

  // ─────────────────────── FE 2: resolved CANCELLATION keeps destination ──

  describe('resolved CANCELLATION request (doc 74 Adiciones T4.1-2)', () => {
    it('decision.refundPreview.destination stays (masked) after APPROVE: STORE_CREDIT and BANK_TRANSFER', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const toCredit = await paidSale(s);
      const toBank = await paidSale(s);
      const a = await botCancel(s, toCredit, {
        refundDestination: { type: 'STORE_CREDIT' },
      }).expect(202);
      const b = await botCancel(s, toBank, {
        refundDestination: BANK_DEST,
      }).expect(202);
      await approve(s, a.body.requestId);
      await approve(s, b.body.requestId);

      const da = (await inboxDetail(s, a.body.requestId)).body;
      expect(da.status).toBe('RESOLVED');
      expect(da.decision.refundPreview.destination).toEqual({
        type: 'STORE_CREDIT',
      });
      expect(da.decision.resolution).toMatchObject({
        action: 'APPROVE_CANCELLATION',
      });
      // Read live: the sale is CANCELED, nothing is paid any more.
      expect(da.decision.saleStatus).toBe('CANCELED');
      expect(da.decision.refundPreview).toMatchObject({
        grossCents: 0,
        expectedNetCents: 0,
      });

      const db = (await inboxDetail(s, b.body.requestId)).body;
      expect(db.decision.refundPreview.destination).toEqual({
        type: 'BANK_TRANSFER',
        holderName: HOLDER,
        bankName: 'BBVA MEXICO',
        clabeLast4: '7899',
      });
      expect(JSON.stringify(db)).not.toContain(CLABE_BBVA);
    });
  });

  // ────────────────────────────── bot 1: GET /chatbot-api/checkouts/status ──

  describe('GET /chatbot-api/checkouts/status (bot contract Adiciones T4.1-1)', () => {
    it('succeeded: checkout.sale carries storeCreditAppliedCents, paymentStatus and debtCents of the storeCreditCents checkout', async () => {
      const s = await sucursal();
      await credit(s, 20000);
      const key = `co-${randomUUID()}`;
      const created = await checkout(
        s,
        { storeCreditCents: 15000 },
        undefined,
        undefined,
        key,
      ).expect(201);
      const res = await http()
        .get('/chatbot-api/checkouts/status')
        .set('Authorization', bearer(s.token))
        .set('X-Idempotency-Key', key)
        .expect(200);
      expect(res.body.status).toBe('succeeded');
      expect(res.body.checkout).toEqual(created.body);
      expect(res.body.checkout.sale).toMatchObject({
        storeCreditAppliedCents: 15000,
        storeCreditBalanceCents: 5000,
        paymentStatus: 'PARTIAL',
        paidCents: 15000,
        debtCents: ITEM_PRICE - 15000,
      });
      const unknown = await http()
        .get('/chatbot-api/checkouts/status')
        .set('Authorization', bearer(s.token))
        .set('X-Idempotency-Key', `co-${randomUUID()}`)
        .expect(200);
      expect(unknown.body).toEqual({ status: 'not_observed', checkout: null });
    });
  });

  // ─────────────────── bot 2: split refund (refund.settled, 202 preview) ──

  describe('split refund: part to store credit, part to the account (bot contract Adiciones T4.1-2)', () => {
    it('refund.settled: amountCents is the whole net; settlements[] tells STORE_CREDIT from BANK_TRANSFER', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s, [
        { method: 'STORE_CREDIT', amountCents: 30000 },
        { method: 'TRANSFER', amountCents: PRICE - 30000 },
      ]);
      await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(200);
      const refund = await refundOf(saleId);
      await settle(s.manager.token, refund.id, {
        amountCents: PRICE - 30000,
        reference: 'SPEI 0012345678',
      }).expect(200);
      const item = await prisma.chatbotFeedItem.findFirstOrThrow({
        where: { saleId, type: 'refund.settled' },
      });
      const payload = item.payload as any;
      expect(payload).toMatchObject({
        amountCents: PRICE,
        method: 'BANK_TRANSFER',
        reference: 'SPEI 0012345678',
        destination: { type: 'BANK_TRANSFER', clabeLast4: '7899' },
      });
      expect(
        payload.settlements.map((x: any) => [x.method, x.amountCents]),
      ).toEqual([
        ['STORE_CREDIT', 30000],
        ['BANK_TRANSFER', PRICE - 30000],
      ]);
    });

    it('a `transfer` settlement (the generic POS tender, still accepted) reads as TRANSFER in refund.settled: money sent outside the store credit, like BANK_TRANSFER', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s, [
        { method: 'STORE_CREDIT', amountCents: 30000 },
        { method: 'TRANSFER', amountCents: PRICE - 30000 },
      ]);
      await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(200);
      const refund = await refundOf(saleId);
      await settle(s.manager.token, refund.id, {
        method: 'transfer',
        amountCents: PRICE - 30000,
        reference: 'SPEI 0099',
      }).expect(200);
      const item = await prisma.chatbotFeedItem.findFirstOrThrow({
        where: { saleId, type: 'refund.settled' },
      });
      const payload = item.payload as any;
      expect(payload).toMatchObject({
        amountCents: PRICE,
        method: 'TRANSFER',
        reference: 'SPEI 0099',
      });
      expect(
        payload.settlements.map((x: any) => [x.method, x.amountCents]),
      ).toEqual([
        ['STORE_CREDIT', 30000],
        ['TRANSFER', PRICE - 30000],
      ]);
    });

    it('202 refundPreview: expectedStoreCreditedCents + expectedRefundPendingCents = expectedNetCents (bank, store credit, deductions, replay)', async () => {
      const s = await sucursal();
      await settings(s, {
        botCancelMode: 'ALWAYS_APPROVAL',
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const split = [
        { method: 'STORE_CREDIT' as const, amountCents: 30000 },
        { method: 'TRANSFER' as const, amountCents: PRICE - 30000 },
      ];
      // Bank destination: the store credit part comes back to the balance,
      // the rest (after the shipping deduction) goes to the account.
      const bankSale = await paidSale(s, split);
      const bank = await botCancel(s, bankSale, {
        refundDestination: BANK_DEST,
      }).expect(202);
      expect(bank.body.refundPreview).toMatchObject({
        paidCents: PRICE,
        expectedNetCents: PRICE - SHIPPING,
        expectedStoreCreditedCents: 30000,
        expectedRefundPendingCents: PRICE - SHIPPING - 30000,
      });
      // The replay (open request) answers the same split.
      const replay = await botCancel(s, bankSale, {
        refundDestination: BANK_DEST,
      }).expect(202);
      expect(replay.body.refundPreview).toEqual(bank.body.refundPreview);

      // Store credit destination: the whole net goes to the balance.
      const creditSale = await paidSale(s, split);
      const toCredit = await botCancel(s, creditSale, {
        refundDestination: { type: 'STORE_CREDIT' },
      }).expect(202);
      expect(toCredit.body.refundPreview).toMatchObject({
        expectedNetCents: PRICE - SHIPPING,
        expectedStoreCreditedCents: PRICE - SHIPPING,
        expectedRefundPendingCents: 0,
      });

      // No store credit paid: everything to the account.
      const plainSale = await paidSale(s);
      const plain = await botCancel(s, plainSale, {
        refundDestination: BANK_DEST,
      }).expect(202);
      expect(plain.body.refundPreview).toMatchObject({
        expectedStoreCreditedCents: 0,
        expectedRefundPendingCents: PRICE - SHIPPING,
      });

      // What the approval then writes matches the preview.
      await approve(s, bank.body.requestId);
      const refund = await refundOf(bankSale);
      expect(refund.storeCreditedCents).toBe(30000);
      expect(refund.amountCents - refund.storeCreditedCents).toBe(
        PRICE - SHIPPING - 30000,
      );
    });
  });
});
