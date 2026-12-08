/**
 * pos-sale-ux-fixes (S1–S3) — PostgreSQL integration with the REAL
 * promotion engine (PosEvaluatePromotionsUseCase + PrismaPromotionRepository),
 * the real ProductsService price resolver and the real PrismaSaleRepository.
 *
 * - S1: every POS draft read (`getDraft` → findDraftResponseById,
 *   `getUserDrafts` → findDraftResponsesByUserId) attributes the discount:
 *   per-line `appliedPromotion` (title = the promotion row title), BXGY
 *   reward, `appliedOrderPromotion`, `unattributedDiscountCents`.
 * - S2: assign a registered customer → REGISTERED_ONLY 5% order promotion
 *   applies and the customer's list is seeded → clear the customer → the
 *   promotion is gone, the list is back to the default, persisted.
 * - S3: a non-PUBLICO list price of 0 falls back to PUBLICO on reprice and
 *   in charge validation; the chatbot preview (shared resolver) keeps a real
 *   customer-list price and falls back to PUBLICO for a 0 one.
 * - S4: the S3 fallback leaves a persisted `items[].priceFallback` marker
 *   (requested / used list names) on DRAFT reads, cleared by a real price.
 *
 * Every test owns a fresh tenant (no truncation of shared rows).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import type { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SalesService } from './sales.service';
import { ProductsService } from '../products/products.service';
import { PrismaPromotionRepository } from '../promotions/infrastructure/prisma-promotion.repository';
import { PosEvaluatePromotionsUseCase } from '../promotions/application/pos-evaluate-promotions.use-case';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb(
  'POS sale pricing transparency (PostgreSQL, real engine + resolver)',
  () => {
    let db: PrismaClient;
    let cls: ClsService<TenantClsStore>;
    let sales: SalesService;
    let saleRepo: PrismaSaleRepository;
    let publicListId: string;
    const ownedTenants: string[] = [];
    const ownedGlobalLists: string[] = [];

    beforeAll(async () => {
      normalizeTestDatabaseUrl(
        process.env.DATABASE_URL,
        '[pos-sale-pricing-transparency]',
      );
      db = new PrismaClient();
      cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
      // SAFETY: TenantPrismaService only needs the root Prisma client API.
      const tenantPrisma = new TenantPrismaService(db as PrismaService, cls);
      // SAFETY: only catalog/stock/price reads through `tenantPrisma` run.
      const products = new ProductsService(
        undefined as never,
        db as PrismaService,
        undefined as never,
        tenantPrisma,
        undefined as never,
        { expiredLotQuantity: () => Promise.resolve(0) } as never,
      );
      const engine = new PosEvaluatePromotionsUseCase(
        new PrismaPromotionRepository(tenantPrisma),
      );
      saleRepo = new PrismaSaleRepository(tenantPrisma);
      sales = new SalesService(
        saleRepo,
        products,
        { emit: () => true } as never,
        undefined as never,
        tenantPrisma,
        undefined,
        engine,
        undefined as never,
        undefined as never,
      );

      const existingDefault = await db.globalPriceList.findFirst({
        where: { isDefault: true },
      });
      if (existingDefault) {
        publicListId = existingDefault.id;
      } else {
        const created = await db.globalPriceList.create({
          data: { name: `PUBLICO-s3-${randomUUID()}`, isDefault: true },
        });
        ownedGlobalLists.push(created.id);
        publicListId = created.id;
      }
    });

    afterAll(async () => {
      for (const tenantId of ownedTenants) {
        await db.tenant.deleteMany({ where: { id: tenantId } });
      }
      await db.globalPriceList.deleteMany({
        where: { id: { in: ownedGlobalLists } },
      });
      await db.$disconnect();
    });

    async function fixture() {
      const tenantId = randomUUID();
      const cashierId = randomUUID();
      ownedTenants.push(tenantId);
      await db.tenant.create({
        data: { id: tenantId, name: 'POS pricing proof', slug: tenantId },
      });
      await db.user.create({
        data: {
          id: cashierId,
          name: 'Cajero',
          email: `${cashierId}@pos-pricing.invalid`,
          hashedPassword: 'not-a-login-hash',
        },
      });
      const mayoreo = await db.globalPriceList.create({
        data: { name: `Mayoreo ${randomUUID()}` },
      });
      ownedGlobalLists.push(mayoreo.id);

      /** POS product with a PUBLICO price and an optional Mayoreo row. */
      const product = async (
        name: string,
        publicCents: number,
        mayoreoCents?: number,
      ) => {
        const row = await db.product.create({
          data: { tenantId, name, sellInPos: true, useStock: false },
        });
        await db.priceList.create({
          data: {
            tenantId,
            productId: row.id,
            globalPriceListId: publicListId,
            priceCents: publicCents,
          },
        });
        if (mayoreoCents !== undefined) {
          await db.priceList.create({
            data: {
              tenantId,
              productId: row.id,
              globalPriceListId: mayoreo.id,
              priceCents: mayoreoCents,
            },
          });
        }
        return row.id;
      };

      const run = <T>(work: () => Promise<T>): Promise<T> =>
        cls.runWith({ tenantId, userId: cashierId, isSuperAdmin: false }, work);

      const draft = async () => {
        const saleId = randomUUID();
        await db.sale.create({
          data: { id: saleId, tenantId, userId: cashierId, status: 'DRAFT' },
        });
        return saleId;
      };

      const addItem = (saleId: string, productId: string, quantity = 1) =>
        run(() =>
          sales.addItem(saleId, cashierId, {
            productId,
            variantId: null,
            quantity,
          } as never),
        );

      return {
        tenantId,
        cashierId,
        mayoreoId: mayoreo.id,
        mayoreoName: mayoreo.name,
        product,
        run,
        draft,
        addItem,
      };
    }

    // ───────────────────────────────── S1 ─────────────────────────────────

    it('S1 — draft reads attribute a line promotion, a BXGY reward and the order promotion (titles from the promotion rows)', async () => {
      const f = await fixture();
      const croqueta = await f.product('Croqueta', 1_000);
      const juguete = await f.product('Juguete', 500);
      const plain = await f.product('Arena', 300);
      const linePromo = await db.promotion.create({
        data: {
          tenantId: f.tenantId,
          title: '10% en croquetas',
          type: 'PRODUCT_DISCOUNT',
          method: 'AUTOMATIC',
          discountType: 'PERCENTAGE',
          discountValue: 10,
          appliesTo: 'PRODUCTS',
          targetItems: {
            create: {
              tenantId: f.tenantId,
              targetType: 'PRODUCTS',
              targetId: croqueta,
            },
          },
        },
      });
      const bxgyPromo = await db.promotion.create({
        data: {
          tenantId: f.tenantId,
          title: '2x1 en juguetes',
          type: 'BUY_X_GET_Y',
          method: 'AUTOMATIC',
          appliesTo: 'PRODUCTS',
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 100,
          targetItems: {
            create: {
              tenantId: f.tenantId,
              targetType: 'PRODUCTS',
              targetId: juguete,
            },
          },
        },
      });
      const orderPromo = await db.promotion.create({
        data: {
          tenantId: f.tenantId,
          title: 'Buen Fin 10%',
          type: 'ORDER_DISCOUNT',
          method: 'AUTOMATIC',
          discountType: 'PERCENTAGE',
          discountValue: 10,
        },
      });
      const saleId = await f.draft();
      await f.addItem(saleId, croqueta, 2);
      await f.addItem(saleId, juguete, 2);
      await f.addItem(saleId, plain, 1);

      const single = await f.run(() => sales.getDraft(saleId, f.cashierId));
      const [listed] = await f.run(() => sales.getUserDrafts(f.cashierId));

      for (const response of [single, listed]) {
        const byProduct = (id: string) =>
          response.items.find((i) => i.productId === id)!;
        expect(byProduct(croqueta).appliedPromotion).toEqual({
          promotionId: linePromo.id,
          title: '10% en croquetas',
          discountCents: 200, // (1000 − 900) × 2
          method: 'AUTOMATIC',
        });
        expect(byProduct(juguete).appliedPromotion).toEqual({
          promotionId: bxgyPromo.id,
          title: '2x1 en juguetes',
          discountCents: 500, // one free unit
          method: 'AUTOMATIC',
        });
        expect(byProduct(plain).appliedPromotion).toBeNull();
        // post-line 1800 + 500 + 300 = 2600 → 10% = 260
        expect(response.appliedOrderPromotion).toEqual({
          promotionId: orderPromo.id,
          discountType: 'percentage',
          discountValue: 10,
          discountAmountCents: 260,
          discountTitle: 'Buen Fin 10%',
          method: 'AUTOMATIC',
        });
        expect(response.discountCents).toBe(200 + 500 + 260);
        expect(response.unattributedDiscountCents).toBe(0);
      }
    });

    // ─────────────────────── pos-manager-approval S9 ───────────────────────

    it('S9 — opted-in manual promotions (order + line) read MANUAL after reload; an automatic one AUTOMATIC', async () => {
      const f = await fixture();
      const croqueta = await f.product('Croqueta', 1_000);
      const juguete = await f.product('Juguete', 500);
      const autoLine = await db.promotion.create({
        data: {
          tenantId: f.tenantId,
          title: '10% en croquetas',
          type: 'PRODUCT_DISCOUNT',
          method: 'AUTOMATIC',
          discountType: 'PERCENTAGE',
          discountValue: 10,
          appliesTo: 'PRODUCTS',
          targetItems: {
            create: {
              tenantId: f.tenantId,
              targetType: 'PRODUCTS',
              targetId: croqueta,
            },
          },
        },
      });
      const manualLine = await db.promotion.create({
        data: {
          tenantId: f.tenantId,
          title: 'Juguete 20% (manual)',
          type: 'PRODUCT_DISCOUNT',
          method: 'MANUAL',
          discountType: 'PERCENTAGE',
          discountValue: 20,
          appliesTo: 'PRODUCTS',
          targetItems: {
            create: {
              tenantId: f.tenantId,
              targetType: 'PRODUCTS',
              targetId: juguete,
            },
          },
        },
      });
      const manualOrder = await db.promotion.create({
        data: {
          tenantId: f.tenantId,
          title: 'Cortesía gerente $1',
          type: 'ORDER_DISCOUNT',
          method: 'MANUAL',
          discountType: 'FIXED',
          discountValue: 100,
        },
      });
      const saleId = await f.draft();
      await f.addItem(saleId, croqueta, 1);
      await f.addItem(saleId, juguete, 1);
      await f.run(() =>
        sales.applyManualPromotion(saleId, f.cashierId, manualLine.id),
      );
      await f.run(() =>
        sales.applyManualPromotion(saleId, f.cashierId, manualOrder.id),
      );

      const single = await f.run(() => sales.getDraft(saleId, f.cashierId));
      const [listed] = await f.run(() => sales.getUserDrafts(f.cashierId));
      const reloaded = (await f.run(() =>
        saleRepo.findById(saleId),
      ))!.toResponse();

      for (const response of [single, listed, reloaded]) {
        const byProduct = (id: string) =>
          response.items.find((i) => i.productId === id)!;
        expect(byProduct(croqueta).appliedPromotion).toMatchObject({
          promotionId: autoLine.id,
          method: 'AUTOMATIC',
        });
        expect(byProduct(juguete).appliedPromotion).toMatchObject({
          promotionId: manualLine.id,
          method: 'MANUAL',
        });
        expect(response.appliedOrderPromotion).toMatchObject({
          promotionId: manualOrder.id,
          method: 'MANUAL',
        });
      }
    });

    // ───────────────────────────────── S2 ─────────────────────────────────

    it('S2 — clearing a registered customer drops the REGISTERED_ONLY order promotion and the customer-seeded list (persisted)', async () => {
      const f = await fixture();
      const croqueta = await f.product('Croqueta', 10_000, 8_000);
      const welcome = await db.promotion.create({
        data: {
          tenantId: f.tenantId,
          title: 'Regalo de bienvenida',
          type: 'ORDER_DISCOUNT',
          method: 'AUTOMATIC',
          customerScope: 'REGISTERED_ONLY',
          discountType: 'PERCENTAGE',
          discountValue: 5,
        },
      });
      const customer = await db.customer.create({
        data: {
          tenantId: f.tenantId,
          firstName: 'Rosa',
          lastName: 'Pérez',
          globalPriceListId: f.mayoreoId,
        },
      });
      const saleId = await f.draft();
      await f.addItem(saleId, croqueta);

      const assigned = await f.run(() =>
        sales.assignCustomer(saleId, f.cashierId, {
          customerId: customer.id,
        } as never),
      );
      expect(assigned!.globalPriceListId).toBe(f.mayoreoId);
      expect(assigned!.items[0].unitPriceCents).toBe(8_000);
      expect(assigned!.appliedOrderPromotion).toMatchObject({
        promotionId: welcome.id,
        discountAmountCents: 400,
      });

      await f.run(() => sales.clearCustomer(saleId, f.cashierId));

      const cleared = await f.run(() => sales.getDraft(saleId, f.cashierId));
      expect(cleared.customerId).toBeNull();
      expect(cleared.globalPriceListId).toBeNull(); // null = default PUBLICO
      expect(cleared.appliedOrderPromotion).toBeNull();
      expect(cleared.items[0].unitPriceCents).toBe(10_000);
      expect(cleared.discountCents).toBe(0);
      expect(cleared.totalCents).toBe(10_000);
      const row = await db.sale.findUnique({
        where: { id: saleId },
        include: { appliedPromotion: true },
      });
      expect(row).toMatchObject({
        customerId: null,
        globalPriceListId: null,
        priceListExplicitlySet: false,
        appliedPromotion: null,
      });
      // Reload equals the response.
      const reloaded = await f.run(() => saleRepo.findById(saleId));
      expect(reloaded!.toResponse()).toMatchObject({
        globalPriceListId: null,
        appliedOrderPromotion: null,
        totalCents: 10_000,
      });
    });

    it('D14 — an ARCHIVED customer cannot be assigned to a draft (CUSTOMER_ARCHIVED); once restored it can', async () => {
      const f = await fixture();
      const customer = await db.customer.create({
        data: {
          tenantId: f.tenantId,
          firstName: 'Archivada',
          archivedAt: new Date('2026-12-05T18:00:00.000Z'),
        },
      });
      const saleId = await f.draft();

      await expect(
        f.run(() =>
          sales.assignCustomer(saleId, f.cashierId, {
            customerId: customer.id,
          } as never),
        ),
      ).rejects.toMatchObject({ code: 'CUSTOMER_ARCHIVED' });
      const untouched = await db.sale.findUniqueOrThrow({
        where: { id: saleId },
      });
      expect(untouched.customerId).toBeNull();

      await db.customer.update({
        where: { id: customer.id },
        data: { archivedAt: null },
      });
      await f.run(() =>
        sales.assignCustomer(saleId, f.cashierId, {
          customerId: customer.id,
        } as never),
      );
      const assigned = await db.sale.findUniqueOrThrow({
        where: { id: saleId },
      });
      expect(assigned.customerId).toBe(customer.id);
    });

    it('S2 — clearing the customer keeps a list the cashier chose explicitly', async () => {
      const f = await fixture();
      const croqueta = await f.product('Croqueta', 10_000, 8_000);
      const customer = await db.customer.create({
        data: { tenantId: f.tenantId, firstName: 'Rosa' },
      });
      const saleId = await f.draft();
      await f.addItem(saleId, croqueta);
      await f.run(() =>
        sales.setSalePriceList(saleId, f.cashierId, {
          globalPriceListId: f.mayoreoId,
        }),
      );
      await f.run(() =>
        sales.assignCustomer(saleId, f.cashierId, {
          customerId: customer.id,
        } as never),
      );

      await f.run(() => sales.clearCustomer(saleId, f.cashierId));

      const cleared = await f.run(() => sales.getDraft(saleId, f.cashierId));
      expect(cleared.globalPriceListId).toBe(f.mayoreoId);
      expect(cleared.items[0].unitPriceCents).toBe(8_000);
    });

    // ───────────────────────────────── S3 ─────────────────────────────────

    it('S3 — switching to Mayoreo: a 0 Mayoreo price falls back to PUBLICO, a real one is kept, a custom price is untouched; charge validation agrees', async () => {
      const f = await fixture();
      const sinPrecio = await f.product('Sin precio mayoreo', 1_500, 0);
      const conPrecio = await f.product('Con precio mayoreo', 1_200, 900);
      const custom = await f.product('Precio manual', 1_100, 0);
      const saleId = await f.draft();
      await f.addItem(saleId, sinPrecio);
      await f.addItem(saleId, conPrecio);
      const withCustom = await f.addItem(saleId, custom);
      const customItem = withCustom.items.find((i) => i.productId === custom)!;
      await f.run(() =>
        sales.overrideItemPrice(
          saleId,
          customItem.id,
          { customPriceCents: 4_321 } as never,
          f.cashierId,
        ),
      );

      const switched = await f.run(() =>
        sales.setSalePriceList(saleId, f.cashierId, {
          globalPriceListId: f.mayoreoId,
        }),
      );

      const byProduct = (id: string) =>
        switched!.items.find((i) => i.productId === id)!;
      expect(byProduct(sinPrecio).unitPriceCents).toBe(1_500);
      expect(byProduct(conPrecio).unitPriceCents).toBe(900);
      expect(byProduct(custom)).toMatchObject({
        unitPriceCents: 4_321,
        priceSource: 'custom',
      });

      // Charge validation resolves the same expected base for every
      // non-custom line (the check `chargeDraft` runs before charging).
      const internals = sales as unknown as {
        resolveChargeValidationPrice(
          item: unknown,
          sale: unknown,
        ): Promise<number>;
      };
      const validate = (item: unknown, sale: unknown): Promise<number> =>
        internals.resolveChargeValidationPrice(item, sale);
      const reloaded = await f.run(() => saleRepo.findById(saleId));
      for (const item of reloaded!.items) {
        if (item.priceSource === 'custom') continue;
        await expect(f.run(() => validate(item, reloaded))).resolves.toBe(
          item.prePriceCentsBeforeDiscount ?? item.unitPriceCents,
        );
      }
    });

    it('S3 — the chatbot price preview (same resolver) keeps a real customer-list price and quotes PUBLICO for a 0 one', async () => {
      const f = await fixture();
      const conPrecio = await f.product('Con precio mayoreo', 1_000, 800);
      const sinPrecio = await f.product('Sin precio mayoreo', 1_000, 0);
      const customer = await db.customer.create({
        data: {
          tenantId: f.tenantId,
          firstName: 'Rosa',
          globalPriceListId: f.mayoreoId,
        },
      });

      const preview = await f.run(() =>
        sales.previewBotPricing({
          customerId: customer.id,
          items: [
            {
              productId: conPrecio,
              variantId: null,
              quantity: 1,
              unitPriceCents: 1,
            },
            {
              productId: sinPrecio,
              variantId: null,
              quantity: 1,
              unitPriceCents: 1,
            },
          ],
        }),
      );

      expect(preview.items.map((i) => i.unitPriceCents)).toEqual([800, 1_000]);
    });

    // ───────────────────────────────── S4 ─────────────────────────────────

    it('S4 — a 0 list price sets priceFallback (names, persisted, every draft read); a real price clears it', async () => {
      const f = await fixture();
      const publicName = (
        await db.globalPriceList.findUniqueOrThrow({
          where: { id: publicListId },
        })
      ).name;
      const especial = await db.globalPriceList.create({
        data: { name: `Especial ${randomUUID()}` },
      });
      ownedGlobalLists.push(especial.id);
      const sinPrecio = await f.product('Sin precio mayoreo', 1_500, 0);
      const conPrecio = await f.product('Con precio mayoreo', 1_200, 900);
      await db.priceList.create({
        data: {
          tenantId: f.tenantId,
          productId: sinPrecio,
          globalPriceListId: especial.id,
          priceCents: 1_300,
        },
      });
      const saleId = await f.draft();
      const added = await f.addItem(saleId, sinPrecio);
      await f.addItem(saleId, conPrecio);
      expect(added.items[0].priceFallback).toBeNull();

      const switched = await f.run(() =>
        sales.setSalePriceList(saleId, f.cashierId, {
          globalPriceListId: f.mayoreoId,
        }),
      );
      const expected = {
        requestedPriceListId: f.mayoreoId,
        requestedPriceListName: f.mayoreoName,
        usedPriceListName: publicName,
      };
      const single = await f.run(() => sales.getDraft(saleId, f.cashierId));
      const [listed] = await f.run(() => sales.getUserDrafts(f.cashierId));
      for (const response of [switched!, single, listed]) {
        const byProduct = (id: string) =>
          response.items.find((i) => i.productId === id)!;
        expect(byProduct(sinPrecio).unitPriceCents).toBe(1_500);
        expect(byProduct(sinPrecio).priceFallback).toEqual(expected);
        expect(byProduct(conPrecio).unitPriceCents).toBe(900);
        expect(byProduct(conPrecio).priceFallback).toBeNull();
      }
      const row = await db.saleItem.findFirstOrThrow({
        where: { saleId, productId: sinPrecio },
      });
      expect(row).toMatchObject({
        priceFallbackRequestedListId: f.mayoreoId,
        priceFallbackUsedListId: publicListId,
      });
      // A later unrelated mutation (quantity) keeps it.
      const bumped = await f.run(() =>
        sales.updateItemQuantity(saleId, f.cashierId, row.id, {
          quantity: 2,
        } as never),
      );
      expect(
        bumped.items.find((i) => i.productId === sinPrecio)!.priceFallback,
      ).toEqual(expected);

      // Switch to a list with a real price → cleared, persisted.
      await f.run(() =>
        sales.setSalePriceList(saleId, f.cashierId, {
          globalPriceListId: especial.id,
        }),
      );
      const real = await f.run(() => sales.getDraft(saleId, f.cashierId));
      const line = real.items.find((i) => i.productId === sinPrecio)!;
      expect(line.unitPriceCents).toBe(1_300);
      expect(line.priceFallback).toBeNull();
      expect(
        await db.saleItem.findFirstOrThrow({
          where: { saleId, productId: sinPrecio },
        }),
      ).toMatchObject({
        priceFallbackRequestedListId: null,
        priceFallbackUsedListId: null,
      });

      // Back to Mayoreo (marked again), then no list → cleared.
      await f.run(() =>
        sales.setSalePriceList(saleId, f.cashierId, {
          globalPriceListId: f.mayoreoId,
        }),
      );
      const cleared = await f.run(() =>
        sales.setSalePriceList(saleId, f.cashierId, {
          globalPriceListId: null,
        }),
      );
      expect(
        cleared!.items.find((i) => i.productId === sinPrecio)!.priceFallback,
      ).toBeNull();
    });

    it('S4 — a per-item override list without a price marks the override list; a custom price clears it', async () => {
      const f = await fixture();
      const publicName = (
        await db.globalPriceList.findUniqueOrThrow({
          where: { id: publicListId },
        })
      ).name;
      const sinPrecio = await f.product('Sin precio mayoreo', 1_500, 0);
      const mayoreoRow = await db.priceList.findFirstOrThrow({
        where: { productId: sinPrecio, globalPriceListId: f.mayoreoId },
      });
      const saleId = await f.draft();
      const added = await f.addItem(saleId, sinPrecio);
      const itemId = added.items[0].id;

      const overridden = await f.run(() =>
        sales.overrideItemPrice(
          saleId,
          itemId,
          { priceListId: mayoreoRow.id } as never,
          f.cashierId,
        ),
      );
      expect(overridden.items[0]).toMatchObject({
        unitPriceCents: 1_500,
        appliedPriceListId: mayoreoRow.id,
        priceFallback: {
          requestedPriceListId: f.mayoreoId,
          requestedPriceListName: f.mayoreoName,
          usedPriceListName: publicName,
        },
      });
      const reloaded = await f.run(() => sales.getDraft(saleId, f.cashierId));
      expect(reloaded.items[0].priceFallback).toEqual(
        overridden.items[0].priceFallback,
      );

      const custom = await f.run(() =>
        sales.overrideItemPrice(
          saleId,
          itemId,
          { customPriceCents: 1_111 } as never,
          f.cashierId,
        ),
      );
      expect(custom.items[0].priceFallback).toBeNull();
      const afterCustom = await f.run(() =>
        sales.getDraft(saleId, f.cashierId),
      );
      expect(afterCustom.items[0].priceFallback).toBeNull();
    });

    // Verifier follow-up — charge validation vs. repricing.
    const chargeValidation = () => {
      const internals = sales as unknown as {
        resolveChargeValidationPrice(
          item: unknown,
          sale: unknown,
        ): Promise<number>;
      };
      return (item: unknown, sale: unknown): Promise<number> =>
        internals.resolveChargeValidationPrice(item, sale);
    };

    it('S3 follow-up — without a sale list, a PUBLICO quantity tier priced by repricing is what charge validation expects', async () => {
      const f = await fixture();
      const croqueta = await f.product('Croqueta', 1_000);
      const publicRow = await db.priceList.findFirstOrThrow({
        where: { productId: croqueta, globalPriceListId: publicListId },
      });
      await db.tierPrice.create({
        data: {
          tenantId: f.tenantId,
          priceListId: publicRow.id,
          minQuantity: 5,
          priceCents: 800,
        },
      });
      const saleId = await f.draft();
      const added = await f.addItem(saleId, croqueta, 5);
      expect(added.items[0].unitPriceCents).toBe(800);

      const reloaded = await f.run(() => saleRepo.findById(saleId));
      await expect(
        f.run(() => chargeValidation()(reloaded!.items[0], reloaded)),
      ).resolves.toBe(800);
    });

    // zero-price-lines / S6 — the line stays at $0.00 and the charge
    // validation resolves NO price (null), which the charge reports as
    // 422 LINE_PRICE_MISSING (asserted through HTTP in
    // zero-price-lines.integration.spec.ts, T1 review R3-004).
    it('S3 follow-up — a product with no PUBLICO row (only a 0 Mayoreo row) stays at $0.00 in Mayoreo and charge validation resolves no price (null)', async () => {
      const f = await fixture();
      const product = await db.product.create({
        data: {
          tenantId: f.tenantId,
          name: 'Sin PUBLICO',
          sellInPos: true,
          useStock: false,
        },
      });
      await db.priceList.create({
        data: {
          tenantId: f.tenantId,
          productId: product.id,
          globalPriceListId: f.mayoreoId,
          priceCents: 0,
        },
      });
      const saleId = await f.draft();
      await f.addItem(saleId, product.id);
      await f.run(() =>
        sales.setSalePriceList(saleId, f.cashierId, {
          globalPriceListId: f.mayoreoId,
        }),
      );

      const reloaded = await f.run(() => saleRepo.findById(saleId));
      expect(reloaded!.items[0].unitPriceCents).toBe(0);
      await expect(
        f.run(() => chargeValidation()(reloaded!.items[0], reloaded)),
      ).resolves.toBeNull();
    });
  },
);
