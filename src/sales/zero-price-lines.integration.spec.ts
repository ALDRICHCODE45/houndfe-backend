/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await -- supertest bodies are untyped JSON; test doubles are async-shaped */
/**
 * zero-price-lines / T1 (S1, S2, S6) — PostgreSQL through the HTTP chain
 * (real JWT → tenant → CASL, production pipe + DomainExceptionFilter) with
 * the REAL `ProductsService` price resolver, the REAL promotion engine and
 * the REAL `PrismaSaleRepository`.
 *
 *   - S1 (repro): a variant without its own price (parent PUBLICO 38900)
 *     stored on a draft at $0.00 by a pre-D15 build answered 409
 *     PRICE_OUT_OF_DATE on charge forever: the FE refetch returned the same
 *     $0.00 line.
 *   - S2 (D15 «Que tome el precio del producto principal»): an unpriced
 *     variant takes its parent's price in the same list, then the default
 *     (PUBLICO) chain; a stale $0.00 line is repriced on the draft READ, so
 *     the 409 → refetch loop converges.
 *   - S6: a non-custom line nothing prices (variant and parent unpriced in
 *     every applicable list) answers 422 LINE_PRICE_MISSING
 *     {items:[{itemId, productName, variantName}]} at charge time, before the
 *     zero-total gate — never PRICE_OUT_OF_DATE.
 *
 * Pins: priced variant, genuine price change (409 stays), custom-price lines,
 * the zero-total approval (S5), the manager-approval reference price and the
 * bot price preview are unchanged.
 */
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { ClsService } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import type { ManagerApprovalPort } from '../pos-settings/application/manager-approval.port';
import { ApprovalPinInvalidError } from '../pos-settings/domain/manager-approval.errors';
import { ProductsService } from '../products/products.service';
import { PosEvaluatePromotionsUseCase } from '../promotions/application/pos-evaluate-promotions.use-case';
import { PrismaPromotionRepository } from '../promotions/infrastructure/prisma-promotion.repository';
import { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { PrismaStockAlertStateRepository } from '../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SaleStockService } from './sale-stock.service';
import { SalesController } from './sales.controller';
import { SalesService } from './sales.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const MANAGER_PIN = '2468';

describeIfDb(
  'zero-price-lines T1 — unpriced variant lines (PostgreSQL)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const ownedGlobalLists: string[] = [];
    let app: INestApplication;
    let publicListId: string;
    const server = () => app.getHttpServer() as App;
    let thresholdPercent: number | null = null;
    const verify = jest.fn(async (input: { pin: string }) => {
      if (input.pin !== MANAGER_PIN) throw new ApprovalPinInvalidError(4);
    });
    const managerApproval: ManagerApprovalPort = {
      thresholdPercent: async () => thresholdPercent,
      verify,
    };

    beforeAll(async () => {
      app = await createZoneTestApp({
        controllers: [SalesController],
        providers: [
          {
            provide: SalesService,
            inject: [TenantPrismaService, PrismaService],
            useFactory: (
              tenantPrisma: TenantPrismaService,
              rootPrisma: PrismaService,
            ) => {
              const journal = new StockJournalWriter(tenantPrisma, {
                get: (_key: string, fallback: string) => fallback,
              } as unknown as ConfigService);
              // SAFETY: only catalog/stock/price reads through `tenantPrisma`.
              const products = new ProductsService(
                undefined as never,
                rootPrisma,
                undefined as never,
                tenantPrisma,
                undefined as never,
                { expiredLotQuantity: () => Promise.resolve(0) } as never,
              );
              return new SalesService(
                new PrismaSaleRepository(tenantPrisma),
                products,
                { emit: jest.fn() } as never,
                new OutboxWriterService(),
                tenantPrisma,
                { findActiveBySale: async () => [] },
                new PosEvaluatePromotionsUseCase(
                  new PrismaPromotionRepository(tenantPrisma),
                ),
                // SAFETY: built-in methods only — the resolver is never called.
                {} as never,
                {
                  claimForSale: async () => undefined,
                  restoreForSale: async () => undefined,
                } as never,
                undefined,
                new SaleStockService(
                  journal,
                  tenantPrisma,
                  new OutboxWriterService(),
                  new PrismaStockAlertStateRepository(),
                ),
                undefined,
                undefined,
                undefined,
                undefined,
                managerApproval,
              );
            },
          },
        ],
      });
      const existingDefault = await prisma.globalPriceList.findFirst({
        where: { isDefault: true },
      });
      if (existingDefault) {
        publicListId = existingDefault.id;
      } else {
        const created = await prisma.globalPriceList.create({
          data: { name: `PUBLICO-zp-${randomUUID()}`, isDefault: true },
        });
        ownedGlobalLists.push(created.id);
        publicListId = created.id;
      }
    });

    afterEach(async () => {
      verify.mockClear();
      thresholdPercent = null;
      await world.cleanup();
    });

    afterAll(async () => {
      if (ownedGlobalLists.length > 0) {
        await prisma.globalPriceList.deleteMany({
          where: { id: { in: ownedGlobalLists } },
        });
      }
      await app?.close();
      await disconnectWorldPrisma();
    });

    interface Shop {
      tenantId: string;
      member: SeededMember;
    }

    async function shop(): Promise<Shop> {
      const tenantId = await world.tenant('Zero price lines');
      const member = await world.member(tenantId, 'Cajera ZP', [
        'Sale:update',
        'Sale:read',
      ]);
      return { tenantId, member };
    }

    async function mayoreoList(): Promise<string> {
      const row = await prisma.globalPriceList.create({
        data: { name: `Mayoreo zp ${randomUUID()}` },
      });
      ownedGlobalLists.push(row.id);
      return row.id;
    }

    /** Product with ONE variant. `undefined` cents = no row in that list. */
    async function variantProduct(
      s: Shop,
      opts: {
        name?: string;
        variantName?: string;
        parentPublic?: number;
        variantPublic?: number;
        lists?: Array<{ globalId: string; parent?: number; variant?: number }>;
      },
    ): Promise<{ productId: string; variantId: string; publicRowId?: string }> {
      const productId = randomUUID();
      const variantId = randomUUID();
      await prisma.product.create({
        data: {
          id: productId,
          tenantId: s.tenantId,
          name: opts.name ?? 'Arnés Acolchado para Paseo',
          hasVariants: true,
          sellInPos: true,
          useStock: false,
        },
      });
      await prisma.variant.create({
        data: {
          id: variantId,
          tenantId: s.tenantId,
          productId,
          name: opts.variantName ?? 'Mediano',
          quantity: 10,
        },
      });
      const rows = [
        {
          globalId: publicListId,
          parent: opts.parentPublic,
          variant: opts.variantPublic,
        },
        ...(opts.lists ?? []),
      ];
      let publicRowId: string | undefined;
      for (const row of rows) {
        if (row.parent === undefined && row.variant === undefined) continue;
        // A variant price row hangs off the product's row of the same list; a
        // parent without a price in that list is a row at 0 (the catalog
        // creates non-priced rows at 0).
        const parentRow = await prisma.priceList.create({
          data: {
            tenantId: s.tenantId,
            productId,
            globalPriceListId: row.globalId,
            priceCents: row.parent ?? 0,
          },
        });
        if (row.globalId === publicListId) publicRowId = parentRow.id;
        if (row.variant !== undefined) {
          await prisma.variantPrice.create({
            data: {
              tenantId: s.tenantId,
              variantId,
              priceListId: parentRow.id,
              priceCents: row.variant,
            },
          });
        }
      }
      return { productId, variantId, publicRowId };
    }

    async function plainProduct(s: Shop, publicCents: number): Promise<string> {
      const productId = randomUUID();
      await prisma.product.create({
        data: {
          id: productId,
          tenantId: s.tenantId,
          name: 'Croquetas',
          sellInPos: true,
          useStock: false,
        },
      });
      await prisma.priceList.create({
        data: {
          tenantId: s.tenantId,
          productId,
          globalPriceListId: publicListId,
          priceCents: publicCents,
        },
      });
      return productId;
    }

    async function draft(s: Shop, globalPriceListId?: string): Promise<string> {
      const saleId = randomUUID();
      await prisma.sale.create({
        data: {
          id: saleId,
          tenantId: s.tenantId,
          userId: s.member.userId,
          status: 'DRAFT',
          ...(globalPriceListId
            ? { globalPriceListId, priceListExplicitlySet: true }
            : {}),
        },
      });
      return saleId;
    }

    const addItem = (
      s: Shop,
      saleId: string,
      body: { productId: string; variantId?: string; quantity?: number },
    ) =>
      request(server())
        .post(`/sales/drafts/${saleId}/items`)
        .set('Authorization', `Bearer ${s.member.token}`)
        .send({
          productId: body.productId,
          ...(body.variantId ? { variantId: body.variantId } : {}),
          quantity: body.quantity ?? 1,
        });

    const getDraft = (s: Shop, saleId: string) =>
      request(server())
        .get(`/sales/drafts/${saleId}`)
        .set('Authorization', `Bearer ${s.member.token}`);

    const listDrafts = (s: Shop) =>
      request(server())
        .get('/sales/drafts')
        .set('Authorization', `Bearer ${s.member.token}`);

    const charge = (s: Shop, saleId: string, body: object) =>
      request(server())
        .post(`/sales/drafts/${saleId}/charge`)
        .set('Authorization', `Bearer ${s.member.token}`)
        .set('idempotency-key', randomUUID())
        .send(body);

    const cash = (amountCents: number) => ({
      payments: [{ method: 'cash', amountCents }],
    });

    /** A line a pre-D15 build stored at $0.00 (non-custom). */
    async function staleZeroLine(
      s: Shop,
      saleId: string,
      p: { productId: string; variantId: string },
    ): Promise<string> {
      const line = await prisma.saleItem.create({
        data: {
          tenantId: s.tenantId,
          saleId,
          productId: p.productId,
          variantId: p.variantId,
          productName: 'Arnés Acolchado para Paseo',
          variantName: 'Mediano',
          quantity: 1,
          unitPriceCents: 0,
          priceSource: 'PRICE_LIST',
        },
      });
      return line.id;
    }

    // ─────────────────────────── S1 / S2 — stale $0.00 line ───────────────────────────

    describe('S1/S2 — a stale $0.00 line of an unpriced variant', () => {
      it.each([
        ['a PUBLICO variant row at 0 (dev DB shape)', 0],
        ['no variant price rows at all', undefined],
      ])(
        'with %s: charge answers 409 once, the draft read reprices it to the parent price and the charge then succeeds',
        async (_label, variantPublic) => {
          const s = await shop();
          const p = await variantProduct(s, {
            parentPublic: 38_900,
            variantPublic,
          });
          const saleId = await draft(s);
          const itemId = await staleZeroLine(s, saleId, p);

          // S1 repro — the cashier never saw the real price: 409.
          const first = await charge(s, saleId, cash(38_900));
          expect(first.status).toBe(409);
          expect(first.body.error).toBe('PRICE_OUT_OF_DATE');

          // The FE refetch (GET draft) now reprices the stale line.
          const read = await getDraft(s, saleId);
          expect(read.status).toBe(200);
          expect(read.body.items).toHaveLength(1);
          expect(read.body.items[0]).toMatchObject({
            id: itemId,
            unitPriceCents: 38_900,
            priceSource: 'price_list',
          });
          expect(read.body.totalCents).toBe(38_900);
          expect(
            (await prisma.saleItem.findUniqueOrThrow({ where: { id: itemId } }))
              .unitPriceCents,
          ).toBe(38_900);

          const second = await charge(s, saleId, cash(38_900));
          expect(second.status).toBe(201);
          expect(second.body).toMatchObject({
            totalCents: 38_900,
            paymentStatus: 'PAID',
          });
        },
      );

      it('the drafts list read reprices a stale line too', async () => {
        const s = await shop();
        const p = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 0,
        });
        const saleId = await draft(s);
        await staleZeroLine(s, saleId, p);

        const list = await listDrafts(s);
        expect(list.status).toBe(200);
        const row = list.body.find((d: { id: string }) => d.id === saleId);
        expect(row.items[0].unitPriceCents).toBe(38_900);
        expect(row.totalCents).toBe(38_900);
      });
    });

    // ─────────────── T1 review — the read reprice is narrow and best-effort ───────────────

    describe('T1 review — the draft read reprice', () => {
      // R3-001 — only the stale $0.00 line moves on read; a priced line whose
      // catalog price changed keeps its price and still answers 409.
      it('a mixed draft: the read reprices ONLY the stale $0.00 line; the changed priced line keeps its price and the charge answers 409', async () => {
        const s = await shop();
        const p = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 0,
        });
        const food = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        const added = await addItem(s, saleId, { productId: food });
        expect(added.status).toBe(200);
        const foodId = added.body.items[0].id as string;
        const staleId = await staleZeroLine(s, saleId, p);
        await prisma.priceList.updateMany({
          where: { productId: food, globalPriceListId: publicListId },
          data: { priceCents: 1_200 },
        });

        const read = await getDraft(s, saleId);
        expect(read.status).toBe(200);
        const price = (id: string) =>
          read.body.items.find((i: { id: string }) => i.id === id)
            .unitPriceCents as number;
        expect(price(staleId)).toBe(38_900);
        expect(price(foodId)).toBe(1_000);
        expect(read.body.totalCents).toBe(39_900);
        expect(
          (await prisma.saleItem.findUniqueOrThrow({ where: { id: foodId } }))
            .unitPriceCents,
        ).toBe(1_000);

        const res = await charge(s, saleId, cash(39_900));
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('PRICE_OUT_OF_DATE');
      });

      // R3-002 — a read never waits behind a charge holding the sales row.
      it('a busy sales row: GET /sales/drafts/:id and GET /sales/drafts answer at once with the draft as stored; a later read reprices', async () => {
        const s = await shop();
        const p = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 0,
        });
        const saleId = await draft(s);
        const staleId = await staleZeroLine(s, saleId, p);

        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let lockedSignal!: () => void;
        const locked = new Promise<void>((resolve) => (lockedSignal = resolve));
        const holder = prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM sales WHERE id = ${saleId} FOR UPDATE`;
            lockedSignal();
            await released;
          },
          { timeout: 30_000 },
        );
        await locked;
        const safety = setTimeout(() => release(), 6_000);
        try {
          const started = Date.now();
          const [one, list] = await Promise.all([
            getDraft(s, saleId),
            listDrafts(s),
          ]);
          const elapsed = Date.now() - started;
          expect(one.status).toBe(200);
          expect(one.body.items[0]).toMatchObject({
            id: staleId,
            unitPriceCents: 0,
          });
          expect(list.status).toBe(200);
          expect(
            list.body.find((d: { id: string }) => d.id === saleId).items[0]
              .unitPriceCents,
          ).toBe(0);
          expect(elapsed).toBeLessThan(3_000);
        } finally {
          clearTimeout(safety);
          release();
          await holder;
        }

        const later = await getDraft(s, saleId);
        expect(later.body.items[0].unitPriceCents).toBe(38_900);
      });

      // T1 review R3-004 — through HTTP: the only price is a 0 MAYOREO row.
      it('a draft in MAYOREO whose only price is a 0 MAYOREO row answers 422 LINE_PRICE_MISSING at charge', async () => {
        const s = await shop();
        const mayoreo = await mayoreoList();
        const productId = randomUUID();
        await prisma.product.create({
          data: {
            id: productId,
            tenantId: s.tenantId,
            name: 'Sin PUBLICO',
            sellInPos: true,
            useStock: false,
          },
        });
        await prisma.priceList.create({
          data: {
            tenantId: s.tenantId,
            productId,
            globalPriceListId: mayoreo,
            priceCents: 0,
          },
        });
        const saleId = await draft(s, mayoreo);
        const added = await addItem(s, saleId, { productId });
        expect(added.status).toBe(200);
        expect(added.body.items[0].unitPriceCents).toBe(0);

        const res = await charge(s, saleId, cash(0));
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({
          error: 'LINE_PRICE_MISSING',
          items: [
            { itemId: added.body.items[0].id, productName: 'Sin PUBLICO' },
          ],
        });
      });
    });

    // ─────────────────────────── S2 — add / list resolution ───────────────────────────

    describe('S2 — an unpriced variant takes its parent price (pins of D15)', () => {
      it('add-item prices it at the parent PUBLICO price and the charge validates it', async () => {
        const s = await shop();
        const p = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 0,
        });
        const saleId = await draft(s);
        const added = await addItem(s, saleId, p);
        expect(added.status).toBe(200);
        expect(added.body.items[0].unitPriceCents).toBe(38_900);

        const res = await charge(s, saleId, cash(38_900));
        expect(res.status).toBe(201);
        expect(res.body.totalCents).toBe(38_900);
      });

      it('in a sale list: own list price > parent list price > parent PUBLICO, and the charge agrees', async () => {
        const s = await shop();
        const mayoreo = await mayoreoList();
        const ownList = await variantProduct(s, {
          name: 'Con precio propio',
          parentPublic: 38_900,
          variantPublic: 0,
          lists: [{ globalId: mayoreo, parent: 30_000, variant: 25_000 }],
        });
        const parentList = await variantProduct(s, {
          name: 'Precio del padre',
          parentPublic: 38_900,
          variantPublic: 0,
          lists: [{ globalId: mayoreo, parent: 30_000, variant: 0 }],
        });
        const publicFallback = await variantProduct(s, {
          name: 'Sin precio en la lista',
          parentPublic: 38_900,
          variantPublic: 0,
          lists: [{ globalId: mayoreo, parent: 0, variant: 0 }],
        });
        const saleId = await draft(s, mayoreo);
        await addItem(s, saleId, ownList);
        await addItem(s, saleId, parentList);
        const added = await addItem(s, saleId, publicFallback);
        const price = (productId: string) =>
          added.body.items.find(
            (i: { productId: string }) => i.productId === productId,
          ).unitPriceCents;
        expect(price(ownList.productId)).toBe(25_000);
        expect(price(parentList.productId)).toBe(30_000);
        expect(price(publicFallback.productId)).toBe(38_900);

        const res = await charge(s, saleId, cash(93_900));
        expect(res.status).toBe(201);
        expect(res.body.totalCents).toBe(93_900);
      });

      it('a parent quantity tier prices the unpriced variant at that quantity', async () => {
        const s = await shop();
        const p = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 0,
        });
        await prisma.tierPrice.create({
          data: {
            tenantId: s.tenantId,
            priceListId: p.publicRowId!,
            minQuantity: 3,
            priceCents: 35_000,
          },
        });
        const saleId = await draft(s);
        const added = await addItem(s, saleId, { ...p, quantity: 3 });
        expect(added.body.items[0].unitPriceCents).toBe(35_000);

        const res = await charge(s, saleId, cash(105_000));
        expect(res.status).toBe(201);
      });
    });

    // ─────────────────────────── S6 — no price anywhere ───────────────────────────

    describe('S6 — 422 LINE_PRICE_MISSING for a line nothing prices', () => {
      it.each([
        ['PUBLICO rows at 0 for variant and parent', 0, 0],
        ['no PUBLICO rows at all', undefined, undefined],
      ])(
        'with %s: 422 with the line, before the zero-total gate (even with an approval)',
        async (_label, parentPublic, variantPublic) => {
          const s = await shop();
          const p = await variantProduct(s, {
            name: 'Arnés sin precio',
            variantName: 'Grande',
            parentPublic,
            variantPublic,
          });
          const saleId = await draft(s);
          const added = await addItem(s, saleId, p);
          expect(added.status).toBe(200);
          const itemId = added.body.items[0].id as string;
          expect(added.body.items[0].unitPriceCents).toBe(0);

          const res = await charge(s, saleId, {
            ...cash(0),
            reason: 'Cortesía',
            approval: { approverUserId: s.member.userId, pin: MANAGER_PIN },
          });
          expect(res.status).toBe(422);
          expect(res.body).toMatchObject({
            error: 'LINE_PRICE_MISSING',
            items: [
              {
                itemId,
                productName: 'Arnés sin precio',
                variantName: 'Grande',
              },
            ],
          });
          expect(verify).not.toHaveBeenCalled();
          const sale = await prisma.sale.findUniqueOrThrow({
            where: { id: saleId },
          });
          expect(sale.status).toBe('DRAFT');
          expect(sale.folio).toBeNull();
        },
      );

      it('a mixed sale lists only the unpriced line and charges nothing', async () => {
        const s = await shop();
        const priced = await plainProduct(s, 1_000);
        const unpriced = await variantProduct(s, {
          parentPublic: 0,
          variantPublic: 0,
        });
        const saleId = await draft(s);
        await addItem(s, saleId, { productId: priced });
        const added = await addItem(s, saleId, unpriced);
        const unpricedId = added.body.items.find(
          (i: { productId: string }) => i.productId === unpriced.productId,
        ).id;

        const res = await charge(s, saleId, cash(1_000));
        expect(res.status).toBe(422);
        expect(res.body.error).toBe('LINE_PRICE_MISSING');
        expect(res.body.items).toEqual([
          {
            itemId: unpricedId,
            productName: 'Arnés Acolchado para Paseo',
            variantName: 'Mediano',
          },
        ]);
        expect(
          (await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }))
            .status,
        ).toBe('DRAFT');
      });
    });

    // ─────────────────────────── Pins ───────────────────────────

    describe('pins — unchanged behaviour', () => {
      it('a variant with its own price keeps it (add, read, charge)', async () => {
        const s = await shop();
        const p = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 50_000,
        });
        const saleId = await draft(s);
        const added = await addItem(s, saleId, p);
        expect(added.body.items[0].unitPriceCents).toBe(50_000);
        const read = await getDraft(s, saleId);
        expect(read.body.items[0].unitPriceCents).toBe(50_000);
        const res = await charge(s, saleId, cash(50_000));
        expect(res.status).toBe(201);
      });

      it('a genuine price change still answers 409 PRICE_OUT_OF_DATE and the read does NOT reprice it', async () => {
        const s = await shop();
        const productId = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        await addItem(s, saleId, { productId });
        await prisma.priceList.updateMany({
          where: { productId, globalPriceListId: publicListId },
          data: { priceCents: 1_200 },
        });

        const res = await charge(s, saleId, cash(1_000));
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('PRICE_OUT_OF_DATE');
        const read = await getDraft(s, saleId);
        expect(read.body.items[0].unitPriceCents).toBe(1_000);
      });

      it('a genuine price removal (priced line, now nothing prices it) is LINE_PRICE_MISSING, not 409', async () => {
        const s = await shop();
        const productId = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        const added = await addItem(s, saleId, { productId });
        await prisma.priceList.updateMany({
          where: { productId, globalPriceListId: publicListId },
          data: { priceCents: 0 },
        });

        const res = await charge(s, saleId, cash(1_000));
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({
          error: 'LINE_PRICE_MISSING',
          items: [
            {
              itemId: added.body.items[0].id,
              productName: 'Croquetas',
              variantName: null,
            },
          ],
        });
      });

      it('a custom price on an unpriced variant is charged as before (no LINE_PRICE_MISSING)', async () => {
        const s = await shop();
        const p = await variantProduct(s, {
          parentPublic: 0,
          variantPublic: 0,
        });
        const saleId = await draft(s);
        const added = await addItem(s, saleId, p);
        const itemId = added.body.items[0].id as string;
        const priced = await request(server())
          .patch(`/sales/drafts/${saleId}/items/${itemId}/price`)
          .set('Authorization', `Bearer ${s.member.token}`)
          .send({ customPriceCents: 5_000 });
        expect(priced.status).toBe(200);

        const res = await charge(s, saleId, cash(5_000));
        expect(res.status).toBe(201);
        expect(res.body.totalCents).toBe(5_000);
      });

      it('S5 — a $0.00 custom line still needs the zero-total approval, and charges with it', async () => {
        const s = await shop();
        const productId = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        await prisma.saleItem.create({
          data: {
            tenantId: s.tenantId,
            saleId,
            productId,
            productName: 'Croquetas',
            quantity: 1,
            unitPriceCents: 0,
            priceSource: 'CUSTOM',
            customPriceCents: 0,
          },
        });

        const refused = await charge(s, saleId, cash(0));
        expect(refused.status).toBe(422);
        expect(refused.body.error).toBe('ZERO_TOTAL_APPROVAL_REQUIRED');

        const manager = await world.member(s.tenantId, 'Gerente ZP', []);
        const approved = await charge(s, saleId, {
          ...cash(0),
          reason: 'Cortesía',
          approval: { approverUserId: manager.userId, pin: MANAGER_PIN },
        });
        expect(approved.status).toBe(201);
        expect(approved.body.totalCents).toBe(0);
      });

      it('manager-approval reference: an inheriting variant is gated against the parent price; an unpriced one is not gated', async () => {
        thresholdPercent = 10;
        const s = await shop();
        const inherits = await variantProduct(s, {
          name: 'Hereda',
          parentPublic: 38_900,
          variantPublic: 0,
        });
        const unpriced = await variantProduct(s, {
          name: 'Sin precio',
          parentPublic: 0,
          variantPublic: 0,
        });
        const saleId = await draft(s);
        await addItem(s, saleId, inherits);
        const added = await addItem(s, saleId, unpriced);
        const idOf = (productId: string) =>
          added.body.items.find(
            (i: { productId: string }) => i.productId === productId,
          ).id as string;

        const gated = await request(server())
          .patch(
            `/sales/drafts/${saleId}/items/${idOf(inherits.productId)}/price`,
          )
          .set('Authorization', `Bearer ${s.member.token}`)
          .send({ customPriceCents: 20_000 });
        expect(gated.status).toBe(422);
        expect(gated.body).toMatchObject({
          error: 'APPROVAL_REQUIRED',
          referencePriceCents: 38_900,
        });

        const free = await request(server())
          .patch(
            `/sales/drafts/${saleId}/items/${idOf(unpriced.productId)}/price`,
          )
          .set('Authorization', `Bearer ${s.member.token}`)
          .send({ customPriceCents: 1_000 });
        expect(free.status).toBe(200);
      });

      it('bot price preview (shared resolver): a priced variant keeps its price, an unpriced one takes the parent price', async () => {
        const s = await shop();
        const own = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 50_000,
        });
        const inherits = await variantProduct(s, {
          parentPublic: 38_900,
          variantPublic: 0,
        });
        const cls = app.get(ClsService) as ClsService<TenantClsStore>;
        const sales = app.get(SalesService);
        const preview = await cls.run(async () => {
          cls.set('tenantId', s.tenantId);
          cls.set('userId', s.member.userId);
          cls.set('isSuperAdmin', false);
          return sales.previewBotPricing({
            customerId: null,
            items: [own, inherits].map((p) => ({
              productId: p.productId,
              variantId: p.variantId,
              quantity: 1,
              unitPriceCents: 1,
            })),
          } as never);
        });
        expect(preview.items.map((i) => i.unitPriceCents)).toEqual([
          50_000, 38_900,
        ]);
      });
    });
  },
);
