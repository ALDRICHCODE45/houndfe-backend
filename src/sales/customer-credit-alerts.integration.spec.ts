/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest bodies are untyped JSON */
/**
 * customer-credit / T2 (S6 leftover, S7, S8) against REAL PostgreSQL:
 *
 *  - S7: the daily `credit.overdue` staff notice, one per customer with
 *    overdue debt and local day, delivered to `read:CustomerCredit` holders;
 *  - S8: the customer reminder sweep: OFF by default (nothing emitted, nothing
 *    tracked); ON → one `customer.credit_reminder` feed item per customer and
 *    stage listing every open debt; a customer without phone is skipped and
 *    counted; the switch and the offsets on GET/PUT pos-settings;
 *  - S6: a bot sale that leaves the customer over the limit / with overdue
 *    debt is confirmed and staff get `credit.bot_over_limit` (one per sale).
 *
 * The sweeps are driven through `CustomerCreditSweepStore.tick(now)` with a
 * fixed clock in the future. Other suites' rows may also be due at that
 * clock: assertions are per tenant, and `drain` repeats the tick until no
 * candidate is left so a crowded shared database cannot hide ours.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { ClsService } from 'nestjs-cls';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BackordersModule } from '../backorders/backorders.module';
import { CustomersModule } from '../customers/customers.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { ChatbotRequestNotifyConsumer } from '../notifications/outbox/chatbot-request-notify.consumer';
import { listNotificationRows } from '../notifications/infrastructure/notification-rows';
import { toNotificationView } from '../notifications/domain/notification-view';
import type { NotificationEventsPort } from '../notifications/domain/notification-events.port';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import {
  CustomerCreditSweepStore,
  type CustomerCreditSweepResult,
} from './credit/customer-credit-sweep.store';
import { SalesService } from './sales.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const DAY = 86_400_000;
/** 2027-03-10 12:00 in Mexico City. */
const NOW = new Date('2027-03-10T18:00:00.000Z');
const GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Product:read',
  'PosSettings:read',
  'PosSettings:update',
  'Customer:read',
  'Customer:create',
  'Customer:update',
  'CustomerCredit:update',
];
const FEED_TYPE = 'customer.credit_reminder';

const noopEvents: NotificationEventsPort = {
  publishCreated: () => Promise.resolve(),
};

