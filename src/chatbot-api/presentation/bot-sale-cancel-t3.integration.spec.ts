/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
/**
 * bot-sale-cancel / T3 (S10 refund destination, S13 closing;
 * docs/chatbot-handoff/sale-cancel-bot-contract.md §4.2–§4.4, §7.5;
 * docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §3, §5, §10) against
 * PostgreSQL, over HTTP:
 *
 *   POST  /chatbot-api/sales/:saleId/cancel     refundDestination (required, CLABE)
 *   POST  /sales/:id/cancel                      refundDestination (optional)
 *   POST  /chatbot-requests/:id/resolve          the destination carried to the refund
 *   GET   /sales/refunds                         filters, q, counts, row shape
 *   GET   /sales/refunds/pending                 legacy alias, unchanged
 *   GET   /sales/refunds/:id                     detail + history
 *   POST  /sales/refunds/:id/bank-details/reveal read:RefundBankDetails, audited
 *   PATCH /sales/refunds/:id/destination         expectedVersion, reason, history
 *   POST  /sales/refunds/:id/settlements         bank_transfer, Idempotency-Key,
 *                                                SETTLEMENT_EXCEEDS_REFUND {remainingCents}
 *   the chatbot feed item refund.settled (bot sales only, once)
 *
 * Boots the REAL ChatbotRequestsModule (it imports ChatbotApiModule and,
 * through it, SalesModule / PosSettingsModule) behind the real JWT -> tenant
 * -> permissions guards. Only the credential repository and the bot audit log
 * are in-memory fixtures.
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
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { ChatbotRequestsModule } from '../../chatbot-requests/chatbot-requests.module';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../infrastructure/prisma-bot-audit-log.repository';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const JWT_SECRET = 'bot-sale-cancel-t3-test-secret';
const PHONE = { phoneCountryCode: '52', phone: '5512349931' };
const PRICE = 89800;
const SHIPPING = 9900;
/** Valid CLABEs (3-7-1 check digit): BBVA MEXICO, BANAMEX, unknown bank. */
const CLABE_BBVA = '012180001234567899';
const CLABE_BANAMEX = '002180700123456788';
const CLABE_UNKNOWN = '999180001234567899';
const HOLDER = 'Rosa Pérez López';
const BANK_DEST = {
  type: 'BANK_TRANSFER',
  clabe: CLABE_BBVA,
  holderName: HOLDER,
};
const MASKED_BBVA = {
  type: 'BANK_TRANSFER',
  holderName: HOLDER,
  bankName: 'BBVA MEXICO',
  clabeLast4: '7899',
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
  'SaleRefund:update',
  'RefundBankDetails:read',
  'CustomerPhone:read',
];

