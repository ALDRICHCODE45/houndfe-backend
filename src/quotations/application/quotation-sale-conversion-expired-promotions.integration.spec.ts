/**
 * audit-decisions-r2 / T2 (S5) — quotation → sale when a promotion the quote
 * applied has EXPIRED since (PostgreSQL, REAL promotion engine).
 *
 *   - no flag + expired promotion(s) → EXPIRED_PROMOTIONS
 *     ({ promotions: [{ promotionId, title, expiredAt }] }); nothing written
 *     (no sale, quotation untouched, idempotency slot rolled back);
 *   - honorExpiredPromotions: true  → the sale keeps the quoted discounts and
 *     totals the quote EXACTLY (line promotion and ORDER promotion);
 *   - honorExpiredPromotions: false → the expired discounts are dropped and the
 *     sale is priced without them (the non-expired ones are kept);
 *   - no expired promotion → previous behavior whatever the flag says.
 *
 * FE numbers: one $689.00 item, a 10% line promotion and a 10% ORDER promotion
 * (689.00 − 68.90 = 620.10; − 62.01 = 558.09).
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
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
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

const ITEM_CENTS = 68_900;
const LINE_ONLY_TOTAL = 62_010; // 689.00 − 68.90
const BOTH_TOTAL = 55_809; // 620.10 − 62.01
const ORDER_DISCOUNT = 6_201;
const LINE_TITLE = "10% en croquetas Hill's";
const ORDER_TITLE = 'Buen Fin 10%';

describeDb(
  'Quotation → sale with expired quoted promotions (PostgreSQL, real engine)',
  () => {
    let db: PrismaClient;
    let cls: ClsService<TenantClsStore>;
    let conversion: QuotationSaleConversionService;
    let sales: SalesService;
    let saleRepo: PrismaSaleRepository;
    const ownedTenants: string[] = [];

    beforeAll(() => {
      normalizeTestDatabaseUrl(
        process.env.DATABASE_URL,
        '[quotation-sale-expired-promotions]',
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
      const quotations = new QuotationsService(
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

    /**
     * A quotation (DRAFT) quoting the item with the line promotion and, when
     * `withOrder`, the ORDER promotion — both active when quoted.
     */
    async function quotedFixture(options: { withOrder: boolean }) {
      const tenantId = randomUUID();
      const cashierId = randomUUID();
      ownedTenants.push(tenantId);
      await db.tenant.create({
        data: { id: tenantId, name: 'S5 expired promos', slug: tenantId },
      });
      await db.user.create({
        data: {
          id: cashierId,
          name: 'Cajero',
          email: `${cashierId}@quotation-expired-promos.invalid`,
          hashedPassword: 'not-a-login-hash',
        },
      });
      const product = await db.product.create({
        data: {
          tenantId,
          name: "Croqueta Hill's Science Diet Gato Adulto 1.8 kg",
          useStock: true,
          quantity: 10,
          ivaRate: 'IVA_16',
          chargeProductTaxes: true,
        },
      });
      const linePromotion = await db.promotion.create({
        data: {
          tenantId,
          title: LINE_TITLE,
          type: 'PRODUCT_DISCOUNT',
          method: 'AUTOMATIC',
          discountType: 'PERCENTAGE',
          discountValue: 10,
          appliesTo: 'PRODUCTS',
          targetItems: {
            create: { tenantId, targetType: 'PRODUCTS', targetId: product.id },
          },
        },
      });
      const orderPromotion = options.withOrder
        ? await db.promotion.create({
            data: {
              tenantId,
              title: ORDER_TITLE,
              type: 'ORDER_DISCOUNT',
              method: 'AUTOMATIC',
              discountType: 'PERCENTAGE',
              discountValue: 10,
            },
          })
        : null;
      const run = <T>(work: () => Promise<T>): Promise<T> =>
        cls.runWith({ tenantId, userId: cashierId, isSuperAdmin: false }, work);

      const sourceSaleId = randomUUID();
      await db.sale.create({
        data: {
          id: sourceSaleId,
          tenantId,
          userId: cashierId,
          status: 'DRAFT',
          items: {
            create: {
              tenantId,
              productId: product.id,
              productName: product.name,
              quantity: 1,
              unitPriceCents: ITEM_CENTS,
              priceSource: 'CUSTOM' as const,
              customPriceCents: ITEM_CENTS,
            },
          },
        },
      });
      if (orderPromotion) {
        await run(() =>
          sales.applyManualPromotion(
            sourceSaleId,
            cashierId,
            orderPromotion.id,
          ),
        );
      }
      const { quotation } = await run(() =>
        conversion.createFromSaleDraft(sourceSaleId, cashierId, {}, 'q-src'),
      );
      expect(quotation.totalCents).toBe(
        orderPromotion ? BOTH_TOTAL : LINE_ONLY_TOTAL,
      );

      /** Ends `promotionId` yesterday; returns the persisted end date. */
      const expire = async (promotionId: string): Promise<Date> => {
        const endDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
        await db.promotion.update({
          where: { id: promotionId },
          data: { endDate },
        });
        return endDate;
      };

      const salesCount = () => db.sale.count({ where: { tenantId } });
      const conversionSlots = () =>
        db.saleIdempotency.count({
          where: { tenantId, operation: 'quotation_to_sale' },
        });

      return {
        tenantId,
        cashierId,
        quotationId: quotation.id,
        linePromotionId: linePromotion.id,
        orderPromotionId: orderPromotion?.id ?? null,
        run,
        expire,
        salesCount,
        conversionSlots,
      };
    }

    async function captureError(work: () => Promise<unknown>) {
      try {
        await work();
      } catch (err) {
        return err;
      }
      throw new Error('expected the conversion to be rejected');
    }

    it('no flag + an expired line promotion → EXPIRED_PROMOTIONS with { promotionId, title, expiredAt }; nothing is written', async () => {
      const f = await quotedFixture({ withOrder: false });
      const endDate = await f.expire(f.linePromotionId);
      expect(await f.salesCount()).toBe(0);
      const readQuotation = () =>
        db.quotation.findUnique({
          where: { id: f.quotationId },
          include: { items: true, appliedOrderPromotion: true },
        });
      const before = await readQuotation();

      const err = await captureError(() =>
        f.run(() => conversion.convertToSale(f.quotationId, f.cashierId, 'c-1')),
      );

      expect(err).toBeInstanceOf(BusinessRuleViolationError);
      expect((err as BusinessRuleViolationError).code).toBe(
        'EXPIRED_PROMOTIONS',
      );
      expect((err as BusinessRuleViolationError).details).toEqual({
        promotions: [
          {
            promotionId: f.linePromotionId,
            title: LINE_TITLE,
            expiredAt: endDate.toISOString(),
          },
        ],
      });
      // No writes: no sale, quotation unchanged, idempotency slot released.
      expect(await f.salesCount()).toBe(0);
      expect(await f.conversionSlots()).toBe(0);
      const after = await readQuotation();
      expect(after).toEqual(before);
      expect(after).toMatchObject({
        status: 'DRAFT',
        convertedSaleId: null,
        convertedAt: null,
        sentAt: null,
      });
    });

    it('no flag + line AND order promotions expired → both listed (line first, then order)', async () => {
      const f = await quotedFixture({ withOrder: true });
      const lineEnd = await f.expire(f.linePromotionId);
      const orderEnd = await f.expire(f.orderPromotionId!);

      const err = await captureError(() =>
        f.run(() => conversion.convertToSale(f.quotationId, f.cashierId, 'c-2')),
      );

      expect((err as BusinessRuleViolationError).code).toBe(
        'EXPIRED_PROMOTIONS',
      );
      expect((err as BusinessRuleViolationError).details).toEqual({
        promotions: [
          {
            promotionId: f.linePromotionId,
            title: LINE_TITLE,
            expiredAt: lineEnd.toISOString(),
          },
          {
            promotionId: f.orderPromotionId,
            title: ORDER_TITLE,
            expiredAt: orderEnd.toISOString(),
          },
        ],
      });
      expect(await f.salesCount()).toBe(0);
    });

    it('a manually ended promotion counts as expired (expiredAt = when it was ended)', async () => {
      const f = await quotedFixture({ withOrder: false });
      const ended = await db.promotion.update({
        where: { id: f.linePromotionId },
        data: { manuallyEnded: true, status: 'ENDED' },
      });

      const err = await captureError(() =>
        f.run(() => conversion.convertToSale(f.quotationId, f.cashierId, 'c-3')),
      );

      expect((err as BusinessRuleViolationError).details).toEqual({
        promotions: [
          {
            promotionId: f.linePromotionId,
            title: LINE_TITLE,
            expiredAt: ended.updatedAt.toISOString(),
          },
        ],
      });
    });

    it('honorExpiredPromotions: true → the sale keeps the expired line discount and totals the quote exactly (620.10)', async () => {
      const f = await quotedFixture({ withOrder: false });
      await f.expire(f.linePromotionId);

      const { sale, quotation } = await f.run(() =>
        conversion.convertToSale(f.quotationId, f.cashierId, 'c-4', {
          honorExpiredPromotions: true,
        }),
      );

      expect(sale.totalCents).toBe(LINE_ONLY_TOTAL);
      expect(quotation.status).toBe('CONVERTED_TO_SALE');
      const reread = await f.run(() => saleRepo.findById(sale.id));
      expect(reread?.toResponse().totalCents).toBe(LINE_ONLY_TOTAL);
      expect(reread?.items[0]).toMatchObject({
        unitPriceCents: LINE_ONLY_TOTAL,
        discountAmountCents: ITEM_CENTS - LINE_ONLY_TOTAL,
        discountTitle: LINE_TITLE,
      });
    });

    it('honorExpiredPromotions: true → an expired ORDER promotion is kept too: the sale totals the quote exactly (558.09)', async () => {
      const f = await quotedFixture({ withOrder: true });
      await f.expire(f.orderPromotionId!);

      const { sale } = await f.run(() =>
        conversion.convertToSale(f.quotationId, f.cashierId, 'c-5', {
          honorExpiredPromotions: true,
        }),
      );

      expect(sale.totalCents).toBe(BOTH_TOTAL);
      const reread = await f.run(() => saleRepo.findById(sale.id));
      expect(reread?.toResponse().totalCents).toBe(BOTH_TOTAL);
    });

    it('honorExpiredPromotions: false → the expired line discount is dropped and the sale is priced without it (689.00)', async () => {
      const f = await quotedFixture({ withOrder: false });
      await f.expire(f.linePromotionId);

      const { sale, quotation } = await f.run(() =>
        conversion.convertToSale(f.quotationId, f.cashierId, 'c-6', {
          honorExpiredPromotions: false,
        }),
      );

      expect(sale.totalCents).toBe(ITEM_CENTS);
      expect(quotation.status).toBe('CONVERTED_TO_SALE');
      const reread = await f.run(() => saleRepo.findById(sale.id));
      expect(reread?.toResponse().totalCents).toBe(ITEM_CENTS);
      expect(reread?.items[0]).toMatchObject({
        unitPriceCents: ITEM_CENTS,
        discountAmountCents: null,
        promotionId: null,
      });
    });

    it('honorExpiredPromotions: false → only the expired ORDER promotion is dropped; the active line promotion stays (620.10)', async () => {
      const f = await quotedFixture({ withOrder: true });
      await f.expire(f.orderPromotionId!);

      const { sale } = await f.run(() =>
        conversion.convertToSale(f.quotationId, f.cashierId, 'c-7', {
          honorExpiredPromotions: false,
        }),
      );

      expect(sale.totalCents).toBe(LINE_ONLY_TOTAL);
      const reread = await f.run(() => saleRepo.findById(sale.id));
      expect(reread?.appliedOrderPromotion).toBeNull();
      expect(reread?.items[0]).toMatchObject({
        unitPriceCents: LINE_ONLY_TOTAL,
        promotionId: f.linePromotionId,
      });
    });

    it('honorExpiredPromotions: true + expired ORDER → the still-active line promotion is folded into the manual discount (not applied twice, nothing suppressed)', async () => {
      const f = await quotedFixture({ withOrder: true });
      await f.expire(f.orderPromotionId!);

      const { sale, suppressedPromotions } = await f.run(() =>
        conversion.convertToSale(f.quotationId, f.cashierId, 'c-9', {
          honorExpiredPromotions: true,
        }),
      );

      expect(sale.totalCents).toBe(BOTH_TOTAL);
      expect(suppressedPromotions).toEqual([]);
      const reread = await f.run(() => saleRepo.findById(sale.id));
      expect(reread?.appliedOrderPromotion).toBeNull();
      expect(reread?.items[0]).toMatchObject({ promotionId: null });
    });

    it('honorExpiredPromotions: false + expired line + active ORDER → the line discount is dropped and the order promotion (new base) is suppressed for the cashier to re-enable', async () => {
      const f = await quotedFixture({ withOrder: true });
      await f.expire(f.linePromotionId);

      const { sale, suppressedPromotions } = await f.run(() =>
        conversion.convertToSale(f.quotationId, f.cashierId, 'c-10', {
          honorExpiredPromotions: false,
        }),
      );

      expect(sale.totalCents).toBe(ITEM_CENTS);
      expect(suppressedPromotions).toEqual([
        { promotionId: f.orderPromotionId, title: ORDER_TITLE },
      ]);

      // Re-enabling computes the order promotion on the new base: 689.00 − 68.90.
      const reEnabled = await f.run(() =>
        sales.applyManualPromotion(sale.id, f.cashierId, f.orderPromotionId!),
      );
      expect(reEnabled.totalCents).toBe(ITEM_CENTS - 6_890);
    });

    it.each([undefined, true, false])(
      'no expired promotion → previous behavior (558.09, order promotion kept once) with honorExpiredPromotions = %s',
      async (flag) => {
        const f = await quotedFixture({ withOrder: true });

        const { sale, suppressedPromotions } = await f.run(() =>
          conversion.convertToSale(
            f.quotationId,
            f.cashierId,
            `c-8-${String(flag)}`,
            flag === undefined ? {} : { honorExpiredPromotions: flag },
          ),
        );

        expect(sale.totalCents).toBe(BOTH_TOTAL);
        expect(suppressedPromotions).toEqual([]);
        const reread = await f.run(() => saleRepo.findById(sale.id));
        expect(reread?.appliedOrderPromotion).toMatchObject({
          promotionId: f.orderPromotionId,
          discountAmountCents: ORDER_DISCOUNT,
        });
        expect(reread?.items[0]).toMatchObject({
          promotionId: f.linePromotionId,
          unitPriceCents: LINE_ONLY_TOTAL,
        });
      },
    );
  },
);
