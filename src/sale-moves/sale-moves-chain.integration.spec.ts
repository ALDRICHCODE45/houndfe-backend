/**
 * move-sale / verify H1-H2, M2 (doc 79 §5, §6, §11) — a sale that ARRIVED by
 * a move, against real PostgreSQL with the real guards, the real POS cancel
 * (SalesModule), the stock journal, the low-stock edge and the cash ledger:
 *
 *   Centro → Norte (move 1), then
 *     H1: the moved-in sale is CANCELLED at Norte → its units come back to
 *         Norte (its SALE_MOVE_SALE rows reversed, once), the low-stock edge
 *         re-arms; a pre-journal original confirmedAt never restores lines
 *         the move did not charge;
 *     H2: the moved-in sale is MOVED AGAIN to Sur (move 2) → its units back
 *         at Norte, the money out of Norte's till from its SALE_MOVED_IN rows
 *         (per payment) and into Sur's, each kardex row with ITS move.
 *     L14: the cancelled moved-in sale's refund is settled in cash from
 *         Norte's till → Norte's expected cash = moved-in cash (net of the
 *         change) − the settlement; Centro's till unchanged. The payment
 *         reference guard (status-only row lock) answers 422 on the MOVED
 *         origin, 200 on the cancelled moved-in sale, 404 elsewhere.
 *
 *   Every branch: Croquetas (one link group), an OPEN till of the person, a
 *   card method in Norte and Sur. The sale: Croquetas ×2, card 50000 +
 *   cash 40000 with 1000 change, charged in Centro's till.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import type { CashMovement } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BackordersModule } from '../backorders/backorders.module';
import { expectedCashCents } from '../cash-register/domain';
import { toDomainMovement } from '../cash-register/infrastructure/cash-adapter-mappers';
import { DeliveryRoutesModule } from '../delivery-routes/delivery-routes.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import type { MoveResult } from './application/sale-move-command.service';
import type { MovePreviewView } from './application/sale-move-preview.service';
import { SaleMovesModule } from './sale-moves.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const jwt = new JwtService({
  secret: TEST_JWT_SECRET,
  signOptions: { expiresIn: '1h' },
});

const GRANTS = [
  'Sale:read',
  'Sale:move',
  'Sale:delete',
  // L14 — the payment reference guard and the refund settlement.
  'Sale:update',
  'SaleRefund:read',
  'SaleRefund:update',
  'Product:read',
  'Product:update',
  'Customer:read',
  'Customer:update',
  'InventoryJournal:read',
];

describeIfDb(
  'move sale — a moved-in sale cancelled or moved again (PostgreSQL, verify H1-H2)',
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
                JWT_REFRESH_SECRET: 'move-sale-chain-refresh',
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
          // SalesModule (the POS cancel) and the backorder allocator.
          BackordersModule,
          DeliveryRoutesModule,
        ],
      });
    });

    afterEach(async () => {
      if (tenants.length) {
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

    async function grant(userId: string, tenantId: string) {
      const role = await prisma.role.create({
        data: { tenantId, name: `move-chain-${randomUUID()}` },
      });
      for (const g of GRANTS) {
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
      jwt.sign({
        sub: userId,
        email: `${userId}@dz.test`,
        tenantId,
        tenantSlug: `dz-${tenantId}`,
        isSuperAdmin: false,
      });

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

    async function seed(
      opts: {
        /** The original sale predates the journal (no SALE rows). */
        legacy?: boolean;
        /** Norte's Croquetas does not track stock at move time. */
        norteUntracked?: boolean;
      } = {},
    ) {
      const centro = await world.tenant('Centro');
      const norte = await world.tenant('Norte');
      const sur = await world.tenant('Sur');
      tenants.push(centro, norte, sur);
      const person = await world.member(centro, 'Ana Mover', GRANTS);
      await grant(person.userId, norte);
      await grant(person.userId, sur);
      const tokens = {
        centro: person.token,
        norte: tokenFor(person.userId, norte),
        sur: tokenFor(person.userId, sur),
      };

      const croq = {
        centro: await prisma.product.create({
          data: { tenantId: centro, name: 'Croquetas 2kg', quantity: 10 },
        }),
        norte: await prisma.product.create({
          data: {
            tenantId: norte,
            name: 'Croquetas 2kg',
            quantity: 5,
            ...(opts.norteUntracked ? { useStock: false } : {}),
          },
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
        centro: await openTill(centro, person.userId),
        norte: await openTill(norte, person.userId),
        sur: await openTill(sur, person.userId),
      };

      const confirmedAt = opts.legacy
        ? new Date('2020-01-10T17:00:00.000Z')
        : new Date('2026-12-10T17:00:00.000Z');
      const sale = await prisma.sale.create({
        data: {
          tenantId: centro,
          userId: person.userId,
          status: 'CONFIRMED',
          folio: 'A-202612-000010',
          subtotalCents: 89000,
          totalCents: 89000,
          // As a real charge stores it: min(tendered, total) (L14).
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
      if (!opts.legacy)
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
            actorDisplayName: 'Ana Mover',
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
            actorUserId: person.userId,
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
        person,
        tokens,
        croq,
        methods,
        tills,
        sale,
      };
    }
    type World = Awaited<ReturnType<typeof seed>>;

    /** Preview + move of `saleId` from the branch of `token`. */
    async function moveSale(
      token: string,
      saleId: string,
      target: { tenantId: string; tillId: string; methodId: string },
    ): Promise<MoveResult> {
      const p = await request(server())
        .post(`/sales/${saleId}/move/preview`)
        .set(auth(token))
        .send({ targetTenantId: target.tenantId });
      expect(p.status).toBe(200);
      const view = p.body as MovePreviewView;
      const card = view.payments.find((x) => x.method === 'CARD_DEBIT');
      const res = await request(server())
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
      expect([res.status, res.body]).toEqual([201, expect.anything()]);
      return res.body as MoveResult;
    }

    const toNorte = (s: World) =>
      moveSale(s.tokens.centro, s.sale.id, {
        tenantId: s.norte,
        tillId: s.tills.norte.id,
        methodId: s.methods.norte.id,
      });

    const qty = async (id: string) =>
      (await prisma.product.findUniqueOrThrow({ where: { id } })).quantity;

    const expected = async (tenantId: string, sessionId: string) =>
      expectedCashCents({
        openingCents: 0,
        movements: (
          await prisma.cashMovement.findMany({ where: { tenantId, sessionId } })
        ).map(toDomainMovement),
      });

    const rowsOf = (tenantId: string, saleId: string) =>
      prisma.stockMovement.findMany({
        where: { tenantId, groupType: 'SALE', groupId: saleId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

    const cancel = (token: string, saleId: string) =>
      request(server())
        .post(`/sales/${saleId}/cancel`)
        .set(auth(token))
        .send({ reason: 'CUSTOMER_REQUEST' });

    it('H1 — cancelling the moved-in sale gives its units back to the destination, once, and re-arms its low-stock alert', async () => {
      const s = await seed();
      // M2 — Norte's low-stock threshold is crossed by the move (5 → 3).
      await prisma.product.update({
        where: { id: s.croq.norte.id },
        data: { minQuantity: 3 },
      });
      const moved = await toNorte(s);
      expect(await qty(s.croq.norte.id)).toBe(3);
      const alertOf = (tenantId: string, productId: string) =>
        prisma.stockAlertState.findFirst({ where: { tenantId, productId } });
      expect((await alertOf(s.norte, s.croq.norte.id))?.alerted).toBe(true);
      expect(
        await prisma.outboxEvent.count({
          where: {
            tenantId: s.norte,
            eventType: 'stock.low.detected',
            aggregateId: `${s.croq.norte.id}:__PRODUCT__`,
          },
        }),
      ).toBe(1);

      const first = await cancel(s.tokens.norte, moved.targetSaleId);
      expect(first.status).toBe(200);
      expect(await qty(s.croq.norte.id)).toBe(5);
      expect(
        (await rowsOf(s.norte, moved.targetSaleId)).map((m) => [
          m.type,
          m.delta,
          m.balanceAfter,
        ]),
      ).toEqual([
        ['SALE_MOVE_SALE', -2, 3],
        ['SALE_CANCELLATION', 2, 5],
      ]);
      expect((await alertOf(s.norte, s.croq.norte.id))?.alerted).toBe(false);

      // Idempotent: a second cancel restores nothing twice.
      const again = await cancel(s.tokens.norte, moved.targetSaleId);
      expect(again.status).toBe(200);
      expect(await qty(s.croq.norte.id)).toBe(5);
      expect(await rowsOf(s.norte, moved.targetSaleId)).toHaveLength(2);
      // The origin keeps its own return (untouched by the cancel).
      expect(await qty(s.croq.centro.id)).toBe(12);
    });

    it('H1 — a moved-in sale whose ORIGINAL confirmedAt predates the journal never restores lines the move did not charge', async () => {
      const s = await seed({ legacy: true, norteUntracked: true });
      const moved = await toNorte(s);
      // The legacy origin is restored from its lines (pre-journal sale).
      expect(await qty(s.croq.centro.id)).toBe(12);
      // Norte did not track stock: the move charged nothing there.
      expect(await rowsOf(s.norte, moved.targetSaleId)).toHaveLength(0);
      await prisma.product.update({
        where: { id: s.croq.norte.id },
        data: { useStock: true },
      });
      const res = await cancel(s.tokens.norte, moved.targetSaleId);
      expect(res.status).toBe(200);
      expect(await qty(s.croq.norte.id)).toBe(5);
      expect(await rowsOf(s.norte, moved.targetSaleId)).toHaveLength(0);
    });

    it("L14 — cancelling the moved-in sale and settling its refund in cash: the obligation, Norte's expected cash (+IN net of change − settlement), Centro unchanged", async () => {
      const s = await seed();
      const moved = await toNorte(s);
      const centroRowsBefore = await prisma.cashMovement.count({
        where: { tenantId: s.centro },
      });
      expect(await expected(s.centro, s.tills.centro.id)).toBe(0);
      expect(await expected(s.norte, s.tills.norte.id)).toBe(39000);

      const res = await cancel(s.tokens.norte, moved.targetSaleId);
      expect(res.status).toBe(200);
      // The cancel itself moves no cash.
      expect(await expected(s.norte, s.tills.norte.id)).toBe(39000);

      // One obligation at Norte for what was kept (paid − change); none at
      // Centro (the MOVED origin is untouched).
      const refunds = await prisma.saleRefund.findMany({
        where: { saleId: moved.targetSaleId },
      });
      expect(
        refunds.map((r) => ({
          tenantId: r.tenantId,
          amountCents: r.amountCents,
          grossCents: r.grossCents,
          settledCents: r.settledCents,
          status: r.status,
        })),
      ).toEqual([
        {
          tenantId: s.norte,
          amountCents: 89000,
          grossCents: 89000,
          settledCents: 0,
          status: 'PENDING',
        },
      ]);
      expect(
        await prisma.saleRefund.count({ where: { saleId: s.sale.id } }),
      ).toBe(0);

      // Settle the cash part from Norte's till.
      const settled = await request(server())
        .post(`/sales/refunds/${refunds[0].id}/settlements`)
        .set(auth(s.tokens.norte))
        .set('Idempotency-Key', randomUUID())
        .send({
          amountCents: 39000,
          method: 'cash',
          settledAt: new Date().toISOString(),
          cashSessionId: s.tills.norte.id,
        });
      expect([settled.status, settled.body]).toEqual([200, expect.anything()]);
      const after = await prisma.saleRefund.findUniqueOrThrow({
        where: { id: refunds[0].id },
      });
      expect([after.amountCents, after.settledCents]).toEqual([89000, 39000]);
      expect(after.status).not.toBe('SETTLED');

      // Norte: +39000 (SALE_MOVED_IN cash, net of the change) − 39000.
      expect(await expected(s.norte, s.tills.norte.id)).toBe(0);
      const norteCash = await prisma.cashMovement.findMany({
        where: {
          tenantId: s.norte,
          sessionId: s.tills.norte.id,
          method: 'CASH',
        },
        orderBy: { deltaCents: 'asc' },
      });
      expect(norteCash.map((m) => [m.kind, m.deltaCents])).toEqual([
        ['REFUND_SETTLEMENT', -39000],
        ['SALE_MOVED_IN', 39000],
      ]);
      // Centro: nothing new, expected cash unchanged.
      expect(
        await prisma.cashMovement.count({ where: { tenantId: s.centro } }),
      ).toBe(centroRowsBefore);
      expect(await expected(s.centro, s.tills.centro.id)).toBe(0);
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: s.sale.id } }))
          .status,
      ).toBe('MOVED');
    });

    it('L14 — the payment reference guard (status-only lock): 422 on the MOVED origin, 200 on the cancelled moved-in sale, 404 outside the branch', async () => {
      const s = await seed();
      const moved = await toNorte(s);
      const originPayment = await prisma.salePayment.findFirstOrThrow({
        where: { tenantId: s.centro, saleId: s.sale.id, method: 'CARD_DEBIT' },
      });
      const patch = (token: string, saleId: string, paymentId: string) =>
        request(server())
          .patch(`/sales/${saleId}/payments/${paymentId}/reference`)
          .set(auth(token))
          .send({ reference: 'AUTH-1' });

      const refused = await patch(s.tokens.centro, s.sale.id, originPayment.id);
      expect([
        refused.status,
        (refused.body as { error?: string }).error,
      ]).toEqual([422, 'SALE_MOVED']);
      expect(
        (
          await prisma.salePayment.findUniqueOrThrow({
            where: { id: originPayment.id },
          })
        ).reference,
      ).toBeNull();

      expect((await cancel(s.tokens.norte, moved.targetSaleId)).status).toBe(
        200,
      );
      const movedInPayment = await prisma.salePayment.findFirstOrThrow({
        where: {
          tenantId: s.norte,
          saleId: moved.targetSaleId,
          method: 'CARD_DEBIT',
        },
      });
      const ok = await patch(
        s.tokens.norte,
        moved.targetSaleId,
        movedInPayment.id,
      );
      expect([
        ok.status,
        (ok.body as { reference?: string }).reference,
      ]).toEqual([200, 'AUTH-1']);

      // Centro's sale through Norte's session: not in this branch → 404.
      const elsewhere = await patch(
        s.tokens.norte,
        s.sale.id,
        originPayment.id,
      );
      expect(elsewhere.status).toBe(404);
      expect(
        (
          await prisma.salePayment.findUniqueOrThrow({
            where: { id: originPayment.id },
          })
        ).reference,
      ).toBeNull();
    });

    /** A till already counted and closed (as CLOSE leaves it). */
    const closeTill = (sessionId: string) =>
      prisma.cashSession.update({
        where: { id: sessionId },
        data: {
          status: 'CLOSED',
          frozenAt: new Date(),
          submittedAt: new Date(),
          closedAt: new Date(),
          drawerReleasedAt: new Date(),
        },
      });

    it("T3 — re-move from a CLOSED middle till: the money leaves Norte as a post-close correction of the till it entered (from its SALE_MOVED_IN rows), Norte's expected stays as closed, Sur gets it", async () => {
      const s = await seed();
      const first = await toNorte(s);
      expect(await expected(s.norte, s.tills.norte.id)).toBe(39000);
      await closeTill(s.tills.norte.id);
      const sessionBefore = JSON.stringify(
        await prisma.cashSession.findUniqueOrThrow({
          where: { id: s.tills.norte.id },
        }),
      );

      const second = await moveSale(s.tokens.norte, first.targetSaleId, {
        tenantId: s.sur,
        tillId: s.tills.sur.id,
        methodId: s.methods.sur.id,
      });

      const bPayments = await prisma.salePayment.findMany({
        where: { tenantId: s.norte, saleId: first.targetSaleId },
      });
      const bCard = bPayments.find((p) => p.method === 'CARD_DEBIT')!;
      const bCash = bPayments.find((p) => p.method === 'CASH')!;
      const outs = await prisma.cashMovement.findMany({
        where: {
          tenantId: s.norte,
          sessionId: s.tills.norte.id,
          kind: 'SALE_MOVED_OUT',
        },
        orderBy: { deltaCents: 'asc' },
      });
      expect(
        outs.map((m) => [m.method, m.deltaCents, m.sourceId, m.afterClose]),
      ).toEqual([
        ['CARD_DEBIT', -50000, bCard.id, true],
        ['CASH', -39000, bCash.id, true],
      ]);
      // Norte's cut stays as closed; the session row is untouched.
      expect(await expected(s.norte, s.tills.norte.id)).toBe(39000);
      expect(
        JSON.stringify(
          await prisma.cashSession.findUniqueOrThrow({
            where: { id: s.tills.norte.id },
          }),
        ),
      ).toBe(sessionBefore);
      expect(await expected(s.sur, s.tills.sur.id)).toBe(39000);
      expect(await expected(s.centro, s.tills.centro.id)).toBe(0);
      expect(await qty(s.croq.norte.id)).toBe(5);
      expect(await qty(s.croq.sur.id)).toBe(2);
      expect(
        await prisma.saleMove.findUniqueOrThrow({
          where: { originSaleId: first.targetSaleId },
        }),
      ).toMatchObject({
        targetSaleId: second.targetSaleId,
        originCashSessionId: s.tills.norte.id,
        originSessionClosed: true,
      });
    });

    it('T3 — a sale moved out of a CLOSED till can still be cancelled at the destination: stock and refund there, the origin correction untouched', async () => {
      const s = await seed();
      await closeTill(s.tills.centro.id);
      const moved = await toNorte(s);
      const centroRows = await prisma.cashMovement.findMany({
        where: { tenantId: s.centro },
        orderBy: { id: 'asc' },
      });
      expect(
        centroRows
          .filter((m) => m.kind === 'SALE_MOVED_OUT')
          .map((m) => m.afterClose),
      ).toEqual([true, true]);
      expect(await expected(s.centro, s.tills.centro.id)).toBe(39000);

      const res = await cancel(s.tokens.norte, moved.targetSaleId);
      expect(res.status).toBe(200);
      expect(await qty(s.croq.norte.id)).toBe(5);
      const refunds = await prisma.saleRefund.findMany({
        where: { saleId: moved.targetSaleId },
      });
      expect(refunds.map((r) => [r.tenantId, r.amountCents])).toEqual([
        [s.norte, 89000],
      ]);
      expect(
        await prisma.cashMovement.findMany({
          where: { tenantId: s.centro },
          orderBy: { id: 'asc' },
        }),
      ).toEqual(centroRows);
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: s.sale.id } }))
          .status,
      ).toBe('MOVED');
    });

    it('H2 — moving the moved-in sale again: stock back at Norte, money out of Norte from its SALE_MOVED_IN rows and into Sur, each kardex row with its own move', async () => {
      const s = await seed();
      const first = await toNorte(s);
      expect(await expected(s.centro, s.tills.centro.id)).toBe(0);
      expect(await expected(s.norte, s.tills.norte.id)).toBe(39000);

      const second = await moveSale(s.tokens.norte, first.targetSaleId, {
        tenantId: s.sur,
        tillId: s.tills.sur.id,
        methodId: s.methods.sur.id,
      });

      // Stock: back at Norte (its SALE_MOVE_SALE reversed), out at Sur.
      expect(await qty(s.croq.centro.id)).toBe(12);
      expect(await qty(s.croq.norte.id)).toBe(5);
      expect(await qty(s.croq.sur.id)).toBe(2);
      expect(
        (await rowsOf(s.norte, first.targetSaleId)).map((m) => [
          m.type,
          m.delta,
        ]),
      ).toEqual([
        ['SALE_MOVE_SALE', -2],
        ['SALE_MOVE_RETURN', 2],
      ]);

      // Money per session: Norte's moved-in money leaves it, Sur gets it.
      expect(await expected(s.centro, s.tills.centro.id)).toBe(0);
      expect(await expected(s.norte, s.tills.norte.id)).toBe(0);
      expect(await expected(s.sur, s.tills.sur.id)).toBe(39000);
      const norteRows = await prisma.cashMovement.findMany({
        where: { tenantId: s.norte, sessionId: s.tills.norte.id },
        orderBy: [{ kind: 'asc' }, { deltaCents: 'asc' }],
      });
      const bPayments = await prisma.salePayment.findMany({
        where: { tenantId: s.norte, saleId: first.targetSaleId },
      });
      const bCard = bPayments.find((p) => p.method === 'CARD_DEBIT')!;
      const bCash = bPayments.find((p) => p.method === 'CASH')!;
      expect(
        norteRows.map((m) => [
          m.kind,
          m.method,
          m.deltaCents,
          m.sourceType,
          m.sourceId,
        ]),
      ).toEqual([
        ['SALE_MOVED_OUT', 'CARD_DEBIT', -50000, 'SALE_MOVE_OUT', bCard.id],
        ['SALE_MOVED_OUT', 'CASH', -39000, 'SALE_MOVE_OUT', bCash.id],
        ['SALE_MOVED_IN', 'CASH', 39000, 'SALE_MOVE_IN', bCash.id],
        ['SALE_MOVED_IN', 'CARD_DEBIT', 50000, 'SALE_MOVE_IN', bCard.id],
      ]);
      const surRows = await prisma.cashMovement.findMany({
        where: { tenantId: s.sur, sessionId: s.tills.sur.id },
        orderBy: { deltaCents: 'asc' },
      });
      expect(
        surRows.map((m) => [m.kind, m.method, m.deltaCents, m.channelLabel]),
      ).toEqual([
        ['SALE_MOVED_IN', 'CASH', 39000, 'Efectivo'],
        ['SALE_MOVED_IN', 'CARD_DEBIT', 50000, 'Clip Sur'],
      ]);
      expect(
        (
          await prisma.sale.findUniqueOrThrow({
            where: { id: first.targetSaleId },
          })
        ).status,
      ).toBe('MOVED');
      const record = await prisma.saleMove.findUniqueOrThrow({
        where: { originSaleId: first.targetSaleId },
      });
      expect(record).toMatchObject({
        originTenantId: s.norte,
        targetTenantId: s.sur,
        targetSaleId: second.targetSaleId,
        originCashSessionId: s.tills.norte.id,
      });

      // Kardex at Norte: each row names ITS move (not overwritten).
      const kardex = await request(server())
        .get('/inventory/movements')
        .query({ productId: s.croq.norte.id })
        .set(auth(s.tokens.norte));
      expect(kardex.status).toBe(200);
      const items = (
        kardex.body as {
          items: Array<{ type: string; move?: Record<string, unknown> }>;
        }
      ).items;
      expect(items.find((i) => i.type === 'SALE_MOVE_SALE')?.move).toEqual({
        originTenantId: s.centro,
        originBranchName: 'Centro',
        originFolio: 'A-202612-000010',
        targetTenantId: s.norte,
        targetBranchName: 'Norte',
        targetFolio: first.targetFolio,
      });
      expect(items.find((i) => i.type === 'SALE_MOVE_RETURN')?.move).toEqual({
        originTenantId: s.norte,
        originBranchName: 'Norte',
        originFolio: first.targetFolio,
        targetTenantId: s.sur,
        targetBranchName: 'Sur',
        targetFolio: second.targetFolio,
      });
    });
  },
);
