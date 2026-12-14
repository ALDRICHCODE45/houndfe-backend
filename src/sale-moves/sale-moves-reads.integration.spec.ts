/**
 * move-sale / T4 (doc 79 §7, §8 Q8, §9, §11; L22, L23) — the reads of a moved
 * sale against REAL PostgreSQL with the real JWT → tenant → CASL guards, the
 * real move (preview + POST) and the real notice consumer:
 *
 *   - GET /sales/:id: `movedTo` on the MOVED origin, `movedFrom` on the new
 *     sale, both on the middle sale of a chain (Centro → Norte → Sur); the
 *     other sale's id only with read:Sale in that branch;
 *   - GET /sales: MOVED out of the default list and of the KPIs (like
 *     CANCELED), listed with `status=MOVED`;
 *   - analytics: the moved sale counts once — at the destination;
 *   - GET /sales/:id/pdf of the MOVED origin: printable, marked;
 *   - SALE_MOVED notices: move:Sale holders of each branch + the cashier
 *     owning the origin till (post-close line when it was closed), once;
 *   - L23: a closed origin till older than the branch limit (default 30
 *     days) blocks CLOSED_TILL_TOO_OLD (eligibility, preview and, re-checked
 *     under the locks, the move); within the limit it moves;
 *   - GET /cash-sessions/:id: SALE_MOVED_OUT / IN rows carry the other branch
 *     and folio.
 *
 *   Every branch: Croquetas (one link group); Centro's till is owned by the
 *   cashier Carla, Norte's and Sur's by Ana (the mover). The sale: Croquetas
 *   ×2, card 50000 + cash 40000 with 1000 change, charged in Centro.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import type { CashMovement } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AnalyticsModule } from '../analytics/analytics.module';
import { BackordersModule } from '../backorders/backorders.module';
import { DeliveryRoutesModule } from '../delivery-routes/delivery-routes.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import type { NotificationEventsPort } from '../notifications/domain/notification-events.port';
import { toNotificationView } from '../notifications/domain/notification-view';
import { ChatbotRequestNotifyConsumer } from '../notifications/outbox/chatbot-request-notify.consumer';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { MoveResult } from './application/sale-move-command.service';
import type { MovePreviewView } from './application/sale-move-preview.service';
import { SaleMovesModule } from './sale-moves.module';

// The receipt renderer: no Yoga, the props are captured.
const renderedReceipts: Array<Record<string, unknown>> = [];
jest.mock('@react-pdf/renderer', () => {
  const real = jest.requireActual('@react-pdf/renderer');
  return {
    ...real,
    renderToStream: jest.fn((element: { props: Record<string, unknown> }) => {
      renderedReceipts.push(element.props);
      return Promise.resolve(Readable.from([Buffer.from('%PDF-1.4 moved')]));
    }),
    Font: {
      ...real.Font,
      register: jest.fn(),
      registerHyphenationCallback: jest.fn(),
    },
  };
});
// No font CDN pre-flight at boot.
jest.mock('../pdf-generation/templates/shared/modern-font', () => ({
  ...jest.requireActual('../pdf-generation/templates/shared/modern-font'),
  registerModernFont: jest.fn().mockResolvedValue('Helvetica'),
}));

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const MOVER_GRANTS = [
  'Sale:read',
  'Sale:move',
  'Product:read',
  'Customer:read',
  'CashSession:read',
  // The till detail with its movements (not the cashier's blind view).
  'CashSessionAudit:read',
  'Analytics:read',
];
const DAY = 86_400_000;
const noopEvents: NotificationEventsPort = {
  publishCreated: () => Promise.resolve(),
};

describeIfDb(
  'move sale — reads, list, reports, receipt, notices, closed-till limit (PostgreSQL, T4)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const tenants: string[] = [];
    let app: INestApplication;
    const server = () => app.getHttpServer() as App;
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

    beforeAll(async () => {
      app = await createZoneTestApp({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [
              () => ({
                PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
                JWT_SECRET: TEST_JWT_SECRET,
                JWT_REFRESH_SECRET: 'move-sale-reads-refresh',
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
          SaleMovesModule,
          BackordersModule,
          DeliveryRoutesModule,
          // GET /analytics/* and (through PdfGenerationModule) the receipt.
          AnalyticsModule,
        ],
      });
    });

    afterEach(async () => {
      renderedReceipts.length = 0;
      if (tenants.length) {
        await prisma.notification.deleteMany({
          where: { tenantId: { in: tenants } },
        });
        const pm = await prisma.productLinkMember.findMany({
          where: { tenantId: { in: tenants } },
          select: { groupId: true },
        });
        await prisma.productLinkGroup.deleteMany({
          where: { id: { in: pm.map((m) => m.groupId) } },
        });
      }
      await world.cleanup();
      tenants.length = 0;
    });

    afterAll(async () => {
      await app?.close();
      await disconnectWorldPrisma();
    });

    async function grant(userId: string, tenantId: string, grants: string[]) {
      const role = await prisma.role.create({
        data: { tenantId, name: `move-reads-${randomUUID()}` },
      });
      for (const g of grants) {
        const [subject, action] = g.split(':');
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
        data: { userId, tenantId, roleId: role.id },
      });
    }

    const tokenFor = (userId: string, tenantId: string) =>
      new (jest.requireActual('@nestjs/jwt').JwtService)({
        secret: TEST_JWT_SECRET,
        signOptions: { expiresIn: '1h' },
      }).sign({
        sub: userId,
        email: `${userId}@dz.test`,
        tenantId,
        tenantSlug: `dz-${tenantId}`,
        isSuperAdmin: false,
      }) as string;

    async function openTill(tenantId: string, cashierUserId: string) {
      const register = await prisma.cashRegister.create({
        data: { tenantId, name: `Caja ${randomUUID().slice(0, 6)}` },
      });
      return prisma.cashSession.create({
        data: {
          tenantId,
          registerId: register.id,
          cashierUserId,
          openingCents: 0,
        },
      });
    }

    const closeTill = (sessionId: string, at: Date) =>
      prisma.cashSession.update({
        where: { id: sessionId },
        data: {
          status: 'CLOSED',
          frozenAt: at,
          submittedAt: at,
          closedAt: at,
          drawerReleasedAt: at,
        },
      });

    async function seed() {
      const centro = await world.tenant('Centro');
      const norte = await world.tenant('Norte');
      const sur = await world.tenant('Sur');
      tenants.push(centro, norte, sur);
      const ana = await world.member(centro, 'Ana Mover', MOVER_GRANTS);
      await grant(ana.userId, norte, MOVER_GRANTS);
      await grant(ana.userId, sur, MOVER_GRANTS);
      // The cashier owning Centro's till: reads sales and her till only.
      const carla = await world.member(centro, 'Carla Cajera', [
        'Sale:read',
        'CashSession:read',
      ]);
      // A Norte manager (move:Sale there only) and a Centro seller (no
      // move:Sale): only the first is told.
      const gerente = await world.member(norte, 'Gerente Norte', [
        'Sale:read',
        'Sale:move',
        'CashSession:read',
        'CashSessionAudit:read',
      ]);
      const vendedor = await world.member(centro, 'Vendedor Centro', [
        'Sale:read',
      ]);
      const tokens = {
        centro: ana.token,
        norte: tokenFor(ana.userId, norte),
        sur: tokenFor(ana.userId, sur),
        carla: carla.token,
      };
      const croq = {
        centro: await prisma.product.create({
          data: { tenantId: centro, name: 'Croquetas 2kg', quantity: 10 },
        }),
        norte: await prisma.product.create({
          data: { tenantId: norte, name: 'Croquetas 2kg', quantity: 5 },
        }),
        sur: await prisma.product.create({
          data: { tenantId: sur, name: 'Croquetas 2kg', quantity: 4 },
        }),
      };
      const group = await prisma.productLinkGroup.create({ data: {} });
      for (const [tenantId, product] of [
        [centro, croq.centro],
        [norte, croq.norte],
        [sur, croq.sur],
      ] as const)
        await prisma.productLinkMember.create({
          data: {
            groupId: group.id,
            tenantId,
            productId: product.id,
            origin: 'COPY',
          },
        });
      const methods = {
        norte: await prisma.paymentMethod.create({
          data: { tenantId: norte, name: 'Clip', category: 'CARD_DEBIT' },
        }),
        sur: await prisma.paymentMethod.create({
          data: { tenantId: sur, name: 'Clip Sur', category: 'CARD_DEBIT' },
        }),
      };
      const tills = {
        centro: await openTill(centro, carla.userId),
        norte: await openTill(norte, ana.userId),
        sur: await openTill(sur, ana.userId),
      };
      const confirmedAt = new Date('2026-12-10T17:00:00.000Z');
      const sale = await prisma.sale.create({
        data: {
          tenantId: centro,
          userId: carla.userId,
          status: 'CONFIRMED',
          folio: 'A-202612-000010',
          subtotalCents: 89000,
          totalCents: 89000,
          paidCents: 89000,
          changeDueCents: 1000,
          debtCents: 0,
          paymentStatus: 'PAID',
          confirmedAt,
        },
      });
      await prisma.saleItem.create({
        data: {
          tenantId: centro,
          saleId: sale.id,
          productId: croq.centro.id,
          productName: 'Croquetas 2kg',
          quantity: 2,
          unitPriceCents: 44500,
        },
      });
      await prisma.stockMovement.create({
        data: {
          tenantId: centro,
          productId: croq.centro.id,
          productName: 'Croquetas 2kg',
          bucketKind: 'PRODUCT_UNTRACKED',
          type: 'SALE',
          delta: -2,
          balanceAfter: 10,
          productBalanceAfter: 10,
          groupType: 'SALE',
          groupId: sale.id,
          actorDisplayName: 'Carla Cajera',
        },
      });
      const card = await prisma.salePayment.create({
        data: {
          tenantId: centro,
          saleId: sale.id,
          method: 'CARD_DEBIT',
          amountCents: 50000,
          createdAt: new Date(confirmedAt.getTime() + 1),
        },
      });
      const cash = await prisma.salePayment.create({
        data: {
          tenantId: centro,
          saleId: sale.id,
          method: 'CASH',
          amountCents: 40000,
          createdAt: new Date(confirmedAt.getTime() + 2),
        },
      });
      const till = (data: Partial<CashMovement>) =>
        prisma.cashMovement.create({
          data: {
            tenantId: centro,
            sessionId: tills.centro.id,
            actorUserId: carla.userId,
            occurredAt: confirmedAt,
            channelKey: 'CASH',
            channelLabel: 'Efectivo',
            method: 'CASH',
            ...data,
          } as never,
        });
      await till({
        kind: 'SALE_PAYMENT',
        deltaCents: 50000,
        method: 'CARD_DEBIT',
        channelKey: 'CARD_DEBIT',
        channelLabel: 'Tarjeta de débito',
        sourceType: 'PAYMENT',
        sourceId: card.id,
      });
      await till({
        kind: 'SALE_PAYMENT',
        deltaCents: 40000,
        sourceType: 'PAYMENT',
        sourceId: cash.id,
      });
      await till({
        kind: 'SALE_CHANGE',
        deltaCents: -1000,
        sourceType: 'SALE',
        sourceId: sale.id,
      });
      return {
        centro,
        norte,
        sur,
        ana,
        carla,
        gerente,
        vendedor,
        tokens,
        croq,
        methods,
        tills,
        sale,
      };
    }
    type World = Awaited<ReturnType<typeof seed>>;

    async function preview(
      token: string,
      saleId: string,
      targetTenantId: string,
    ) {
      return request(server())
        .post(`/sales/${saleId}/move/preview`)
        .set(auth(token))
        .send({ targetTenantId });
    }

    function commit(
      token: string,
      saleId: string,
      view: MovePreviewView,
      target: { tenantId: string; tillId: string; methodId: string },
    ) {
      const card = view.payments.find((x) => x.method === 'CARD_DEBIT');
      return request(server())
        .post(`/sales/${saleId}/move`)
        .set(auth(token))
        .set('Idempotency-Key', randomUUID())
        .send({
          targetTenantId: target.tenantId,
          targetCashSessionId: target.tillId,
          reason: 'Se registró en la sucursal equivocada',
          token: view.token,
          paymentMethodResolutions: card
            ? [
                {
                  paymentId: card.paymentId,
                  targetPaymentMethodId: target.methodId,
                },
              ]
            : [],
        });
    }

    async function moveSale(
      token: string,
      saleId: string,
      target: { tenantId: string; tillId: string; methodId: string },
    ): Promise<MoveResult> {
      const p = await preview(token, saleId, target.tenantId);
      expect([p.status, p.body]).toEqual([200, expect.anything()]);
      const res = await commit(
        token,
        saleId,
        p.body as MovePreviewView,
        target,
      );
      expect([res.status, res.body]).toEqual([201, expect.anything()]);
      return res.body as MoveResult;
    }

    const toNorte = (s: World) =>
      moveSale(s.tokens.centro, s.sale.id, {
        tenantId: s.norte,
        tillId: s.tills.norte.id,
        methodId: s.methods.norte.id,
      });

    const detail = (token: string, saleId: string) =>
      request(server()).get(`/sales/${saleId}`).set(auth(token));

    async function deliverNotices(tenantIds: string[]): Promise<void> {
      const consumer = new ChatbotRequestNotifyConsumer(
        prisma as unknown as PrismaService,
        noopEvents,
        () => new Date(),
        25,
        3,
      );
      for (let i = 0; i < 200; i++) {
        const pending = await prisma.outboxEvent.count({
          where: {
            tenantId: { in: tenantIds },
            eventType: 'chatbot_request.notify',
            status: 'PENDING',
          },
        });
        if (pending === 0) return;
        if (!(await consumer.processOne())) return;
      }
    }

    const noticesOf = (tenantId: string) =>
      prisma.notification.findMany({
        where: { tenantId, type: 'SALE_MOVED' },
        orderBy: { userId: 'asc' },
      });

    it('GET /sales/:id — movedTo on the origin, movedFrom on the new sale, both on the middle of a chain; other ids only with read:Sale there', async () => {
      const s = await seed();
      const first = await toNorte(s);
      const second = await moveSale(s.tokens.norte, first.targetSaleId, {
        tenantId: s.sur,
        tillId: s.tills.sur.id,
        methodId: s.methods.sur.id,
      });
      const by = { userId: s.ana.userId, name: 'Ana Mover' };
      const reason = 'Se registró en la sucursal equivocada';

      const a = await detail(s.tokens.centro, s.sale.id).expect(200);
      expect(a.body).toMatchObject({
        status: 'MOVED',
        movedFrom: null,
        movedTo: {
          tenantId: s.norte,
          branchName: 'Norte',
          saleId: first.targetSaleId,
          folio: first.targetFolio,
          by,
          reason,
        },
      });
      expect(typeof a.body.movedTo.at).toBe('string');
      // Only ids and names of the other branch: no other detail of its sale.
      expect(Object.keys(a.body.movedTo).sort()).toEqual(
        [
          'at',
          'branchName',
          'by',
          'folio',
          'reason',
          'saleId',
          'tenantId',
        ].sort(),
      );

      const b = await detail(s.tokens.norte, first.targetSaleId).expect(200);
      expect(b.body).toMatchObject({
        status: 'MOVED',
        movedFrom: {
          tenantId: s.centro,
          branchName: 'Centro',
          saleId: s.sale.id,
          folio: 'A-202612-000010',
        },
        movedTo: {
          tenantId: s.sur,
          branchName: 'Sur',
          saleId: second.targetSaleId,
          folio: second.targetFolio,
        },
      });

      const c = await detail(s.tokens.sur, second.targetSaleId).expect(200);
      expect(c.body).toMatchObject({
        status: 'CONFIRMED',
        movedTo: null,
        movedFrom: { tenantId: s.norte, folio: first.targetFolio },
      });

      // Carla is not a member of Norte: the name and folio, never the id.
      const carla = await detail(s.tokens.carla, s.sale.id).expect(200);
      expect(carla.body.movedTo).toMatchObject({
        tenantId: s.norte,
        branchName: 'Norte',
        folio: first.targetFolio,
        saleId: null,
      });

      // A sale that never moved: both null.
      const other = await prisma.sale.create({
        data: {
          tenantId: s.centro,
          userId: s.ana.userId,
          status: 'CONFIRMED',
          folio: 'A-X',
          confirmedAt: new Date(),
        },
      });
      const plain = await detail(s.tokens.centro, other.id).expect(200);
      expect([plain.body.movedTo, plain.body.movedFrom]).toEqual([null, null]);
    });

    it('GET /sales — MOVED out of the default list and KPIs (like CANCELED); status=MOVED lists it with its status', async () => {
      const s = await seed();
      const moved = await toNorte(s);
      const list = (token: string, query = '') =>
        request(server()).get(`/sales${query}`).set(auth(token)).expect(200);

      const centroDefault = await list(s.tokens.centro);
      expect(
        centroDefault.body.data.map((r: { id: string }) => r.id),
      ).not.toContain(s.sale.id);
      expect(centroDefault.body.summary.salesCount).toBe(0);

      const centroMoved = await list(s.tokens.centro, '?status=MOVED');
      expect(
        centroMoved.body.data.map((r: { id: string; status: string }) => [
          r.id,
          r.status,
        ]),
      ).toEqual([[s.sale.id, 'MOVED']]);
      // KPIs never count it, even with the filter.
      expect(centroMoved.body.summary.salesCount).toBe(0);

      await request(server())
        .get('/sales?status=NOPE')
        .set(auth(s.tokens.centro))
        .expect(400);

      const norteDefault = await list(s.tokens.norte);
      expect(norteDefault.body.data.map((r: { id: string }) => r.id)).toEqual([
        moved.targetSaleId,
      ]);
      expect(norteDefault.body.summary).toMatchObject({
        salesCount: 1,
        totalSoldCents: 89000,
      });
    });

    it('analytics — the moved sale counts once: at the destination, on its original day', async () => {
      const s = await seed();
      const summary = (token: string) =>
        request(server())
          .get('/analytics/sales/summary?from=2026-12-01&to=2026-12-31')
          .set(auth(token))
          .expect(200);
      const before = await summary(s.tokens.centro);
      expect(before.body).toMatchObject({
        saleCount: 1,
        grossSalesCents: 89000,
      });

      await toNorte(s);

      const centro = await summary(s.tokens.centro);
      const norte = await summary(s.tokens.norte);
      expect(centro.body).toMatchObject({
        saleCount: 0,
        grossSalesCents: 0,
        returnsCents: 0,
        collectedCents: 0,
      });
      expect(norte.body).toMatchObject({
        saleCount: 1,
        grossSalesCents: 89000,
      });
      const series = await request(server())
        .get('/analytics/sales/timeseries?from=2026-12-01&to=2026-12-31')
        .set(auth(s.tokens.centro))
        .expect(200);
      expect(JSON.stringify(series.body)).not.toContain('89000');
    });

    it('GET /sales/:id/pdf — the MOVED origin is printable, marked «Movida a Norte — folio …»; the new sale «Movida desde Centro …»', async () => {
      const s = await seed();
      const moved = await toNorte(s);

      const res = await request(server())
        .get(`/sales/${s.sale.id}/pdf?format=receipt-ticket`)
        .set(auth(s.tokens.centro))
        .expect(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(renderedReceipts.at(-1)?.moveMarks).toEqual([
        `Movida a Norte — folio ${moved.targetFolio}`,
      ]);

      await request(server())
        .get(`/sales/${moved.targetSaleId}/pdf`)
        .set(auth(s.tokens.norte))
        .expect(200);
      expect(renderedReceipts.at(-1)?.moveMarks).toEqual([
        'Movida desde Centro — folio A-202612-000010',
      ]);
    });

    it('SALE_MOVED notices — move:Sale holders of each branch plus the cashier of the (closed) origin till, with the post-close line; delivered once', async () => {
      const s = await seed();
      await closeTill(s.tills.centro.id, new Date(Date.now() - 5 * DAY));
      const moved = await toNorte(s);

      await deliverNotices([s.centro, s.norte]);

      const centro = await noticesOf(s.centro);
      expect(centro.map((n) => n.userId).sort()).toEqual(
        [s.ana.userId, s.carla.userId].sort(),
      );
      const carla = centro.find((n) => n.userId === s.carla.userId)!;
      expect(carla.payload).toMatchObject({
        side: 'ORIGIN',
        saleId: s.sale.id,
        saleFolio: 'A-202612-000010',
        originBranchName: 'Centro',
        targetBranchName: 'Norte',
        targetFolio: moved.targetFolio,
        tillOwner: true,
        postCloseCorrection: true,
      });
      expect(
        centro.find((n) => n.userId === s.ana.userId)!.payload,
      ).not.toHaveProperty('tillOwner');

      const norte = await noticesOf(s.norte);
      expect(norte.map((n) => n.userId).sort()).toEqual(
        [s.ana.userId, s.gerente.userId].sort(),
      );
      expect(norte[0].payload).toMatchObject({
        side: 'TARGET',
        saleId: moved.targetSaleId,
      });

      // The inbox shows it in words, linked to this branch's sale.
      const view = toNotificationView({
        ...carla,
        requestStatus: null,
      });
      expect(view).toMatchObject({
        type: 'SALE_MOVED',
        saleId: s.sale.id,
        folio: 'A-202612-000010',
        title: 'Venta movida a otra sucursal',
      });
      expect(view.body).toBe(
        `Venta A-202612-000010 movida de Centro a Norte (folio nuevo ${moved.targetFolio}) por Ana Mover · Motivo: Se registró en la sucursal equivocada · El dinero salió de tu caja ya cortada: corrección posterior al corte (el corte no cambia).`,
      );

      // Idempotent: the same notice row again delivers nothing new.
      const row = await prisma.outboxEvent.findFirstOrThrow({
        where: { tenantId: s.centro, eventType: 'chatbot_request.notify' },
      });
      await prisma.outboxEvent.create({
        data: {
          tenantId: s.centro,
          aggregateType: 'Sale',
          aggregateId: s.sale.id,
          eventType: 'chatbot_request.notify',
          payload: row.payload as never,
        },
      });
      await deliverNotices([s.centro]);
      expect(await noticesOf(s.centro)).toHaveLength(2);
      expect(
        await prisma.outboxEvent.count({
          where: {
            tenantId: { in: [s.centro, s.norte] },
            eventType: 'chatbot_request.notify',
            status: { not: 'PUBLISHED' },
          },
        }),
      ).toBe(0);
    });

    it('SALE_MOVED notices — an OPEN origin till of another cashier: she is told, without the post-close line', async () => {
      const s = await seed();
      await toNorte(s);
      await deliverNotices([s.centro, s.norte]);
      const carla = (await noticesOf(s.centro)).find(
        (n) => n.userId === s.carla.userId,
      )!;
      expect(carla.payload).toMatchObject({ tillOwner: true });
      expect(carla.payload).not.toHaveProperty('postCloseCorrection');
    });

    it('L23 — a closed origin till older than 30 days blocks CLOSED_TILL_TOO_OLD (eligibility, preview); the origin branch setting widens it; within 30 days it moves', async () => {
      const s = await seed();
      await closeTill(s.tills.centro.id, new Date(Date.now() - 31 * DAY));

      const eligibility = await request(server())
        .get(`/sales/${s.sale.id}/move/eligibility?targetTenantId=${s.norte}`)
        .set(auth(s.tokens.centro))
        .expect(200);
      expect(eligibility.body.canMove).toBe(false);
      expect(
        eligibility.body.blockers.map((b: { code: string }) => b.code),
      ).toEqual(['CLOSED_TILL_TOO_OLD']);
      expect(eligibility.body.blockers[0].message).toContain('30 días');

      const blocked = await preview(s.tokens.centro, s.sale.id, s.norte);
      expect(blocked.status).toBe(422);
      expect(blocked.body).toMatchObject({
        code: 'MOVE_BLOCKED',
        codes: ['CLOSED_TILL_TOO_OLD'],
      });

      // The DESTINATION's setting is never read for an origin till.
      await prisma.tenantPosSettings.create({
        data: { tenantId: s.norte, saleMoveClosedTillCorrectionMaxDays: 365 },
      });
      expect((await preview(s.tokens.centro, s.sale.id, s.norte)).status).toBe(
        422,
      );

      // The origin branch allows 60 days → it moves (as a correction).
      await prisma.tenantPosSettings.create({
        data: { tenantId: s.centro, saleMoveClosedTillCorrectionMaxDays: 60 },
      });
      await toNorte(s);
      expect(
        await prisma.cashMovement.count({
          where: {
            tenantId: s.centro,
            kind: 'SALE_MOVED_OUT',
            afterClose: true,
          },
        }),
      ).toBe(2);
    });

    it('L23 — null = no limit; within 30 days by default; re-checked under the move locks', async () => {
      const s = await seed();
      await closeTill(s.tills.centro.id, new Date(Date.now() - 29 * DAY));
      const ok = await preview(s.tokens.centro, s.sale.id, s.norte);
      expect(ok.status).toBe(200);

      // The owner tightens the limit between the preview and the move.
      await prisma.tenantPosSettings.create({
        data: { tenantId: s.centro, saleMoveClosedTillCorrectionMaxDays: 7 },
      });
      const res = await commit(
        s.tokens.centro,
        s.sale.id,
        ok.body as MovePreviewView,
        {
          tenantId: s.norte,
          tillId: s.tills.norte.id,
          methodId: s.methods.norte.id,
        },
      );
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: 'MOVE_BLOCKED',
        codes: ['CLOSED_TILL_TOO_OLD'],
      });
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: s.sale.id } }))
          .status,
      ).toBe('CONFIRMED');

      // null = no limit.
      await prisma.tenantPosSettings.update({
        where: { tenantId: s.centro },
        data: { saleMoveClosedTillCorrectionMaxDays: null },
      });
      await closeTill(s.tills.centro.id, new Date(Date.now() - 900 * DAY));
      await toNorte(s);
    });

    it('GET /cash-sessions/:id — SALE_MOVED_OUT / IN rows carry the other branch and folio (this branch side only)', async () => {
      const s = await seed();
      const moved = await toNorte(s);

      const norte = await request(server())
        // A manager's audit view (the owner's own open till reads blind).
        .get(`/cash-sessions/${s.tills.norte.id}`)
        .set(auth(s.gerente.token))
        .expect(200);
      const ins = (
        norte.body.movements as Array<Record<string, unknown>>
      ).filter((m) => m.kind === 'SALE_MOVED_IN');
      expect(ins).toHaveLength(2);
      for (const m of ins)
        expect(m).toMatchObject({
          saleId: moved.targetSaleId,
          otherBranch: { tenantId: s.centro, name: 'Centro' },
          otherFolio: 'A-202612-000010',
        });
      expect(norte.body.postCloseCorrections).toEqual([]);

      const centro = await request(server())
        .get(`/cash-sessions/${s.tills.centro.id}`)
        .set(auth(s.tokens.centro))
        .expect(200);
      const movements = centro.body.movements as Array<Record<string, unknown>>;
      const outs = movements.filter((m) => m.kind === 'SALE_MOVED_OUT');
      expect(outs).toHaveLength(2);
      for (const m of outs)
        expect(m).toMatchObject({
          saleId: s.sale.id,
          otherBranch: { tenantId: s.norte, name: 'Norte' },
          otherFolio: moved.targetFolio,
        });
      for (const m of movements.filter((x) => x.kind === 'SALE_PAYMENT'))
        expect(m).not.toHaveProperty('otherBranch');
    });
  },
);
