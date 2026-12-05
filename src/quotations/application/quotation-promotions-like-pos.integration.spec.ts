/**
 * audit-fixes D16 / COT-02 («Que las apliquen igual que la caja») and
 * D18 / COT-13 («Descuento parcial hasta el cupo, con aviso») —
 * PostgreSQL integration with the REAL promotion engine.
 *
 * FE audit numbers (COT-02): «Premios Pedigree Dentastix» $158.95 +
 * «Ratón con catnip» $69.00 with an ADVANCED «buy Dentastix, get the mouse
 * at 50 %» → the mouse costs $34.50 on the quotation like at the counter;
 * an ORDER promotion «$50 desde $150» applies on the net subtotal.
 * COT-13: «Peine» $69.00 × 5 with a 20 % promotion that has 3 units left →
 * 3 units at −$13.80, warning with the remaining units.
 *
 * Every test owns a fresh tenant (no truncation of shared rows).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import type { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../../test/integration/setup/test-database-url';
import { PrismaQuotationRepository } from '../infrastructure/prisma-quotation.repository';
import { PrismaQuotationSaleConversionStore } from '../infrastructure/prisma-quotation-sale-conversion.store';
import { QuotationsService } from './quotations.service';
import { QuotationSaleConversionService } from './quotation-sale-conversion.service';
import { PrismaSaleRepository } from '../../sales/infrastructure/prisma-sale.repository';
import { SalesService } from '../../sales/sales.service';
import { ProductsService } from '../../products/products.service';
import { PrismaPromotionRepository } from '../../promotions/infrastructure/prisma-promotion.repository';
import { PosEvaluatePromotionsUseCase } from '../../promotions/application/pos-evaluate-promotions.use-case';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

const DENTASTIX = 15_895;
const RATON = 6_900;
const RATON_REWARD = 3_450; // 50 % of the mouse
const ORDER_OFF = 5_000;
// 158.95 + 69.00 − 34.50 = 193.45; − 50.00 = 143.45
const QUOTED_TOTAL = DENTASTIX + RATON - RATON_REWARD - ORDER_OFF;

describeDb(
  'Quotations apply promotions like the POS (PostgreSQL, real engine)',
  () => {
    let db: PrismaClient;
    let cls: ClsService<TenantClsStore>;
    let conversion: QuotationSaleConversionService;
    let quotations: QuotationsService;
    let sales: SalesService;
    let saleRepo: PrismaSaleRepository;
    const ownedTenants: string[] = [];

    beforeAll(() => {
      normalizeTestDatabaseUrl(
        process.env.DATABASE_URL,
        '[quotation-promotions-like-pos]',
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
      const quotationRepo = new PrismaQuotationRepository(tenantPrisma);
      saleRepo = new PrismaSaleRepository(tenantPrisma);
      quotations = new QuotationsService(
        quotationRepo,
        tenantPrisma,
        products,
        engine,
        { send: () => Promise.resolve(undefined) } as never,
      );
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
      conversion = new QuotationSaleConversionService(
        tenantPrisma,
        quotationRepo,
        saleRepo,
        quotations,
        sales,
        products,
        new PrismaQuotationSaleConversionStore(tenantPrisma),
      );
    });

    afterAll(async () => {
      for (const tenantId of ownedTenants) {
        await db.quotation.deleteMany({ where: { tenantId } });
        await db.tenant.deleteMany({ where: { id: tenantId } });
      }
      await db.$disconnect();
    });

    async function fixture() {
      const tenantId = randomUUID();
      const cashierId = randomUUID();
      ownedTenants.push(tenantId);
      await db.tenant.create({
        data: { id: tenantId, name: 'D16 quotation promos', slug: tenantId },
      });
      await db.user.create({
        data: {
          id: cashierId,
          name: 'Cajero',
          email: `${cashierId}@quotation-d16.invalid`,
          hashedPassword: 'not-a-login-hash',
        },
      });
      const product = (name: string) =>
        db.product.create({
          data: {
            tenantId,
            name,
            useStock: true,
            quantity: 50,
            ivaRate: 'IVA_16',
            chargeProductTaxes: true,
          },
        });
      const dentastix = await product('Premios Pedigree Dentastix');
      const raton = await product('Ratón con catnip');
      const peine = await product('Peine');
      const advanced = await db.promotion.create({
        data: {
          tenantId,
          title: 'Compra tu alimento y lleva un complemento a mitad de precio',
          type: 'ADVANCED',
          method: 'AUTOMATIC',
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 50,
          buyTargetType: 'PRODUCTS',
          getTargetType: 'PRODUCTS',
          targetItems: {
            create: [
              {
                tenantId,
                side: 'BUY',
                targetType: 'PRODUCTS',
                targetId: dentastix.id,
              },
              {
                tenantId,
                side: 'GET',
                targetType: 'PRODUCTS',
                targetId: raton.id,
              },
            ],
          },
        },
      });
      const order = await db.promotion.create({
        data: {
          tenantId,
          title: 'Audit Promo Pedido $50 desde $150',
          type: 'ORDER_DISCOUNT',
          method: 'AUTOMATIC',
          discountType: 'FIXED',
          discountValue: ORDER_OFF,
          minPurchaseAmountCents: 15_000,
        },
      });
      const capped = await db.promotion.create({
        data: {
          tenantId,
          title: 'Audit Promo Producto 20%',
          type: 'PRODUCT_DISCOUNT',
          method: 'AUTOMATIC',
          discountType: 'PERCENTAGE',
          discountValue: 20,
          appliesTo: 'PRODUCTS',
          maxProductUnits: 10,
          consumedProductUnits: 7,
          targetItems: {
            create: {
              tenantId,
              targetType: 'PRODUCTS',
              targetId: peine.id,
            },
          },
        },
      });
      const run = <T>(work: () => Promise<T>): Promise<T> =>
        cls.runWith({ tenantId, userId: cashierId, isSuperAdmin: false }, work);

      /** POS draft at cashier (sticky) prices, no discount. */
      const draftSale = async (
        lines: Array<{
          product: { id: string; name: string };
          cents: number;
          quantity?: number;
        }>,
      ) => {
        const saleId = randomUUID();
        await db.sale.create({
          data: {
            id: saleId,
            tenantId,
            userId: cashierId,
            status: 'DRAFT',
            items: {
              create: lines.map((line) => ({
                tenantId,
                productId: line.product.id,
                productName: line.product.name,
                quantity: line.quantity ?? 1,
                unitPriceCents: line.cents,
                priceSource: 'CUSTOM' as const,
                customPriceCents: line.cents,
              })),
            },
          },
        });
        return saleId;
      };

      return {
        cashierId,
        dentastix,
        raton,
        peine,
        advancedId: advanced.id,
        orderId: order.id,
        cappedId: capped.id,
        run,
        draftSale,
      };
    }

    it('COT-02: the quotation applies the ADVANCED reward and the ORDER promotion, persists them and the converted sale keeps them once', async () => {
      const f = await fixture();
      const sourceSaleId = await f.draftSale([
        { product: f.dentastix, cents: DENTASTIX },
        { product: f.raton, cents: RATON },
      ]);
      const { quotation, droppedAdjustments } = await f.run(() =>
        conversion.createFromSaleDraft(sourceSaleId, f.cashierId, {}, 'q-1'),
      );

      expect(droppedAdjustments).toEqual([]);
      expect(quotation.totalCents).toBe(QUOTED_TOTAL);
      const raton = quotation.items.find((i) => i.productId === f.raton.id)!;
      expect(raton).toMatchObject({
        unitPriceCents: RATON,
        discountAmountCents: RATON_REWARD,
        lineDiscountCents: RATON_REWARD,
        subtotalCents: RATON - RATON_REWARD,
        rewardKind: 'ADVANCED',
        rewardDiscountPercent: 50,
        rewardUnitCount: 1,
        promotionId: f.advancedId,
      });
      expect(quotation.appliedOrderPromotion).toMatchObject({
        promotionId: f.orderId,
        discountAmountCents: ORDER_OFF,
      });

      // Persisted: a re-read (COT-14 re-evaluation) changes nothing.
      const reread = await f.run(() => quotations.findOne(quotation.id));
      expect(reread.pricingRefreshed).toBe(false);
      expect(reread.totalCents).toBe(QUOTED_TOTAL);
      expect(reread.promotionNotices).toEqual([]);
      expect(
        reread.items.find((i) => i.productId === f.raton.id)?.rewardKind,
      ).toBe('ADVANCED');
      const ivaTotal = reread.ivaBreakdown.reduce(
        (sum, entry) => sum + entry.amountCents,
        0,
      );
      // IVA 16 % included in the discounted total 143.45 → ≈ 19.79.
      expect(
        Math.abs(ivaTotal - Math.round(QUOTED_TOTAL - QUOTED_TOTAL / 1.16)),
      ).toBeLessThanOrEqual(1);

      // Conversion: the sale opens at the quote with the SAME promotions,
      // applied once (no manual copy + promotion stacking).
      const { sale, suppressedPromotions } = await f.run(() =>
        conversion.convertToSale(quotation.id, f.cashierId, 's-1'),
      );
      expect(sale.totalCents).toBe(QUOTED_TOTAL);
      expect(suppressedPromotions).toEqual([]);
      const opened = await f.run(() => saleRepo.findById(sale.id));
      expect(opened?.toResponse().totalCents).toBe(QUOTED_TOTAL);
      expect(opened?.appliedOrderPromotion).toMatchObject({
        promotionId: f.orderId,
        discountAmountCents: ORDER_OFF,
      });
      const saleRaton = opened!.items.find((i) => i.productId === f.raton.id)!;
      expect(saleRaton.isBuyXGetYReward()).toBe(true);
      expect(saleRaton.promotionId).toBe(f.advancedId);
      expect(saleRaton.discountAmountCents).toBe(RATON_REWARD);
      expect(saleRaton.rewardKind).toBe('advanced');
    });

    it('COT-13 / D18 on the quotation: Peine × 5 with 3 units left → 3 discounted, warning', async () => {
      const f = await fixture();
      const sourceSaleId = await f.draftSale([
        { product: f.peine, cents: RATON, quantity: 5 },
      ]);
      const { quotation } = await f.run(() =>
        conversion.createFromSaleDraft(sourceSaleId, f.cashierId, {}, 'q-2'),
      );
      // 5 × 69.00 = 345.00 − 3 × 13.80 = 303.60 (≥ 150 → − 50.00 = 253.60)
      expect(quotation.items[0]).toMatchObject({
        unitPriceCents: RATON,
        rewardKind: 'CAPPED_DISCOUNT',
        rewardUnitCount: 3,
        cappedUnits: 2,
        lineDiscountCents: 4_140,
      });
      expect(quotation.totalCents).toBe(34_500 - 4_140 - ORDER_OFF);

      const read = await f.run(() => quotations.findOne(quotation.id));
      expect(read.promotionNotices).toEqual([
        {
          code: 'PROMOTION_CAPACITY_PARTIAL',
          promotionId: f.cappedId,
          title: 'Audit Promo Producto 20%',
          kind: 'PRODUCT_DISCOUNT',
          discountCents: 4_140,
          remainingUnits: 3,
          requestedUnits: 5,
          appliedUnits: 3,
        },
      ]);
    });

    describe('verify D1 / D2 — a non-divisible reward (R = 4 140 on 7 units) converts at EXACTLY the quoted total', () => {
      // Peine 69.00 × 7 with 3 units left at 20 % → R = 3 × 13.80 = 41.40
      // (not divisible by 7); 483.00 − 41.40 = 441.60 ≥ 150 → − 50.00.
      const QUOTE = 7 * RATON - 4_140 - ORDER_OFF;

      const quote = async (
        f: Awaited<ReturnType<typeof fixture>>,
        key: string,
      ) => {
        const sourceSaleId = await f.draftSale([
          { product: f.peine, cents: RATON, quantity: 7 },
        ]);
        const { quotation } = await f.run(() =>
          conversion.createFromSaleDraft(sourceSaleId, f.cashierId, {}, key),
        );
        expect(quotation.totalCents).toBe(QUOTE);
        expect(quotation.items[0]).toMatchObject({
          rewardKind: 'CAPPED_DISCOUNT',
          rewardUnitCount: 3,
          lineDiscountCents: 4_140,
        });
        return quotation;
      };

      it('D1: the capped discount is kept as the promotion and the sale total equals the quote', async () => {
        const f = await fixture();
        const quotation = await quote(f, 'q-d1');
        const { sale, suppressedPromotions } = await f.run(() =>
          conversion.convertToSale(quotation.id, f.cashierId, 's-d1'),
        );
        expect(sale.totalCents).toBe(QUOTE);
        expect(suppressedPromotions).toEqual([]);
        const opened = await f.run(() => saleRepo.findById(sale.id));
        expect(opened?.toResponse().totalCents).toBe(QUOTE);
        expect(opened!.items).toHaveLength(1);
        expect(opened!.items[0]).toMatchObject({
          quantity: 7,
          promotionId: f.cappedId,
          discountAmountCents: 4_140,
        });
      });

      it('D2: capacity gone before converting → exact manual fallback (3 discounted + 4 full), sale total still equals the quote', async () => {
        const f = await fixture();
        const quotation = await quote(f, 'q-d2');
        await db.promotion.update({
          where: { id: f.cappedId },
          data: { consumedProductUnits: 10 },
        });
        const { sale } = await f.run(() =>
          conversion.convertToSale(quotation.id, f.cashierId, 's-d2'),
        );
        expect(sale.totalCents).toBe(QUOTE);
        const opened = await f.run(() => saleRepo.findById(sale.id));
        expect(opened?.toResponse().totalCents).toBe(QUOTE);
        expect(
          opened!.items
            .map((i) => [i.quantity, i.unitPriceCents, i.promotionId])
            .sort((a, b) => Number(a[0]) - Number(b[0])),
        ).toEqual([
          [3, RATON - 1_380, null],
          [4, RATON, null],
        ]);
      });
    });

    it('COT-13 / D18 on the POS draft: quantity 3 → 20 % on every unit (unchanged); quantity 5 → 3 units discounted + aviso', async () => {
      const f = await fixture();
      const saleId = await f.draftSale([{ product: f.peine, cents: RATON }]);
      const draft = await f.run(() => saleRepo.findById(saleId));
      const itemId = draft!.items[0].id;

      const three = await f.run(() =>
        sales.updateItemQuantity(saleId, f.cashierId, itemId, { quantity: 3 }),
      );
      expect(three.items[0]).toMatchObject({
        quantity: 3,
        unitPriceCents: RATON - 1_380,
        promotionId: f.cappedId,
      });
      expect(three.promotionNotices).toEqual([]);

      const five = await f.run(() =>
        sales.updateItemQuantity(saleId, f.cashierId, itemId, { quantity: 5 }),
      );
      expect(five.items[0]).toMatchObject({
        quantity: 5,
        unitPriceCents: RATON,
        discountAmountCents: 4_140,
        promotionId: f.cappedId,
      });
      expect(five.promotionNotices).toEqual([
        {
          code: 'PROMOTION_CAPACITY_PARTIAL',
          promotionId: f.cappedId,
          title: 'Audit Promo Producto 20%',
          remainingUnits: 3,
          requestedUnits: 5,
          appliedUnits: 3,
        },
      ]);
      // Persisted and re-read: the same 3-of-5 saving.
      const reread = await f.run(() => saleRepo.findById(saleId));
      expect(reread?.previewTotals()).toMatchObject({
        subtotalCents: 34_500,
        totalCents: 34_500 - 4_140 - ORDER_OFF,
      });
    });
  },
);
