/**
 * move-sale / T1 (doc 79 §2, §3; S1, S4, S7, S8) against REAL PostgreSQL
 * with the real JWT → tenant → CASL guard chain:
 *   - Centro: the sale's branch (read:Sale + move:Sale); a fully paid sale
 *     with a linked product, a linked variant, an unlinked product, a linked
 *     customer, a card (catalog «Terminal EVO») and a cash payment
 *     registered in Centro's till.
 *   - Norte: member with move:Sale and an OPEN till of the person; the
 *     linked product (1 in stock), the linked variant, a SKU twin of the
 *     unlinked product, the linked customer, the payment catalog and a folio
 *     counter.
 *   - Sur: member WITHOUT move:Sale (never a target).
 * Plus the migration (20270113000000_move_sale): labels exist, MOVED keeps
 * openDebtCents 0 (debt is impossible), the cash CHECKs accept the new kinds
 * and still reject zero, afterClose only on SALE_MOVED_OUT, sale_moves
 * composite FKs and CHECKs.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import type { MoveEligibilityView } from './application/sale-move-eligibility.service';
import type {
  MoveLineTarget,
  MovePreviewView,
} from './application/sale-move-preview.service';
import { salePeriod } from './domain/move-preview';
import { SaleMovesModule } from './sale-moves.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

/** Typed JSON bodies (the wire shapes of the services). */
type ErrorBody = {
  code: string;
  codes: string[];
  blockers: Array<{ code: string; message: string }>;
};
const elig = (res: { body: unknown }) => res.body as MoveEligibilityView;
const prev = (res: { body: unknown }) => res.body as MovePreviewView;
const err = (res: { body: unknown }) => res.body as ErrorBody;
const notLinked = (target: MoveLineTarget | undefined) => {
  if (target?.status !== 'NOT_LINKED') throw new Error('expected NOT_LINKED');
  return target;
};

