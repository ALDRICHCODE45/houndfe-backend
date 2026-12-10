/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- supertest response bodies are untyped JSON */
/**
 * payment-reminders / T1 (S1-S5) against PostgreSQL, through the REAL bot
 * routes (ChatbotApiModule imports SalesModule):
 *
 *   - S1: the bot confirm stores `paymentDueAt = confirmedAt +
 *     paymentDeadlineHours` (tenant setting, default 48 h); the 15-day
 *     `dueDate` is unchanged; marking the sale pay-in-store clears it;
 *   - S4: the sweep (driven through the store's `tick(now)` and the hold
 *     scheduler's clock) enqueues AFTER_ORDER, then BEFORE_DUE, exactly once
 *     each; nothing with the switch OFF (stage unchanged, so turning it on
 *     sends what is due from then), nor for paid / partially paid /
 *     cancelled / receipt-pending / pay-in-store / pre-release sales;
 *   - previous behavior: a pay-in-store sale still gets `sale.pickup_reminder`
 *     from the hold sweep and never a payment reminder;
 *   - S5: checkout status (succeeded) and order history carry `paymentDueAt`
 *     and `paymentState`, next to their unchanged fields.
 *
 * No ScheduleModule is loaded, so `@Interval` is inert. Assertions are per
 * sale: other suites' rows may also be due.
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
} from '../delivery-zones/test-support/delivery-zone-world';
import { ChatbotApiModule } from '../chatbot-api/chatbot-api.module';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../chatbot-api/domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../chatbot-api/infrastructure/prisma-bot-audit-log.repository';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { PaymentReminderSweepStore } from './payment-reminder-sweep.store';
import { SaleHoldSweepScheduler } from './sale-hold-sweep.scheduler';
import { seedHoldCalendar } from './test-support/hold-calendar-world';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'payment-reminders-test-secret';
const PRICE = 45000;
const STOCK = 50;
const HOUR = 3_600_000;
const SCOPES = [
  'customers:read',
  'customers:write',
  'sales:create',
  'sales:write',
];
const TYPE = 'sale.payment_reminder';

d('payment reminders (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const credentials = new BotCredentials();
  const audit = { append: jest.fn(() => Promise.resolve()) };
  const jwt = new JwtService({
    secret: JWT_SECRET,
    signOptions: { expiresIn: '1h' },
  });
  let app: INestApplication;
  let sweep: PaymentReminderSweepStore;
  let scheduler: SaleHoldSweepScheduler;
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
        data: { name: `PUBLICO-reminders-${randomUUID()}`, isDefault: true },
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
              JWT_REFRESH_SECRET: 'payment-reminders-test-refresh',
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
    sweep = app.get(PaymentReminderSweepStore);
    scheduler = app.get(SaleHoldSweepScheduler);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app?.close();
    if (tenantIds.length > 0) {
      await prisma.notification.deleteMany({
        where: { tenantId: { in: tenantIds } },
      });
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
        email: `${userId}@reminders.invalid`,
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
      email: `${userId}@reminders.invalid`,
      tenantId,
      tenantSlug: `reminders-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, token };
  }

  /**
   * A branch with the hold calendar (settings row: deadline 48 h, switch OFF
   * by the column defaults), one product, one customer with a chat.
   * `settings` overrides the two payment reminder columns; `null` = no
   * settings row at all (the defaults).
   */
  async function sucursal(
    settings: {
      paymentDeadlineHours?: number;
      paymentRemindersEnabled?: boolean;
    } | null = { paymentRemindersEnabled: true },
  ) {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: {
        id: tenantId,
        name: 'Sucursal Norte',
        slug: `reminders-${tenantId}`,
      },
    });
    if (settings) {
      await seedHoldCalendar(prisma, tenantId);
      await prisma.chatbotAttentionSettings.update({
        where: { tenantId },
        data: settings,
      });
    }
    const cashier = await user(tenantId, 'Bot cashier', []);
    const staff = await user(tenantId, 'Mostrador', [
      'Sale:read',
      'Sale:update',
    ]);
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        name: 'Croquetas',
        useStock: true,
        quantity: STOCK,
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
        addressLine1: 'Av. Juárez 2',
        neighborhood: 'Centro',
        municipality: 'Cuauhtémoc',
        state: 'Ciudad de México',
        postalCode: '06000',
        contactPhone: '5512345678',
      },
    });
    const phone = `5513${String(100_000 + ++phoneSeq).padStart(6, '0')}`;
    const customerId = randomUUID();
    await prisma.customer.create({
      data: {
        id: customerId,
        tenantId,
        firstName: 'Iris',
        phoneCountryCode: '52',
        phone,
      },
    });
    const conversationRef = `wa:52${phone}`;
    await prisma.chatbotConversation.create({
      data: { tenantId, conversationRef, customerKey: `52${phone}` },
    });
    const token = credentials.register(tenantId, SCOPES);
    return {
      tenantId,
      cashierUserId: cashier.userId,
      staff,
      productId,
      customerId,
      phone,
      conversationRef,
      token,
    };
  }
  type Sucursal = Awaited<ReturnType<typeof sucursal>>;

  const http = () => request(app.getHttpServer());

  /** A real bot checkout (unpaid pickup sale). */
  async function checkout(s: Sucursal) {
    const key = `co-${randomUUID()}`;
    const res = await http()
      .post('/chatbot-api/checkouts')
      .set('Authorization', `Bearer ${s.token}`)
      .set('X-Idempotency-Key', key)
      .send({
        phoneCountryCode: '52',
        phone: s.phone,
        customer: { mode: 'existing', customerId: s.customerId },
        sale: {
          cashierUserId: s.cashierUserId,
          items: [
            {
              productId: s.productId,
              productName: 'Croquetas',
              quantity: 1,
              unitPriceCents: PRICE,
            },
          ],
          expectedTotalCents: PRICE,
          shipping: { mode: 'pickup' },
        },
      })
      .expect(201);
    const saleId: string = res.body.sale.saleId;
    const row = await saleRow(saleId);
    return {
      key,
      body: res.body,
      saleId,
      folio: res.body.sale.folio as string,
      confirmedAt: row.confirmedAt as Date,
      paymentDueAt: row.paymentDueAt,
    };
  }

  /** A real bot confirm through the legacy `POST /chatbot-api/sales`. */
  async function confirm(s: Sucursal) {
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
            quantity: 1,
            unitPriceCents: PRICE,
          },
        ],
        shipping: { mode: 'pickup' },
      })
      .expect(201);
    return res.body as Record<string, any>;
  }

  const saleRow = (saleId: string) =>
    prisma.sale.findUniqueOrThrow({
      where: { id: saleId },
      select: {
        status: true,
        paymentStatus: true,
        paidCents: true,
        confirmedAt: true,
        dueDate: true,
        paymentDueAt: true,
        paymentReminderStage: true,
        holdStage: true,
        holdExpiresAt: true,
      },
    });

  const items = (saleId: string, type = TYPE) =>
    prisma.chatbotFeedItem.findMany({
      where: { saleId, type },
      orderBy: { cursor: 'asc' },
    });
  const kinds = async (saleId: string) =>
    (await items(saleId)).map((i) => (i.payload as { kind: string }).kind);

  const at = (base: Date, hours: number) =>
    new Date(base.getTime() + hours * HOUR);

  const markPayInStore = (s: Sucursal, saleId: string) =>
    http()
      .patch(`/chatbot-api/sales/${saleId}/payment-intent`)
      .set('Authorization', `Bearer ${s.token}`)
      .send({ method: 'IN_STORE' })
      .expect(200);

  const pay = (s: Sucursal, saleId: string, amountCents: number) =>
    http()
      .post(`/sales/${saleId}/payments`)
      .set('Authorization', `Bearer ${s.staff.token}`)
      .set('Idempotency-Key', `pay-${randomUUID()}`)
      .send({ method: 'cash', amountCents })
      .expect(201);

  const pendingReceipt = (s: Sucursal, saleId: string) =>
    prisma.receiptEvidence.create({
      data: {
        tenantId: s.tenantId,
        saleId,
        mediaUrl: 'https://example.test/comprobante.jpg',
        declaredAmountCents: PRICE,
        status: 'PENDING',
      },
    });

  // ------------------------------------------------------------ S1 confirm

  describe('confirm (S1)', () => {
    it('stores paymentDueAt = confirmedAt + the tenant paymentDeadlineHours; the 15-day dueDate and the response are unchanged', async () => {
      const s = await sucursal({ paymentDeadlineHours: 30 });
      const body = await confirm(s);
      // Previous behavior: same response keys, CREDIT, nothing paid.
      expect(body).toMatchObject({
        saleId: expect.any(String),
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        paidCents: 0,
        debtCents: PRICE,
      });
      expect(body).not.toHaveProperty('paymentDueAt');
      const row = await saleRow(body.saleId);
      const confirmedAt = row.confirmedAt as Date;
      expect(confirmedAt.toISOString()).toBe(body.confirmedAt);
      expect(row.paymentDueAt).toEqual(at(confirmedAt, 30));
      const fifteen = new Date(confirmedAt);
      fifteen.setDate(fifteen.getDate() + 15);
      expect(row.dueDate).toEqual(fifteen);
      expect(row.paymentReminderStage).toBe(0);
    });

    it('a tenant without a settings row gets the 48 h default', async () => {
      const s = await sucursal(null);
      const sale = await checkout(s);
      expect(sale.paymentDueAt).toEqual(at(sale.confirmedAt, 48));
    });

    it('pay-in-store clears paymentDueAt; the hold mark answers as before', async () => {
      const s = await sucursal();
      const sale = await checkout(s);
      expect(sale.paymentDueAt).not.toBeNull();
      const res = await markPayInStore(s, sale.saleId);
      expect(Object.keys(res.body).sort()).toEqual(
        ['folio', 'holdUntil', 'paymentIntent', 'reminderAt', 'saleId'].sort(),
      );
      const row = await saleRow(sale.saleId);
      expect(row.paymentDueAt).toBeNull();
      expect(row.holdExpiresAt).not.toBeNull();
    });
  });

  // -------------------------------------------------------------- S4 sweep

  describe('sweep (S4)', () => {
    it('AFTER_ORDER at +3 h, then BEFORE_DUE at due − 24 h, exactly once each; re-runs are no-ops', async () => {
      const s = await sucursal();
      const sale = await checkout(s);
      const due = sale.paymentDueAt as Date;

      await sweep.tick(at(sale.confirmedAt, 2.9));
      expect(await items(sale.saleId)).toHaveLength(0);

      const first = await sweep.tick(at(sale.confirmedAt, 3.1));
      expect(first.afterOrder).toBeGreaterThanOrEqual(1);
      const [item] = await items(sale.saleId);
      expect(item).toMatchObject({
        tenantId: s.tenantId,
        requestId: null,
        saleId: sale.saleId,
        conversationRef: s.conversationRef,
      });
      expect(item.payload).toStrictEqual({
        saleId: sale.saleId,
        folio: sale.folio,
        totalCents: PRICE,
        dueAt: due.toISOString(),
        conversationRef: s.conversationRef,
        kind: 'AFTER_ORDER',
      });
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(1);

      await sweep.tick(at(sale.confirmedAt, 3.2));
      await sweep.tick(at(due, -24.1));
      expect(await kinds(sale.saleId)).toEqual(['AFTER_ORDER']);

      await sweep.tick(at(due, -23.9));
      expect(await kinds(sale.saleId)).toEqual(['AFTER_ORDER', 'BEFORE_DUE']);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(2);

      await sweep.tick(at(due, -23));
      await sweep.tick(at(due, 1));
      expect(await kinds(sale.saleId)).toEqual(['AFTER_ORDER', 'BEFORE_DUE']);
    });

    it('the hold scheduler clock runs it too (poll)', async () => {
      const s = await sucursal({
        paymentRemindersEnabled: true,
        paymentDeadlineHours: 1,
      });
      const sale = await checkout(s);
      // Real clock: a 1 h deadline confirmed now is not due yet; move the
      // sale back 2 h so the poll (now) closes it at the deadline.
      await prisma.sale.update({
        where: { id: sale.saleId },
        data: {
          confirmedAt: at(sale.confirmedAt, -2),
          paymentDueAt: at(sale.confirmedAt, -1),
        },
      });
      await scheduler.poll();
      const row = await saleRow(sale.saleId);
      expect(row.paymentReminderStage).toBe(2);
      expect(await items(sale.saleId)).toHaveLength(0);
    });

    it('both due at once (AFTER_ORDER time passed unsent): only BEFORE_DUE', async () => {
      const s = await sucursal();
      const sale = await checkout(s);
      await sweep.tick(at(sale.confirmedAt, 30));
      expect(await kinds(sale.saleId)).toEqual(['BEFORE_DUE']);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(2);
    });

    it('a deadline of 24 h or less gets only AFTER_ORDER; at the deadline the row closes with no item', async () => {
      const s = await sucursal({
        paymentRemindersEnabled: true,
        paymentDeadlineHours: 24,
      });
      const sale = await checkout(s);
      await sweep.tick(at(sale.confirmedAt, 3.1));
      await sweep.tick(at(sale.confirmedAt, 10));
      expect(await kinds(sale.saleId)).toEqual(['AFTER_ORDER']);
      await sweep.tick(at(sale.confirmedAt, 24.5));
      expect(await kinds(sale.saleId)).toEqual(['AFTER_ORDER']);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(2);
    });

    it('switch OFF: nothing and the stage stays 0; turned on later, what is due from then is sent', async () => {
      const s = await sucursal({ paymentRemindersEnabled: false });
      const sale = await checkout(s);
      await sweep.tick(at(sale.confirmedAt, 3.1));
      await sweep.tick(at(sale.confirmedAt, 30));
      expect(await items(sale.saleId)).toHaveLength(0);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(0);

      await prisma.chatbotAttentionSettings.update({
        where: { tenantId: s.tenantId },
        data: { paymentRemindersEnabled: true },
      });
      await sweep.tick(at(sale.confirmedAt, 30));
      expect(await kinds(sale.saleId)).toEqual(['BEFORE_DUE']);
    });

    it('a tenant without a settings row (switch OFF by default) gets nothing', async () => {
      const s = await sucursal(null);
      const sale = await checkout(s);
      await sweep.tick(at(sale.confirmedAt, 30));
      expect(await items(sale.saleId)).toHaveLength(0);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(0);
    });

    it('paid, partially paid, cancelled, receipt pending and pre-release sales get nothing', async () => {
      const s = await sucursal();
      const paid = await checkout(s);
      await pay(s, paid.saleId, PRICE);
      const partial = await checkout(s);
      await pay(s, partial.saleId, 1000);
      const cancelled = await checkout(s);
      await prisma.sale.update({
        where: { id: cancelled.saleId },
        data: { status: 'CANCELED', canceledAt: new Date() },
      });
      const receipt = await checkout(s);
      await pendingReceipt(s, receipt.saleId);
      const old = await checkout(s);
      // Confirmed before the release (D3): no paymentDueAt.
      await prisma.sale.update({
        where: { id: old.saleId },
        data: { paymentDueAt: null },
      });

      const base = old.confirmedAt;
      await sweep.tick(at(base, 3.1));
      await sweep.tick(at(base, 30));
      for (const sale of [paid, partial, cancelled, receipt, old]) {
        expect(await items(sale.saleId)).toHaveLength(0);
        expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(0);
      }
      expect((await saleRow(paid.saleId)).paymentStatus).toBe('PAID');
      expect((await saleRow(partial.saleId)).paymentStatus).toBe('PARTIAL');

      // A rejected receipt makes the sale a candidate again (no stage moved).
      await prisma.receiptEvidence.updateMany({
        where: { saleId: receipt.saleId },
        data: { status: 'REJECTED' },
      });
      await sweep.tick(at(base, 30));
      expect(await kinds(receipt.saleId)).toEqual(['BEFORE_DUE']);
    });

    it('pay-in-store (previous behavior): the hold sweep still sends sale.pickup_reminder, never a payment reminder', async () => {
      const s = await sucursal();
      const sale = await checkout(s);
      const hold = await markPayInStore(s, sale.saleId);
      const holdUntil = new Date(hold.body.holdUntil);
      // Even with a deadline forced back on, the sweep re-checks the hold.
      await prisma.sale.update({
        where: { id: sale.saleId },
        data: { paymentDueAt: at(sale.confirmedAt, 48) },
      });

      const reminderDue = new Date(holdUntil.getTime() - 3 * HOUR + 1000);
      await scheduler.tick(reminderDue);
      await sweep.tick(reminderDue);
      await sweep.tick(at(sale.confirmedAt, 30));
      expect(await items(sale.saleId, 'sale.pickup_reminder')).toHaveLength(1);
      expect(await items(sale.saleId)).toHaveLength(0);
      const row = await saleRow(sale.saleId);
      expect(row.holdStage).toBe(1);
      expect(row.paymentReminderStage).toBe(0);
    });

    it('R4-001: switch OFF and the deadline passes: the row closes at stage 2 (no item), so it leaves the scan', async () => {
      const s = await sucursal({ paymentRemindersEnabled: false });
      const sale = await checkout(s);
      const due = sale.paymentDueAt as Date;

      await sweep.tick(at(due, -1));
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(0);

      const result = await sweep.tick(at(due, 0.01));
      expect(result.expired).toBeGreaterThanOrEqual(1);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(2);
      expect(await items(sale.saleId)).toHaveLength(0);

      // Turning the switch on afterwards sends nothing for it.
      await prisma.chatbotAttentionSettings.update({
        where: { tenantId: s.tenantId },
        data: { paymentRemindersEnabled: true },
      });
      await sweep.tick(at(due, 1));
      expect(await items(sale.saleId)).toHaveLength(0);
    });

    it('R4-001: past the deadline even a receipt-pending row closes; a paid one is untouched (not in the index)', async () => {
      const s = await sucursal();
      const receipt = await checkout(s);
      await pendingReceipt(s, receipt.saleId);
      const paid = await checkout(s);
      await pay(s, paid.saleId, PRICE);

      await sweep.tick(at(paid.paymentDueAt as Date, 1));
      expect((await saleRow(receipt.saleId)).paymentReminderStage).toBe(2);
      expect((await saleRow(paid.saleId)).paymentReminderStage).toBe(0);
      expect(await items(receipt.saleId)).toHaveLength(0);
    });

    it('R4-001: switch turned on before the deadline passes: the due reminder is still sent', async () => {
      const s = await sucursal({ paymentRemindersEnabled: false });
      const sale = await checkout(s);
      const due = sale.paymentDueAt as Date;
      await sweep.tick(at(sale.confirmedAt, 3.1));
      await sweep.tick(at(due, -23.9));
      expect(await items(sale.saleId)).toHaveLength(0);

      await prisma.chatbotAttentionSettings.update({
        where: { tenantId: s.tenantId },
        data: { paymentRemindersEnabled: true },
      });
      await sweep.tick(at(due, -0.5));
      expect(await kinds(sale.saleId)).toEqual(['BEFORE_DUE']);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(2);
    });

    it('R3-001: a 25 h deadline sends nothing at +1 h and ONE BEFORE_DUE at +3 h', async () => {
      const s = await sucursal({
        paymentRemindersEnabled: true,
        paymentDeadlineHours: 25,
      });
      const sale = await checkout(s);
      await sweep.tick(at(sale.confirmedAt, 1));
      await sweep.tick(at(sale.confirmedAt, 2.9));
      expect(await items(sale.saleId)).toHaveLength(0);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(0);

      await sweep.tick(at(sale.confirmedAt, 3.1));
      await sweep.tick(at(sale.confirmedAt, 10));
      expect(await kinds(sale.saleId)).toEqual(['BEFORE_DUE']);
      expect((await saleRow(sale.saleId)).paymentReminderStage).toBe(2);
    });

    it('R3-003: runBatch SQL: the keyset cursor skips what it already saw and a failing candidate is backed off (excluded) for the window', async () => {
      const s = await sucursal();
      const a = await checkout(s);
      const b = await checkout(s);
      const c = await checkout(s);
      const now = at(c.confirmedAt, 3.1);

      // Keyset: start after `a` -> `a` is not read, `b` and `c` are.
      await sweep.runBatch(now, {
        dueAt: a.paymentDueAt as Date,
        id: a.saleId,
      });
      expect(await items(a.saleId)).toHaveLength(0);
      expect(await kinds(b.saleId)).toEqual(['AFTER_ORDER']);
      expect(await kinds(c.saleId)).toEqual(['AFTER_ORDER']);

      // `a` fails once: the batch goes on, `a` is backed off.
      type Handle = (candidate: { id: string }, at: Date) => Promise<string>;
      const seam = sweep as unknown as { handle: Handle };
      const real = seam.handle.bind(sweep) as Handle;
      const handle = jest
        .spyOn(seam, 'handle')
        .mockImplementation((candidate: { id: string }, when: Date) =>
          candidate.id === a.saleId
            ? Promise.reject(new Error('boom'))
            : real(candidate, when),
        );
      const failed = await sweep.runBatch(now);
      expect(failed.failed).toBeGreaterThanOrEqual(1);
      expect(await items(a.saleId)).toHaveLength(0);
      handle.mockRestore();

      // Within the window the read excludes it (`NOT IN`): still nothing.
      await sweep.runBatch(new Date(now.getTime() + 1000));
      expect(await items(a.saleId)).toHaveLength(0);
      // After the window it is read and sent.
      await sweep.runBatch(new Date(now.getTime() + 61_000));
      expect(await kinds(a.saleId)).toEqual(['AFTER_ORDER']);
    });

    it('tenant isolation: one branch switched on never sends for another branch switched off', async () => {
      const on = await sucursal();
      const off = await sucursal({ paymentRemindersEnabled: false });
      const a = await checkout(on);
      const b = await checkout(off);
      await sweep.tick(at(b.confirmedAt, 30));
      expect(await kinds(a.saleId)).toEqual(['BEFORE_DUE']);
      expect(await items(b.saleId)).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------- S5 reads

  describe('bot reads (S5)', () => {
    const status = (s: Sucursal, key: string) =>
      http()
        .get('/chatbot-api/checkouts/status')
        .set('Authorization', `Bearer ${s.token}`)
        .set('X-Idempotency-Key', key)
        .expect(200);

    it('checkout status: the receipt and hold as before, plus paymentDueAt and a live paymentState', async () => {
      const s = await sucursal();
      const sale = await checkout(s);

      const first = await status(s, sale.key);
      expect(first.body).toEqual({
        status: 'succeeded',
        checkout: sale.body,
        hold: null,
        paymentDueAt: (sale.paymentDueAt as Date).toISOString(),
        paymentState: 'PENDING',
      });

      await pendingReceipt(s, sale.saleId);
      expect((await status(s, sale.key)).body.paymentState).toBe(
        'RECEIPT_PENDING',
      );
      await pay(s, sale.saleId, 1000);
      expect((await status(s, sale.key)).body.paymentState).toBe(
        'PARTIALLY_PAID',
      );
      await pay(s, sale.saleId, PRICE - 1000);
      expect((await status(s, sale.key)).body.paymentState).toBe('PAID');
    });

    it('checkout status of a pay-in-store sale: the hold, paymentDueAt null; a cancelled sale is CANCELED', async () => {
      const s = await sucursal();
      const sale = await checkout(s);
      await markPayInStore(s, sale.saleId);
      const res = await status(s, sale.key);
      expect(res.body.hold).toMatchObject({
        paymentIntent: 'IN_STORE',
        stage: 0,
        version: 1,
      });
      expect(res.body.paymentDueAt).toBeNull();
      expect(res.body.paymentState).toBe('PENDING');

      await prisma.sale.update({
        where: { id: sale.saleId },
        data: { status: 'CANCELED', canceledAt: new Date() },
      });
      expect((await status(s, sale.key)).body.paymentState).toBe('CANCELED');
    });

    it('checkout status of an unknown key is unchanged (not_observed)', async () => {
      const s = await sucursal();
      const res = await status(s, `co-${randomUUID()}`);
      expect(res.body).toEqual({ status: 'not_observed', checkout: null });
    });

    const history = async (s: Sucursal) =>
      (
        await http()
          .get(`/chatbot-api/customers/by-phone/${s.phone}/orders`)
          .query({ phoneCountryCode: '52' })
          .set('Authorization', `Bearer ${s.token}`)
          .expect(200)
      ).body as Array<Record<string, any>>;
    const order = async (s: Sucursal, saleId: string) =>
      (await history(s)).find((o) => o.saleId === saleId);

    it('order history is a LIVE read of paymentState (the bot re-checks there): pending -> receipt pending -> partially paid -> paid; a cancelled order leaves the history', async () => {
      const s = await sucursal();
      const sale = await checkout(s);
      const dueAt = (sale.paymentDueAt as Date).toISOString();

      expect(await order(s, sale.saleId)).toMatchObject({
        paymentDueAt: dueAt,
        paymentState: 'PENDING',
      });
      const receipt = await pendingReceipt(s, sale.saleId);
      expect((await order(s, sale.saleId))?.paymentState).toBe(
        'RECEIPT_PENDING',
      );
      await prisma.receiptEvidence.update({
        where: { id: receipt.id },
        data: { status: 'REJECTED' },
      });
      expect((await order(s, sale.saleId))?.paymentState).toBe('PENDING');
      await pay(s, sale.saleId, 1000);
      expect(await order(s, sale.saleId)).toMatchObject({
        paymentDueAt: dueAt,
        paymentState: 'PARTIALLY_PAID',
      });
      await pay(s, sale.saleId, PRICE - 1000);
      expect(await order(s, sale.saleId)).toMatchObject({
        paymentStatus: 'PAID',
        paymentState: 'PAID',
      });

      // Previous behavior kept: the history lists CONFIRMED orders only, so a
      // cancelled order is no longer there (the bot treats a missing order
      // as not PENDING and ACKs STALE).
      const cancelled = await checkout(s);
      expect((await order(s, cancelled.saleId))?.paymentState).toBe('PENDING');
      await prisma.sale.update({
        where: { id: cancelled.saleId },
        data: { status: 'CANCELED', canceledAt: new Date() },
      });
      expect(await order(s, cancelled.saleId)).toBeUndefined();
      // The checkout status of the same sale reads CANCELED.
      expect((await status(s, cancelled.key)).body.paymentState).toBe(
        'CANCELED',
      );
    });

    it('order history: every order keeps its fields and gains paymentDueAt and paymentState', async () => {
      const s = await sucursal();
      const pending = await checkout(s);
      const paid = await checkout(s);
      await pay(s, paid.saleId, PRICE);
      const old = await checkout(s);
      await prisma.sale.update({
        where: { id: old.saleId },
        data: { paymentDueAt: null },
      });
      await pendingReceipt(s, old.saleId);

      const orders = await history(s);
      const bySale = new Map(orders.map((o) => [o.saleId as string, o]));
      expect(bySale.size).toBe(3);
      for (const order of orders) {
        expect(Object.keys(order).sort()).toEqual(
          [
            'saleId',
            'folio',
            'confirmedAt',
            'channel',
            'deliveryStatus',
            'paymentStatus',
            'totalCents',
            'paidCents',
            'debtCents',
            'items',
            'payments',
            'shippingAddress',
            'paymentDueAt',
            'paymentState',
            // additive since this spec (pickup vs delivery).
            'fulfillmentMode',
            // bot-sale-cancel / T1 (S3): additive cancel pre-check.
            'cancellable',
            'cancelBlockReason',
            'pendingCancellation',
          ].sort(),
        );
      }
      expect(bySale.get(pending.saleId)).toMatchObject({
        folio: pending.folio,
        paymentStatus: 'CREDIT',
        totalCents: PRICE,
        paymentDueAt: (pending.paymentDueAt as Date).toISOString(),
        paymentState: 'PENDING',
      });
      expect(bySale.get(paid.saleId)).toMatchObject({
        paymentStatus: 'PAID',
        paymentState: 'PAID',
        payments: [{ method: 'CASH', amountCents: PRICE, reference: null }],
      });
      expect(bySale.get(old.saleId)).toMatchObject({
        paymentDueAt: null,
        paymentState: 'RECEIPT_PENDING',
      });
    });
  });
});