d(
  'bot sale cancel T3 — refund destination and refunds API (PostgreSQL)',
  () => {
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
                JWT_REFRESH_SECRET: 'bot-sale-cancel-t3-test-refresh',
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
          email: `${userId}@cancel-t3.invalid`,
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
        email: `${userId}@cancel-t3.invalid`,
        tenantId,
        tenantSlug: `cancel-t3-${tenantId}`,
        isSuperAdmin: false,
      });
      return { userId, token };
    }

    async function sucursal() {
      const tenantId = randomUUID();
      tenantIds.push(tenantId);
      await prisma.tenant.create({
        data: { id: tenantId, name: 'Centro', slug: `cancel-t3-${tenantId}` },
      });
      const cashier = await user(tenantId, 'Bot cashier', []);
      const manager = await user(tenantId, 'Gerente', MANAGER_GRANTS);
      // Reads refunds and cancels at the POS; no bank details, no updates,
      // no full phone.
      const clerk = await user(tenantId, 'Cajero', [
        'Sale:read',
        'Sale:delete',
        'SaleRefund:read',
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

    /** A paid DELIVERY order (bot ONLINE by default) with a paid shipping charge. */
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
          deliveryMethod: 'OWN_ROUTE',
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
      return req.send({ ...PHONE, reason: 'CUSTOMER_REQUEST', ...body });
    };

    const posCancel = (
      s: Sucursal,
      saleId: string,
      body: Record<string, unknown> = {},
    ) =>
      http()
        .post(`/sales/${saleId}/cancel`)
        .set('Authorization', `Bearer ${s.manager.token}`)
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

    const settle = (
      token: string,
      refundId: string,
      body: Record<string, unknown>,
      key: string | null = randomUUID(),
    ) => {
      const req = http()
        .post(`/sales/refunds/${refundId}/settlements`)
        .set('Authorization', `Bearer ${token}`);
      if (key !== null) req.set('Idempotency-Key', key);
      return req.send({
        method: 'bank_transfer',
        settledAt: '2026-12-10T22:00:00.000Z',
        ...body,
      });
    };

    const listRefunds = (token: string, query: Record<string, unknown> = {}) =>
      http()
        .get('/sales/refunds')
        .query(query)
        .set('Authorization', `Bearer ${token}`);

    const saleRow = (saleId: string) =>
      prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
    const refundOf = async (saleId: string) => {
      const rows = await prisma.saleRefund.findMany({ where: { saleId } });
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    const feedRows = (saleId: string) =>
      prisma.chatbotFeedItem.findMany({
        where: { saleId },
        orderBy: { cursor: 'asc' },
      });

    // ────────────────────────────────────────── S10 destination, bot cancel ──

    describe('S10 refundDestination on the bot cancel (contract §4.2–§4.4)', () => {
      it('a paid sale without destination → 422 REFUND_DESTINATION_REQUIRED, nothing written; an unpaid sale needs none', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s);
        const res = await botCancel(s, saleId).expect(422);
        expect(res.body).toMatchObject({
          statusCode: 422,
          error: 'REFUND_DESTINATION_REQUIRED',
          message: 'REFUND_DESTINATION_REQUIRED',
        });
        expect((await saleRow(saleId)).status).toBe('CONFIRMED');
        expect(await prisma.saleRefund.count({ where: { saleId } })).toBe(0);
        // The key was released: the corrected retry with the same key runs.
        const key = randomUUID();
        await botCancel(s, saleId, {}, key).expect(422);
        await botCancel(
          s,
          saleId,
          { refundDestination: BANK_DEST },
          key,
        ).expect(200);

        const unpaid = await paidSale(s, {
          paidCents: 0,
          paymentStatus: 'CREDIT',
          debtCents: PRICE,
        });
        const ok = await botCancel(s, unpaid).expect(200);
        expect(ok.body.refund).toBeNull();
      });

      it('net 0 after the policy deductions → no destination needed', async () => {
        const s = await sucursal();
        await settings(s, {
          refundDeductionPolicy: { type: 'PERCENT', percent: 100 },
        }).expect(200);
        const saleId = await paidSale(s);
        const res = await botCancel(s, saleId).expect(200);
        expect(res.body.refund).toMatchObject({
          netCents: 0,
          refundPendingCents: 0,
          destination: null,
        });
      });

      it('CLABE_INVALID and STORE_CREDIT_NOT_AVAILABLE (T4) are 422; nothing written', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s);
        const bad = await botCancel(s, saleId, {
          refundDestination: { ...BANK_DEST, clabe: '012180001234567890' },
        }).expect(422);
        expect(bad.body.error).toBe('CLABE_INVALID');
        const credit = await botCancel(s, saleId, {
          refundDestination: { type: 'STORE_CREDIT' },
        }).expect(422);
        expect(credit.body.error).toBe('STORE_CREDIT_NOT_AVAILABLE');
        await botCancel(s, saleId, {
          refundDestination: { ...BANK_DEST, holderName: ' ' },
        }).expect(400);
        expect((await saleRow(saleId)).status).toBe('CONFIRMED');
      });

      it('BANK_TRANSFER: stored on the refund, masked in the response (bankName from the prefix); an unknown bank → bankName null', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s);
        const res = await botCancel(s, saleId, {
          refundDestination: { ...BANK_DEST, holderName: `  ${HOLDER}  ` },
        }).expect(200);
        const refund = await refundOf(saleId);
        expect(res.body.refund).toEqual({
          refundId: refund.id,
          paidCents: PRICE,
          deductions: [],
          netCents: PRICE,
          storeCreditedCents: 0,
          refundPendingCents: PRICE,
          destination: MASKED_BBVA,
        });
        expect(JSON.stringify(res.body)).not.toContain(CLABE_BBVA);
        expect(refund).toMatchObject({
          destinationType: 'BANK_TRANSFER',
          destinationClabe: CLABE_BBVA,
          destinationHolderName: HOLDER,
        });
        // The CREATED history row never holds the full CLABE.
        const [created] = await prisma.saleRefundEvent.findMany({
          where: { saleRefundId: refund.id },
        });
        expect(created.action).toBe('CREATED');
        expect(JSON.stringify(created)).not.toContain(CLABE_BBVA);
        expect(created.after).toMatchObject({
          destination: { type: 'BANK_TRANSFER', clabeLast4: '7899' },
        });

        const other = await paidSale(s);
        const unknown = await botCancel(s, other, {
          refundDestination: { ...BANK_DEST, clabe: CLABE_UNKNOWN },
        }).expect(200);
        expect(unknown.body.refund.destination).toEqual({
          type: 'BANK_TRANSFER',
          holderName: HOLDER,
          bankName: null,
          clabeLast4: '7899',
        });
        // A bot cancel writes no feed item.
        expect(await feedRows(saleId)).toHaveLength(0);
      });

      it('APPROVAL: the destination is stored on the CANCELLATION request (202 + decision masked) and carried to the refund on approval', async () => {
        const s = await sucursal();
        await settings(s, { botCancelMode: 'ALWAYS_APPROVAL' }).expect(200);
        const saleId = await paidSale(s);
        await botCancel(s, saleId).expect(422);
        const created = await botCancel(s, saleId, {
          refundDestination: BANK_DEST,
        }).expect(202);
        expect(created.body.refundPreview.destination).toEqual(MASKED_BBVA);
        const requestId = created.body.requestId as string;
        const wrapped = await prisma.saleCancellationRequest.findFirstOrThrow({
          where: { saleId },
        });
        expect(wrapped).toMatchObject({
          refundDestinationType: 'BANK_TRANSFER',
          refundClabe: CLABE_BBVA,
          refundHolderName: HOLDER,
        });
        const req = await prisma.chatbotRequest.findUniqueOrThrow({
          where: { id: requestId },
        });
        expect(JSON.stringify(req)).not.toContain(CLABE_BBVA);
        expect((req.context as Record<string, unknown>).destination).toEqual(
          MASKED_BBVA,
        );
        // Again without key: the same request, the stored destination.
        const again = await botCancel(s, saleId, {
          refundDestination: { ...BANK_DEST, clabe: CLABE_BANAMEX },
        }).expect(202);
        expect(again.body.requestId).toBe(requestId);
        expect(again.body.refundPreview.destination).toEqual(MASKED_BBVA);

        const detail = await http()
          .get(`/chatbot-requests/${requestId}`)
          .set('Authorization', `Bearer ${s.manager.token}`)
          .expect(200);
        expect(detail.body.decision.refundPreview.destination).toEqual(
          MASKED_BBVA,
        );
        expect(JSON.stringify(detail.body)).not.toContain(CLABE_BBVA);

        await resolve(s.manager.token, requestId, {
          expectedVersion: 1,
          action: 'APPROVE_CANCELLATION',
        }).expect(200);
        const refund = await refundOf(saleId);
        expect(refund).toMatchObject({
          destinationType: 'BANK_TRANSFER',
          destinationClabe: CLABE_BBVA,
          destinationHolderName: HOLDER,
        });
        const items = await feedRows(saleId);
        expect(items.map((i) => i.type)).toEqual(['sale.cancel_approved']);
        expect((items[0].payload as any).refund.destination).toEqual(
          MASKED_BBVA,
        );
      });

      it('POS cancel: optional refundDestination stored and masked; without it the refund has no destination', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s, { channel: 'POS' });
        const res = await posCancel(s, saleId, {
          refundDestination: { ...BANK_DEST, clabe: CLABE_BANAMEX },
        }).expect(200);
        expect(res.body.refund.destination).toEqual({
          type: 'BANK_TRANSFER',
          holderName: HOLDER,
          bankName: 'BANAMEX',
          clabeLast4: '6788',
        });
        const bad = await paidSale(s, { channel: 'POS' });
        expect(
          (
            await posCancel(s, bad, {
              refundDestination: { ...BANK_DEST, clabe: '002180700123456780' },
            }).expect(422)
          ).body.error,
        ).toBe('CLABE_INVALID');
        expect(
          (
            await posCancel(s, bad, {
              refundDestination: { type: 'STORE_CREDIT' },
            }).expect(422)
          ).body.error,
        ).toBe('STORE_CREDIT_NOT_AVAILABLE');
        expect((await saleRow(bad)).status).toBe('CONFIRMED');
        const none = await posCancel(s, bad).expect(200);
        expect(none.body.refund.destination).toBeNull();
      });
    });

    // ───────────────────────────────────────────────────────── refunds API ──

    describe('GET /sales/refunds (doc 74 §5.1, §5.2)', () => {
      it('row shape, default OPEN, filters, q, counts; 400 on unknown values; 403 without read:SaleRefund', async () => {
        const s = await sucursal();
        await settings(s, {
          refundDeductionPolicy: { type: 'SHIPPING' },
        }).expect(200);
        // 1. bot, BANK_TRANSFER, partially settled.
        const botSale = await paidSale(s);
        await botCancel(s, botSale, { refundDestination: BANK_DEST }).expect(
          200,
        );
        const botRefund = await refundOf(botSale);
        await settle(s.manager.token, botRefund.id, {
          amountCents: 40000,
          reference: 'SPEI 0012345601',
        }).expect(200);
        // 2. POS, no destination, pending.
        const posSale = await paidSale(s, { channel: 'POS' });
        await posCancel(s, posSale).expect(200);
        const posRefund = await refundOf(posSale);
        // 3. POS, settled.
        const doneSale = await paidSale(s, { channel: 'POS' });
        await posCancel(s, doneSale).expect(200);
        const doneRefund = await refundOf(doneSale);
        await settle(s.manager.token, doneRefund.id, {
          amountCents: PRICE - SHIPPING,
          method: 'cash',
        }).expect(200);
        // Another sucursal's refund never shows.
        const other = await sucursal();
        const foreign = await paidSale(other, { channel: 'POS' });
        await posCancel(other, foreign).expect(200);

        const open = await listRefunds(s.manager.token).expect(200);
        expect(open.body.pagination).toEqual({
          page: 1,
          limit: 20,
          total: 2,
          totalPages: 1,
        });
        expect(open.body.counts).toEqual({
          pending: 1,
          partiallySettled: 1,
          settled: 1,
        });
        expect(open.body.data.map((r: any) => r.id)).toEqual([
          botRefund.id,
          posRefund.id,
        ]);
        const sale = await saleRow(botSale);
        const row = open.body.data[0];
        expect(row).toEqual({
          id: botRefund.id,
          version: 2,
          origin: 'SALE_CANCEL',
          status: 'PARTIALLY_SETTLED',
          grossCents: PRICE,
          deductions: [
            {
              kind: 'SHIPPING',
              amountCents: SHIPPING,
              percent: null,
              reason: null,
              byUser: null,
              at: expect.any(String),
            },
          ],
          netCents: PRICE - SHIPPING,
          settledCents: 40000,
          remainingCents: PRICE - SHIPPING - 40000,
          canceledVia: 'BOT',
          cancelReason: 'CUSTOMER_REQUEST',
          sale: { id: botSale, folio: sale.folio, deliveryMethod: 'OWN_ROUTE' },
          customer: {
            id: s.customerId,
            name: 'Rosa Pérez',
            phone: `+${PHONE.phoneCountryCode}${PHONE.phone}`,
          },
          destination: MASKED_BBVA,
          originalMethods: ['transfer'],
          createdAt: botRefund.createdAt.toISOString(),
          settledAt: null,
          settlements: [
            {
              id: expect.any(String),
              amountCents: 40000,
              method: 'bank_transfer',
              reference: 'SPEI 0012345601',
              byUser: { id: s.manager.userId, name: 'Gerente' },
              at: '2026-12-10T22:00:00.000Z',
            },
          ],
          saleId: botSale,
          method: 'transfer',
          amountCents: PRICE - SHIPPING,
          outstandingCents: PRICE - SHIPPING - 40000,
          reason: 'CUSTOMER_REQUEST',
        });
        expect(JSON.stringify(open.body)).not.toContain(CLABE_BBVA);

        // The clerk (no read:CustomerPhone) gets the masked phone.
        const masked = await listRefunds(s.clerk.token).expect(200);
        expect(masked.body.data[0].customer.phone).toBe('55 **** 9931');

        const ids = async (query: Record<string, unknown>) =>
          (await listRefunds(s.manager.token, query).expect(200)).body.data.map(
            (r: any) => r.id,
          );
        expect(await ids({ status: 'SETTLED' })).toEqual([doneRefund.id]);
        expect(await ids({ status: 'PENDING' })).toEqual([posRefund.id]);
        expect(await ids({ status: 'PARTIALLY_SETTLED' })).toEqual([
          botRefund.id,
        ]);
        expect(await ids({ status: 'ALL' })).toEqual([
          botRefund.id,
          posRefund.id,
          doneRefund.id,
        ]);
        expect(await ids({ status: 'ALL', destination: 'NONE' })).toEqual([
          posRefund.id,
          doneRefund.id,
        ]);
        expect(await ids({ destination: 'BANK_TRANSFER' })).toEqual([
          botRefund.id,
        ]);
        expect(await ids({ destination: 'STORE_CREDIT' })).toEqual([]);
        expect(await ids({ canceledVia: 'POS' })).toEqual([posRefund.id]);
        expect(await ids({ canceledVia: 'BOT' })).toEqual([botRefund.id]);
        expect(await ids({ q: sale.folio })).toEqual([botRefund.id]);
        expect(await ids({ q: 'rosa pé' })).toEqual([
          botRefund.id,
          posRefund.id,
        ]);
        expect(await ids({ q: '9931' })).toEqual([botRefund.id, posRefund.id]);
        expect(await ids({ q: 'nadie' })).toEqual([]);
        const page = await listRefunds(s.manager.token, { limit: 1 }).expect(
          200,
        );
        expect(page.body.data).toHaveLength(1);
        expect(page.body.pagination).toMatchObject({ total: 2, totalPages: 2 });
        // counts ignore filters and paging.
        expect(page.body.counts).toEqual(open.body.counts);

        await listRefunds(s.manager.token, { status: 'NOPE' }).expect(400);
        await listRefunds(s.manager.token, { destination: 'CASH' }).expect(400);
        await listRefunds(s.manager.token, { canceledVia: 'X' }).expect(400);
        await listRefunds(s.manager.token, { limit: 101 }).expect(400);
        await listRefunds(s.manager.token, { q: 'x'.repeat(101) }).expect(400);
        const noRead = await user(s.tenantId, 'Sin permiso', ['Sale:read']);
        await listRefunds(noRead.token).expect(403);
      });

      it('legacy GET /sales/refunds/pending keeps its doc 06 shape (alias of status=OPEN)', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s, { channel: 'POS' });
        await posCancel(s, saleId).expect(200);
        const refund = await refundOf(saleId);
        const res = await http()
          .get('/sales/refunds/pending')
          .set('Authorization', `Bearer ${s.clerk.token}`)
          .expect(200);
        expect(res.body).toEqual({
          data: [
            {
              id: refund.id,
              saleId,
              method: 'transfer',
              amountCents: PRICE,
              settledCents: 0,
              outstandingCents: PRICE,
              reason: 'OUT_OF_STOCK',
              status: 'PENDING',
              createdAt: refund.createdAt.toISOString(),
            },
          ],
          pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
        });
      });
    });

    describe('detail, reveal and destination (doc 74 §5.3, §5.5)', () => {
      it('GET /sales/refunds/:id → the row + history (newest first); 404 REFUND_NOT_FOUND across sucursales', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s);
        await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(
          200,
        );
        const refund = await refundOf(saleId);
        await settle(s.manager.token, refund.id, {
          amountCents: 1000,
          reference: 'SPEI 1',
        }).expect(200);

        const res = await http()
          .get(`/sales/refunds/${refund.id}`)
          .set('Authorization', `Bearer ${s.clerk.token}`)
          .expect(200);
        expect(res.body).toMatchObject({
          id: refund.id,
          status: 'PARTIALLY_SETTLED',
          destination: MASKED_BBVA,
        });
        expect(res.body.history).toEqual([
          {
            at: expect.any(String),
            byUser: { id: s.manager.userId, name: 'Gerente' },
            action: 'SETTLEMENT',
            reason: null,
            before: null,
            after: {
              amountCents: 1000,
              method: 'bank_transfer',
              reference: 'SPEI 1',
            },
          },
          {
            at: expect.any(String),
            byUser: null,
            action: 'CREATED',
            reason: null,
            before: null,
            after: {
              grossCents: PRICE,
              netCents: PRICE,
              deductions: [],
              destination: { type: 'BANK_TRANSFER', clabeLast4: '7899' },
            },
          },
        ]);
        expect(JSON.stringify(res.body)).not.toContain(CLABE_BBVA);

        const other = await sucursal();
        const notFound = await http()
          .get(`/sales/refunds/${refund.id}`)
          .set('Authorization', `Bearer ${other.manager.token}`)
          .expect(404);
        expect(notFound.body.error).toBe('REFUND_NOT_FOUND');
      });

      it('reveal: read:RefundBankDetails only, no-store, audited in the history; 404 BANK_DETAILS_NOT_FOUND without BANK_TRANSFER', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s);
        await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(
          200,
        );
        const refund = await refundOf(saleId);
        const reveal = (token: string, id = refund.id) =>
          http()
            .post(`/sales/refunds/${id}/bank-details/reveal`)
            .set('Authorization', `Bearer ${token}`)
            .send();

        await reveal(s.clerk.token).expect(403);
        const ok = await reveal(s.manager.token).expect(200);
        expect(ok.body).toEqual({
          clabe: CLABE_BBVA,
          holderName: HOLDER,
          bankName: 'BBVA MEXICO',
        });
        expect(ok.headers['cache-control']).toBe('no-store');
        const events = await prisma.saleRefundEvent.findMany({
          where: { saleRefundId: refund.id, action: 'BANK_DETAILS_REVEALED' },
        });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          actorUserId: s.manager.userId,
          actorName: 'Gerente',
        });
        expect(JSON.stringify(events[0])).not.toContain(CLABE_BBVA);
        // A reveal is not a change: the version stays.
        expect(
          (
            await prisma.saleRefund.findUniqueOrThrow({
              where: { id: refund.id },
            })
          ).version,
        ).toBe(1);

        const posSale = await paidSale(s, { channel: 'POS' });
        await posCancel(s, posSale).expect(200);
        const posRefund = await refundOf(posSale);
        const none = await reveal(s.manager.token, posRefund.id).expect(404);
        expect(none.body.error).toBe('BANK_DETAILS_NOT_FOUND');
        const missing = await reveal(
          s.manager.token,
          'cmw4k2a0b0000r9a1x2y3z4w5',
        ).expect(404);
        expect(missing.body.error).toBe('REFUND_NOT_FOUND');
      });

      it('PATCH destination: update:SaleRefund, reason, expectedVersion, CLABE_INVALID, STORE_CREDIT_NOT_AVAILABLE, history; settled → 409', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s, { channel: 'POS' });
        await posCancel(s, saleId).expect(200);
        const refund = await refundOf(saleId);
        const patch = (token: string, body: Record<string, unknown>) =>
          http()
            .patch(`/sales/refunds/${refund.id}/destination`)
            .set('Authorization', `Bearer ${token}`)
            .send(body);
        const body = {
          expectedVersion: 1,
          reason: 'El cliente mandó otra cuenta',
          destination: BANK_DEST,
        };

        await patch(s.clerk.token, body).expect(403);
        await patch(s.manager.token, { ...body, reason: undefined }).expect(
          400,
        );
        await patch(s.manager.token, { ...body, reason: '' }).expect(400);
        await patch(s.manager.token, {
          ...body,
          reason: 'x'.repeat(501),
        }).expect(400);
        await patch(s.manager.token, {
          ...body,
          destination: { type: 'BANK_TRANSFER', clabe: CLABE_BBVA },
        }).expect(400);
        expect(
          (
            await patch(s.manager.token, {
              ...body,
              destination: { ...BANK_DEST, clabe: '12345' },
            }).expect(422)
          ).body.error,
        ).toBe('CLABE_INVALID');
        expect(
          (
            await patch(s.manager.token, {
              ...body,
              destination: { type: 'STORE_CREDIT' },
            }).expect(422)
          ).body.error,
        ).toBe('STORE_CREDIT_NOT_AVAILABLE');
        const stale = await patch(s.manager.token, {
          ...body,
          expectedVersion: 9,
        }).expect(409);
        expect(stale.body).toMatchObject({
          error: 'VERSION_CONFLICT',
          details: { currentVersion: 1 },
        });

        const ok = await patch(s.manager.token, body).expect(200);
        expect(ok.body).toMatchObject({
          id: refund.id,
          version: 2,
          destination: MASKED_BBVA,
          status: 'PENDING',
        });
        expect(JSON.stringify(ok.body)).not.toContain(CLABE_BBVA);
        const changed = await patch(s.manager.token, {
          expectedVersion: 2,
          reason: 'Corrección de cuenta',
          destination: { ...BANK_DEST, clabe: CLABE_BANAMEX },
        }).expect(200);
        expect(changed.body.destination).toMatchObject({
          bankName: 'BANAMEX',
          clabeLast4: '6788',
        });

        const detail = await http()
          .get(`/sales/refunds/${refund.id}`)
          .set('Authorization', `Bearer ${s.manager.token}`)
          .expect(200);
        expect(detail.body.history.slice(0, 2)).toEqual([
          {
            at: expect.any(String),
            byUser: { id: s.manager.userId, name: 'Gerente' },
            action: 'DESTINATION_CHANGED',
            reason: 'Corrección de cuenta',
            before: {
              destination: { type: 'BANK_TRANSFER', clabeLast4: '7899' },
            },
            after: {
              destination: { type: 'BANK_TRANSFER', clabeLast4: '6788' },
            },
          },
          {
            at: expect.any(String),
            byUser: { id: s.manager.userId, name: 'Gerente' },
            action: 'DESTINATION_CHANGED',
            reason: 'El cliente mandó otra cuenta',
            before: { destination: null },
            after: {
              destination: { type: 'BANK_TRANSFER', clabeLast4: '7899' },
            },
          },
        ]);
        expect(JSON.stringify(detail.body)).not.toContain(CLABE_BANAMEX);

        await settle(s.manager.token, refund.id, { amountCents: PRICE }).expect(
          200,
        );
        const settled = await patch(s.manager.token, {
          ...body,
          expectedVersion: 4,
        }).expect(409);
        expect(settled.body.error).toBe('REFUND_ALREADY_SETTLED');
      });
    });

    describe('PATCH deductions with removedDeductions[] (doc 74 §5.4, FE request)', () => {
      it('each removed item was present before and is absent after; its reason goes to the history; invalid → 400, nothing written', async () => {
        const s = await sucursal();
        await settings(s, {
          refundDeductionPolicy: { type: 'SHIPPING' },
        }).expect(200);
        const saleId = await paidSale(s, { channel: 'POS' });
        await posCancel(s, saleId).expect(200);
        const refund = await refundOf(saleId);
        const patch = (body: Record<string, unknown>) =>
          http()
            .patch(`/sales/refunds/${refund.id}/deductions`)
            .set('Authorization', `Bearer ${s.manager.token}`)
            .send({
              expectedVersion: 1,
              reason: 'Acuerdo con el cliente',
              ...body,
            });

        // Not present before the PATCH.
        const notBefore = await patch({
          deductions: [{ kind: 'SHIPPING' }],
          removedDeductions: [{ kind: 'PERCENT', reason: 'No aplica' }],
        }).expect(400);
        expect(notBefore.body).toMatchObject({
          error: 'REFUND_DEDUCTION_INVALID',
          details: { removedKind: 'PERCENT' },
        });
        // Still in the new list.
        const stillThere = await patch({
          deductions: [{ kind: 'SHIPPING' }],
          removedDeductions: [{ kind: 'SHIPPING', reason: 'Cortesía' }],
        }).expect(400);
        expect(stillThere.body.error).toBe('REFUND_DEDUCTION_INVALID');
        // A removal without its reason.
        const noReason = await patch({
          deductions: [],
          removedDeductions: [{ kind: 'SHIPPING' }],
        }).expect(400);
        expect(noReason.body.error).toBe('REFUND_DEDUCTION_REASON_REQUIRED');
        await patch({
          deductions: [],
          removedDeductions: [{ kind: 'SHIPPING', reason: 'x', extra: 1 }],
        }).expect(400);
        expect(
          (
            await prisma.saleRefund.findUniqueOrThrow({
              where: { id: refund.id },
            })
          ).version,
        ).toBe(1);

        const ok = await patch({
          deductions: [{ kind: 'MANUAL', amountCents: 1000, note: 'Bolsa' }],
          removedDeductions: [
            { kind: 'SHIPPING', reason: 'Cortesía de envío' },
          ],
        }).expect(200);
        expect(ok.body).toMatchObject({
          version: 2,
          netCents: PRICE - 1000,
          deductions: [
            expect.objectContaining({
              kind: 'MANUAL',
              amountCents: 1000,
              reason: 'Acuerdo con el cliente',
            }),
          ],
        });
        const [changed] = await prisma.saleRefundEvent.findMany({
          where: { saleRefundId: refund.id, action: 'DEDUCTIONS_CHANGED' },
        });
        expect(changed.reason).toBe('Acuerdo con el cliente');
        expect(changed.after).toEqual({
          deductions: [{ kind: 'MANUAL', amountCents: 1000, percent: null }],
          netCents: PRICE - 1000,
          removed: [
            {
              kind: 'SHIPPING',
              amountCents: SHIPPING,
              percent: null,
              reason: 'Cortesía de envío',
            },
          ],
        });
      });
    });

    describe('settlements (doc 74 §5.6)', () => {
      it('Idempotency-Key required, bank_transfer accepted, store_credit 400, exceeds → 422 {remainingCents} nothing written, replay, status + version', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s, { channel: 'POS' });
        await posCancel(s, saleId).expect(200);
        const refund = await refundOf(saleId);

        const noKey = await settle(
          s.manager.token,
          refund.id,
          { amountCents: 100 },
          null,
        ).expect(400);
        expect(noKey.body.message).toBe('IDEMPOTENCY_KEY_REQUIRED');
        await settle(s.manager.token, refund.id, {
          amountCents: 100,
          method: 'store_credit',
        }).expect(400);
        const exceeds = await settle(s.manager.token, refund.id, {
          amountCents: PRICE + 1,
        }).expect(422);
        expect(exceeds.body).toMatchObject({
          error: 'SETTLEMENT_EXCEEDS_REFUND',
          details: { remainingCents: PRICE },
        });
        expect(
          await prisma.saleRefundSettlement.count({
            where: { saleRefundId: refund.id },
          }),
        ).toBe(0);
        await settle(s.clerk.token, refund.id, { amountCents: 100 }).expect(
          403,
        );

        const key = randomUUID();
        const first = await settle(
          s.manager.token,
          refund.id,
          { amountCents: 50000, reference: 'SPEI 77' },
          key,
        ).expect(200);
        expect(first.body).toMatchObject({
          refundId: refund.id,
          amountCents: 50000,
          method: 'bank_transfer',
          reference: 'SPEI 77',
          settledCents: 50000,
          outstandingCents: PRICE - 50000,
          status: 'PARTIALLY_SETTLED',
          version: 2,
        });
        const replay = await settle(
          s.manager.token,
          refund.id,
          { amountCents: 50000, reference: 'SPEI 77' },
          key,
        ).expect(200);
        expect(replay.body).toEqual(first.body);
        const rest = await settle(s.manager.token, refund.id, {
          amountCents: PRICE - 50000,
        }).expect(200);
        expect(rest.body).toMatchObject({ status: 'SETTLED', version: 3 });
        const again = await settle(s.manager.token, refund.id, {
          amountCents: 1,
        }).expect(409);
        expect(again.body.error).toBe('REFUND_ALREADY_SETTLED');
        const [row] = await prisma.saleRefundSettlement.findMany({
          where: { saleRefundId: refund.id },
          orderBy: { createdAt: 'asc' },
        });
        expect(row.method).toBe('BANK_TRANSFER');
      });
    });

    // ──────────────────────────────────────────────────────── refund.settled ──

    describe('S13 refund.settled (contract §7.5)', () => {
      it('bot sale: no item on a partial settlement; one item when it reaches zero, with every settlement; never twice', async () => {
        const s = await sucursal();
        const saleId = await paidSale(s);
        await botCancel(s, saleId, { refundDestination: BANK_DEST }).expect(
          200,
        );
        const refund = await refundOf(saleId);

        await settle(s.manager.token, refund.id, {
          amountCents: 40000,
          reference: 'SPEI 0012345601',
          settledAt: '2026-12-10T22:00:00.000Z',
        }).expect(200);
        expect(await feedRows(saleId)).toHaveLength(0);

        const lastKey = randomUUID();
        const lastBody = {
          amountCents: PRICE - 40000,
          reference: 'SPEI 0012345678',
          settledAt: '2026-12-11T16:30:00.000Z',
        };
        await settle(s.manager.token, refund.id, lastBody, lastKey).expect(200);
        await settle(s.manager.token, refund.id, lastBody, lastKey).expect(200);
        const items = await feedRows(saleId);
        expect(items).toHaveLength(1);
        const sale = await saleRow(saleId);
        expect(items[0]).toMatchObject({
          type: 'refund.settled',
          requestId: null,
          saleId,
        });
        expect(items[0].payload).toEqual({
          saleId,
          folio: sale.folio,
          branchName: 'Centro',
          customerFirstName: 'Rosa',
          ...PHONE,
          conversationRef: null,
          refundId: refund.id,
          amountCents: PRICE,
          method: 'BANK_TRANSFER',
          reference: 'SPEI 0012345678',
          settledAt: '2026-12-11T16:30:00.000Z',
          destination: MASKED_BBVA,
          settlements: [
            {
              amountCents: 40000,
              method: 'BANK_TRANSFER',
              reference: 'SPEI 0012345601',
              settledAt: '2026-12-10T22:00:00.000Z',
            },
            {
              amountCents: PRICE - 40000,
              method: 'BANK_TRANSFER',
              reference: 'SPEI 0012345678',
              settledAt: '2026-12-11T16:30:00.000Z',
            },
          ],
        });
        expect(JSON.stringify(items[0].payload)).not.toContain(CLABE_BBVA);
      });

      it('a POS sale settled → no item; staff cancel of a bot (ONLINE) sale settled → refund.settled after sale.canceled_by_staff', async () => {
        const s = await sucursal();
        const posSale = await paidSale(s, { channel: 'POS' });
        await posCancel(s, posSale).expect(200);
        const posRefund = await refundOf(posSale);
        await settle(s.manager.token, posRefund.id, {
          amountCents: PRICE,
          method: 'cash',
        }).expect(200);
        expect(await feedRows(posSale)).toHaveLength(0);

        const botSale = await paidSale(s);
        await posCancel(s, botSale).expect(200);
        const botRefund = await refundOf(botSale);
        await settle(s.manager.token, botRefund.id, {
          amountCents: PRICE,
          method: 'cash',
        }).expect(200);
        const items = await feedRows(botSale);
        expect(items.map((i) => i.type)).toEqual([
          'sale.canceled_by_staff',
          'refund.settled',
        ]);
        expect(items[1].payload).toMatchObject({
          refundId: botRefund.id,
          amountCents: PRICE,
          method: 'CASH',
          reference: null,
          destination: null,
        });
      });
    });
  },
);