describeIfDb(
  'move sale — eligibility and preview (PostgreSQL, move-sale T1)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const productGroups: string[] = [];
    const customerGroups: string[] = [];
    let app: INestApplication;
    const server = () => app.getHttpServer() as App;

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
      await prisma.productLinkGroup.deleteMany({
        where: { id: { in: productGroups } },
      });
      await prisma.customerLinkGroup.deleteMany({
        where: { id: { in: customerGroups } },
      });
      await world.cleanup();
      productGroups.length = 0;
      customerGroups.length = 0;
    });

    afterAll(async () => {
      await app?.close();
      await disconnectWorldPrisma();
    });

    async function alsoMemberOf(
      userId: string,
      tenantId: string,
      grants: string[],
    ) {
      const role = await prisma.role.create({
        data: { tenantId, name: `move-sale-${randomUUID()}` },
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
        data: { userId, tenantId, roleId: role.id },
      });
    }

    async function linkProducts(
      members: Array<{ tenantId: string; productId: string }>,
    ) {
      const g = await prisma.productLinkGroup.create({ data: {} });
      productGroups.push(g.id);
      for (const m of members)
        await prisma.productLinkMember.create({
          data: {
            groupId: g.id,
            tenantId: m.tenantId,
            productId: m.productId,
            origin: 'COPY',
          },
        });
      return g.id;
    }

    async function linkVariants(
      groupId: string,
      variants: Array<{ tenantId: string; variantId: string }>,
    ) {
      const key = randomUUID();
      for (const v of variants)
        await prisma.productVariantLink.create({
          data: {
            groupId,
            variantLinkKey: key,
            tenantId: v.tenantId,
            variantId: v.variantId,
          },
        });
    }

    async function openTill(
      tenantId: string,
      cashierUserId: string,
      name = 'Caja 1',
    ) {
      const register = await prisma.cashRegister.create({
        data: { tenantId, name: `${name}-${randomUUID().slice(0, 6)}` },
      });
      const session = await prisma.cashSession.create({
        data: {
          tenantId,
          registerId: register.id,
          cashierUserId,
          openingCents: 0,
        },
      });
      return { register, session };
    }

    async function seed() {
      const centro = await world.tenant('Centro');
      const norte = await world.tenant('Norte');
      const sur = await world.tenant('Sur');
      const person = await world.member(centro, 'Ana Mover', [
        'Sale:read',
        'Sale:move',
      ]);
      // T2 (verify L1): stock, candidates and the catalog need read access.
      await alsoMemberOf(person.userId, norte, [
        'Sale:move',
        'Sale:read',
        'Product:read',
      ]);
      await alsoMemberOf(person.userId, sur, ['Sale:read']);

      // Products.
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
      const croqGroup = await linkProducts([
        { tenantId: centro, productId: croqC.id },
        { tenantId: norte, productId: croqN.id },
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
      const collarGroup = await linkProducts([
        { tenantId: centro, productId: collarC.id },
        { tenantId: norte, productId: collarN.id },
      ]);
      await linkVariants(collarGroup, [
        { tenantId: centro, variantId: collarMC.id },
        { tenantId: norte, variantId: collarMN.id },
      ]);
      const shampooC = await prisma.product.create({
        data: {
          tenantId: centro,
          name: 'Shampoo',
          sku: ' SHA-1 ',
          barcode: '750100000001',
          quantity: 3,
        },
      });
      // Candidates in Norte: SKU (case / spaces) and the EAN-13 twin barcode.
      const shampooN = await prisma.product.create({
        data: {
          tenantId: norte,
          name: 'Shampoo perro',
          sku: 'sha-1',
          quantity: 2,
        },
      });
      const shampooTwin = await prisma.product.create({
        data: {
          tenantId: norte,
          name: 'Shampoo gato',
          barcode: '0750100000001',
          quantity: 0,
        },
      });
      // Archived match: never a candidate.
      await prisma.product.create({
        data: {
          tenantId: norte,
          name: 'Shampoo viejo',
          sku: 'SHA-1',
          archivedAt: new Date(),
        },
      });

      // Customers.
      const roberto = await prisma.customer.create({
        data: { tenantId: centro, firstName: 'Roberto', lastName: 'Pérez' },
      });
      const robertoN = await prisma.customer.create({
        data: { tenantId: norte, firstName: 'Roberto', lastName: 'Pérez' },
      });
      const cg = await prisma.customerLinkGroup.create({ data: {} });
      customerGroups.push(cg.id);
      for (const m of [
        { tenantId: centro, customerId: roberto.id },
        { tenantId: norte, customerId: robertoN.id },
      ])
        await prisma.customerLinkMember.create({
          data: { groupId: cg.id, ...m, origin: 'LINK' },
        });

      // Catalog of Norte.
      const evo = await prisma.paymentMethod.create({
        data: { tenantId: norte, name: 'Terminal EVO', category: 'CARD_DEBIT' },
      });
      const clip = await prisma.paymentMethod.create({
        data: { tenantId: norte, name: 'Clip', category: 'CARD_DEBIT' },
      });
      await prisma.paymentMethod.create({
        data: {
          tenantId: norte,
          name: 'Vieja',
          category: 'CARD_DEBIT',
          isActive: false,
        },
      });
      await prisma.paymentMethod.create({
        data: { tenantId: norte, name: 'SPEI', category: 'TRANSFER' },
      });
      await prisma.saleFolioCounter.create({
        data: {
          tenantId: norte,
          period: salePeriod(new Date()),
          lastNumber: 44,
        },
      });

      // Tills.
      const centroTill = await openTill(centro, person.userId);
      const norteTill = await openTill(norte, person.userId);

      // The sale (fully paid: card 50000 + cash 39000 = 89000).
      const sale = await prisma.sale.create({
        data: {
          tenantId: centro,
          userId: person.userId,
          customerId: roberto.id,
          status: 'CONFIRMED',
          folio: 'A-202612-000010',
          subtotalCents: 89000,
          totalCents: 89000,
          paidCents: 89000,
          debtCents: 0,
          paymentStatus: 'PAID',
          confirmedAt: new Date(),
          items: {
            create: [
              {
                tenantId: centro,
                productId: croqC.id,
                productName: 'Croquetas 2kg',
                quantity: 2,
                unitPriceCents: 25000,
              },
              {
                tenantId: centro,
                productId: collarC.id,
                variantId: collarMC.id,
                productName: 'Collar',
                variantName: 'M',
                quantity: 1,
                unitPriceCents: 20000,
              },
              {
                tenantId: centro,
                productId: shampooC.id,
                productName: 'Shampoo',
                quantity: 1,
                unitPriceCents: 19000,
              },
            ],
          },
        },
      });
      const card = await prisma.salePayment.create({
        data: {
          tenantId: centro,
          saleId: sale.id,
          method: 'CARD_DEBIT',
          amountCents: 50000,
          metadataJson: {
            catalog: { paymentMethodId: randomUUID(), name: 'Terminal EVO' },
          },
        },
      });
      const cash = await prisma.salePayment.create({
        data: {
          tenantId: centro,
          saleId: sale.id,
          method: 'CASH',
          amountCents: 39000,
        },
      });
      for (const p of [card, cash])
        await prisma.cashMovement.create({
          data: {
            tenantId: centro,
            sessionId: centroTill.session.id,
            kind: 'SALE_PAYMENT',
            deltaCents: p.amountCents,
            method: p.method,
            channelKey: p.method,
            channelLabel: p.method,
            sourceType: 'PAYMENT',
            sourceId: p.id,
            actorUserId: person.userId,
            occurredAt: new Date(),
          },
        });

      return {
        centro,
        norte,
        sur,
        person,
        sale,
        card,
        cash,
        croqN,
        croqGroup,
        collarN,
        collarMN,
        shampooN,
        shampooTwin,
        robertoN,
        evo,
        clip,
        centroTill,
        norteTill,
      };
    }

    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const codes = (list: Array<{ code: string }>) => list.map((b) => b.code);

    it('eligibility: targets are the member branches with move:Sale; a clear fully paid sale can move', async () => {
      const s = await seed();
      const res = await request(server())
        .get(`/sales/${s.sale.id}/move/eligibility`)
        .set(auth(s.person.token));
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(elig(res)).toEqual({
        canMove: true,
        blockers: [],
        // T3 — the till is open: no POST_CLOSE_CORRECTION.
        warnings: [],
        targets: [
          { tenantId: s.norte, name: 'Norte', canMoveHere: true, blockers: [] },
        ],
      });
    });

    it('eligibility with a target: SAME_BRANCH, NOT_A_MEMBER, NO_PERMISSION, NO_OPEN_TILL_AT_TARGET', async () => {
      const s = await seed();
      const get = (target: string) =>
        request(server())
          .get(`/sales/${s.sale.id}/move/eligibility`)
          .query({ targetTenantId: target })
          .set(auth(s.person.token));

      const ok = await get(s.norte);
      expect(elig(ok).canMove).toBe(true);
      expect(elig(ok).target).toEqual({
        tenantId: s.norte,
        name: 'Norte',
        canMoveHere: true,
        blockers: [],
      });

      expect(codes(elig(await get(s.centro)).target!.blockers)).toEqual([
        'SAME_BRANCH',
      ]);
      const foreign = await get(randomUUID());
      expect(elig(foreign).target!.name).toBeNull();
      expect(codes(elig(foreign).target!.blockers)).toEqual(['NOT_A_MEMBER']);
      expect(codes(elig(await get(s.sur)).target!.blockers)).toEqual([
        'NO_PERMISSION',
        'NO_OPEN_TILL_AT_TARGET',
      ]);

      // The till rule mirrors the cash ledger: another person's open till in
      // Norte does not count; a frozen (counting) one of mine neither.
      await prisma.cashSession.update({
        where: { id: s.norteTill.session.id },
        data: { frozenAt: new Date(), status: 'COUNTING' },
      });
      const other = await world.member(s.norte, 'Otra cajera', ['Sale:read']);
      await openTill(s.norte, other.userId, 'Caja 2');
      const noTill = await get(s.norte);
      expect(codes(elig(noTill).target!.blockers)).toEqual([
        'NO_OPEN_TILL_AT_TARGET',
      ]);
      expect(elig(noTill).canMove).toBe(false);
    });

    it('eligibility blockers come from real data', async () => {
      const s = await seed();
      const check = async (data: Record<string, unknown>) => {
        await prisma.sale.update({ where: { id: s.sale.id }, data });
        const res = await request(server())
          .get(`/sales/${s.sale.id}/move/eligibility`)
          .set(auth(s.person.token));
        return codes(elig(res).blockers);
      };
      expect(await check({ status: 'DRAFT', paymentStatus: null })).toEqual([
        'NOT_CONFIRMED',
      ]);
      expect(await check({ status: 'CANCELED' })).toEqual(['CANCELED']);
      expect(
        await check({
          status: 'CONFIRMED',
          paymentStatus: 'PARTIAL',
          debtCents: 1000,
          paidCents: 88000,
        }),
      ).toEqual(['NOT_FULLY_PAID']);
      expect(
        await check({
          paymentStatus: 'PAID',
          debtCents: 0,
          paidCents: 89000,
          fulfillmentMode: 'DELIVERY',
        }),
      ).toEqual(['IN_FULFILLMENT']);
      await prisma.sale.update({
        where: { id: s.sale.id },
        data: { fulfillmentMode: null },
      });

      await prisma.salePayment.create({
        data: {
          tenantId: s.centro,
          saleId: s.sale.id,
          method: 'STORE_CREDIT',
          amountCents: 1,
        },
      });
      await prisma.saleRefund.create({
        data: {
          tenantId: s.centro,
          saleId: s.sale.id,
          method: 'CASH',
          amountCents: 100,
          reason: 'OTHER',
        },
      });
      await prisma.saleIdempotency.create({
        data: {
          tenantId: s.centro,
          operation: 'sale_payment',
          key: randomUUID(),
          requestHash: 'h',
          status: 'SUCCEEDED',
          saleId: s.sale.id,
        },
      });
      await prisma.product.updateMany({
        where: { tenantId: s.centro, name: 'Croquetas 2kg' },
        data: { useLotsAndExpirations: true },
      });
      await prisma.product.updateMany({
        where: { tenantId: s.centro, name: 'Shampoo' },
        data: { soldInBulk: true, quantityScale: 1000 },
      });
      await prisma.receiptEvidence.create({
        data: {
          tenantId: s.centro,
          saleId: s.sale.id,
          status: 'PENDING',
          mediaUrl: 'https://unused.invalid/r.jpg',
        },
      });
      expect(await check({})).toEqual([
        'HAS_REFUNDS',
        'HAS_LATER_PAYMENTS',
        'STORE_CREDIT_PAID',
        'HAS_LOTS',
        'HAS_BULK',
        'PENDING_REQUESTS',
      ]);
    });

    it('NO_PERMISSION without move:Sale in the origin; 403 without read:Sale; 404 for another branch sale', async () => {
      const s = await seed();
      const reader = await world.member(s.centro, 'Solo lectura', [
        'Sale:read',
      ]);
      const res = await request(server())
        .get(`/sales/${s.sale.id}/move/eligibility`)
        .set(auth(reader.token));
      expect(res.status).toBe(200);
      expect(codes(elig(res).blockers)).toEqual(['NO_PERMISSION']);
      expect(elig(res).targets).toEqual([]);
      expect(elig(res).canMove).toBe(false);

      const nobody = await world.member(s.centro, 'Sin ventas', [
        'Product:read',
      ]);
      expect(
        (
          await request(server())
            .get(`/sales/${s.sale.id}/move/eligibility`)
            .set(auth(nobody.token))
        ).status,
      ).toBe(403);

      const norteReader = await world.member(s.norte, 'Norte', ['Sale:read']);
      const foreign = await request(server())
        .get(`/sales/${s.sale.id}/move/eligibility`)
        .set(auth(norteReader.token));
      expect(foreign.status).toBe(404);
      expect(err(foreign).code).toBe('SALE_NOT_FOUND');
    });

    it('preview: lines, stock, customer, payments, tills, folio and token — with no side effects', async () => {
      const s = await seed();
      const before = {
        folio: await prisma.saleFolioCounter.findMany({
          where: { tenantId: s.norte },
        }),
        stock: await prisma.product.findMany({
          where: { tenantId: s.norte },
          orderBy: { id: 'asc' },
        }),
        sale: await prisma.sale.findUnique({ where: { id: s.sale.id } }),
        movements: await prisma.cashMovement.count({
          where: { tenantId: { in: [s.centro, s.norte] } },
        }),
        stockMovements: await prisma.stockMovement.count({
          where: { tenantId: { in: [s.centro, s.norte] } },
        }),
      };
      const res = await request(server())
        .post(`/sales/${s.sale.id}/move/preview`)
        .set(auth(s.person.token))
        .send({ targetTenantId: s.norte });
      expect(res.status).toBe(200);
      const body = prev(res);
      expect(body.token).toMatch(/^[\w-]+\.[\w-]{43}$/);
      expect(body.nextFolio).toBe(`A-${salePeriod(new Date())}-000045`);
      expect(body.warnings).toEqual(['NEGATIVE_STOCK']);
      expect(body.blockers).toEqual([]);
      // Lines sharing a createdAt come in id order: look them up by name.
      const line = (name: string) => body.lines.find((l) => l.name === name);
      expect(line('Croquetas 2kg')).toEqual({
        lineId: expect.any(String) as string,
        name: 'Croquetas 2kg',
        variantName: null,
        quantity: 2,
        totalCents: 50000,
        target: {
          status: 'LINKED',
          productId: s.croqN.id,
          variantId: null,
          stockOnHand: 1,
          stockAfter: -1,
          negativeWarning: true,
        },
      });
      expect(line('Collar')?.target).toEqual({
        status: 'LINKED',
        productId: s.collarN.id,
        variantId: s.collarMN.id,
        stockOnHand: 5,
        stockAfter: 4,
        negativeWarning: false,
      });
      const shampoo = notLinked(line('Shampoo')?.target);
      expect(shampoo.options).toEqual(['COPY', 'LINK_EXISTING']);
      expect(shampoo.candidates.map((c) => [c.productId, c.matchedBy])).toEqual(
        expect.arrayContaining([
          [s.shampooN.id, ['SKU']],
          [s.shampooTwin.id, ['BARCODE_TWIN']],
        ]),
      );
      expect(shampoo.candidates).toHaveLength(2);
      expect(body.customer).toEqual({
        status: 'LINKED',
        targetCustomerId: s.robertoN.id,
        name: 'Roberto Pérez',
        options: ['LINKED', 'NO_CUSTOMER'],
        candidates: [],
      });
      expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(
        14 * 60_000,
      );
      expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(
        15 * 60_000,
      );
      expect(body.payments).toEqual([
        {
          paymentId: s.card.id,
          method: 'CARD_DEBIT',
          amountCents: 50000,
          originMethodName: 'Terminal EVO',
          targetMethodOptions: [
            {
              paymentMethodId: s.clip.id,
              name: 'Clip',
              type: 'CARD_DEBIT',
              suggested: false,
            },
            {
              paymentMethodId: s.evo.id,
              name: 'Terminal EVO',
              type: 'CARD_DEBIT',
              suggested: true,
            },
          ],
        },
        {
          paymentId: s.cash.id,
          method: 'CASH',
          amountCents: 39000,
          originMethodName: null,
        },
      ]);
      expect(body.originTill).toEqual({
        cashSessionId: s.centroTill.session.id,
        status: 'OPEN',
        registerName: s.centroTill.register.name,
      });
      expect(body.targetTills).toEqual([
        {
          cashSessionId: s.norteTill.session.id,
          registerName: s.norteTill.register.name,
          openedBy: 'Ana Mover',
        },
      ]);
      expect(body.totals.totalCents).toBe(89000);

      // Read-only: nothing changed.
      expect(
        await prisma.saleFolioCounter.findMany({
          where: { tenantId: s.norte },
        }),
      ).toEqual(before.folio);
      expect(
        await prisma.product.findMany({
          where: { tenantId: s.norte },
          orderBy: { id: 'asc' },
        }),
      ).toEqual(before.stock);
      expect(
        await prisma.sale.findUnique({ where: { id: s.sale.id } }),
      ).toEqual(before.sale);
      expect(
        await prisma.cashMovement.count({
          where: { tenantId: { in: [s.centro, s.norte] } },
        }),
      ).toBe(before.movements);
      expect(
        await prisma.stockMovement.count({
          where: { tenantId: { in: [s.centro, s.norte] } },
        }),
      ).toBe(before.stockMovements);
      expect(
        await prisma.saleMove.count({ where: { originSaleId: s.sale.id } }),
      ).toBe(0);

      // The token changes when something shown changes (target stock).
      await prisma.product.update({
        where: { id: s.croqN.id },
        data: { quantity: 7 },
      });
      const again = await request(server())
        .post(`/sales/${s.sale.id}/move/preview`)
        .set(auth(s.person.token))
        .send({ targetTenantId: s.norte });
      const croq = prev(again).lines.find((l) => l.name === 'Croquetas 2kg');
      expect(croq?.target).toEqual(
        expect.objectContaining({ stockAfter: 5, negativeWarning: false }),
      );
      expect(prev(again).warnings).toEqual([]);
      expect(prev(again).token).not.toBe(body.token);
    });

    it('preview customer NOT_LINKED: duplicate-check candidates of the target only (NONE access → name and branch; with read:Customer → LINK_EXISTING)', async () => {
      const s = await seed();
      await prisma.customerLinkGroup.deleteMany({
        where: { id: { in: customerGroups } },
      });
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: s.sale.id },
      });
      await prisma.customer.update({
        where: { id: sale.customerId! },
        data: { phoneCountryCode: '52', phone: '5512345678' },
      });
      const twin = await prisma.customer.create({
        data: {
          tenantId: s.norte,
          firstName: 'Roberto',
          lastName: 'P.',
          phoneCountryCode: '52',
          phone: '5512345678',
        },
      });
      // A match in Sur (another member branch) never shows up for Norte.
      await prisma.customer.create({
        data: {
          tenantId: s.sur,
          firstName: 'Roberto Sur',
          phoneCountryCode: '52',
          phone: '5512345678',
        },
      });
      const preview = () =>
        request(server())
          .post(`/sales/${s.sale.id}/move/preview`)
          .set(auth(s.person.token))
          .send({ targetTenantId: s.norte });

      const blind = await preview();
      expect(blind.status).toBe(200);
      expect(prev(blind).customer).toEqual({
        status: 'NOT_LINKED',
        targetCustomerId: null,
        name: 'Roberto Pérez',
        options: ['COPY', 'NO_CUSTOMER'],
        candidates: [
          {
            customerId: null,
            customerName: 'Roberto P.',
            branchName: 'Norte',
            matchedBy: ['PHONE'],
            access: 'NONE',
            linkable: true,
            decision: null,
            matchToken: expect.any(String) as string,
          },
        ],
      });

      await alsoMemberOf(s.person.userId, s.norte, ['Customer:read']);
      const readable = await preview();
      expect(prev(readable).customer.options).toEqual([
        'LINK_EXISTING',
        'COPY',
        'NO_CUSTOMER',
      ]);
      expect(prev(readable).customer.candidates).toEqual([
        expect.objectContaining({
          customerId: twin.id,
          access: 'READ',
          linkable: true,
        }),
      ]);
      // The customer section changed → a different token.
      expect(prev(readable).token).not.toBe(prev(blind).token);
    });

    it('preview of a blocked sale or target → 422 MOVE_BLOCKED with the codes; 400 without a target', async () => {
      const s = await seed();
      const post = (target: string) =>
        request(server())
          .post(`/sales/${s.sale.id}/move/preview`)
          .set(auth(s.person.token))
          .send({ targetTenantId: target });
      const sur = await post(s.sur);
      expect(sur.status).toBe(422);
      expect(err(sur).code).toBe('MOVE_BLOCKED');
      expect(err(sur).codes).toEqual([
        'NO_PERMISSION',
        'NO_OPEN_TILL_AT_TARGET',
      ]);

      await prisma.sale.update({
        where: { id: s.sale.id },
        data: { status: 'CANCELED' },
      });
      const canceled = await post(s.norte);
      expect(canceled.status).toBe(422);
      expect(err(canceled).codes).toEqual(['CANCELED']);
      expect(err(canceled).blockers[0].message).toBe(
        'La venta está cancelada.',
      );

      const missing = await request(server())
        .post(`/sales/${s.sale.id}/move/preview`)
        .set(auth(s.person.token))
        .send({});
      expect(missing.status).toBe(400);
    });

    describe('migration 20270113000000_move_sale', () => {
      it('the new enum labels exist', async () => {
        const rows = await prisma.$queryRaw<
          Array<{ type: string; label: string }>
        >`
        SELECT t.typname AS type, e.enumlabel AS label
        FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE (t.typname, e.enumlabel) IN (
          ('SaleStatus', 'MOVED'),
          ('StockMovementType', 'SALE_MOVE_RETURN'),
          ('StockMovementType', 'SALE_MOVE_SALE'),
          ('CashMovementKind', 'SALE_MOVED_OUT'),
          ('CashMovementKind', 'SALE_MOVED_IN'))
        ORDER BY 1, 2`;
        expect(rows).toEqual([
          { type: 'CashMovementKind', label: 'SALE_MOVED_IN' },
          { type: 'CashMovementKind', label: 'SALE_MOVED_OUT' },
          { type: 'SaleStatus', label: 'MOVED' },
          { type: 'StockMovementType', label: 'SALE_MOVE_RETURN' },
          { type: 'StockMovementType', label: 'SALE_MOVE_SALE' },
        ]);
      });

      it('a MOVED sale has openDebtCents 0; a MOVED sale with debt is impossible', async () => {
        const s = await seed();
        const moved = await prisma.sale.update({
          where: { id: s.sale.id },
          data: { status: 'MOVED' },
        });
        expect(moved.openDebtCents).toBe(0);
        await expect(
          prisma.sale.update({
            where: { id: s.sale.id },
            data: { debtCents: 500 },
          }),
        ).rejects.toThrow(/sales_moved_no_debt_chk/);
        // Other statuses keep their debt behaviour.
        const credit = await prisma.sale.update({
          where: { id: s.sale.id },
          data: { status: 'CONFIRMED', debtCents: 500 },
        });
        expect(credit.openDebtCents).toBe(500);
      });

      it('cash CHECKs: SALE_MOVED_OUT negative / SALE_MOVED_IN positive for any non-CREDIT method; zero and the wrong sign rejected; afterClose only on SALE_MOVED_OUT', async () => {
        const s = await seed();
        const base = {
          tenantId: s.centro,
          sessionId: s.centroTill.session.id,
          channelKey: 'k',
          channelLabel: 'l',
          sourceType: 'SALE_MOVE',
          actorUserId: s.person.userId,
          occurredAt: new Date(),
        };
        const insert = (data: Record<string, unknown>) =>
          prisma.cashMovement.create({
            data: { ...base, sourceId: randomUUID(), ...data } as never,
          });
        const out = await insert({
          kind: 'SALE_MOVED_OUT',
          deltaCents: -50000,
          method: 'CARD_DEBIT',
        });
        expect(out.afterClose).toBe(false);
        await insert({
          kind: 'SALE_MOVED_OUT',
          deltaCents: -100,
          method: 'CASH',
          afterClose: true,
        });
        await insert({
          kind: 'SALE_MOVED_IN',
          deltaCents: 39000,
          method: 'CASH',
        });
        await insert({
          kind: 'SALE_MOVED_IN',
          deltaCents: 100,
          method: 'TRANSFER',
        });
        for (const bad of [
          { kind: 'SALE_MOVED_OUT', deltaCents: 0, method: 'CASH' },
          { kind: 'SALE_MOVED_OUT', deltaCents: 100, method: 'CASH' },
          { kind: 'SALE_MOVED_IN', deltaCents: 0, method: 'CASH' },
          { kind: 'SALE_MOVED_IN', deltaCents: -100, method: 'CASH' },
        ])
          await expect(insert(bad)).rejects.toThrow(
            /cash_movements_delta_direction/,
          );
        await expect(
          insert({ kind: 'SALE_MOVED_IN', deltaCents: 100, method: 'CREDIT' }),
        ).rejects.toThrow(/cash_movements_method_not_credit/);
        await expect(
          insert({
            kind: 'SALE_MOVED_IN',
            deltaCents: 100,
            method: 'CASH',
            afterClose: true,
          }),
        ).rejects.toThrow(/cash_movements_after_close_kind/);
        await expect(
          insert({
            kind: 'SALE_PAYMENT',
            deltaCents: 100,
            method: 'CASH',
            sourceType: 'PAYMENT',
            afterClose: true,
          }),
        ).rejects.toThrow(/cash_movements_after_close_kind/);
        // Existing kinds unchanged.
        await expect(
          insert({
            kind: 'SALE_PAYMENT',
            deltaCents: 0,
            method: 'CASH',
            sourceType: 'PAYMENT',
          }),
        ).rejects.toThrow(/cash_movements_delta_direction/);
      });

      it('sale_moves: composite FKs to sales / sessions of the right tenant, different tenants, reason length, one move per sale', async () => {
        const s = await seed();
        const targetSale = await prisma.sale.create({
          data: {
            tenantId: s.norte,
            userId: s.person.userId,
            status: 'CONFIRMED',
          },
        });
        const row = (over: Record<string, unknown> = {}) => ({
          originTenantId: s.centro,
          originSaleId: s.sale.id,
          targetTenantId: s.norte,
          targetSaleId: targetSale.id,
          reason: 'Se registró en Centro por error',
          movedById: s.person.userId,
          originCashSessionId: s.centroTill.session.id,
          targetCashSessionId: s.norteTill.session.id,
          resolutionsJson: {},
          idempotencyKey: randomUUID(),
          ...over,
        });
        const create = (over: Record<string, unknown> = {}) =>
          prisma.saleMove.create({ data: row(over) as never });

        // The origin sale must live in the origin tenant.
        await expect(create({ originTenantId: s.sur })).rejects.toThrow();
        // The target session must live in the target tenant.
        await expect(
          create({ targetCashSessionId: s.centroTill.session.id }),
        ).rejects.toThrow();
        await expect(
          create({ targetTenantId: s.centro, targetSaleId: null }),
        ).rejects.toThrow(/sale_moves_tenants_chk/);
        await expect(create({ reason: '  a ' })).rejects.toThrow(
          /sale_moves_reason_chk/,
        );

        const pending = await create({ targetSaleId: null });
        expect(pending.targetSaleId).toBeNull();
        await expect(create({ targetSaleId: null })).rejects.toThrow(); // originSaleId unique
        await prisma.saleMove.update({
          where: { id: pending.id },
          data: { targetSaleId: targetSale.id },
        });

        // The eligibility now reports ALREADY_MOVED (the row alone).
        const res = await request(server())
          .get(`/sales/${s.sale.id}/move/eligibility`)
          .set(auth(s.person.token));
        expect(codes(elig(res).blockers)).toEqual(['ALREADY_MOVED']);
      });
    });
  },
);
