/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument */
/**
 * bot-sale-cancel / T2 verifier follow-up (S9) — the concurrency contract of
 * the CANCELLATION request against PostgreSQL, over HTTP:
 *
 *   1. at most ONE open CANCELLATION request per sale, and every cancel
 *      closes the open ones: the per-sale cancel lock
 *      (`lockSaleCancellation`) is taken first by the bot cancel, the POS
 *      cancel and the inbox resolve, so the open requests are read after
 *      every creator / closer of that sale committed;
 *   2. the POS cancel never holds a customer-group row while it waits on the
 *      per-tenant feed lock (chatbot-feed-writes.ts: «an enqueuer never holds
 *      a group lock while waiting»);
 *   3. a request left open on a cancelled sale (legacy) closes CANCELLED
 *      (SALE_CANCELED) on APPROVE / REJECT and in the reminder sweep;
 *   4. the pos-settings THRESHOLD_REQUIRED rule is checked on the row read
 *      under its lock (no lost update);
 *   5. the cancel-preview / 202 refundPreview is what the cancel refunds.
 *
 * Races are made deterministic with a blocker transaction holding the lock
 * the flows queue on, released once every flow is waiting on it.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import {
  BotCredentials,
  disconnectWorldPrisma,
  worldPrisma,
} from '../../delivery-zones/test-support/delivery-zone-world';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { ChatbotRequestsModule } from '../../chatbot-requests/chatbot-requests.module';
import { CancelApprovalReminderSweepStore } from '../../sales/cancel-approval-reminder-sweep.store';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../infrastructure/prisma-bot-audit-log.repository';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'bot-sale-cancel-race-test-secret';
const PHONE = { phoneCountryCode: '52', phone: '5512349922' };
const PRICE = 89800;
const SHIPPING = 9900;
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
  'Sale:read',
  'Sale:delete',
  'Sale:update',
  'PosSettings:read',
  'PosSettings:update',
  'ChatbotRequest:read',
  'ChatbotRequest:update',
  'SaleCancellation:approve',
  'RefundDeduction:update',
  'SaleRefund:read',
];

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** bot-sale-cancel / T3 (S10) — paid bot cancels need a destination. */
const REFUND_DESTINATION = {
  type: 'BANK_TRANSFER',
  clabe: '012180001234567899',
  holderName: 'Rosa Pérez',
};