describeIfDb('customer credit alerts and reminders (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const createdPriceListIds: string[] = [];
  let app: INestApplication;
  let cls: ClsService<TenantClsStore>;
  let sweep: CustomerCreditSweepStore;
  let publicListId: string;
  const server = () => app.getHttpServer() as App;

  beforeAll(async () => {
    const existingDefault = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      publicListId = existingDefault.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-credit-t2-${randomUUID()}`, isDefault: true },
      });
      createdPriceListIds.push(created.id);
      publicListId = created.id;
    }
    app = await createZoneTestApp({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
              JWT_SECRET: TEST_JWT_SECRET,
              JWT_REFRESH_SECRET: 'customer-credit-t2-refresh',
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
        BackordersModule,
        CustomersModule,
      ],
    });
    cls = app.get(ClsService, { strict: false });
    sweep = app.get(CustomerCreditSweepStore, { strict: false });
  });

  afterEach(async () => {
    await world.cleanup();
  });

  afterAll(async () => {
    await app?.close();
    if (createdPriceListIds.length > 0) {
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: createdPriceListIds } },
      });
    }
    await disconnectWorldPrisma();
  });

  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  interface Branch {
    tenantId: string;
    member: SeededMember;
    productId: string;
    addressCustomerId: string;
    addressId: string;
  }

  async function branch(): Promise<Branch> {
    const tenantId = await world.tenant('Credito T2');
    const member = await world.member(tenantId, 'Cajera Credito', GRANTS);
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        name: 'Croquetas',
        useStock: true,
        quantity: 1000,
      },
    });
    await prisma.priceList.create({
      data: {
        tenantId,
        productId,
        globalPriceListId: publicListId,
        priceCents: 1000,
      },
    });
    const addressCustomerId = await customer(tenantId, 'Bot', '5599990000');
    const address = await prisma.customerAddress.create({
      data: {
        tenantId,
        customerId: addressCustomerId,
        street: 'Calle 1',
        zipCode: '44630',
        state: 'Jalisco',
        municipality: 'Guadalajara',
        neighborhood: 'Providencia 1a Secc',
      },
    });
    return {
      tenantId,
      member,
      productId,
      addressCustomerId,
      addressId: address.id,
    };
  }

  async function customer(
    tenantId: string,
    firstName: string,
    phone: string | null,
  ): Promise<string> {
    const id = randomUUID();
    await prisma.customer.create({
      data: {
        id,
        tenantId,
        firstName,
        lastName: 'Pérez',
        ...(phone ? { phoneCountryCode: '52', phone } : {}),
      },
    });
    return id;
  }

  const auth = (b: Branch) => `Bearer ${b.member.token}`;

  const putSettings = (b: Branch, body: Record<string, unknown>) =>
    request(server())
      .put(`/tenants/${b.tenantId}/pos-settings`)
      .set('Authorization', auth(b))
      .send({ manualPriceManagerApprovalPercent: null, ...body });

  /**
   * A charged sale of `customerId` (`units` × $10.00, `paidCents` in cash),
   * then back-dated: confirmed `confirmedDaysAgo` before NOW and due on
   * `dueInDays` after NOW (negative = overdue).
   */
  async function sale(
    b: Branch,
    customerId: string,
    opts: {
      units?: number;
      paidCents?: number;
      dueInDays: number;
      confirmedDaysAgo?: number;
    },
  ): Promise<string> {
    const created = await request(server())
      .post('/sales/drafts')
      .set('Authorization', auth(b));
    expect(created.status).toBe(201);
    const saleId = created.body.id as string;
    const added = await request(server())
      .post(`/sales/drafts/${saleId}/items`)
      .set('Authorization', auth(b))
      .send({ productId: b.productId, quantity: opts.units ?? 1 });
    expect(added.status).toBe(200);
    await prisma.sale.update({ where: { id: saleId }, data: { customerId } });
    const paid = opts.paidCents ?? 0;
    const charged = await request(server())
      .post(`/sales/drafts/${saleId}/charge`)
      .set('Authorization', auth(b))
      .set('Idempotency-Key', randomUUID())
      .send(
        paid === 0
          ? { method: 'credit', amountCents: 0 }
          : { method: 'cash', amountCents: paid },
      );
    expect(charged.status).toBe(201);
    await prisma.sale.update({
      where: { id: saleId },
      data: {
        confirmedAt: new Date(
          NOW.getTime() - (opts.confirmedDaysAgo ?? 20) * DAY,
        ),
        dueDate: new Date(NOW.getTime() + opts.dueInDays * DAY),
      },
    });
    return saleId;
  }

  const notices = (tenantId: string, type: string) =>
    prisma.outboxEvent
      .findMany({
        where: { tenantId, eventType: 'chatbot_request.notify' },
        orderBy: { createdAt: 'asc' },
      })
      .then((rows) =>
        rows.filter(
          (row) => (row.payload as { type?: string } | null)?.type === type,
        ),
      );

  const feedItems = (tenantId: string) =>
    prisma.chatbotFeedItem.findMany({
      where: { tenantId, type: FEED_TYPE },
      orderBy: { cursor: 'asc' },
    });

  /** Ticks until no candidate is left (a crowded shared database). */
  async function drain(now: Date): Promise<CustomerCreditSweepResult> {
    const total = await sweep.tick(now);
    for (
      let i = 0;
      i < 20 && total.alerts.candidates + total.reminders.candidates > 0;
      i++
    ) {
      const next = await sweep.tick(now);
      if (next.alerts.candidates + next.reminders.candidates === 0) break;
      total.alerts.alerted += next.alerts.alerted;
      total.reminders.sent += next.reminders.sent;
      total.reminders.noPhone += next.reminders.noPhone;
    }
    return total;
  }

  async function deliverNotices(): Promise<void> {
    const consumer = new ChatbotRequestNotifyConsumer(
      prisma as unknown as PrismaService,
      noopEvents,
      () => new Date(),
      25,
      3,
    );
    for (let i = 0; i < 500 && (await consumer.processOne()); i++);
  }

  // ---------------------------------------------------------------------------
  // S7 — daily overdue alert
  // ---------------------------------------------------------------------------

  describe('S7 credit.overdue', () => {
    it('one notice per overdue customer and local day, for read:CustomerCredit holders only', async () => {
      const b = await branch();
      const manager = await world.member(b.tenantId, 'Gerente', [
        'CustomerCredit:read',
      ]);
      const late = await customer(b.tenantId, 'Ana', '5511110001');
      const onTime = await customer(b.tenantId, 'Beto', '5511110002');
      const paid = await customer(b.tenantId, 'Carla', '5511110003');
      await sale(b, late, { units: 3, dueInDays: -2 });
      await sale(b, late, { units: 1, dueInDays: 5 });
      await sale(b, onTime, { dueInDays: 1 });
      await sale(b, paid, { paidCents: 1000, dueInDays: -4 });

      const first = await drain(NOW);
      expect(first.alerts.alerted).toBeGreaterThanOrEqual(1);
      const rows = await notices(b.tenantId, 'credit.overdue');
      expect(rows).toHaveLength(1);
      expect(rows[0].payload).toMatchObject({
        customerId: late,
        customerName: 'Ana Pérez',
        day: '2027-03-10',
        overdueDebtCents: 3000,
        openDebtCents: 4000,
        overdueCount: 1,
        dedupKey: `credit-overdue:${late}:2027-03-10`,
      });

      // Same local day (even late in the evening, already the next UTC day):
      // nothing new.
      await drain(new Date(NOW.getTime() + 2 * 3_600_000));
      await drain(new Date('2027-03-11T05:30:00.000Z'));
      expect(await notices(b.tenantId, 'credit.overdue')).toHaveLength(1);

      await deliverNotices();
      const delivered = await prisma.notification.findMany({
        where: { tenantId: b.tenantId, type: 'credit.overdue' },
      });
      // The cashier (no read:CustomerCredit) gets nothing.
      expect(delivered.map((row) => row.userId)).toEqual([manager.userId]);
      expect(delivered[0]).toMatchObject({
        requestId: null,
        dedupKey: `credit-overdue:${late}:2027-03-10`,
      });
      const [viewRow] = await listNotificationRows(prisma, {
        tenantId: b.tenantId,
        userId: manager.userId,
        unreadOnly: false,
        take: 5,
      });
      expect(toNotificationView(viewRow)).toMatchObject({
        type: 'credit.overdue',
        title: 'Cliente con deuda vencida',
        body: 'Ana Pérez · Vencido $30.00 · Debe $40.00',
        customerId: late,
      });

      // The next local day: a new notice.
      await drain(new Date(NOW.getTime() + DAY));
      const next = await notices(b.tenantId, 'credit.overdue');
      expect(next).toHaveLength(2);
      expect(next[1].payload).toMatchObject({ day: '2027-03-11' });
    });
  });

  // ---------------------------------------------------------------------------
  // S8 — customer reminders
  // ---------------------------------------------------------------------------

  describe('S8 customer.credit_reminder', () => {
    it('pos-settings: OFF and [-3, 0, 7] by default; PUT stores them sorted; bad offsets are 400', async () => {
      const b = await branch();
      const initial = await request(server())
        .get(`/tenants/${b.tenantId}/pos-settings`)
        .set('Authorization', auth(b));
      expect(initial.status).toBe(200);
      expect(initial.body).toMatchObject({
        creditRemindersEnabled: false,
        creditReminderOffsetsDays: [-3, 0, 7],
      });
      const put = await putSettings(b, {
        creditRemindersEnabled: true,
        creditReminderOffsetsDays: [10, -5, 0],
      });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({
        creditRemindersEnabled: true,
        creditReminderOffsetsDays: [-5, 0, 10],
      });
      // Omitted keys keep the stored values.
      const kept = await putSettings(b, { defaultCreditDays: 20 });
      expect(kept.body).toMatchObject({
        creditRemindersEnabled: true,
        creditReminderOffsetsDays: [-5, 0, 10],
        defaultCreditDays: 20,
      });
      for (const bad of [[-31], [91], [1, 1], [1, 2, 3, 4, 5, 6]]) {
        const res = await putSettings(b, { creditReminderOffsetsDays: bad });
        expect(res.status).toBe(400);
      }
    });

    it('OFF by default: nothing is emitted nor tracked', async () => {
      const b = await branch();
      const ana = await customer(b.tenantId, 'Ana', '5511110004');
      await sale(b, ana, { dueInDays: 3 });
      await sale(b, ana, { dueInDays: 0 });
      await drain(NOW);
      expect(await feedItems(b.tenantId)).toHaveLength(0);
      expect(
        await prisma.customerCreditReminderStage.count({
          where: { tenantId: b.tenantId },
        }),
      ).toBe(0);
    });

    it('ON: one item per customer and stage listing every open debt; no phone is skipped and counted; each stage once', async () => {
      const b = await branch();
      const put = await putSettings(b, { creditRemindersEnabled: true });
      expect(put.status).toBe(200);
      const ana = await customer(b.tenantId, 'Ana', '5511110005');
      const noPhone = await customer(b.tenantId, 'Beto', null);
      const dueSoon = await sale(b, ana, { units: 2, dueInDays: 3 });
      const sameDay = await sale(b, ana, { units: 1, dueInDays: 3 });
      const older = await sale(b, ana, { units: 4, dueInDays: -20 });
      await sale(b, ana, { paidCents: 1000, dueInDays: 3 });
      await sale(b, noPhone, { dueInDays: 3 });

      const first = await drain(NOW);
      expect(first.reminders.sent).toBeGreaterThanOrEqual(1);
      expect(first.reminders.noPhone).toBeGreaterThanOrEqual(1);
      const items = await feedItems(b.tenantId);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        customerId: ana,
        saleId: null,
        requestId: null,
        backorderId: null,
      });
      const payload = items[0].payload as Record<string, unknown>;
      expect(payload).toMatchObject({
        customerId: ana,
        customerFirstName: 'Ana',
        customerName: 'Ana Pérez',
        phoneCountryCode: '52',
        phone: '5511110005',
        branchName: 'Credito T2',
        asOf: '2027-03-10',
        stages: [{ dueDate: '2027-03-13', offsetDays: -3 }],
        reminderKey: '2027-03-13:-3',
        salesCount: 3,
        totalOpenDebtCents: 7000,
        overdueDebtCents: 4000,
      });
      expect(
        (payload.sales as Array<{ saleId: string }>).map((s) => s.saleId),
      ).toEqual([older, ...[dueSoon, sameDay].sort()]);
      expect(payload.sales).toContainEqual({
        saleId: older,
        folio: expect.any(String),
        openDebtCents: 4000,
        dueDate: '2027-02-18',
        overdue: true,
      });

      const stages = await prisma.customerCreditReminderStage.findMany({
        where: { tenantId: b.tenantId },
        orderBy: { outcome: 'asc' },
      });
      expect(
        stages.map((s) => ({
          customerId: s.customerId,
          dueDate: s.dueDate.toISOString().slice(0, 10),
          offsetDays: s.offsetDays,
          outcome: s.outcome,
        })),
      ).toEqual([
        {
          customerId: noPhone,
          dueDate: '2027-03-13',
          offsetDays: -3,
          outcome: 'NO_PHONE',
        },
        {
          customerId: ana,
          dueDate: '2027-03-13',
          offsetDays: -3,
          outcome: 'SENT',
        },
      ]);

      // Same stage again (later the same day, the next day): nothing new.
      await drain(new Date(NOW.getTime() + 3_600_000));
      await drain(new Date(NOW.getTime() + DAY));
      expect(await feedItems(b.tenantId)).toHaveLength(1);

      // The due day: the 0 stage, once.
      await drain(new Date(NOW.getTime() + 3 * DAY));
      await drain(new Date(NOW.getTime() + 3 * DAY + 3_600_000));
      const after = await feedItems(b.tenantId);
      expect(after).toHaveLength(2);
      expect(after[1].payload).toMatchObject({
        stages: [{ dueDate: '2027-03-13', offsetDays: 0 }],
      });
    });
  });

  // ---------------------------------------------------------------------------
  // S6 leftover — bot sale over the limit
  // ---------------------------------------------------------------------------

  describe('S6 credit.bot_over_limit', () => {
    const confirmBot = (b: Branch, units: number) =>
      cls.runWith(
        { tenantId: b.tenantId, userId: b.member.userId, isSuperAdmin: false },
        () =>
          app.get(SalesService, { strict: false }).confirmBotSale({
            cashierUserId: b.member.userId,
            customerId: b.addressCustomerId,
            shippingAddressId: b.addressId,
            items: [
              {
                productId: b.productId,
                productName: 'Croquetas',
                quantity: units,
                unitPriceCents: 1000,
              },
            ],
          }),
      );

    it('defaults: a bot sale never notifies', async () => {
      const b = await branch();
      await sale(b, b.addressCustomerId, { dueInDays: -3 });
      await confirmBot(b, 5);
      expect(await notices(b.tenantId, 'credit.bot_over_limit')).toHaveLength(
        0,
      );
    });

    it('within the limit: no notice; over it (or overdue): the sale is confirmed and staff get one notice per sale', async () => {
      const b = await branch();
      const manager = await world.member(b.tenantId, 'Gerente', [
        'CustomerCredit:read',
      ]);
      await putSettings(b, {
        defaultCreditLimitCents: 3000,
        creditOverLimitPolicy: 'BLOCK',
        creditOverduePolicy: 'WARN',
      });
      const within = await confirmBot(b, 3);
      expect(within.paymentStatus).toBe('CREDIT');
      expect(await notices(b.tenantId, 'credit.bot_over_limit')).toHaveLength(
        0,
      );

      const over = await confirmBot(b, 2);
      expect(over.debtCents).toBe(2000);
      const rows = await notices(b.tenantId, 'credit.bot_over_limit');
      expect(rows).toHaveLength(1);
      expect(rows[0].payload).toMatchObject({
        customerId: b.addressCustomerId,
        customerName: 'Bot Pérez',
        saleId: over.saleId,
        saleFolio: over.folio,
        reasons: ['OVER_LIMIT'],
        limitCents: 3000,
        openDebtCents: 5000,
        requestedCents: 2000,
        overdueDebtCents: 0,
        dedupKey: `credit-bot-over-limit:${over.saleId}`,
      });

      await deliverNotices();
      const delivered = await prisma.notification.findMany({
        where: { tenantId: b.tenantId, type: 'credit.bot_over_limit' },
      });
      expect(delivered.map((row) => row.userId)).toEqual([manager.userId]);
      const [viewRow] = await listNotificationRows(prisma, {
        tenantId: b.tenantId,
        userId: manager.userId,
        unreadOnly: false,
        take: 5,
      });
      expect(toNotificationView(viewRow)).toMatchObject({
        type: 'credit.bot_over_limit',
        saleId: over.saleId,
        customerId: b.addressCustomerId,
        folio: over.folio,
      });
    });
  });
});
