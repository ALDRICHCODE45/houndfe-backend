/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument */
/**
 * bot-sale-cancel / T1 (S1-S8; docs/chatbot-handoff/sale-cancel-bot-contract.md
 * §2, §4, §5, §7.4; docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §3,
 * §9) against PostgreSQL:
 *
 *   POST /chatbot-api/sales/:saleId/cancel                (bot, `sales:write`)
 *   GET  /chatbot-api/customers/by-phone/:phone/orders    (bot, `customers:read`)
 *   POST /sales/:id/cancel                                (staff, delete:Sale)
 *
 * Boots the REAL ChatbotApiModule (it imports SalesModule, so the staff
 * controllers run behind the real JWT -> tenant -> permissions guards). Only
 * the credential repository and the bot audit log are in-memory fixtures. The
 * staff notice is delivered by the real notify consumer.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import {
  BotCredentials,
  disconnectWorldPrisma,
  worldPrisma,
} from '../../delivery-zones/test-support/delivery-zone-world';
import { toNotificationView } from '../../notifications/domain/notification-view';
import type { NotificationEventsPort } from '../../notifications/domain/notification-events.port';
import { listNotificationRows } from '../../notifications/infrastructure/notification-rows';
import { ChatbotRequestNotifyConsumer } from '../../notifications/outbox/chatbot-request-notify.consumer';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { ChatbotApiModule } from '../chatbot-api.module';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../infrastructure/prisma-bot-audit-log.repository';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'bot-sale-cancel-test-secret';
const PHONE = { phoneCountryCode: '52', phone: '5512349901' };
const OTHER_PHONE = { phoneCountryCode: '52', phone: '5512340002' };
const PRICE = 89800;
const SCOPES = [
  'customers:read',
  'customers:write',
  'sales:create',
  'sales:write',
];

/** bot-sale-cancel / T3 (S10) — paid bot cancels need a destination. */
const REFUND_DESTINATION = {
  type: 'BANK_TRANSFER',
  clabe: '012180001234567899',
  holderName: 'Rosa Pérez',
};
const MASKED_DESTINATION = {
  type: 'BANK_TRANSFER',
  holderName: 'Rosa Pérez',
  bankName: 'BBVA MEXICO',
  clabeLast4: '7899',
};

