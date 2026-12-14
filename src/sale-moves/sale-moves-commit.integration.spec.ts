/**
 * move-sale / T2 (doc 79 §4-§6; S2-S6) — POST /sales/:id/move against REAL
 * PostgreSQL with the real JWT → tenant → CASL guard chain, the real stock
 * journal, cash ledger, product / customer copy and link stores:
 *
 *   Centro (origin): a fully paid sale — Croquetas ×2 (linked), Collar M ×1
 *     (linked variant), Shampoo ×1 (not linked; Norte has a SKU twin) — card
 *     50000 («Terminal EVO») + cash 40000 with 1000 change, charged in
 *     Centro's OPEN till; its SALE stock rows; customer Roberto linked to
 *     Norte's Roberto.
 *   Norte (target): the linked products (Croquetas: 1 in stock), an OPEN
 *     till of the person, the payment catalog (Clip, Terminal EVO), the
 *     folio counter at 44.
 *
 * Proves: the full move (stock both sides incl. negative target, kardex rows
 * with both folios, expected cash both sides, folio, origin MOVED and
 * read-only, target sale shape), COPY / LINK_EXISTING resolutions, CONFLICT
 * with the changed sections, the idempotent replay, the rollback of BOTH
 * sides when a late step fails, a concurrent double move, and the closing
 * receipt of a session holding a moved sale.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { renderToBuffer } from '@react-pdf/renderer';
import type { CashMovement } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { CashJson } from '../cash-register/cash-application.port';
import { expectedCashCents } from '../cash-register/domain';
import { createCashClosingSnapshot } from '../cash-register/domain/cash-snapshot';
import { buildClosingExtras } from '../cash-register/infrastructure/cash-adapter-closing-extras';
import { toDomainMovement } from '../cash-register/infrastructure/cash-adapter-mappers';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import { CashClosingA4Document } from '../pdf-generation/cash-closing/cash-closing-a4.document';
import { parseCashClosingReceipt } from '../pdf-generation/cash-closing/cash-closing-receipt.parser';
import type { MoveResult } from './application/sale-move-command.service';
import type { MovePreviewView } from './application/sale-move-preview.service';
import { salePeriod } from './domain/move-preview';
import { SaleMoveStore } from './infrastructure/sale-move.store';
import { SaleMovesModule } from './sale-moves.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const jwt = new JwtService({
  secret: TEST_JWT_SECRET,
  signOptions: { expiresIn: '1h' },
});

type Body = Record<string, unknown> & { code?: string };
const prev = (res: { body: unknown }) => res.body as MovePreviewView;
const moved = (res: { body: unknown }) => res.body as MoveResult;
const err = (res: { body: unknown }) => res.body as Body;

describeIfDb(
  'move sale — POST /sales/:id/move (PostgreSQL, move-sale T2)',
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
                JWT_REFRESH_SECRET: 'move-sale-refresh',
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
        ],
      });
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      if (tenants.length) {
        const where = {
          OR: [
            { sourceTenantId: { in: tenants } },
            { targetTenantId: { in: tenants } },
          ],
        };
        await prisma.productLinkEvent.deleteMany({ where });
        await prisma.customerLinkEvent.deleteMany({ where });
        const pm = await prisma.productLinkMember.findMany({
          where: { tenantId: { in: tenants } },
          select: { groupId: true },
        });
        const cm = await prisma.customerLinkMember.findMany({
          where: { tenantId: { in: tenants } },
          select: { groupId: true },
        });
        await prisma.productLinkGroup.deleteMany({
          where: { id: { in: pm.map((m) => m.groupId) } },
        });
        await prisma.customerLinkGroup.deleteMany({
          where: { id: { in: cm.map((m) => m.groupId) } },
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
        data: { tenantId, name: `move-sale-${randomUUID()}` },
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
      jwt.sign({
        sub: userId,
        email: `${userId}@dz.test`,
        tenantId,
        tenantSlug: `dz-${tenantId}`,
        isSuperAdmin: false,
      });

    async function link(
      kind: 'product' | 'customer',
      members: Array<{ tenantId: string; id: string }>,
    ) {
      if (kind === 'product') {
        const g = await prisma.productLinkGroup.create({ data: {} });
        for (const m of members)
          await prisma.productLinkMember.create({
            data: {
              groupId: g.id,
              tenantId: m.tenantId,
              productId: m.id,
              origin: 'COPY',
            },
          });
        return g.id;
      }
      const g = await prisma.customerLinkGroup.create({ data: {} });
      for (const m of members)
        await prisma.customerLinkMember.create({
          data: {
            groupId: g.id,
            tenantId: m.tenantId,
            customerId: m.id,
            origin: 'LINK',
          },
        });
      return g.id;
    }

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

    /** A SALE journal row the charge would have written (post-sale balance). */
    async function saleRow(
      tenantId: string,
      saleId: string,
      product: { id: string; name: string },
      quantity: number,
      balanceAfter: number,
      variant?: { id: string; name: string },
    ) {
      await prisma.stockMovement.create({
        data: {
          tenantId,
          productId: product.id,
          variantId: variant?.id ?? null,
          productName: product.name,
          variantLabel: variant?.name ?? null,
          bucketKind: variant ? 'VARIANT' : 'PRODUCT_UNTRACKED',
          type: 'SALE',
          delta: -quantity,
          balanceAfter,
          productBalanceAfter: balanceAfter,
          groupType: 'SALE',
          groupId: saleId,
          actorDisplayName: 'Ana Mover',
        },
      });
    }

    async function seed(
      opts: {
        customerLinked?: boolean;
        customerPhone?: boolean;
        /** verify COPY rules — the session-branch reads of the copies. */
        originReads?: boolean;
      } = {},
    ) {
      const centro = await world.tenant('Centro');
      const norte = await world.tenant('Norte');
      tenants.push(centro, norte);
      const person = await world.member(centro, 'Ana Mover', [
        'Sale:read',
        'Sale:move',
        'Product:update',
        'Customer:update',
        'InventoryJournal:read',
        // T3 — the person counts their own till (START_COUNT).
        'CashCount:create',
        'CashSession:read',
        ...(opts.originReads === false
          ? []
          : ['Product:read', 'Customer:read']),
      ]);
      await grant(person.userId, norte, [
        'Sale:move',
        'Sale:read',
        'Product:read',
        'Product:update',
        'Product:create',
        'Customer:read',
        'Customer:create',
        'InventoryJournal:read',
      ]);
      const norteToken = tokenFor(person.userId, norte);

      const croqC = await prisma.product.create({
        data: {
          tenantId: centro,
          name: 'Croquetas 2kg',
          sku: 'CRO-2',
          quantity: 10,
        },
      });
      const croqN = await prisma.product.create({
        data: {
          tenantId: norte,
          name: 'Croquetas 2kg',
          sku: 'CRO-2',
          quantity: 1,
        },
      });
      await link('product', [
        { tenantId: centro, id: croqC.id },
        { tenantId: norte, id: croqN.id },
      ]);
      const collarC = await prisma.product.create({
        data: { tenantId: centro, name: 'Collar', hasVariants: true },
      });
      const collarMC = await prisma.variant.create({
        data: {
          tenantId: centro,
          productId: collarC.id,
          name: 'M',
          sku: 'COL-M',
          quantity: 4,
        },
      });
      const collarN = await prisma.product.create({
        data: { tenantId: norte, name: 'Collar', hasVariants: true },
      });
      const collarMN = await prisma.variant.create({
        data: {
          tenantId: norte,
          productId: collarN.id,
          name: 'M',
          sku: 'COL-M',
          quantity: 5,
        },
      });
      const collarGroup = await link('product', [
        { tenantId: centro, id: collarC.id },
        { tenantId: norte, id: collarN.id },
      ]);
      const key = randomUUID();
      for (const v of [
        { tenantId: centro, variantId: collarMC.id },
        { tenantId: norte, variantId: collarMN.id },
      ])
        await prisma.productVariantLink.create({
          data: { groupId: collarGroup, variantLinkKey: key, ...v },
        });
      const shampooC = await prisma.product.create({
        data: { tenantId: centro, name: 'Shampoo', sku: 'SHA-1', quantity: 3 },
      });
      const shampooN = await prisma.product.create({
        data: {
          tenantId: norte,
          name: 'Shampoo perro',
          sku: 'sha-1',
          quantity: 2,
        },
      });

      const roberto = await prisma.customer.create({
        data: {
          tenantId: centro,
          firstName: 'Roberto',
          lastName: 'Pérez',
          ...(opts.customerPhone
            ? { phoneCountryCode: '52', phone: '5512345678' }
            : {}),
        },
      });
      const robertoN = await prisma.customer.create({
        data: {
          tenantId: norte,
          firstName: 'Roberto',
          lastName: 'Pérez',
          ...(opts.customerPhone
            ? { phoneCountryCode: '52', phone: '5512345678' }
            : {}),
        },
      });
      if (opts.customerLinked !== false)
        await link('customer', [
          { tenantId: centro, id: roberto.id },
          { tenantId: norte, id: robertoN.id },
        ]);

      const evo = await prisma.paymentMethod.create({
        data: { tenantId: norte, name: 'Terminal EVO', category: 'CARD_DEBIT' },
      });
      const clip = await prisma.paymentMethod.create({
        data: { tenantId: norte, name: 'Clip', category: 'CARD_DEBIT' },
      });
      await prisma.saleFolioCounter.create({
        data: {
          tenantId: norte,
          period: salePeriod(new Date()),
          lastNumber: 44,
        },
      });
      const centroTill = await openTill(centro, person.userId);
      const norteTill = await openTill(norte, person.userId);

      const confirmedAt = new Date('2026-12-10T17:00:00.000Z');
      const sale = await prisma.sale.create({
        data: {
          tenantId: centro,
          userId: person.userId,
          customerId: roberto.id,
          status: 'CONFIRMED',
          folio: 'A-202612-000010',
          subtotalCents: 89000,
          totalCents: 89000,
          paidCents: 90000,
          changeDueCents: 1000,
          debtCents: 0,
          paymentStatus: 'PAID',
          confirmedAt,
        },
      });
      const line = (data: Record<string, unknown>, ms: number) =>
        prisma.saleItem.create({
          data: {
            tenantId: centro,
            saleId: sale.id,
            createdAt: new Date(confirmedAt.getTime() + ms),
            ...data,
          } as never,
        });
      const croqLine = await line(
        {
          productId: croqC.id,
          productName: 'Croquetas 2kg',
          quantity: 2,
          unitPriceCents: 25000,
        },
        1,
      );
      const collarLine = await line(
        {
          productId: collarC.id,
          variantId: collarMC.id,
          productName: 'Collar',
          variantName: 'M',
          quantity: 1,
          unitPriceCents: 20000,
        },
        2,
      );
      const shampooLine = await line(
        {
          productId: shampooC.id,
          productName: 'Shampoo',
          quantity: 1,
          unitPriceCents: 19000,
          discountType: 'percentage',
          discountValue: 5,
          discountAmountCents: 1000,
          originalPriceCents: 20000,
        },
        3,
      );
      await saleRow(centro, sale.id, croqC, 2, 10);
      await saleRow(centro, sale.id, collarC, 1, 4, collarMC);
      await saleRow(centro, sale.id, shampooC, 1, 3);
      const card = await prisma.salePayment.create({
        data: {
          tenantId: centro,
          saleId: sale.id,
          method: 'CARD_DEBIT',
          amountCents: 50000,
          reference: 'AUTH-77',
          metadataJson: {
            catalog: { paymentMethodId: randomUUID(), name: 'Terminal EVO' },
            terminal: { lastFour: '4242' },
          },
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
            sessionId: centroTill.id,
            actorUserId: person.userId,
            occurredAt: confirmedAt,
            ...data,
          } as never,
        });
      await till({
        kind: 'SALE_PAYMENT',
        deltaCents: 50000,
        method: 'CARD_DEBIT',
        channelKey: 'PM:evo',
        channelLabel: 'Terminal EVO',
        sourceType: 'PAYMENT',
        sourceId: card.id,
      });
      await till({
        kind: 'SALE_PAYMENT',
        deltaCents: 40000,
        method: 'CASH',
        channelKey: 'CASH',
        channelLabel: 'Efectivo',
        sourceType: 'PAYMENT',
        sourceId: cash.id,
      });
      await till({
        kind: 'SALE_CHANGE',
        deltaCents: -1000,
        method: 'CASH',
        channelKey: 'CASH',
        channelLabel: 'Efectivo',
        sourceType: 'SALE',
        sourceId: sale.id,
      });

      return {
        centro,
        norte,
        person,
        norteToken,
        sale,
        croqC,
        croqN,
        collarC,
        collarMC,
        collarN,
        collarMN,
        shampooC,
        shampooN,
        roberto,
        robertoN,
        evo,
        clip,
        centroTill,
        norteTill,
        croqLine,
        collarLine,
        shampooLine,
        card,
        cash,
      };
    }
    type World = Awaited<ReturnType<typeof seed>>;

    const preview = async (s: World) => {
      const res = await request(server())
        .post(`/sales/${s.sale.id}/move/preview`)
        .set(auth(s.person.token))
        .send({ targetTenantId: s.norte });
      expect(res.status).toBe(200);
      return prev(res);
    };

    const body = (
      s: World,
      token: string,
      over: Record<string, unknown> = {},
    ) => ({
      targetTenantId: s.norte,
      targetCashSessionId: s.norteTill.id,
      reason: '  Se registró en Centro por error  ',
      token,
      productResolutions: [{ lineId: s.shampooLine.id, mode: 'COPY' }],
      customerResolution: { mode: 'LINKED' },
      paymentMethodResolutions: [
        { paymentId: s.card.id, targetPaymentMethodId: s.clip.id },
      ],
      ...over,
    });

    const move = (s: World, payload: unknown, key = randomUUID()) =>
      request(server())
        .post(`/sales/${s.sale.id}/move`)
        .set(auth(s.person.token))
        .set('Idempotency-Key', key)
        .send(payload as object);

    const qty = async (model: 'product' | 'variant', id: string) =>
      model === 'product'
        ? (await prisma.product.findUniqueOrThrow({ where: { id } })).quantity
        : (await prisma.variant.findUniqueOrThrow({ where: { id } })).quantity;

    const expected = async (tenantId: string, sessionId: string) =>
      expectedCashCents({
        openingCents: 0,
        movements: (
          await prisma.cashMovement.findMany({ where: { tenantId, sessionId } })
        ).map(toDomainMovement),
      });

    it('moves everything in one go: stock both sides (negative allowed), folio, money, MOVED origin and the new sale', async () => {
      const s = await seed();
      expect(await expected(s.centro, s.centroTill.id)).toBe(39000);
      const p = await preview(s);
      expect(p.warnings).toEqual(['NEGATIVE_STOCK']);

      const res = await move(s, body(s, p.token));
      expect(res.status).toBe(201);
      expect(res.headers['cache-control']).toBe('no-store');
      const out = moved(res);
      const period = salePeriod(new Date());
      expect(out).toEqual({
        originSaleId: s.sale.id,
        targetSaleId: expect.any(String) as unknown as string,
        targetFolio: `A-${period}-000045`,
        warnings: ['NEGATIVE_STOCK'],
      });

      // Origin: MOVED, stock back as SALE_MOVE_RETURN.
      const origin = await prisma.sale.findUniqueOrThrow({
        where: { id: s.sale.id },
      });
      expect(origin.status).toBe('MOVED');
      expect(origin.openDebtCents).toBe(0);
      expect(await qty('product', s.croqC.id)).toBe(12);
      expect(await qty('variant', s.collarMC.id)).toBe(5);
      expect(await qty('product', s.shampooC.id)).toBe(4);
      const back = await prisma.stockMovement.findMany({
        where: {
          tenantId: s.centro,
          groupId: s.sale.id,
          type: 'SALE_MOVE_RETURN',
        },
      });
      expect(back.map((m) => m.delta).sort()).toEqual([1, 1, 2]);

      // Target: the new sale, same amounts, new folio, original date.
      const target = await prisma.sale.findUniqueOrThrow({
        where: { id: out.targetSaleId },
        include: {
          items: { orderBy: { createdAt: 'asc' } },
          payments: { orderBy: { createdAt: 'asc' } },
        },
      });
      expect(target).toMatchObject({
        tenantId: s.norte,
        status: 'CONFIRMED',
        folio: `A-${period}-000045`,
        customerId: s.robertoN.id,
        userId: s.person.userId,
        subtotalCents: 89000,
        totalCents: 89000,
        paidCents: 90000,
        changeDueCents: 1000,
        debtCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date('2026-12-10T17:00:00.000Z'),
        channel: 'POS',
      });
      const copy = await prisma.productLinkMember.findFirstOrThrow({
        where: {
          tenantId: s.norte,
          group: { members: { some: { productId: s.shampooC.id } } },
        },
      });
      expect(
        target.items.map((i) => [
          i.productId,
          i.variantId,
          i.quantity,
          i.unitPriceCents,
        ]),
      ).toEqual([
        [s.croqN.id, null, 2, 25000],
        [s.collarN.id, s.collarMN.id, 1, 20000],
        [copy.productId, null, 1, 19000],
      ]);
      expect(target.items[2]).toMatchObject({
        discountType: 'percentage',
        discountValue: 5,
        discountAmountCents: 1000,
        originalPriceCents: 20000,
        promotionId: null,
        petId: null,
      });
      expect(
        target.payments.map((p) => [p.method, p.amountCents, p.metadataJson]),
      ).toEqual([
        [
          'CARD_DEBIT',
          50000,
          // verify L3 — the origin keys stay; the catalog is the target's.
          {
            catalog: { paymentMethodId: s.clip.id, name: 'Clip' },
            terminal: { lastFour: '4242' },
          },
        ],
        ['CASH', 40000, null],
      ]);
      expect(await qty('product', s.croqN.id)).toBe(-1);
      expect(await qty('variant', s.collarMN.id)).toBe(4);
      expect(await qty('product', copy.productId)).toBe(-1);
      const counter = await prisma.saleFolioCounter.findUniqueOrThrow({
        where: { tenantId_period: { tenantId: s.norte, period } },
      });
      expect(counter.lastNumber).toBe(45);

      // Money: out of Centro's open till, into Norte's (cash net of change).
      expect(await expected(s.centro, s.centroTill.id)).toBe(0);
      expect(await expected(s.norte, s.norteTill.id)).toBe(39000);
      const outRows = await prisma.cashMovement.findMany({
        where: { tenantId: s.centro, kind: 'SALE_MOVED_OUT' },
        orderBy: { deltaCents: 'asc' },
      });
      expect(
        outRows.map((m) => [
          m.method,
          m.deltaCents,
          m.sourceType,
          m.sourceId,
          m.reason,
          m.afterClose,
        ]),
      ).toEqual([
        [
          'CARD_DEBIT',
          -50000,
          'SALE_MOVE_OUT',
          s.card.id,
          'Se registró en Centro por error',
          false,
        ],
        [
          'CASH',
          -39000,
          'SALE_MOVE_OUT',
          s.cash.id,
          'Se registró en Centro por error',
          false,
        ],
      ]);
      const inRows = await prisma.cashMovement.findMany({
        where: { tenantId: s.norte, sessionId: s.norteTill.id },
        orderBy: { deltaCents: 'asc' },
      });
      expect(
        inRows.map((m) => [m.kind, m.method, m.deltaCents, m.channelLabel]),
      ).toEqual([
        ['SALE_MOVED_IN', 'CASH', 39000, 'Efectivo'],
        ['SALE_MOVED_IN', 'CARD_DEBIT', 50000, 'Clip'],
      ]);

      // The record.
      const record = await prisma.saleMove.findUniqueOrThrow({
        where: { originSaleId: s.sale.id },
      });
      expect(record).toMatchObject({
        originTenantId: s.centro,
        targetTenantId: s.norte,
        targetSaleId: out.targetSaleId,
        reason: 'Se registró en Centro por error',
        movedById: s.person.userId,
        originCashSessionId: s.centroTill.id,
        originSessionClosed: false,
        targetCashSessionId: s.norteTill.id,
      });

      // `sale.moved` in both outboxes (phase 4 turns it into the notice).
      const events = await prisma.outboxEvent.findMany({
        where: {
          tenantId: { in: [s.centro, s.norte] },
          eventType: 'sale.moved',
        },
        orderBy: { tenantId: 'asc' },
      });
      expect(
        events.map((e) => [e.tenantId, e.aggregateId, e.status]).sort(),
      ).toEqual(
        [
          [s.centro, s.sale.id, 'PENDING'],
          [s.norte, out.targetSaleId, 'PENDING'],
        ].sort(),
      );
      expect(events[0].payload).toMatchObject({
        originFolio: 'A-202612-000010',
        targetFolio: `A-${period}-000045`,
        reason: 'Se registró en Centro por error',
      });

      // Kardex: both folios on the moved rows, both sides.
      const kardex = async (token: string, productId: string) =>
        (
          await request(server())
            .get('/inventory/movements')
            .query({ productId })
            .set(auth(token))
        ).body as {
          items: Array<{
            type: string;
            saleFolio: string | null;
            move?: unknown;
          }>;
        };
      const refs = {
        originTenantId: s.centro,
        originBranchName: 'Centro',
        originFolio: 'A-202612-000010',
        targetTenantId: s.norte,
        targetBranchName: 'Norte',
        targetFolio: `A-${period}-000045`,
      };
      const originRows = (await kardex(s.person.token, s.croqC.id)).items;
      expect(originRows[0]).toMatchObject({
        type: 'SALE_MOVE_RETURN',
        saleFolio: 'A-202612-000010',
        move: refs,
      });
      expect(originRows[1]).not.toHaveProperty('move');
      const targetRows = (await kardex(s.norteToken, s.croqN.id)).items;
      expect(targetRows[0]).toMatchObject({
        type: 'SALE_MOVE_SALE',
        saleFolio: `A-${period}-000045`,
        move: refs,
      });

      // Negative stock reads without errors: the signed values, «-1» (the
      // inventory snapshot reports `sellable` signed too; the POS charge still
      // refuses to sell from it).
      const stock = await request(server())
        .get(`/inventory/products/${s.croqN.id}/stock`)
        .set(auth(s.norteToken));
      expect(stock.status).toBe(200);
      expect(
        (stock.body as { product: Record<string, unknown> }).product,
      ).toMatchObject({
        quantity: -1,
        untracked: { quantity: -1, quantityDisplay: '-1' },
        quantityDisplay: '-1',
        sellable: -1,
        sellableDisplay: '-1',
        stockOnHand: -1,
        stockOnHandDisplay: '-1',
      });
      const variantStock = await request(server())
        .get(`/inventory/products/${s.collarN.id}/stock`)
        .set(auth(s.norteToken));
      expect(variantStock.status).toBe(200);

      // Read-only afterwards: a second move is refused.
      const again = await move(s, body(s, p.token));
      expect([again.status, err(again).code]).toEqual([409, 'ALREADY_MOVED']);
    });

    it('the same Idempotency-Key after a success returns the same 201; another body with it is 409', async () => {
      const s = await seed();
      const p = await preview(s);
      const key = randomUUID();
      const first = await move(s, body(s, p.token), key);
      expect(first.status).toBe(201);
      const replay = await move(s, body(s, p.token), key);
      expect(replay.status).toBe(201);
      expect(replay.body).toEqual(first.body);
      expect(
        await prisma.saleMove.count({ where: { originTenantId: s.centro } }),
      ).toBe(1);
      const other = await move(
        s,
        body(s, p.token, { reason: 'Otro motivo' }),
        key,
      );
      expect([other.status, err(other).code]).toEqual([
        409,
        'IDEMPOTENCY_KEY_REUSED',
      ]);
      const missing = await request(server())
        .post(`/sales/${s.sale.id}/move`)
        .set(auth(s.person.token))
        .send(body(s, p.token));
      expect([missing.status, err(missing).code]).toEqual([
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      ]);
    });

    it('LINK_EXISTING for the product (any readable product there) and the customer (match token)', async () => {
      const s = await seed({ customerLinked: false, customerPhone: true });
      const p = await preview(s);
      expect(p.customer.status).toBe('NOT_LINKED');
      const candidate = p.customer.candidates.find(
        (c) => c.customerId === s.robertoN.id,
      );
      expect(candidate?.linkable).toBe(true);
      const res = await move(
        s,
        body(s, p.token, {
          productResolutions: [
            {
              lineId: s.shampooLine.id,
              mode: 'LINK_EXISTING',
              targetProductId: s.shampooN.id,
            },
          ],
          customerResolution: {
            mode: 'LINK_EXISTING',
            matchToken: candidate!.matchToken,
          },
        }),
      );
      expect(res.status).toBe(201);
      const target = await prisma.sale.findUniqueOrThrow({
        where: { id: moved(res).targetSaleId },
        include: { items: true },
      });
      expect(target.customerId).toBe(s.robertoN.id);
      expect(target.items.map((i) => i.productId)).toContain(s.shampooN.id);
      expect(await qty('product', s.shampooN.id)).toBe(1);
      // Both are linked now (doc 75 / 76 link rows).
      const pm = await prisma.productLinkMember.findFirstOrThrow({
        where: { tenantId: s.centro, productId: s.shampooC.id },
      });
      expect(
        await prisma.productLinkMember.count({
          where: {
            groupId: pm.groupId,
            tenantId: s.norte,
            productId: s.shampooN.id,
          },
        }),
      ).toBe(1);
      const cm = await prisma.customerLinkMember.findFirstOrThrow({
        where: { tenantId: s.centro, customerId: s.roberto.id },
      });
      expect(
        await prisma.customerLinkMember.count({
          where: {
            groupId: cm.groupId,
            tenantId: s.norte,
            customerId: s.robertoN.id,
          },
        }),
      ).toBe(1);
    });

    it('customer COPY: a linked copy in the target', async () => {
      const s = await seed({ customerLinked: false });
      const p = await preview(s);
      const res = await move(
        s,
        body(s, p.token, { customerResolution: { mode: 'COPY' } }),
      );
      expect(res.status).toBe(201);
      const target = await prisma.sale.findUniqueOrThrow({
        where: { id: moved(res).targetSaleId },
      });
      expect(target.customerId).not.toBeNull();
      expect(target.customerId).not.toBe(s.robertoN.id);
      const copy = await prisma.customer.findUniqueOrThrow({
        where: { id: target.customerId! },
      });
      expect([copy.tenantId, copy.firstName, copy.lastName]).toEqual([
        s.norte,
        'Roberto',
        'Pérez',
      ]);
      const member = await prisma.customerLinkMember.findFirstOrThrow({
        where: { tenantId: s.norte, customerId: copy.id },
      });
      expect(member.origin).toBe('COPY');
    });

    it('400 RESOLUTION_REQUIRED / RESOLUTION_INVALID, 409 CONFLICT with the changed sections, 409 TARGET_TILL_CLOSED — nothing written', async () => {
      const s = await seed();
      const p = await preview(s);
      const required = await move(
        s,
        body(s, p.token, {
          productResolutions: [],
          paymentMethodResolutions: [],
        }),
      );
      expect([required.status, err(required).code]).toEqual([
        400,
        'RESOLUTION_REQUIRED',
      ]);
      expect(err(required).missing).toEqual({
        lines: [s.shampooLine.id],
        customer: false,
        payments: [s.card.id],
      });
      const invalid = await move(
        s,
        body(s, p.token, {
          paymentMethodResolutions: [
            { paymentId: s.card.id, targetPaymentMethodId: randomUUID() },
          ],
        }),
      );
      expect([invalid.status, err(invalid).code]).toEqual([
        400,
        'RESOLUTION_INVALID',
      ]);
      const short = await move(s, body(s, p.token, { reason: ' ab ' }));
      expect([short.status, err(short).code]).toEqual([
        400,
        'INVALID_ARGUMENT',
      ]);

      // Stock and a payment method changed since the preview.
      await prisma.product.update({
        where: { id: s.croqN.id },
        data: { quantity: 7 },
      });
      await prisma.paymentMethod.create({
        data: { tenantId: s.norte, name: 'Banorte', category: 'CARD_DEBIT' },
      });
      const conflict = await move(s, body(s, p.token));
      expect([conflict.status, err(conflict).code]).toEqual([409, 'CONFLICT']);
      expect(err(conflict).changed).toEqual(['STOCK', 'METHODS']);

      const fresh = await preview(s);
      await prisma.cashSession.update({
        where: { id: s.norteTill.id },
        data: { status: 'COUNTING', frozenAt: new Date() },
      });
      const closed = await move(s, body(s, fresh.token));
      expect([closed.status, err(closed).code]).toEqual([
        409,
        'TARGET_TILL_CLOSED',
      ]);

      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: s.sale.id } }))
          .status,
      ).toBe('CONFIRMED');
      expect(await prisma.sale.count({ where: { tenantId: s.norte } })).toBe(0);
      expect(
        await prisma.cashMovement.count({
          where: {
            kind: { in: ['SALE_MOVED_OUT', 'SALE_MOVED_IN'] },
            tenantId: { in: [s.centro, s.norte] },
          },
        }),
      ).toBe(0);
    });

    // ── T3 (phase 3): the origin till already counted / closed ───────────────

    /** A supervisor of Centro who verifies and closes (independent closer). */
    const closerOf = (s: World) =>
      world.member(s.centro, 'Luis Supervisor', [
        'CashClosing:create',
        'CashClosing:read',
        'CashSession:read',
        'CashSessionAudit:read',
      ]);

    /** START_COUNT through the real route (owner = the person). */
    const startCount = (s: World, sessionId = s.centroTill.id) =>
      request(server())
        .post(`/cash-sessions/${sessionId}/start-count`)
        .set(auth(s.person.token))
        .set('Idempotency-Key', randomUUID())
        .send({});

    /**
     * After a real START_COUNT: the blind declaration (cash 0: the money was
     * in Norte's drawer; every other channel as expected), an independent
     * verification, SUBMITTED and the drawer released — ready to CLOSE.
     */
    async function submit(s: World, closerId: string) {
      const session = await prisma.cashSession.findUniqueOrThrow({
        where: { id: s.centroTill.id },
      });
      const expectedJson = session.expectedJson as {
        channels: Array<{ channelKey: string; expectedCents: number }>;
      };
      const lines = expectedJson.channels.map((c) => ({
        channelKey: c.channelKey,
        amountCents: c.channelKey === 'CASH' ? 0 : c.expectedCents,
      }));
      for (const [kind, actorUserId] of [
        ['DECLARATION', s.person.userId],
        ['VERIFICATION', closerId],
      ] as const)
        await prisma.cashCount.create({
          data: {
            tenantId: s.centro,
            sessionId: session.id,
            kind,
            revision: 1,
            actorUserId,
            linesJson: lines,
            notes: 'Faltó el efectivo de A-202612-000010',
          },
        });
      await prisma.cashSession.update({
        where: { id: session.id },
        data: {
          status: 'SUBMITTED',
          submittedAt: new Date(),
          drawerReleasedAt: new Date(),
        },
      });
    }

    const closeTill = (s: World, closerToken: string) =>
      request(server())
        .post(`/cash-sessions/${s.centroTill.id}/close`)
        .set(auth(closerToken))
        .set('Idempotency-Key', randomUUID())
        .send({});

    /** The stored closing row and session row, as stored (byte for byte). */
    const storedCut = async (s: World) => {
      const closing = await prisma.cashClosing.findFirstOrThrow({
        where: { tenantId: s.centro, sessionId: s.centroTill.id },
      });
      const session = await prisma.cashSession.findUniqueOrThrow({
        where: { id: s.centroTill.id },
      });
      return {
        closingId: closing.id,
        bytes: JSON.stringify({
          folio: closing.folio,
          closedByUserId: closing.closedByUserId,
          createdAt: closing.createdAt,
          snapshotJson: closing.snapshotJson,
          status: session.status,
          frozenAt: session.frozenAt,
          submittedAt: session.submittedAt,
          closedAt: session.closedAt,
          expectedJson: session.expectedJson,
        }),
      };
    };

    const centroMoveRows = (s: World, sessionId = s.centroTill.id) =>
      prisma.cashMovement.findMany({
        where: { tenantId: s.centro, sessionId, kind: 'SALE_MOVED_OUT' },
        orderBy: { deltaCents: 'asc' },
      });

    it('T3 — origin till already CLOSED: the move books a post-close correction; the stored cut never changes; the closing read and its PDF show the corrections and the informative difference', async () => {
      const s = await seed();
      const closer = await closerOf(s);
      expect((await startCount(s)).status).toBe(200);
      await submit(s, closer.userId);
      const closed = await closeTill(s, closer.token);
      expect(closed.status).toBe(201);
      const before = await storedCut(s);
      const stored = JSON.parse(before.bytes) as {
        snapshotJson: { expectedCents: number; declaredCents: number };
      };
      expect(stored.snapshotJson).toMatchObject({
        expectedCents: 39000,
        declaredCents: 0,
      });
      expect(await expected(s.centro, s.centroTill.id)).toBe(39000);

      // Eligibility and preview: a warning in words, never a blocker.
      const elig = await request(server())
        .get(`/sales/${s.sale.id}/move/eligibility`)
        .set(auth(s.person.token));
      expect(elig.status).toBe(200);
      expect(elig.body).toMatchObject({
        canMove: true,
        blockers: [],
        warnings: [{ code: 'POST_CLOSE_CORRECTION' }],
      });
      const p = await preview(s);
      expect(p.originTill).toMatchObject({
        cashSessionId: s.centroTill.id,
        status: 'CLOSED',
      });
      expect(p.warnings).toEqual(['NEGATIVE_STOCK', 'POST_CLOSE_CORRECTION']);

      const res = await move(s, body(s, p.token));
      expect(res.status).toBe(201);
      const out = moved(res);

      // Origin: one correction per payment, flagged, in the CLOSED session.
      expect(
        (await centroMoveRows(s)).map((m) => [
          m.method,
          m.deltaCents,
          m.afterClose,
          m.reason,
          m.actorUserId,
        ]),
      ).toEqual([
        [
          'CARD_DEBIT',
          -50000,
          true,
          'Se registró en Centro por error',
          s.person.userId,
        ],
        [
          'CASH',
          -39000,
          true,
          'Se registró en Centro por error',
          s.person.userId,
        ],
      ]);
      // Target unchanged: IN into the OPEN till of the person (not flagged).
      const ins = await prisma.cashMovement.findMany({
        where: { tenantId: s.norte, sessionId: s.norteTill.id },
      });
      expect(ins.map((m) => [m.kind, m.afterClose]).sort()).toEqual([
        ['SALE_MOVED_IN', false],
        ['SALE_MOVED_IN', false],
      ]);
      expect(await expected(s.norte, s.norteTill.id)).toBe(39000);

      // The cut as stored: byte for byte; expected cash stays as closed.
      expect((await storedCut(s)).bytes).toBe(before.bytes);
      expect(await expected(s.centro, s.centroTill.id)).toBe(39000);
      expect(
        await prisma.saleMove.findUniqueOrThrow({
          where: { originSaleId: s.sale.id },
        }),
      ).toMatchObject({
        originCashSessionId: s.centroTill.id,
        originSessionClosed: true,
      });

      // The closing read: the stored snapshot + the corrections.
      const read = await request(server())
        .get(`/cash-closings/${before.closingId}`)
        .set(auth(closer.token));
      expect(read.status).toBe(200);
      const doc = read.body as Record<string, unknown> & {
        snapshot: Record<string, unknown>;
      };
      expect(doc.snapshot).toMatchObject(
        stored.snapshotJson as Record<string, unknown>,
      );
      const correction = {
        kind: 'SALE_MOVED_OUT',
        saleId: s.sale.id,
        saleFolio: 'A-202612-000010',
        target: {
          tenantId: s.norte,
          branchName: 'Norte',
          saleFolio: out.targetFolio,
        },
        by: { userId: s.person.userId, name: 'Ana Mover' },
        reason: 'Se registró en Centro por error',
      };
      // Same instant for both rows: order by method for the assertion.
      const rows = [
        ...(doc.postCloseCorrections as Array<{ method: string }>),
      ].sort((a, b) => a.method.localeCompare(b.method));
      expect(rows).toEqual([
        expect.objectContaining({
          ...correction,
          method: 'CARD_DEBIT',
          channelLabel: 'Terminal EVO',
          amountCents: 50000,
          deltaCents: -50000,
        }),
        expect.objectContaining({
          ...correction,
          method: 'CASH',
          channelKey: 'CASH',
          amountCents: 39000,
          deltaCents: -39000,
        }),
      ]);
      // «Diferencia con correcciones»: the −39000 shortage is explained.
      expect(doc.differenceWithCorrections).toMatchObject({
        informative: true,
        expectedCashCents: 39000,
        correctionsCashCents: -39000,
        expectedCashWithCorrectionsCents: 0,
        differenceCents: -39000,
        differenceWithCorrectionsCents: 0,
      });

      // The session detail shows them too (its expected stays frozen).
      const sessionRead = await request(server())
        .get(`/cash-sessions/${s.centroTill.id}`)
        .set(auth(closer.token));
      expect(sessionRead.status).toBe(200);
      const sessionDoc = sessionRead.body as {
        session: { expectedCashCents: number };
        postCloseCorrections: unknown[];
        movements: Array<{ kind: string; afterClose?: boolean }>;
      };
      expect(sessionDoc.session.expectedCashCents).toBe(39000);
      expect(sessionDoc.postCloseCorrections).toHaveLength(2);
      expect(
        sessionDoc.movements
          .filter((m) => m.kind === 'SALE_MOVED_OUT')
          .map((m) => m.afterClose),
      ).toEqual([true, true]);

      // The PDF data parses and renders.
      const receipt = parseCashClosingReceipt(read.body);
      expect(receipt.postCloseCorrections).toHaveLength(2);
      expect(
        receipt.differenceWithCorrections?.differenceWithCorrectionsCents,
      ).toBe(0);
      const pdf = await renderToBuffer(
        createElement(CashClosingA4Document, { receipt }) as never,
      );
      expect(pdf.length).toBeGreaterThan(1000);
    });

    it('T3 — mixed: payments over an OPEN and a CLOSED till → each OUT row goes where its money is', async () => {
      const s = await seed();
      const register = await prisma.cashRegister.create({
        data: { tenantId: s.centro, name: 'Caja vieja' },
      });
      const old = await prisma.cashSession.create({
        data: {
          tenantId: s.centro,
          registerId: register.id,
          cashierUserId: s.person.userId,
          openingCents: 0,
          status: 'CLOSED',
          frozenAt: new Date(),
          submittedAt: new Date(),
          closedAt: new Date(),
          drawerReleasedAt: new Date(),
        },
      });
      // The cash (and its change) was registered in the old, closed till.
      await prisma.cashMovement.updateMany({
        where: {
          tenantId: s.centro,
          OR: [{ sourceId: s.cash.id }, { sourceId: s.sale.id }],
        },
        data: { sessionId: old.id },
      });
      const p = await preview(s);
      expect(p.warnings).toContain('POST_CLOSE_CORRECTION');
      const res = await move(s, body(s, p.token));
      expect(res.status).toBe(201);
      expect(
        (await centroMoveRows(s)).map((m) => [
          m.method,
          m.deltaCents,
          m.afterClose,
        ]),
      ).toEqual([['CARD_DEBIT', -50000, false]]);
      expect(
        (await centroMoveRows(s, old.id)).map((m) => [
          m.method,
          m.deltaCents,
          m.afterClose,
        ]),
      ).toEqual([['CASH', -39000, true]]);
      // The open till: the card left it; the closed one keeps its expected.
      expect(await expected(s.centro, s.centroTill.id)).toBe(0);
      expect(await expected(s.centro, old.id)).toBe(39000);
      expect(await expected(s.norte, s.norteTill.id)).toBe(39000);
      expect(
        (
          await prisma.saleMove.findUniqueOrThrow({
            where: { originSaleId: s.sale.id },
          })
        ).originSessionClosed,
      ).toBe(true);
    });

    it('T3 — START_COUNT vs move, both orders: the move first → a normal row the frozen expected includes; the count first → the stale preview is a CONFLICT (TILLS) and the next move a correction', async () => {
      // a) The move first.
      const a = await seed();
      const pa = await preview(a);
      expect((await move(a, body(a, pa.token))).status).toBe(201);
      expect((await startCount(a)).status).toBe(200);
      const frozenA = await prisma.cashSession.findUniqueOrThrow({
        where: { id: a.centroTill.id },
      });
      expect(
        (frozenA.expectedJson as { cashExpectedCents: number })
          .cashExpectedCents,
      ).toBe(0);
      expect((await centroMoveRows(a)).map((m) => m.afterClose)).toEqual([
        false,
        false,
      ]);

      // b) The count first.
      const b = await seed();
      const stale = await preview(b);
      expect((await startCount(b)).status).toBe(200);
      const conflict = await move(b, body(b, stale.token));
      expect([conflict.status, err(conflict).code]).toEqual([409, 'CONFLICT']);
      expect(err(conflict).changed).toEqual(['TILLS']);
      const fresh = await preview(b);
      expect(fresh.warnings).toContain('POST_CLOSE_CORRECTION');
      expect((await move(b, body(b, fresh.token))).status).toBe(201);
      expect((await centroMoveRows(b)).map((m) => m.afterClose)).toEqual([
        true,
        true,
      ]);
      const frozenB = await prisma.cashSession.findUniqueOrThrow({
        where: { id: b.centroTill.id },
      });
      expect(
        (frozenB.expectedJson as { cashExpectedCents: number })
          .cashExpectedCents,
      ).toBe(39000);
    });

    it('T3 — START_COUNT and a move at the same time serialize on the session row: the outcome is one of the two orders, never a mix', async () => {
      const s = await seed();
      const p = await preview(s);
      const [count, res] = await Promise.all([
        startCount(s),
        move(s, body(s, p.token)),
      ]);
      expect(count.status).toBe(200);
      const frozen = (
        await prisma.cashSession.findUniqueOrThrow({
          where: { id: s.centroTill.id },
        })
      ).expectedJson as { cashExpectedCents: number };
      const rows = await centroMoveRows(s);
      if (res.status === 201) {
        // The move went first: normal rows, counted in the frozen expected.
        expect(rows.map((m) => m.afterClose)).toEqual([false, false]);
        expect(frozen.cashExpectedCents).toBe(0);
      } else {
        // The count went first: the preview is stale, nothing moved.
        expect([res.status, err(res).code]).toEqual([409, 'CONFLICT']);
        expect(rows).toEqual([]);
        expect(frozen.cashExpectedCents).toBe(39000);
      }
    });

    it('T3 — CLOSE vs move on a SUBMITTED till, the move first and both at once: the cut never takes the correction (expected, sales lines) and its read lists it', async () => {
      for (const concurrent of [false, true]) {
        const s = await seed();
        const closer = await closerOf(s);
        expect((await startCount(s)).status).toBe(200);
        await submit(s, closer.userId);
        const p = await preview(s);
        expect(p.originTill?.status).toBe('CLOSED');
        let closed: Awaited<ReturnType<typeof move>>;
        let res: Awaited<ReturnType<typeof move>>;
        if (concurrent) {
          [closed, res] = await Promise.all([
            closeTill(s, closer.token),
            move(s, body(s, p.token)),
          ]);
        } else {
          res = await move(s, body(s, p.token));
          closed = await closeTill(s, closer.token);
        }
        expect([res.status, closed.status]).toEqual([201, 201]);
        expect((await centroMoveRows(s)).map((m) => m.afterClose)).toEqual([
          true,
          true,
        ]);
        const closing = await prisma.cashClosing.findFirstOrThrow({
          where: { tenantId: s.centro, sessionId: s.centroTill.id },
        });
        const snapshot = closing.snapshotJson as {
          expectedCents: number;
          sales: Array<{ saleId: string; movedOutCents?: number }>;
        };
        expect(snapshot.expectedCents).toBe(39000);
        expect(snapshot.sales).toEqual([
          expect.objectContaining({ saleId: s.sale.id, cashNetCents: 39000 }),
        ]);
        expect(snapshot.sales[0]).not.toHaveProperty('movedOutCents');
        const read = await request(server())
          .get(`/cash-closings/${closing.id}`)
          .set(auth(closer.token));
        expect(
          (read.body as { postCloseCorrections: unknown[] })
            .postCloseCorrections,
        ).toHaveLength(2);
      }
    });

    it('a failure in the LAST step rolls back BOTH sides: stock, copies, folio, money, status — nothing left behind', async () => {
      const s = await seed({ customerLinked: false });
      const p = await preview(s);
      const store = app.get(SaleMoveStore);
      jest
        .spyOn(store, 'recordMove')
        .mockRejectedValueOnce(new Error('late failure after every write'));
      const before = {
        products: await prisma.product.count({ where: { tenantId: s.norte } }),
        customers: await prisma.customer.count({
          where: { tenantId: s.norte },
        }),
        stock: await prisma.stockMovement.count({
          where: { tenantId: { in: [s.centro, s.norte] } },
        }),
      };
      const res = await move(
        s,
        body(s, p.token, { customerResolution: { mode: 'COPY' } }),
      );
      expect(res.status).toBe(500);

      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: s.sale.id } }))
          .status,
      ).toBe('CONFIRMED');
      expect(await prisma.sale.count({ where: { tenantId: s.norte } })).toBe(0);
      expect(
        await prisma.saleMove.count({ where: { originTenantId: s.centro } }),
      ).toBe(0);
      expect(await prisma.product.count({ where: { tenantId: s.norte } })).toBe(
        before.products,
      );
      expect(
        await prisma.customer.count({ where: { tenantId: s.norte } }),
      ).toBe(before.customers);
      expect(
        await prisma.stockMovement.count({
          where: { tenantId: { in: [s.centro, s.norte] } },
        }),
      ).toBe(before.stock);
      expect(await qty('product', s.croqC.id)).toBe(10);
      expect(await qty('product', s.croqN.id)).toBe(1);
      expect(
        (
          await prisma.saleFolioCounter.findUniqueOrThrow({
            where: {
              tenantId_period: {
                tenantId: s.norte,
                period: salePeriod(new Date()),
              },
            },
          })
        ).lastNumber,
      ).toBe(44);
      expect(
        await prisma.cashMovement.count({
          where: {
            tenantId: { in: [s.centro, s.norte] },
            kind: { in: ['SALE_MOVED_OUT', 'SALE_MOVED_IN'] },
          },
        }),
      ).toBe(0);
      expect(
        await prisma.productLinkMember.count({
          where: { productId: s.shampooC.id },
        }),
      ).toBe(0);
      expect(
        await prisma.customerLinkMember.count({
          where: { customerId: s.roberto.id },
        }),
      ).toBe(0);
      expect(
        await prisma.productLinkEvent.count({
          where: { sourceTenantId: s.centro },
        }),
      ).toBe(0);
      expect(
        await prisma.outboxEvent.count({
          where: {
            tenantId: { in: [s.centro, s.norte] },
            eventType: 'sale.moved',
          },
        }),
      ).toBe(0);

      // The same request then succeeds.
      const ok = await move(
        s,
        body(s, p.token, { customerResolution: { mode: 'COPY' } }),
      );
      expect(ok.status).toBe(201);
    });

    it('two concurrent moves of the same sale: exactly one succeeds', async () => {
      const s = await seed();
      const p = await preview(s);
      const results = await Promise.all([
        move(s, body(s, p.token)),
        move(s, body(s, p.token)),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409]);
      const loser = results.find((r) => r.status === 409)!;
      expect(['ALREADY_MOVED', 'CONCURRENT_UPDATE_CONFLICT']).toContain(
        err(loser).code,
      );
      expect(await prisma.sale.count({ where: { tenantId: s.norte } })).toBe(1);
      expect(
        await prisma.cashMovement.count({
          where: { tenantId: s.centro, kind: 'SALE_MOVED_OUT' },
        }),
      ).toBe(2);
      expect(await qty('product', s.croqC.id)).toBe(12);
    });

    it('two concurrent sends with the SAME Idempotency-Key: one moves, both answer the same 201', async () => {
      const s = await seed();
      const p = await preview(s);
      const key = randomUUID();
      const [a, b] = await Promise.all([
        move(s, body(s, p.token), key),
        move(s, body(s, p.token), key),
      ]);
      expect([a.status, b.status]).toEqual([201, 201]);
      expect(a.body).toEqual(b.body);
      expect(await prisma.sale.count({ where: { tenantId: s.norte } })).toBe(1);
    });

    it('verify M2 — the low-stock edge runs on both sides: the origin re-arms, the target flags', async () => {
      const s = await seed();
      // Centro: alerted at 10 (min 11); back to 12 re-arms. Norte: 3 (min
      // 2); the move takes 2 → 1 flags.
      await prisma.product.update({
        where: { id: s.croqC.id },
        data: { minQuantity: 11 },
      });
      await prisma.stockAlertState.create({
        data: {
          tenantId: s.centro,
          productId: s.croqC.id,
          variantKey: '__PRODUCT__',
          alerted: true,
          alertEpoch: 1,
          alertedAt: new Date(),
        },
      });
      await prisma.product.update({
        where: { id: s.croqN.id },
        data: { quantity: 3, minQuantity: 2 },
      });
      const p = await preview(s);
      expect((await move(s, body(s, p.token))).status).toBe(201);
      const state = (tenantId: string, productId: string) =>
        prisma.stockAlertState.findFirst({ where: { tenantId, productId } });
      expect((await state(s.centro, s.croqC.id))?.alerted).toBe(false);
      expect((await state(s.norte, s.croqN.id))?.alerted).toBe(true);
      const events = await prisma.outboxEvent.findMany({
        where: { tenantId: s.norte, eventType: 'stock.low.detected' },
      });
      expect(events.map((e) => e.aggregateId)).toEqual([
        `${s.croqN.id}:__PRODUCT__`,
      ]);
      expect(events[0].payload).toMatchObject({
        newQuantity: 1,
        minQuantity: 2,
      });
    });

    it('verify L3 — the target sale keeps the origin channel (ONLINE stays ONLINE)', async () => {
      const s = await seed();
      await prisma.sale.update({
        where: { id: s.sale.id },
        data: { channel: 'ONLINE' },
      });
      const p = await preview(s);
      const res = await move(s, body(s, p.token));
      expect(res.status).toBe(201);
      const target = await prisma.sale.findUniqueOrThrow({
        where: { id: moved(res).targetSaleId },
      });
      expect(target.channel).toBe('ONLINE');
    });

    it('verify COPY rules — a COPY needs read:Product / read:Customer in the session branch (like the copy endpoints); nothing written', async () => {
      const s = await seed({ originReads: false, customerLinked: false });
      const p = await preview(s);
      const product = await move(
        s,
        body(s, p.token, { customerResolution: { mode: 'NO_CUSTOMER' } }),
      );
      expect([product.status, err(product).code, err(product).field]).toEqual([
        400,
        'RESOLUTION_INVALID',
        'productResolutions',
      ]);
      expect(err(product).reason).toBe('NO_PERMISSION');
      const customer = await move(
        s,
        body(s, p.token, {
          productResolutions: [
            {
              lineId: s.shampooLine.id,
              mode: 'LINK_EXISTING',
              targetProductId: s.shampooN.id,
            },
          ],
          customerResolution: { mode: 'COPY' },
        }),
      );
      expect([
        customer.status,
        err(customer).code,
        err(customer).field,
        err(customer).reason,
      ]).toEqual([
        400,
        'RESOLUTION_INVALID',
        'customerResolution',
        'NO_PERMISSION',
      ]);
      expect(await prisma.sale.count({ where: { tenantId: s.norte } })).toBe(0);
      expect(
        await prisma.productLinkMember.count({
          where: { productId: s.shampooC.id },
        }),
      ).toBe(0);
      expect(
        await prisma.customer.count({ where: { tenantId: s.norte } }),
      ).toBe(1);
    });

    it('verify L2 — the same Idempotency-Key sent at once for two different sales: one moves, the other 409 IDEMPOTENCY_KEY_REUSED', async () => {
      const s = await seed();
      // A second fully paid cash sale of Centro (one Arena, linked in Norte:
      // no product shared with the first sale) in its till.
      const arenaC = await prisma.product.create({
        data: { tenantId: s.centro, name: 'Arena', quantity: 5 },
      });
      const arenaN = await prisma.product.create({
        data: { tenantId: s.norte, name: 'Arena', quantity: 5 },
      });
      await link('product', [
        { tenantId: s.centro, id: arenaC.id },
        { tenantId: s.norte, id: arenaN.id },
      ]);
      const other = await prisma.sale.create({
        data: {
          tenantId: s.centro,
          userId: s.person.userId,
          status: 'CONFIRMED',
          folio: 'A-202612-000011',
          subtotalCents: 25000,
          totalCents: 25000,
          paidCents: 25000,
          debtCents: 0,
          paymentStatus: 'PAID',
          confirmedAt: new Date('2026-12-10T18:00:00.000Z'),
        },
      });
      await prisma.saleItem.create({
        data: {
          tenantId: s.centro,
          saleId: other.id,
          productId: arenaC.id,
          productName: 'Arena',
          quantity: 1,
          unitPriceCents: 25000,
        },
      });
      const otherCash = await prisma.salePayment.create({
        data: {
          tenantId: s.centro,
          saleId: other.id,
          method: 'CASH',
          amountCents: 25000,
        },
      });
      await prisma.cashMovement.create({
        data: {
          tenantId: s.centro,
          sessionId: s.centroTill.id,
          actorUserId: s.person.userId,
          occurredAt: new Date(),
          kind: 'SALE_PAYMENT',
          deltaCents: 25000,
          method: 'CASH',
          channelKey: 'CASH',
          channelLabel: 'Efectivo',
          sourceType: 'PAYMENT',
          sourceId: otherCash.id,
        },
      });
      const p1 = await preview(s);
      const p2 = await request(server())
        .post(`/sales/${other.id}/move/preview`)
        .set(auth(s.person.token))
        .send({ targetTenantId: s.norte });
      expect(p2.status).toBe(200);
      const key = randomUUID();
      const [a, b] = await Promise.all([
        move(s, body(s, p1.token), key),
        request(server())
          .post(`/sales/${other.id}/move`)
          .set(auth(s.person.token))
          .set('Idempotency-Key', key)
          .send({
            targetTenantId: s.norte,
            targetCashSessionId: s.norteTill.id,
            reason: 'Se registró en Centro por error',
            token: prev(p2).token,
          }),
      ]);
      const outcomes = [a, b].map((r) => [r.status, err(r).code ?? null]);
      expect(outcomes).toContainEqual([201, null]);
      expect(outcomes).toContainEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
      expect(
        await prisma.saleMove.count({ where: { originTenantId: s.centro } }),
      ).toBe(1);
    });

    it('the closing receipt of a session holding a moved sale parses and renders', async () => {
      const s = await seed();
      const p = await preview(s);
      expect((await move(s, body(s, p.token))).status).toBe(201);
      const extras = await buildClosingExtras(
        prisma as never,
        s.centro,
        s.centroTill.id,
      );
      expect(extras.sales).toEqual([
        expect.objectContaining({
          saleId: s.sale.id,
          saleStatus: 'MOVED',
          movedOutCents: 89000,
          cashNetCents: 0,
        }),
      ]);
      const session = await prisma.cashSession.findUniqueOrThrow({
        where: { id: s.centroTill.id },
      });
      const snapshot = createCashClosingSnapshot({
        session: {
          id: session.id,
          tenantId: session.tenantId,
          registerId: session.registerId,
          cashierUserId: session.cashierUserId,
          status: 'CLOSED',
          openingCents: 0,
          frozenAt: new Date(),
          drawerReleasedAt: null,
        },
        folio: 'CC-2026-0001',
        expectedCents: 0,
        declaredCents: 0,
        verifiedCents: 0,
        verifierUserId: s.person.userId,
        channels: [],
        handovers: [],
        countedAt: new Date(),
        verifiedAt: new Date(),
        closedAt: new Date(),
        closedByUserId: s.person.userId,
      });
      const receipt = parseCashClosingReceipt({
        id: randomUUID(),
        sessionId: session.id,
        folio: 'CC-2026-0001',
        createdAt: new Date().toISOString(),
        snapshot: JSON.parse(
          JSON.stringify({ ...snapshot, ...extras }),
        ) as CashJson,
      });
      expect(receipt.snapshot.sales?.[0].saleStatus).toBe('MOVED');
      const pdf = await renderToBuffer(
        createElement(CashClosingA4Document, { receipt }) as never,
      );
      expect(pdf.length).toBeGreaterThan(1000);
    });
  },
);