d('bot sale cancel — concurrency follow-up (PostgreSQL)', () => {
  jest.setTimeout(60_000);
  const prisma = worldPrisma();
  const credentials = new BotCredentials();
  const audit = { append: jest.fn(() => Promise.resolve()) };
  const jwt = new JwtService({
    secret: JWT_SECRET,
    signOptions: { expiresIn: '1h' },
  });
  let app: INestApplication;
  let reminders: CancelApprovalReminderSweepStore;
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
              JWT_REFRESH_SECRET: 'bot-sale-cancel-race-test-refresh',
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
    reminders = moduleRef.get(CancelApprovalReminderSweepStore, {
      strict: false,
    });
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
    await disconnectWorldPrisma();
  });

  async function user(tenantId: string, name: string, grants: string[]) {
    const userId = randomUUID();
    userIds.push(userId);
    await prisma.user.create({
      data: {
        id: userId,
        name,
        email: `${userId}@cancel-race.invalid`,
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
      email: `${userId}@cancel-race.invalid`,
      tenantId,
      tenantSlug: `cancel-race-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, token };
  }

  async function sucursal() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: { id: tenantId, name: 'Centro', slug: `cancel-race-${tenantId}` },
    });
    const cashier = await user(tenantId, 'Bot cashier', []);
    const manager = await user(tenantId, 'Gerente', MANAGER_GRANTS);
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
    const token = credentials.register(tenantId, SCOPES);
    return {
      tenantId,
      cashierUserId: cashier.userId,
      manager,
      customerId,
      token,
    };
  }
  type Sucursal = Awaited<ReturnType<typeof sucursal>>;

  const http = () => request(app.getHttpServer());

  /** A paid bot DELIVERY order with a paid shipping charge (overridable). */
  async function paidSale(
    s: Sucursal,
    overrides: Record<string, unknown> = {},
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
        paymentStatus: 'PAID',
        subtotalCents: PRICE - SHIPPING,
        shippingChargeCents: SHIPPING,
        shippingApprovalId: randomUUID(),
        totalCents: PRICE,
        debtCents: 0,
        paidCents: PRICE,
        confirmedAt: new Date(),
        folio: `A-${id.slice(0, 8)}`,
        ...overrides,
      },
    });
    const paid = (overrides.paidCents as number | undefined) ?? PRICE;
    if (paid > 0) {
      await prisma.salePayment.create({
        data: {
          saleId: id,
          tenantId: s.tenantId,
          userId: s.cashierUserId,
          method: 'TRANSFER',
          amountCents: paid,
        },
      });
    }
    return id;
  }

  const settings = (s: Sucursal, body: Record<string, unknown>) =>
    http()
      .put(`/tenants/${s.tenantId}/pos-settings`)
      .set('Authorization', `Bearer ${s.manager.token}`)
      .send({ manualPriceManagerApprovalPercent: null, ...body });

  const botCancel = (s: Sucursal, saleId: string) =>
    http()
      .post(`/chatbot-api/sales/${saleId}/cancel`)
      .set('Authorization', `Bearer ${s.token}`)
      .send({
        ...PHONE,
        reason: 'CUSTOMER_REQUEST',
        refundDestination: REFUND_DESTINATION,
      });

  const posCancel = (s: Sucursal, saleId: string) =>
    http()
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', `Bearer ${s.manager.token}`)
      .send({ reason: 'OUT_OF_STOCK' });

  const resolve = (
    token: string,
    requestId: string,
    body: Record<string, unknown>,
  ) =>
    http()
      .post(`/chatbot-requests/${requestId}/resolve`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send(body);

  const openCancellations = (saleId: string) =>
    prisma.chatbotRequest.findMany({
      where: {
        subtype: 'CANCELLATION',
        status: { in: ['NEW', 'IN_PROGRESS'] },
        saleCancellationRequest: { saleId },
      },
    });
  const requestRow = (id: string) =>
    prisma.chatbotRequest.findUniqueOrThrow({ where: { id } });
  const feedTypes = async (saleId: string) =>
    (
      await prisma.chatbotFeedItem.findMany({
        where: { saleId },
        orderBy: { cursor: 'asc' },
      })
    ).map((item) => item.type);

  /** Supertest starts a request on `then`; this keeps it running. */
  const start = <T>(test: PromiseLike<T>): Promise<T> => Promise.resolve(test);

  /**
   * A blocker transaction: runs `take` (a lock), then holds it until
   * `release()`. `pid` is its backend, to count who queues behind it.
   */
  async function hold(
    take: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<{ pid: number; release: () => Promise<void> }> {
    let release!: () => void;
    const released = new Promise<void>((done) => (release = done));
    let ready!: (pid: number) => void;
    const readyP = new Promise<number>((done) => (ready = done));
    const finished = prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ pid: number }[]>(
          Prisma.sql`SELECT pg_backend_pid() AS "pid"`,
        );
        await take(tx);
        ready(row.pid);
        await released;
      },
      { timeout: 50_000, maxWait: 10_000 },
    );
    const pid = await Promise.race([
      readyP,
      finished.then(() => {
        throw new Error('blocker ended before taking its lock');
      }),
    ]);
    return {
      pid,
      release: async () => {
        release();
        await finished;
      },
    };
  }

  /** Waits until `n` backends queue (transitively) behind `blockerPid`. */
  async function waitForWaiters(blockerPid: number, n: number) {
    for (let i = 0; i < 400; i++) {
      const rows = await prisma.$queryRaw<
        { pid: number; blockers: number[] }[]
      >(Prisma.sql`
        SELECT "pid", pg_blocking_pids("pid") AS "blockers"
        FROM pg_stat_activity
        WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`);
      const chain = new Set<number>([blockerPid]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const row of rows) {
          if (
            !chain.has(row.pid) &&
            row.blockers.some((pid) => chain.has(pid))
          ) {
            chain.add(row.pid);
            grew = true;
          }
        }
      }
      if (chain.size - 1 >= n) return;
      await sleep(25);
    }
    throw new Error(`fewer than ${n} backends queued behind ${blockerPid}`);
  }

  /**
   * `FOR NO KEY UPDATE` (what an UPDATE of the sale takes): the flows'
   * `FOR UPDATE` queues behind it, while the POS cancel's idempotency insert
   * (an FK check, `FOR KEY SHARE`) passes, as it does in production.
   */
  const lockSaleRow = (saleId: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "sales" WHERE "id" = ${saleId} FOR NO KEY UPDATE`,
    );

  // ─────────────────────────── 1. one open request, every cancel closes ──

  describe('one open CANCELLATION request per sale', () => {
    it('two concurrent bot POSTs: both 202 with the SAME request; exactly one open', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s);

      const blocker = await hold(lockSaleRow(saleId));
      const first = start(botCancel(s, saleId));
      const second = start(botCancel(s, saleId));
      await waitForWaiters(blocker.pid, 2);
      await blocker.release();
      const [a, b] = await Promise.all([first, second]);

      expect([a.status, b.status]).toEqual([202, 202]);
      expect(a.body.requestId).toBe(b.body.requestId);
      expect(await openCancellations(saleId)).toHaveLength(1);
      expect(
        await prisma.saleCancellationRequest.count({ where: { saleId } }),
      ).toBe(1);
    });

    it('a POS cancel racing a bot request closes it (CANCELLED, SALE_CANCELED) and tells the bot', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      // A POS (not ONLINE) sale: only the open request makes the bot hear.
      const saleId = await paidSale(s, { channel: 'POS' });

      const blocker = await hold(lockSaleRow(saleId));
      const bot = start(botCancel(s, saleId));
      await waitForWaiters(blocker.pid, 1);
      const pos = start(posCancel(s, saleId));
      await waitForWaiters(blocker.pid, 2);
      await blocker.release();
      const [botRes, posRes] = await Promise.all([bot, pos]);

      expect(botRes.status).toBe(202);
      expect(posRes.status).toBe(200);
      const requestId = botRes.body.requestId as string;
      expect(await requestRow(requestId)).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'SALE_CANCELED',
      });
      expect(await openCancellations(saleId)).toHaveLength(0);
      expect(
        (
          await prisma.saleCancellationRequest.findFirstOrThrow({
            where: { saleId },
          })
        ).nextReminderAt,
      ).toBeNull();
      expect(await feedTypes(saleId)).toEqual(['sale.canceled_by_staff']);
    });
  });

  // ──────── 1b. customer → cancel lock → request on every path (T4 D1) ──

  describe('lock order: customer before the cancel lock on the inbox APPROVE', () => {
    /**
     * T4 follow-up D1 — the POS cancel takes customer → sale-cancel lock;
     * the APPROVE used to take sale-cancel lock → request row → customer.
     * The blocker holds the request row so the APPROVE waits there (holding
     * whatever it took before it) while the POS cancel queues behind it;
     * on release the old order crossed (40P01). Now the APPROVE takes the
     * customer first, so the POS cancel simply waits for it.
     */
    it('APPROVE vs POS cancel of the same sale: no deadlock; the approval cancels, the POS cancel replays it', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s);
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;

      const blocker = await hold((tx) =>
        tx.$queryRaw(Prisma.sql`
          SELECT "id" FROM "chatbot_requests"
          WHERE "id" = ${requestId} FOR NO KEY UPDATE`),
      );
      let approve: Promise<request.Response>;
      let pos: Promise<request.Response>;
      try {
        approve = start(
          resolve(s.manager.token, requestId, {
            expectedVersion: 1,
            action: 'APPROVE_CANCELLATION',
            reason: 'Procede',
          }),
        );
        await waitForWaiters(blocker.pid, 1);
        pos = start(posCancel(s, saleId));
        await waitForWaiters(blocker.pid, 2);
      } finally {
        await blocker.release();
      }
      const [approveRes, posRes] = await Promise.all([approve, pos]);

      expect(JSON.stringify([approveRes.body, posRes.body])).not.toMatch(
        /40P01|deadlock/i,
      );
      expect(approveRes.status).toBe(200);
      // The POS cancel ran after the approval committed: an already
      // cancelled sale answers its stored cancellation (200 replay).
      expect(posRes.status).toBe(200);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ status: 'CANCELED', canceledVia: 'BOT' });
      expect(await prisma.saleRefund.count({ where: { saleId } })).toBe(1);
      expect(await requestRow(requestId)).toMatchObject({
        status: 'RESOLVED',
      });
    });
  });

  // ──────────────────────────────── 2. feed lock before the group lock ──

  describe('lock order: feed lock before the customer-group lock', () => {
    it('a POS cancel waiting on the feed lock holds no customer-group row', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s);
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;
      const { customerKey } = await requestRow(requestId);
      const feedKey = `chatbot-feed:${s.tenantId}`;

      const blocker = await hold((tx) =>
        tx.$queryRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${feedKey}, 0))::text`,
        ),
      );
      const pos = start(posCancel(s, saleId));
      let groupRow: 'free' | 'locked';
      try {
        await waitForWaiters(blocker.pid, 1);
        try {
          await prisma.$queryRaw(Prisma.sql`
            SELECT "customerKey" FROM "chatbot_customer_groups"
            WHERE "tenantId" = ${s.tenantId} AND "customerKey" = ${customerKey}
            FOR UPDATE NOWAIT`);
          groupRow = 'free';
        } catch {
          groupRow = 'locked';
        }
      } finally {
        await blocker.release();
      }
      expect((await pos).status).toBe(200);
      expect(groupRow).toBe('free');
      expect(await requestRow(requestId)).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'SALE_CANCELED',
      });
      // The group row is gone once its last open request closed.
      expect(
        await prisma.chatbotCustomerGroup.count({
          where: { tenantId: s.tenantId, customerKey },
        }),
      ).toBe(0);
    });
  });

  // ──────────────────────── 3. a request left open on a cancelled sale ──

  describe('a request left open on a cancelled sale (legacy)', () => {
    /** The pre-fix state: the sale was cancelled, its request stayed open. */
    async function orphan(s: Sucursal) {
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s, { channel: 'POS' });
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;
      await prisma.sale.update({
        where: { id: saleId },
        data: {
          status: 'CANCELED',
          canceledAt: new Date(),
          cancelReason: 'OUT_OF_STOCK',
          canceledVia: 'POS',
        },
      });
      return { saleId, requestId };
    }

    it.each(['APPROVE_CANCELLATION', 'REJECT_CANCELLATION'] as const)(
      '%s closes it CANCELLED (SALE_CANCELED) instead of 409 / a wrong sale.cancel_rejected',
      async (action) => {
        const s = await sucursal();
        const { saleId, requestId } = await orphan(s);
        const res = await resolve(s.manager.token, requestId, {
          expectedVersion: 1,
          action,
          reason: 'Revisado',
          ...(action === 'REJECT_CANCELLATION'
            ? { customerReason: 'Seguimos con tu pedido.' }
            : {}),
        });
        expect(res.status).toBe(200);
        expect(res.body.request).toMatchObject({ status: 'CANCELLED' });
        expect(await requestRow(requestId)).toMatchObject({
          status: 'CANCELLED',
          cancelReason: 'SALE_CANCELED',
        });
        const types = await feedTypes(saleId);
        expect(types).not.toContain('sale.cancel_approved');
        expect(types).not.toContain('sale.cancel_rejected');
        expect(types).toEqual(['sale.canceled_by_staff']);
        expect(await prisma.saleRefund.count({ where: { saleId } })).toBe(0);
        expect(
          (
            await prisma.saleCancellationRequest.findFirstOrThrow({
              where: { saleId },
            })
          ).nextReminderAt,
        ).toBeNull();
      },
    );

    it('the reminder sweep closes it instead of reminding forever', async () => {
      const s = await sucursal();
      const { saleId, requestId } = await orphan(s);
      const due = new Date(Date.now() + 400 * 3_600_000);
      const result = await reminders.tick(due);
      expect(result.closed).toBeGreaterThanOrEqual(1);
      expect(await requestRow(requestId)).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'SALE_CANCELED',
      });
      const wrapped = await prisma.saleCancellationRequest.findFirstOrThrow({
        where: { saleId },
      });
      expect(wrapped).toMatchObject({ reminderCount: 0, nextReminderAt: null });
      expect(await feedTypes(saleId)).toEqual(['sale.canceled_by_staff']);
    });
  });

  // ─────────────────────────────────── 4. pos-settings under its lock ──

  describe('pos-settings THRESHOLD_REQUIRED under the row lock', () => {
    it('mode ABOVE_THRESHOLD and threshold null racing: one 200, the other 400 (never a lost update)', async () => {
      const s = await sucursal();
      await settings(s, {
        botCancelMode: 'INSTANT',
        botCancelApprovalThresholdCents: 50000,
      }).expect(200);

      const blocker = await hold((tx) =>
        tx.$queryRaw(Prisma.sql`
          SELECT "tenantId" FROM "tenant_pos_settings"
          WHERE "tenantId" = ${s.tenantId} FOR UPDATE`),
      );
      const mode = start(
        settings(s, { botCancelMode: 'APPROVAL_ABOVE_THRESHOLD' }),
      );
      const clear = start(
        settings(s, { botCancelApprovalThresholdCents: null }),
      );
      await waitForWaiters(blocker.pid, 2);
      await blocker.release();
      const results = await Promise.all([mode, clear]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      const refused = results.find((r) => r.status === 400);
      expect(refused?.body.fields).toEqual({
        botCancelApprovalThresholdCents: 'THRESHOLD_REQUIRED',
      });
      const row = await prisma.tenantPosSettings.findUniqueOrThrow({
        where: { tenantId: s.tenantId },
      });
      expect(
        row.botCancelMode === 'APPROVAL_ABOVE_THRESHOLD'
          ? row.botCancelApprovalThresholdCents
          : 'not above threshold',
      ).not.toBeNull();
    });
  });

  // ──────────────────────────── 5. the preview is what the cancel refunds ──

  describe('refundPreview equals what the cancel refunds (every origin)', () => {
    const origins: Array<[string, Record<string, unknown>]> = [
      ['bot DELIVERY order, paid', {}],
      [
        'POS counter sale (delivered, still cancellable at the POS)',
        {
          channel: 'POS',
          fulfillmentMode: null,
          deliveryStatus: 'DELIVERED',
          shippingChargeCents: 0,
          shippingApprovalId: null,
          subtotalCents: PRICE,
        },
      ],
      [
        'CREDIT sale with an abono',
        {
          paymentStatus: 'CREDIT',
          paidCents: 30000,
          debtCents: PRICE - 30000,
        },
      ],
    ];

    it.each(origins)(
      'POS: cancel-preview vs the refund — %s',
      async (_label, overrides) => {
        const s = await sucursal();
        await settings(s, {
          refundDeductionPolicy: { type: 'SHIPPING' },
        }).expect(200);
        const saleId = await paidSale(s, overrides);
        const preview = (
          await http()
            .get(`/sales/${saleId}/cancel-preview`)
            .set('Authorization', `Bearer ${s.manager.token}`)
            .expect(200)
        ).body;
        await posCancel(s, saleId).expect(200);
        const refunds = await prisma.saleRefund.findMany({ where: { saleId } });
        const gross = (
          await prisma.sale.findUniqueOrThrow({
            where: { id: saleId },
          })
        ).paidCents;
        expect(preview.paidCents).toBe(gross);
        expect(refunds.reduce((sum, r) => sum + r.amountCents, 0)).toBe(
          preview.expectedNetCents,
        );
      },
    );

    it.each(origins.filter(([label]) => !label.startsWith('POS counter')))(
      'bot: 202 refundPreview vs the approved refund — %s',
      async (_label, overrides) => {
        const s = await sucursal();
        await settings(s, {
          botCancelMode: 'ALWAYS_APPROVAL',
          refundDeductionPolicy: { type: 'SHIPPING' },
        }).expect(200);
        const saleId = await paidSale(s, overrides);
        const pending = (await botCancel(s, saleId).expect(202)).body;
        await resolve(s.manager.token, pending.requestId, {
          expectedVersion: 1,
          action: 'APPROVE_CANCELLATION',
          reason: 'Procede',
        }).expect(200);
        const refunds = await prisma.saleRefund.findMany({ where: { saleId } });
        const gross = (
          await prisma.sale.findUniqueOrThrow({
            where: { id: saleId },
          })
        ).paidCents;
        expect(pending.refundPreview.paidCents).toBe(gross);
        expect(refunds.reduce((sum, r) => sum + r.amountCents, 0)).toBe(
          pending.refundPreview.expectedNetCents,
        );
      },
    );
  });
});