d('bot sale cancel (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const credentials = new BotCredentials();
  const audit = { append: jest.fn(() => Promise.resolve()) };
  const jwt = new JwtService({
    secret: JWT_SECRET,
    signOptions: { expiresIn: '1h' },
  });
  const noEvents: NotificationEventsPort = {
    publishCreated: () => Promise.resolve(),
  };
  const consumer = new ChatbotRequestNotifyConsumer(
    prisma as unknown as PrismaService,
    noEvents,
    () => new Date(),
    25,
    3,
  );
  let app: INestApplication;
  const tenantIds: string[] = [];
  const userIds: string[] = [];
  const createdPriceListIds: string[] = [];
  let defaultListId: string;

  beforeAll(async () => {
    const existingDefault = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      defaultListId = existingDefault.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-cancel-${randomUUID()}`, isDefault: true },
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
              JWT_REFRESH_SECRET: 'bot-sale-cancel-test-refresh',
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
        ChatbotApiModule,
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
        email: `${userId}@cancel.invalid`,
        hashedPassword: 'unused-test-fixture',
        isActive: true,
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
      email: `${userId}@cancel.invalid`,
      tenantId,
      tenantSlug: `cancel-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, token };
  }

  async function sucursal() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: { id: tenantId, name: 'Centro', slug: `cancel-${tenantId}` },
    });
    const cashier = await user(tenantId, 'Bot cashier', []);
    const staff = await user(tenantId, 'Gerente', [
      'Sale:read',
      'Sale:delete',
      'Sale:update',
    ]);
    const refunds = await user(tenantId, 'Reembolsos', ['SaleRefund:read']);
    const noRefunds = await user(tenantId, 'Cajero', ['Sale:read']);
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        name: 'Croquetas',
        useStock: true,
        quantity: 50,
      },
    });
    await prisma.priceList.create({
      data: {
        tenantId,
        productId,
        globalPriceListId: defaultListId,
        priceCents: PRICE,
      },
    });
    await prisma.shippingOrigin.create({
      data: {
        tenantId,
        addressLine1: 'Av. Reforma 1',
        neighborhood: 'Centro',
        municipality: 'Cuauhtémoc',
        state: 'Ciudad de México',
        postalCode: '06000',
        contactPhone: '5512345678',
      },
    });
    const customerId = randomUUID();
    await prisma.customer.create({
      data: {
        id: customerId,
        tenantId,
        firstName: 'Rosa',
        lastName: 'Pérez',
        ...PHONE,
      },
    });
    const otherCustomerId = randomUUID();
    await prisma.customer.create({
      data: {
        id: otherCustomerId,
        tenantId,
        firstName: 'Otro',
        ...OTHER_PHONE,
      },
    });
    const token = credentials.register(tenantId, SCOPES);
    return {
      tenantId,
      cashierUserId: cashier.userId,
      staff,
      refunds,
      noRefunds,
      productId,
      customerId,
      otherCustomerId,
      token,
    };
  }
  type Sucursal = Awaited<ReturnType<typeof sucursal>>;

  const http = () => request(app.getHttpServer());

  /** A real bot sale (CONFIRMED, ONLINE, CREDIT, stock charged). */
  async function botSale(s: Sucursal): Promise<{ saleId: string }> {
    const res = await http()
      .post('/chatbot-api/sales')
      .set('Authorization', `Bearer ${s.token}`)
      .set('X-Idempotency-Key', `sale-${randomUUID()}`)
      .send({
        cashierUserId: s.cashierUserId,
        customerId: s.customerId,
        items: [
          {
            productId: s.productId,
            productName: 'Croquetas',
            quantity: 2,
            unitPriceCents: PRICE,
          },
        ],
        shipping: { mode: 'pickup' },
      })
      .expect(201);
    return { saleId: res.body.saleId };
  }

  /** A synthetic sale row (bot DELIVERY order by default). */
  async function rawSale(
    s: Sucursal,
    overrides: Record<string, unknown> = {},
    payments: Array<{ method: 'CASH' | 'TRANSFER'; amountCents: number }> = [],
  ): Promise<string> {
    const id = randomUUID();
    await prisma.sale.create({
      data: {
        id,
        tenantId: s.tenantId,
        userId: s.cashierUserId,
        customerId: s.customerId,
        status: 'CONFIRMED',
        channel: 'ONLINE',
        fulfillmentMode: 'DELIVERY',
        deliveryStatus: 'PENDING',
        paymentStatus: 'CREDIT',
        subtotalCents: PRICE,
        totalCents: PRICE,
        debtCents: PRICE,
        paidCents: 0,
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

  const paidSale = (s: Sucursal, overrides: Record<string, unknown> = {}) =>
    rawSale(
      s,
      {
        paymentStatus: 'PAID',
        paidCents: PRICE,
        debtCents: 0,
        ...overrides,
      },
      [
        { method: 'TRANSFER', amountCents: 50000 },
        { method: 'CASH', amountCents: PRICE - 50000 },
      ],
    );

  const botCancel = (
    s: Sucursal,
    saleId: string,
    body: Record<string, unknown> = {},
    key?: string,
  ) => {
    const req = http()
      .post(`/chatbot-api/sales/${saleId}/cancel`)
      .set('Authorization', `Bearer ${s.token}`);
    if (key !== undefined) req.set('X-Idempotency-Key', key);
    return req.send({
      ...PHONE,
      reason: 'CUSTOMER_REQUEST',
      refundDestination: REFUND_DESTINATION,
      ...body,
    });
  };

  const posCancel = (s: Sucursal, saleId: string) =>
    http()
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', `Bearer ${s.staff.token}`)
      .send({ reason: 'OUT_OF_STOCK', cancelNote: 'sin existencias' });

  const saleRow = (saleId: string) =>
    prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
  const refundRows = (saleId: string) =>
    prisma.saleRefund.findMany({ where: { saleId } });
  const feedRows = (saleId: string) =>
    prisma.chatbotFeedItem.findMany({ where: { saleId } });

  async function drainNotices() {
    for (let i = 0; i < 200 && (await consumer.processOne()); i++) {
      // drain
    }
  }

  async function noticesOf(tenantId: string, userId: string) {
    const rows = await listNotificationRows(prisma, {
      tenantId,
      userId,
      unreadOnly: false,
      take: 50,
    });
    return rows.map((row) => toNotificationView(row));
  }

  describe('S1 ownership', () => {
    it('another customer phone → 404 SALE_NOT_FOUND like an unknown id; nothing changes', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s);

      const foreign = await botCancel(s, saleId, OTHER_PHONE).expect(404);
      const unknown = await botCancel(s, randomUUID()).expect(404);
      expect(foreign.body).toMatchObject({
        statusCode: 404,
        error: 'SALE_NOT_FOUND',
      });
      expect(unknown.body.error).toBe('SALE_NOT_FOUND');
      // Revealing nothing: the same body as an unknown id.
      expect(Object.keys(foreign.body).sort()).toEqual(
        Object.keys(unknown.body).sort(),
      );

      expect((await saleRow(saleId)).status).toBe('CONFIRMED');
      expect(await refundRows(saleId)).toHaveLength(0);
      expect(
        await prisma.saleIdempotency.count({
          where: { tenantId: s.tenantId },
        }),
      ).toBe(0);
    });

    it('a sale without customer is nobody’s → 404', async () => {
      const s = await sucursal();
      const saleId = await rawSale(s, { customerId: null });
      await botCancel(s, saleId).expect(404);
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');
    });

    it('phoneCountryCode and phone are required (400)', async () => {
      const s = await sucursal();
      const saleId = await rawSale(s);
      await http()
        .post(`/chatbot-api/sales/${saleId}/cancel`)
        .set('Authorization', `Bearer ${s.token}`)
        .send({ reason: 'CUSTOMER_REQUEST' })
        .expect(400);
      await botCancel(s, saleId, { phone: '55-12' }).expect(400);
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');
    });

    it('without cashierUserId the actor is the sale cashier; a foreign cashierUserId → 422 CASHIER_NOT_FOUND', async () => {
      const s = await sucursal();
      const saleId = await rawSale(s);
      const foreign = await botCancel(s, saleId, {
        cashierUserId: randomUUID(),
      }).expect(422);
      expect(foreign.body.error).toBe('CASHIER_NOT_FOUND');
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');

      await botCancel(s, saleId).expect(200);
      expect((await saleRow(saleId)).canceledByUserId).toBe(s.cashierUserId);
    });
  });

  describe('happy path, S6 canceledVia, S7 no feed for a bot cancel', () => {
    it('unpaid real bot sale: 200 CANCELED, canceledVia BOT, refund null, stock back, no feed item, no notice', async () => {
      const s = await sucursal();
      const { saleId } = await botSale(s);
      expect(
        (
          await prisma.product.findUniqueOrThrow({
            where: { id: s.productId },
          })
        ).quantity,
      ).toBe(48);

      const res = await botCancel(s, saleId).expect(200);

      const sale = await saleRow(saleId);
      expect(res.body).toEqual({
        outcome: 'CANCELED',
        saleId,
        folio: sale.folio,
        status: 'CANCELED',
        canceledAt: sale.canceledAt?.toISOString(),
        canceledVia: 'BOT',
        cancelReason: 'CUSTOMER_REQUEST',
        refundedCents: 0,
        restockedItems: [
          { productId: s.productId, variantId: null, quantity: 2 },
        ],
        refund: null,
      });
      expect(sale.canceledVia).toBe('BOT');
      expect(
        (
          await prisma.product.findUniqueOrThrow({
            where: { id: s.productId },
          })
        ).quantity,
      ).toBe(50);
      expect(await feedRows(saleId)).toHaveLength(0);
      expect(
        await prisma.outboxEvent.count({
          where: {
            tenantId: s.tenantId,
            eventType: 'chatbot_request.notify',
          },
        }),
      ).toBe(0);
    });
  });

  describe('S2 idempotency + S4 refund block + S8 one refund per sale + S6 notice', () => {
    it('paid sale: one refund row, refund block, staff notice to read:SaleRefund; same key with another reason replays', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s);
      const key = randomUUID();

      const first = await botCancel(s, saleId, {}, key).expect(200);

      const refunds = await refundRows(saleId);
      expect(refunds).toHaveLength(1);
      expect(refunds[0]).toMatchObject({
        amountCents: PRICE,
        reason: 'CUSTOMER_REQUEST',
        status: 'PENDING',
        salePaymentId: null,
      });
      expect(first.body).toMatchObject({
        outcome: 'CANCELED',
        canceledVia: 'BOT',
        refundedCents: PRICE,
        refund: {
          refundId: refunds[0].id,
          paidCents: PRICE,
          deductions: [],
          netCents: PRICE,
          storeCreditedCents: 0,
          refundPendingCents: PRICE,
          // T3 (S10) — the masked destination.
          destination: MASKED_DESTINATION,
        },
      });

      const replay = await botCancel(
        s,
        saleId,
        { reason: 'ORDER_ERROR' },
        key,
      ).expect(200);
      expect(replay.body).toEqual(first.body);
      // Without a key: the stored result of the canceled sale.
      const noKey = await botCancel(s, saleId, {
        reason: 'OTHER',
      }).expect(200);
      expect(noKey.body).toEqual(first.body);
      expect(await refundRows(saleId)).toHaveLength(1);

      // S6 — in-app notice for read:SaleRefund holders only.
      await drainNotices();
      const notices = await noticesOf(s.tenantId, s.refunds.userId);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        type: 'refund.bot_cancel_pending',
        title: 'Cliente canceló por WhatsApp',
        refundId: refunds[0].id,
        saleId,
        folio: (await saleRow(saleId)).folio,
        amountCents: PRICE,
        canceledVia: 'BOT',
        customerId: s.customerId,
        requestId: null,
      });
      expect(notices[0].body).toContain('reembolso pendiente $898.00');
      expect(notices[0].body).toContain('Rosa Pérez');
      expect(await noticesOf(s.tenantId, s.noRefunds.userId)).toHaveLength(0);
    });

    it('the same key for another sale → 409 IDEMPOTENCY_KEY_CONFLICT; a malformed key → 400 INVALID_IDEMPOTENCY_KEY', async () => {
      const s = await sucursal();
      const first = await rawSale(s);
      const second = await rawSale(s);
      const key = randomUUID();
      await botCancel(s, first, {}, key).expect(200);

      const conflict = await botCancel(s, second, {}, key).expect(409);
      expect(conflict.body.error).toBe('IDEMPOTENCY_KEY_CONFLICT');
      expect((await saleRow(second)).status).toBe('CONFIRMED');

      for (const bad of ['x'.repeat(129), '   ', 'a\tb']) {
        const res = await botCancel(s, second, {}, bad).expect(400);
        expect(res.body.error).toBe('INVALID_IDEMPOTENCY_KEY');
      }
      expect((await saleRow(second)).status).toBe('CONFIRMED');
    });

    it('a business error releases the key: the retry with the same key runs again', async () => {
      const s = await sucursal();
      const saleId = await rawSale(s, { deliveryStatus: 'SHIPPED' });
      const key = randomUUID();
      const refused = await botCancel(s, saleId, {}, key).expect(409);
      expect(refused.body.error).toBe('SALE_DELIVERED_CANNOT_CANCEL');

      await prisma.sale.update({
        where: { id: saleId },
        data: { deliveryStatus: 'PENDING' },
      });
      await botCancel(s, saleId, {}, key).expect(200);
      expect((await saleRow(saleId)).status).toBe('CANCELED');
    });
  });

  describe('S3 cancellable / cancelBlockReason in the order history (same rules as the cancel)', () => {
    it('SHIPPED, DELIVERED, active label and a cancellable order', async () => {
      const s = await sucursal();
      const day = (n: number) => new Date(Date.UTC(2026, 11, n, 12));
      const shipped = await rawSale(s, {
        deliveryStatus: 'SHIPPED',
        confirmedAt: day(1),
      });
      const delivered = await rawSale(s, {
        deliveryStatus: 'DELIVERED',
        confirmedAt: day(2),
      });
      const counter = await rawSale(s, {
        channel: 'POS',
        fulfillmentMode: null,
        deliveryStatus: 'DELIVERED',
        confirmedAt: day(3),
      });
      const labelled = await rawSale(s, {
        deliveryMethod: 'CARRIER',
        confirmedAt: day(4),
      });
      const shipment = await prisma.shipment.create({
        data: {
          tenantId: s.tenantId,
          saleId: labelled,
          status: 'PURCHASED',
          provider: 'ENVIOS_PERROS',
          carrier: 'DHL',
          service: 'Económica',
          trackingNumber: `TN-${randomUUID().slice(0, 8)}`,
          providerShipmentId: null,
          quotedCostCents: 15000,
          labelFormat: 'thermal_4x6',
          cartaPorte: {},
          package: {},
          providerRef: {},
          createdByUserId: s.staff.userId,
        },
      });
      const ok = await rawSale(s, { confirmedAt: day(5) });

      const res = await http()
        .get(`/chatbot-api/customers/by-phone/${PHONE.phone}/orders`)
        .query({ phoneCountryCode: PHONE.phoneCountryCode })
        .set('Authorization', `Bearer ${s.token}`)
        .expect(200);
      const orders = res.body as Array<Record<string, any>>;
      const byId = new Map<string, Record<string, any>>(
        orders.map((order) => [order.saleId as string, order]),
      );
      const flags = (id: string) => ({
        cancellable: byId.get(id).cancellable,
        cancelBlockReason: byId.get(id).cancelBlockReason,
      });
      expect(flags(ok)).toEqual({ cancellable: true, cancelBlockReason: null });
      expect(flags(labelled)).toEqual({
        cancellable: false,
        cancelBlockReason: 'SHIPMENT_ACTIVE',
      });
      expect(flags(counter)).toEqual({
        cancellable: false,
        cancelBlockReason: 'DELIVERED',
      });
      expect(flags(delivered)).toEqual({
        cancellable: false,
        cancelBlockReason: 'DELIVERED',
      });
      expect(flags(shipped)).toEqual({
        cancellable: false,
        cancelBlockReason: 'SHIPPED',
      });
      expect(byId.get(ok).pendingCancellation).toBeNull();

      // The cancel route answers the same way.
      expect((await botCancel(s, shipped).expect(409)).body.error).toBe(
        'SALE_DELIVERED_CANNOT_CANCEL',
      );
      expect((await botCancel(s, delivered).expect(409)).body.error).toBe(
        'SALE_DELIVERED_CANNOT_CANCEL',
      );
      // The bot never cancels a delivered counter sale (the POS still can).
      expect((await botCancel(s, counter).expect(409)).body.error).toBe(
        'SALE_DELIVERED_CANNOT_CANCEL',
      );
      const active = await botCancel(s, labelled).expect(409);
      expect(JSON.stringify(active.body)).toContain('SHIPMENT_ACTIVE');
      expect(JSON.stringify(active.body)).toContain(shipment.id);
      for (const id of [shipped, delivered, counter, labelled]) {
        expect((await saleRow(id)).status).toBe('CONFIRMED');
      }
    });
  });

  describe('S4 edge: CREDIT sale with partial payments refunds what was paid (every origin)', () => {
    const creditWithAbono = (s: Sucursal) =>
      rawSale(
        s,
        {
          paymentStatus: 'CREDIT',
          totalCents: 100000,
          subtotalCents: 100000,
          paidCents: 30000,
          debtCents: 70000,
        },
        [{ method: 'CASH', amountCents: 30000 }],
      );

    it('bot cancel → refundedCents 30000 and refundPendingCents 30000, debt annulled', async () => {
      const s = await sucursal();
      const saleId = await creditWithAbono(s);
      const res = await botCancel(s, saleId).expect(200);
      expect(res.body).toMatchObject({
        refundedCents: 30000,
        refund: {
          paidCents: 30000,
          netCents: 30000,
          refundPendingCents: 30000,
        },
      });
      const refunds = await refundRows(saleId);
      expect(refunds.map((r) => r.amountCents)).toEqual([30000]);
      expect((await saleRow(saleId)).openDebtCents).toBe(0);
    });

    it('POS cancel → refundedCents 30000 and one refund row', async () => {
      const s = await sucursal();
      const saleId = await creditWithAbono(s);
      const res = await posCancel(s, saleId).expect(200);
      expect(res.body).toMatchObject({
        saleId,
        status: 'CANCELED',
        refundedCents: 30000,
        canceledVia: 'POS',
      });
      expect((await refundRows(saleId)).map((r) => r.amountCents)).toEqual([
        30000,
      ]);
    });
  });

  describe('S5 a PENDING transfer receipt of a canceled sale', () => {
    it('is REJECTED with SALE_CANCELED, its TRANSFER_RECEIPT request CANCELLED (SALE_CANCELED) and request.cancelled cancelledBy SYSTEM', async () => {
      const s = await sucursal();
      const saleId = await rawSale(s);
      const upload = await http()
        .post(`/chatbot-api/sales/${saleId}/receipts`)
        .set('Authorization', `Bearer ${s.token}`)
        .send({
          mediaUrl: 'https://example.com/receipt.jpg',
          declaredAmountCents: PRICE,
        })
        .expect(201);
      const receiptId = upload.body.receiptId as string;
      const requestBefore = await prisma.chatbotRequest.findFirstOrThrow({
        where: { receiptEvidenceId: receiptId },
      });
      expect(requestBefore.status).toBe('NEW');

      await botCancel(s, saleId).expect(200);

      const receipt = await prisma.receiptEvidence.findUniqueOrThrow({
        where: { id: receiptId },
      });
      expect(receipt).toMatchObject({
        status: 'REJECTED',
        rejectionReason: 'SALE_CANCELED',
        customerReason: null,
      });
      const requestAfter = await prisma.chatbotRequest.findUniqueOrThrow({
        where: { id: requestBefore.id },
      });
      expect(requestAfter).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'SALE_CANCELED',
        version: requestBefore.version + 1,
      });
      const event = await prisma.chatbotRequestEvent.findFirstOrThrow({
        where: { requestId: requestBefore.id, type: 'CANCELLED' },
      });
      expect(event).toMatchObject({
        actorKind: 'SYSTEM',
        actorId: null,
        fromStatus: 'NEW',
        toStatus: 'CANCELLED',
      });
      const items = await prisma.chatbotFeedItem.findMany({
        where: { requestId: requestBefore.id, type: 'request.cancelled' },
      });
      expect(items).toHaveLength(1);
      expect(items[0].payload).toEqual({
        requestId: requestBefore.id,
        reason: 'SALE_CANCELED',
        cancelledBy: 'SYSTEM',
      });
      // Not paid: the receipt never counts.
      expect((await saleRow(saleId)).paidCents).toBe(0);
    });
  });

  describe('S7 sale.canceled_by_staff: staff cancel of a bot sale only', () => {
    it('POS cancel of a bot (ONLINE) sale → one feed item with the contract payload; canceledVia POS', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s);
      const res = await posCancel(s, saleId).expect(200);

      const sale = await saleRow(saleId);
      expect(sale.canceledVia).toBe('POS');
      const refunds = await refundRows(saleId);
      expect(refunds).toHaveLength(1);
      expect(res.body).toMatchObject({
        canceledVia: 'POS',
        refundedCents: PRICE,
        refund: {
          refundId: refunds[0].id,
          grossCents: PRICE,
          deductions: [],
          netCents: PRICE,
          remainingCents: PRICE,
          destination: null,
        },
      });

      const items = await feedRows(saleId);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        type: 'sale.canceled_by_staff',
        requestId: null,
        saleId,
      });
      expect(items[0].payload).toEqual({
        saleId,
        folio: sale.folio,
        branchName: 'Centro',
        customerFirstName: 'Rosa',
        phoneCountryCode: PHONE.phoneCountryCode,
        phone: PHONE.phone,
        conversationRef: null,
        canceledAt: sale.canceledAt?.toISOString(),
        cancelReason: 'OUT_OF_STOCK',
        refund: {
          refundId: refunds[0].id,
          paidCents: PRICE,
          deductions: [],
          netCents: PRICE,
          storeCreditedCents: 0,
          refundPendingCents: PRICE,
          destination: null,
        },
      });
      // Staff cancels never raise the bot-cancel notice.
      await drainNotices();
      expect(await noticesOf(s.tenantId, s.refunds.userId)).toHaveLength(0);

      // A replayed POS cancel writes nothing twice.
      await posCancel(s, saleId).expect(200);
      expect(await feedRows(saleId)).toHaveLength(1);
    });

    it('POS cancel of a POS sale with the same customer → no feed item; behavior as before', async () => {
      const s = await sucursal();
      const saleId = await rawSale(
        s,
        {
          channel: 'POS',
          fulfillmentMode: null,
          deliveryStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          paidCents: PRICE,
          debtCents: 0,
        },
        [{ method: 'CASH', amountCents: PRICE }],
      );
      const res = await posCancel(s, saleId).expect(200);
      expect(res.body).toMatchObject({
        saleId,
        status: 'CANCELED',
        refundedCents: PRICE,
        restockedItems: [],
        canceledVia: 'POS',
      });
      const sale = await saleRow(saleId);
      expect(sale).toMatchObject({
        status: 'CANCELED',
        cancelReason: 'OUT_OF_STOCK',
        cancelNote: 'sin existencias',
        canceledByUserId: s.staff.userId,
        canceledVia: 'POS',
      });
      expect(await feedRows(saleId)).toHaveLength(0);
      const detail = await http()
        .get(`/sales/${saleId}`)
        .set('Authorization', `Bearer ${s.staff.token}`)
        .expect(200);
      expect(detail.body.canceledVia).toBe('POS');
    });

    it('a bot cancel after a staff cancel replays with canceledVia POS and writes nothing', async () => {
      const s = await sucursal();
      const saleId = await paidSale(s);
      await posCancel(s, saleId).expect(200);
      const replay = await botCancel(s, saleId).expect(200);
      expect(replay.body).toMatchObject({
        outcome: 'CANCELED',
        canceledVia: 'POS',
        cancelReason: 'OUT_OF_STOCK',
        refundedCents: PRICE,
        refund: { paidCents: PRICE, refundPendingCents: PRICE },
      });
      expect(await refundRows(saleId)).toHaveLength(1);
      expect(await feedRows(saleId)).toHaveLength(1);
    });
  });
});
