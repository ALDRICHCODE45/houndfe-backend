/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
/**
 * bot-sale-cancel / T2 (S9 approval modes, S12 deductions;
 * docs/chatbot-handoff/sale-cancel-bot-contract.md §4.7, §6, §7;
 * docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §2–§5, §9) against
 * PostgreSQL, over HTTP:
 *
 *   PUT  /tenants/:tenantId/pos-settings                (the four new keys)
 *   GET  /sales/:id/cancel-preview, POST /sales/:id/cancel (deductions[])
 *   PATCH /sales/refunds/:id/deductions
 *   POST /chatbot-api/sales/:saleId/cancel              (200 / 202)
 *   POST /chatbot-requests/:id/resolve                  (APPROVE / REJECT_CANCELLATION)
 *   POST /chatbot-api/requests/:id/cancel               (CUSTOMER_WITHDREW)
 *   GET  /chatbot-requests/counts, GET /chatbot-requests/:id
 *   the approval reminder sweep (repeat to staff, the bot only once)
 *
 * Boots the REAL ChatbotRequestsModule (it imports ChatbotApiModule and,
 * through it, SalesModule / PosSettingsModule) behind the real JWT -> tenant
 * -> permissions guards. Only the credential repository and the bot audit log
 * are in-memory fixtures. Staff notices are delivered by the real consumer.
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
import { ChatbotRequestsModule } from '../../chatbot-requests/chatbot-requests.module';
import { CancelApprovalReminderSweepStore } from '../../sales/cancel-approval-reminder-sweep.store';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../infrastructure/prisma-bot-audit-log.repository';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'bot-sale-cancel-t2-test-secret';
const PHONE = { phoneCountryCode: '52', phone: '5512349911' };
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

d('bot sale cancel T2 — approval modes and deductions (PostgreSQL)', () => {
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
              JWT_REFRESH_SECRET: 'bot-sale-cancel-t2-test-refresh',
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

  async function user(
    tenantId: string,
    name: string,
    grants: string[],
    options: { active?: boolean } = {},
  ) {
    const userId = randomUUID();
    userIds.push(userId);
    await prisma.user.create({
      data: {
        id: userId,
        name,
        email: `${userId}@cancel-t2.invalid`,
        hashedPassword: 'unused-test-fixture',
        // An inactive user = an inactive membership (memberships carry no flag).
        isActive: options.active !== false,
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
      email: `${userId}@cancel-t2.invalid`,
      tenantId,
      tenantSlug: `cancel-t2-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, token };
  }

  async function sucursal() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: { id: tenantId, name: 'Centro', slug: `cancel-t2-${tenantId}` },
    });
    const cashier = await user(tenantId, 'Bot cashier', []);
    const manager = await user(tenantId, 'Gerente', MANAGER_GRANTS);
    // Can cancel at the POS and attend the inbox, but neither approve a
    // CANCELLATION nor change deductions.
    const clerk = await user(tenantId, 'Cajero', [
      'Sale:read',
      'Sale:delete',
      'ChatbotRequest:read',
      'ChatbotRequest:update',
    ]);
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
      clerk,
      customerId,
      token,
    };
  }
  type Sucursal = Awaited<ReturnType<typeof sucursal>>;

  const http = () => request(app.getHttpServer());

  /** A paid bot DELIVERY order with a paid shipping charge. */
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
        // CHECK sales_shipping_charge_requires_approval (a bot charge has one).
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

  const posCancel = (
    s: Sucursal,
    saleId: string,
    token: string,
    body: Record<string, unknown> = {},
  ) =>
    http()
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'OUT_OF_STOCK', ...body });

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

  const saleRow = (saleId: string) =>
    prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
  const refundRows = (saleId: string) =>
    prisma.saleRefund.findMany({ where: { saleId } });
  const feedRows = (saleId: string) =>
    prisma.chatbotFeedItem.findMany({
      where: { saleId },
      orderBy: { cursor: 'asc' },
    });
  const requestRow = (id: string) =>
    prisma.chatbotRequest.findUniqueOrThrow({ where: { id } });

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

  async function orderOf(s: Sucursal, saleId: string) {
    const res = await http()
      .get(`/chatbot-api/customers/by-phone/${PHONE.phone}/orders`)
      .query({ phoneCountryCode: PHONE.phoneCountryCode })
      .set('Authorization', `Bearer ${s.token}`)
      .expect(200);
    return (res.body as Array<Record<string, any>>).find(
      (order) => order.saleId === saleId,
    );
  }

  // ─────────────────────────────────────────────────────────── settings ──

  describe('pos-settings: the four new keys (doc 74 §2)', () => {
    it('defaults, a valid save, and the VALIDATION field codes', async () => {
      const s = await sucursal();
      const read = await http()
        .get(`/tenants/${s.tenantId}/pos-settings`)
        .set('Authorization', `Bearer ${s.manager.token}`)
        .expect(200);
      expect(read.body).toMatchObject({
        botCancelMode: 'INSTANT',
        botCancelApprovalThresholdCents: null,
        botCancelApprovalReminderHours: 24,
        refundDeductionPolicy: { type: 'NONE', percent: null },
      });

      const missing = await settings(s, {
        botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
      }).expect(400);
      expect(missing.body).toMatchObject({
        statusCode: 400,
        error: 'VALIDATION',
        fields: { botCancelApprovalThresholdCents: 'THRESHOLD_REQUIRED' },
      });
      expect(
        (
          await settings(s, {
            refundDeductionPolicy: { type: 'PERCENT' },
          }).expect(400)
        ).body.fields,
      ).toEqual({ 'refundDeductionPolicy.percent': 'PERCENT_REQUIRED' });
      for (const percent of [0, 100.01, 12.345, -5]) {
        expect(
          (
            await settings(s, {
              refundDeductionPolicy: { type: 'PERCENT', percent },
            }).expect(400)
          ).body.fields,
        ).toEqual({ 'refundDeductionPolicy.percent': 'PERCENT_OUT_OF_RANGE' });
      }
      for (const hours of [0, 169]) {
        expect(
          (
            await settings(s, {
              botCancelApprovalReminderHours: hours,
            }).expect(400)
          ).body.fields,
        ).toEqual({
          botCancelApprovalReminderHours: 'REMINDER_HOURS_OUT_OF_RANGE',
        });
      }
      expect(
        (await settings(s, { botCancelMode: null }).expect(400)).body.fields,
      ).toEqual({ botCancelMode: 'INVALID' });

      const saved = await settings(s, {
        botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
        botCancelApprovalThresholdCents: 50000,
        botCancelApprovalReminderHours: 6,
        refundDeductionPolicy: { type: 'PERCENT', percent: 12.5 },
      }).expect(200);
      expect(saved.body).toMatchObject({
        botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
        botCancelApprovalThresholdCents: 50000,
        botCancelApprovalReminderHours: 6,
        refundDeductionPolicy: { type: 'PERCENT', percent: 12.5 },
      });
      // Clearing the threshold while the mode needs it: what stays stored.
      expect(
        (
          await settings(s, { botCancelApprovalThresholdCents: null }).expect(
            400,
          )
        ).body.fields,
      ).toEqual({ botCancelApprovalThresholdCents: 'THRESHOLD_REQUIRED' });
      // A PUT that omits the keys keeps them.
      const kept = await settings(s, {}).expect(200);
      expect(kept.body.refundDeductionPolicy).toEqual({
        type: 'PERCENT',
        percent: 12.5,
      });
    });
  });

  // ──────────────────────────────────────────── expected deductions, POS ──

  describe('expected deductions on every cancellation (owner L6)', () => {
    it('cancel-preview + POS cancel without deductions[] applies the SHIPPING expectation', async () => {
      const s = await sucursal();
      await settings(s, {
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);

      const preview = await http()
        .get(`/sales/${saleId}/cancel-preview`)
        .set('Authorization', `Bearer ${s.clerk.token}`)
        .expect(200);
      expect(preview.body).toEqual({
        cancellable: true,
        cancelBlockReason: null,
        paidCents: PRICE,
        expectedDeductions: [
          { kind: 'SHIPPING', amountCents: SHIPPING, percent: null },
        ],
        expectedNetCents: PRICE - SHIPPING,
        policy: { type: 'SHIPPING', percent: null },
      });

      const res = await posCancel(s, saleId, s.clerk.token).expect(200);
      const [refund] = await refundRows(saleId);
      expect(refund).toMatchObject({
        amountCents: PRICE - SHIPPING,
        grossCents: PRICE,
        version: 1,
      });
      expect(refund.deductions).toEqual([
        expect.objectContaining({
          kind: 'SHIPPING',
          amountCents: SHIPPING,
          percent: null,
          reason: null,
          byUser: null,
        }),
      ]);
      expect(res.body.refundedCents).toBe(PRICE);
      expect(res.body.refund).toMatchObject({
        refundId: refund.id,
        grossCents: PRICE,
        deductions: [
          expect.objectContaining({ kind: 'SHIPPING', amountCents: SHIPPING }),
        ],
        netCents: PRICE - SHIPPING,
        remainingCents: PRICE - SHIPPING,
      });
      const history = await prisma.saleRefundEvent.findMany({
        where: { saleRefundId: refund.id },
      });
      expect(history.map((h) => h.action)).toEqual(['CREATED']);
    });

    it('a different list needs update:RefundDeduction (403) and a reason per change (400); the refusal leaves the sale cancellable', async () => {
      const s = await sucursal();
      await settings(s, {
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);

      const forbidden = await posCancel(s, saleId, s.clerk.token, {
        deductions: [],
        removedDeductions: [{ kind: 'SHIPPING', reason: 'Cortesía' }],
      }).expect(403);
      expect(forbidden.body.error).toBe('REFUND_DEDUCTION_FORBIDDEN');
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');

      // Removing the expected SHIPPING without a reason.
      const noReason = await posCancel(s, saleId, s.manager.token, {
        deductions: [],
      }).expect(400);
      expect(noReason.body.error).toBe('REFUND_DEDUCTION_REASON_REQUIRED');
      // Adding a MANUAL without a reason.
      expect(
        (
          await posCancel(s, saleId, s.manager.token, {
            deductions: [
              { kind: 'SHIPPING' },
              { kind: 'MANUAL', amountCents: 1000 },
            ],
          }).expect(400)
        ).body.error,
      ).toBe('REFUND_DEDUCTION_REASON_REQUIRED');
      // More than what was paid.
      const exceed = await posCancel(s, saleId, s.manager.token, {
        deductions: [
          { kind: 'MANUAL', amountCents: PRICE + 1, reason: 'Todo' },
        ],
        removedDeductions: [{ kind: 'SHIPPING', reason: 'Otro cargo' }],
      }).expect(422);
      expect(exceed.body).toMatchObject({
        error: 'DEDUCTIONS_EXCEED_GROSS',
        grossCents: PRICE,
      });
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');

      // Sending exactly the expected list needs nothing extra.
      await posCancel(s, saleId, s.manager.token, {
        deductions: [],
        removedDeductions: [{ kind: 'SHIPPING', reason: 'Cortesía' }],
      }).expect(200);
      const [refund] = await refundRows(saleId);
      expect(refund).toMatchObject({ amountCents: PRICE, grossCents: PRICE });
      expect(refund.deductions).toEqual([]);
    });

    it('PERCENT: the backend recomputes amountCents from the percent; byUser/reason recorded', async () => {
      const s = await sucursal();
      await settings(s, {
        refundDeductionPolicy: { type: 'PERCENT', percent: 10 },
      }).expect(200);
      const saleId = await paidSale(s);
      const preview = await http()
        .get(`/sales/${saleId}/cancel-preview`)
        .set('Authorization', `Bearer ${s.manager.token}`)
        .expect(200);
      expect(preview.body.expectedDeductions).toEqual([
        { kind: 'PERCENT', amountCents: 8980, percent: 10 },
      ]);

      await posCancel(s, saleId, s.manager.token, {
        deductions: [
          { kind: 'PERCENT', percent: 5, amountCents: 1, reason: 'Acuerdo' },
        ],
      }).expect(200);
      const [refund] = await refundRows(saleId);
      expect(refund.amountCents).toBe(PRICE - 4490);
      expect(refund.deductions).toEqual([
        expect.objectContaining({
          kind: 'PERCENT',
          percent: 5,
          amountCents: 4490,
          reason: 'Acuerdo',
          byUser: { id: s.manager.userId, name: 'Gerente' },
        }),
      ]);
    });

    it('PATCH /sales/refunds/:id/deductions: permission, expectedVersion, history', async () => {
      const s = await sucursal();
      await settings(s, {
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);
      await posCancel(s, saleId, s.manager.token).expect(200);
      const [refund] = await refundRows(saleId);
      const patch = (token: string, body: Record<string, unknown>) =>
        http()
          .patch(`/sales/refunds/${refund.id}/deductions`)
          .set('Authorization', `Bearer ${token}`)
          .send(body);
      const body = {
        expectedVersion: 1,
        reason: 'Se acordó cobrar solo el 5 %',
        deductions: [{ kind: 'PERCENT', percent: 5 }],
      };

      await patch(s.clerk.token, body).expect(403);
      const stale = await patch(s.manager.token, {
        ...body,
        expectedVersion: 7,
      }).expect(409);
      expect(stale.body).toMatchObject({
        error: 'VERSION_CONFLICT',
        currentVersion: 1,
      });
      expect(
        (await patch(s.manager.token, { ...body, reason: '  ' }).expect(400))
          .body.error,
      ).toBe('REFUND_DEDUCTION_REASON_REQUIRED');

      const ok = await patch(s.manager.token, body).expect(200);
      expect(ok.body).toMatchObject({
        id: refund.id,
        version: 2,
        grossCents: PRICE,
        netCents: PRICE - 4490,
        amountCents: PRICE - 4490,
        deductions: [
          expect.objectContaining({
            kind: 'PERCENT',
            percent: 5,
            amountCents: 4490,
            reason: 'Se acordó cobrar solo el 5 %',
          }),
        ],
      });
      const events = await prisma.saleRefundEvent.findMany({
        where: { saleRefundId: refund.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(events.map((e) => e.action)).toEqual([
        'CREATED',
        'DEDUCTIONS_CHANGED',
      ]);
      expect(events[1]).toMatchObject({
        actorUserId: s.manager.userId,
        reason: 'Se acordó cobrar solo el 5 %',
      });
    });
  });

  // ──────────────────────────────────────────────────── bot modes, S9 ──

  describe('bot cancel modes (S9)', () => {
    it('INSTANT (default): 200 with the policy deductions in refund.deductions / netCents', async () => {
      const s = await sucursal();
      await settings(s, {
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);
      const res = await botCancel(s, saleId).expect(200);
      expect(res.body).toMatchObject({
        outcome: 'CANCELED',
        canceledVia: 'BOT',
        refundedCents: PRICE,
        refund: {
          paidCents: PRICE,
          deductions: [
            { kind: 'SHIPPING', amountCents: SHIPPING, percent: null },
          ],
          netCents: PRICE - SHIPPING,
          refundPendingCents: PRICE - SHIPPING,
        },
      });
    });

    it('ALWAYS_APPROVAL never asks for an unpaid sale', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s, {
        paymentStatus: 'CREDIT',
        paidCents: 0,
        debtCents: PRICE,
      });
      expect((await botCancel(s, saleId).expect(200)).body.outcome).toBe(
        'CANCELED',
      );
    });

    it('APPROVAL_ABOVE_THRESHOLD: paid = threshold → 202 + CANCELLATION request; the same POST returns it; below → 200; history and notice', async () => {
      const s = await sucursal();
      await settings(s, {
        botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
        botCancelApprovalThresholdCents: PRICE,
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);
      const key = randomUUID();

      const first = await botCancel(s, saleId, {}, key).expect(202);
      const sale = await saleRow(saleId);
      expect(sale.status).toBe('CONFIRMED');
      const req = await requestRow(first.body.requestId);
      expect(req).toMatchObject({
        kind: 'DECISION',
        subtype: 'CANCELLATION',
        status: 'NEW',
        customerId: s.customerId,
        sourceRequestId: key,
        overdueAt: null,
        claimDeadlineAt: null,
        resolveDeadlineAt: null,
      });
      expect(first.body).toEqual({
        outcome: 'PENDING_APPROVAL',
        saleId,
        folio: sale.folio,
        status: 'CONFIRMED',
        requestId: req.id,
        requestFolio: `S-${String(req.folio).padStart(6, '0')}`,
        requestedAt: req.createdAt.toISOString(),
        refundPreview: {
          paidCents: PRICE,
          expectedDeductions: [
            { kind: 'SHIPPING', amountCents: SHIPPING, percent: null },
          ],
          expectedNetCents: PRICE - SHIPPING,
          // T3 (S10) — the destination of the request, masked.
          destination: MASKED_DESTINATION,
          // T4.1 — the split: nothing paid with store credit.
          expectedStoreCreditedCents: 0,
          expectedRefundPendingCents: PRICE - SHIPPING,
        },
      });
      expect(req.summary).toContain(sale.folio as string);

      // Same key replays; no key: the open request again (202).
      expect((await botCancel(s, saleId, {}, key).expect(202)).body).toEqual(
        first.body,
      );
      const again = await botCancel(s, saleId).expect(202);
      expect(again.body.requestId).toBe(req.id);
      expect(
        await prisma.chatbotRequest.count({
          where: { tenantId: s.tenantId, subtype: 'CANCELLATION' },
        }),
      ).toBe(1);

      const order = await orderOf(s, saleId);
      expect(order).toMatchObject({
        cancellable: false,
        cancelBlockReason: 'CANCEL_PENDING_APPROVAL',
        pendingCancellation: {
          requestId: req.id,
          folio: first.body.requestFolio,
          requestedAt: req.createdAt.toISOString(),
        },
      });

      // The approval notice: approve:SaleCancellation holders only.
      await drainNotices();
      const managerNotices = await noticesOf(s.tenantId, s.manager.userId);
      expect(managerNotices).toEqual([
        expect.objectContaining({
          type: 'sale.cancel_approval_pending',
          title: 'Aprobación de cancelación pendiente',
          requestId: req.id,
          saleId,
          folio: sale.folio,
          amountCents: PRICE,
          customerId: s.customerId,
        }),
      ]);
      expect(await noticesOf(s.tenantId, s.clerk.userId)).toEqual([]);

      // The inbox counter by subtype.
      const counts = await http()
        .get('/chatbot-requests/counts')
        .set('Authorization', `Bearer ${s.manager.token}`)
        .expect(200);
      expect(counts.body.bySubtype.CANCELLATION).toBe(1);

      // Below the threshold: at once.
      const cheaper = await paidSale(s, { paidCents: PRICE - 1 });
      expect((await botCancel(s, cheaper).expect(200)).body.outcome).toBe(
        'CANCELED',
      );
    });

    it('APPROVE_CANCELLATION: approve:SaleCancellation required; cancels (canceledVia BOT), sale.cancel_approved, no request.answered', async () => {
      const s = await sucursal();
      await settings(s, {
        botCancelMode: 'ALWAYS_APPROVAL',
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);
      const created = await botCancel(s, saleId).expect(202);
      const requestId = created.body.requestId as string;

      const denied = await resolve(s.clerk.token, requestId, {
        expectedVersion: 1,
        action: 'APPROVE_CANCELLATION',
      }).expect(403);
      expect(denied.body.code).toBe('INSUFFICIENT_PERMISSIONS');

      const detail = await http()
        .get(`/chatbot-requests/${requestId}`)
        .set('Authorization', `Bearer ${s.manager.token}`)
        .expect(200);
      expect(detail.body.decision).toMatchObject({
        subtype: 'CANCELLATION',
        saleId,
        salePaidCents: PRICE,
        cancellable: true,
        cancelBlockReason: null,
        refundPreview: {
          grossCents: PRICE,
          expectedDeductions: [
            { kind: 'SHIPPING', amountCents: SHIPPING, percent: null },
          ],
          expectedNetCents: PRICE - SHIPPING,
        },
        reminderCount: 0,
        lastReminderAt: null,
      });

      const ok = await resolve(s.manager.token, requestId, {
        expectedVersion: 1,
        action: 'APPROVE_CANCELLATION',
        reason: 'Procede',
      }).expect(200);
      expect(ok.body.request).toMatchObject({ status: 'RESOLVED' });
      const sale = await saleRow(saleId);
      expect(sale).toMatchObject({ status: 'CANCELED', canceledVia: 'BOT' });
      const [refund] = await refundRows(saleId);
      expect(refund.amountCents).toBe(PRICE - SHIPPING);
      const items = await feedRows(saleId);
      expect(items.map((i) => i.type)).toEqual(['sale.cancel_approved']);
      expect(items[0].payload).toMatchObject({
        saleId,
        folio: sale.folio,
        branchName: 'Centro',
        customerFirstName: 'Rosa',
        ...PHONE,
        requestId,
        requestFolio: created.body.requestFolio,
        cancelReason: 'CUSTOMER_REQUEST',
        refund: {
          refundId: refund.id,
          paidCents: PRICE,
          deductions: [
            { kind: 'SHIPPING', amountCents: SHIPPING, percent: null },
          ],
          netCents: PRICE - SHIPPING,
          refundPendingCents: PRICE - SHIPPING,
        },
      });
      expect(
        await prisma.chatbotFeedItem.count({
          where: { requestId, type: 'request.answered' },
        }),
      ).toBe(0);
      // The staff notice of a bot cancellation with money owed (T1).
      await drainNotices();
      expect(
        (await noticesOf(s.tenantId, s.manager.userId)).map((n) => n.type),
      ).toContain('refund.bot_cancel_pending');
    });

    it('APPROVE_CANCELLATION with edited deductions: 403 without update:RefundDeduction, nothing written', async () => {
      const s = await sucursal();
      await settings(s, {
        botCancelMode: 'ALWAYS_APPROVAL',
        refundDeductionPolicy: { type: 'SHIPPING' },
      }).expect(200);
      const saleId = await paidSale(s);
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;
      // An approver without update:RefundDeduction.
      const approver = await user(s.tenantId, 'Supervisor', [
        'ChatbotRequest:read',
        'ChatbotRequest:update',
        'SaleCancellation:approve',
      ]);
      const res = await resolve(approver.token, requestId, {
        expectedVersion: 1,
        action: 'APPROVE_CANCELLATION',
        deductions: [],
        removedDeductions: [{ kind: 'SHIPPING', reason: 'Cortesía' }],
      }).expect(403);
      expect(res.body.code).toBe('REFUND_DEDUCTION_FORBIDDEN');
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');
      expect((await requestRow(requestId)).status).toBe('NEW');

      // The manager may, with a reason.
      await resolve(s.manager.token, requestId, {
        expectedVersion: 1,
        action: 'APPROVE_CANCELLATION',
        deductions: [],
        removedDeductions: [{ kind: 'SHIPPING', reason: 'Cortesía' }],
      }).expect(200);
      const [refund] = await refundRows(saleId);
      expect(refund.amountCents).toBe(PRICE);
    });

    it('REJECT_CANCELLATION: order stays active, sale.cancel_rejected; a new POST opens a new request', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s);
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;

      await resolve(s.manager.token, requestId, {
        expectedVersion: 1,
        action: 'REJECT_CANCELLATION',
        reason: 'Ya salió a ruta',
      }).expect(400);
      await resolve(s.manager.token, requestId, {
        expectedVersion: 1,
        action: 'REJECT_CANCELLATION',
        reason: 'Ya salió a ruta',
        customerReason: 'Tu pedido ya está en camino; te llega hoy.',
      }).expect(200);
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');
      expect(await refundRows(saleId)).toHaveLength(0);
      const items = await feedRows(saleId);
      expect(items.map((i) => i.type)).toEqual(['sale.cancel_rejected']);
      expect(items[0].payload).toMatchObject({
        requestId,
        customerReason: 'Tu pedido ya está en camino; te llega hoy.',
      });
      expect((await orderOf(s, saleId)).pendingCancellation).toBeNull();

      const second = await botCancel(s, saleId).expect(202);
      expect(second.body.requestId).not.toBe(requestId);
    });

    it('the customer withdraws (CUSTOMER_WITHDREW): CANCELLED, no sale item, the order cancellable again', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s);
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;

      await http()
        .post(`/chatbot-api/requests/${requestId}/cancel`)
        .set('Authorization', `Bearer ${s.token}`)
        .set('X-Idempotency-Key', randomUUID())
        .send({ reason: 'CUSTOMER_WITHDREW', triggerWaMessageId: 'wamid.1' })
        .expect(200);
      expect(await requestRow(requestId)).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'CUSTOMER_WITHDREW',
      });
      expect(await feedRows(saleId)).toHaveLength(0);
      expect(await orderOf(s, saleId)).toMatchObject({
        cancellable: true,
        cancelBlockReason: null,
        pendingCancellation: null,
      });
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');
    });

    it('staff cancel at the POS while pending: request CANCELLED (SALE_CANCELED), sale.canceled_by_staff', async () => {
      const s = await sucursal();
      await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
      const saleId = await paidSale(s);
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;

      await posCancel(s, saleId, s.clerk.token).expect(200);
      expect(await requestRow(requestId)).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'SALE_CANCELED',
      });
      const event = await prisma.chatbotRequestEvent.findFirstOrThrow({
        where: { requestId, type: 'CANCELLED' },
      });
      expect(event).toMatchObject({
        actorKind: 'SYSTEM',
        toStatus: 'CANCELLED',
      });
      expect((await feedRows(saleId)).map((i) => i.type)).toEqual([
        'sale.canceled_by_staff',
      ]);
      // A bot POST now replays the staff cancellation.
      expect((await botCancel(s, saleId).expect(200)).body.canceledVia).toBe(
        'POS',
      );
    });
  });

  // ─────────────────────────────────────────────────────────── reminders ──

  describe('approval reminders (L5, L6)', () => {
    it('every X hours to approvers (repeats); sale.cancel_still_pending to the bot only the first time; reminderCount/lastReminderAt', async () => {
      const s = await sucursal();
      await settings(s, {
        botCancelMode: 'ALWAYS_APPROVAL',
        botCancelApprovalReminderHours: 2,
      }).expect(200);
      const saleId = await paidSale(s);
      const requestId = (await botCancel(s, saleId).expect(202)).body
        .requestId as string;
      const wrapped = await prisma.saleCancellationRequest.findFirstOrThrow({
        where: { saleId },
      });
      const created = (await requestRow(requestId)).createdAt;
      expect(wrapped.nextReminderAt?.getTime()).toBe(
        created.getTime() + 2 * 3_600_000,
      );

      // Not due yet: nothing.
      await reminders.tick(new Date(created.getTime() + 3_600_000));
      expect(await feedRows(saleId)).toHaveLength(0);

      const firstAt = new Date(created.getTime() + 2 * 3_600_000 + 1_000);
      await reminders.tick(firstAt);
      const secondAt = new Date(firstAt.getTime() + 2 * 3_600_000 + 1_000);
      await reminders.tick(secondAt);

      const items = await feedRows(saleId);
      expect(items.map((i) => i.type)).toEqual(['sale.cancel_still_pending']);
      expect(items[0].payload).toMatchObject({
        saleId,
        requestId,
        requestedAt: created.toISOString(),
      });
      await drainNotices();
      const reminderNotices = (
        await noticesOf(s.tenantId, s.manager.userId)
      ).filter((n) => n.type === 'sale.cancel_approval_reminder');
      expect(reminderNotices).toHaveLength(2);
      expect(reminderNotices[0]).toMatchObject({
        title: 'Cancelación sin decidir',
        requestId,
        saleId,
      });

      const detail = await http()
        .get(`/chatbot-requests/${requestId}`)
        .set('Authorization', `Bearer ${s.manager.token}`)
        .expect(200);
      expect(detail.body.decision).toMatchObject({
        reminderCount: 2,
        lastReminderAt: secondAt.toISOString(),
      });

      // Closed requests stop reminding.
      await resolve(s.manager.token, requestId, {
        expectedVersion: 1,
        action: 'REJECT_CANCELLATION',
        reason: 'No',
        customerReason: 'Seguimos con tu pedido.',
      }).expect(200);
      await reminders.tick(new Date(secondAt.getTime() + 10 * 3_600_000));
      await drainNotices();
      expect(
        (await noticesOf(s.tenantId, s.manager.userId)).filter(
          (n) => n.type === 'sale.cancel_approval_reminder',
        ),
      ).toHaveLength(2);
    });
  });

  // ─────────────────────────────────────────────── verifier follow-ups ──

  describe('verifier follow-ups', () => {
    it('cashierUserId of an inactive member (user.isActive false) → 422 CASHIER_NOT_FOUND', async () => {
      const s = await sucursal();
      const former = await user(s.tenantId, 'Ex cajero', [], {
        active: false,
      });
      const saleId = await paidSale(s);
      const res = await botCancel(s, saleId, {
        cashierUserId: former.userId,
      }).expect(422);
      expect(res.body.error).toBe('CASHIER_NOT_FOUND');
      expect((await saleRow(saleId)).status).toBe('CONFIRMED');
    });
  });
});
