/**
 * pos-sale-ux-fixes / S3 (verifier defect 1) — PostgreSQL integration for
 * the quotation repricing default-list fallback, with the REAL
 * ProductsService price resolver, promotion engine and repositories.
 *
 * A quotation line whose new list has no usable price (a 0 non-PUBLICO
 * price, which `batchResolvePriceMap` omits) must be quoted from the
 * default (PUBLICO) list, tier-aware — not keep the price an older list
 * left on it, which conversion would then freeze as a fixed custom price.
 * A real list price is kept and a CUSTOM line is never touched.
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

const PUBLIC_CENTS = 1_500;
const PUBLIC_TIER_CENTS = 1_200; // PUBLICO tier from qty 5
const ESPECIAL_CENTS = 700; // the older list's price that must not stick
const QTY = 5;

describeDb(
  'Quotation repricing: a 0 list price falls back to PUBLICO (PostgreSQL, real resolver)',
  () => {
    let db: PrismaClient;
    let cls: ClsService<TenantClsStore>;
    let quotations: QuotationsService;
    let conversion: QuotationSaleConversionService;
    let saleRepo: PrismaSaleRepository;
    let publicListId: string;
    const ownedTenants: string[] = [];
    const ownedGlobalLists: string[] = [];

    beforeAll(async () => {
      normalizeTestDatabaseUrl(
        process.env.DATABASE_URL,
        '[quotation-list-fallback]',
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
      const sales = new SalesService(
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

      const existingDefault = await db.globalPriceList.findFirst({
        where: { isDefault: true },
      });
      if (existingDefault) {
        publicListId = existingDefault.id;
      } else {
        const created = await db.globalPriceList.create({
          data: { name: `PUBLICO-q-s3-${randomUUID()}`, isDefault: true },
        });
        ownedGlobalLists.push(created.id);
        publicListId = created.id;
      }
    });

    afterAll(async () => {
      for (const tenantId of ownedTenants) {
        await db.quotation.deleteMany({ where: { tenantId } });
        await db.tenant.deleteMany({ where: { id: tenantId } });
      }
      await db.globalPriceList.deleteMany({
        where: { id: { in: ownedGlobalLists } },
      });
      await db.$disconnect();
    });

    async function fixture() {
      const tenantId = randomUUID();
      const sellerId = randomUUID();
      ownedTenants.push(tenantId);
      await db.tenant.create({
        data: { id: tenantId, name: 'Quotation list fallback', slug: tenantId },
      });
      await db.user.create({
        data: {
          id: sellerId,
          name: 'Vendedor',
          email: `${sellerId}@quotation-list-fallback.invalid`,
          hashedPassword: 'not-a-login-hash',
        },
      });
      const especial = await db.globalPriceList.create({
        data: { name: `Especial ${randomUUID()}` },
      });
      const mayoreo = await db.globalPriceList.create({
        data: { name: `Mayoreo ${randomUUID()}` },
      });
      ownedGlobalLists.push(especial.id, mayoreo.id);

      /**
       * Product priced PUBLICO $15.00 (tier $12.00 from qty 5), Especial
       * $7.00 and Mayoreo `mayoreoCents`.
       */
      const product = async (name: string, mayoreoCents: number) => {
        const row = await db.product.create({
          data: {
            tenantId,
            name,
            sellInPos: true,
            useStock: false,
            ivaRate: 'IVA_16',
            chargeProductTaxes: true,
          },
        });
        const publicRow = await db.priceList.create({
          data: {
            tenantId,
            productId: row.id,
            globalPriceListId: publicListId,
            priceCents: PUBLIC_CENTS,
          },
        });
        await db.tierPrice.create({
          data: {
            tenantId,
            priceListId: publicRow.id,
            minQuantity: QTY,
            priceCents: PUBLIC_TIER_CENTS,
          },
        });
        await db.priceList.create({
          data: {
            tenantId,
            productId: row.id,
            globalPriceListId: especial.id,
            priceCents: ESPECIAL_CENTS,
          },
        });
        await db.priceList.create({
          data: {
            tenantId,
            productId: row.id,
            globalPriceListId: mayoreo.id,
            priceCents: mayoreoCents,
          },
        });
        return row.id;
      };

      const run = <T>(work: () => Promise<T>): Promise<T> =>
        cls.runWith({ tenantId, userId: sellerId, isSuperAdmin: false }, work);

      return {
        tenantId,
        sellerId,
        especialId: especial.id,
        mayoreoId: mayoreo.id,
        product,
        run,
      };
    }

    it('switching Especial → Mayoreo: a 0 Mayoreo price is quoted from PUBLICO (tier-aware), a real one is kept, a CUSTOM line is untouched; conversion carries the PUBLICO price', async () => {
      const f = await fixture();
      const sinPrecio = await f.product('Sin precio mayoreo', 0);
      const conPrecio = await f.product('Con precio mayoreo', 900);
      const manual = await f.product('Precio manual', 0);

      const opened = await f.run(() =>
        quotations.openDraft(f.sellerId, { globalPriceListId: f.especialId }),
      );
      const qid = opened.id;
      for (const productId of [sinPrecio, conPrecio, manual]) {
        await f.run(() =>
          quotations.addItem(qid, { productId, quantity: QTY } as never),
        );
      }
      const underEspecial = await f.run(() => quotations.findOne(qid));
      expect(underEspecial.items.map((i) => i.unitPriceCents)).toEqual([
        ESPECIAL_CENTS,
        ESPECIAL_CENTS,
        ESPECIAL_CENTS,
      ]);
      const manualItem = underEspecial.items.find(
        (i) => i.productId === manual,
      )!;
      await f.run(() =>
        quotations.overrideItemPrice(qid, manualItem.id, {
          unitPriceCents: 4_321,
        } as never),
      );

      const switched = await f.run(() =>
        quotations.setPriceList(qid, { globalPriceListId: f.mayoreoId }),
      );

      const byProduct = (id: string) =>
        switched.items.find((i) => i.productId === id)!;
      expect(byProduct(sinPrecio)).toMatchObject({
        unitPriceCents: PUBLIC_TIER_CENTS,
        priceSource: 'PRICE_LIST',
      });
      expect(byProduct(conPrecio)).toMatchObject({
        unitPriceCents: 900,
        priceSource: 'PRICE_LIST',
      });
      expect(byProduct(manual)).toMatchObject({
        unitPriceCents: 4_321,
        priceSource: 'CUSTOM',
      });
      // Persisted, not just in the response.
      const reread = await f.run(() => quotations.findOne(qid));
      expect(
        reread.items.find((i) => i.productId === sinPrecio)!.unitPriceCents,
      ).toBe(PUBLIC_TIER_CENTS);

      const { sale } = await f.run(() =>
        conversion.convertToSale(qid, f.sellerId, `q-s3-${randomUUID()}`),
      );
      const saleLine = (id: string) =>
        sale.items.find((i) => i.productId === id)!;
      expect(saleLine(sinPrecio)).toMatchObject({
        unitPriceCents: PUBLIC_TIER_CENTS,
        priceSource: 'custom',
      });
      expect(saleLine(conPrecio).unitPriceCents).toBe(900);
      expect(saleLine(manual).unitPriceCents).toBe(4_321);
      const persistedSale = await f.run(() => saleRepo.findById(sale.id));
      expect(
        persistedSale!.items.find((i) => i.productId === sinPrecio)!
          .unitPriceCents,
      ).toBe(PUBLIC_TIER_CENTS);
    });

    it('below the PUBLICO tier quantity the fallback quotes the PUBLICO base price', async () => {
      const f = await fixture();
      const sinPrecio = await f.product('Sin precio mayoreo', 0);
      const opened = await f.run(() =>
        quotations.openDraft(f.sellerId, { globalPriceListId: f.especialId }),
      );
      await f.run(() =>
        quotations.addItem(opened.id, {
          productId: sinPrecio,
          quantity: 1,
        } as never),
      );

      const switched = await f.run(() =>
        quotations.setPriceList(opened.id, { globalPriceListId: f.mayoreoId }),
      );

      expect(switched.items[0].unitPriceCents).toBe(PUBLIC_CENTS);
    });

    // zero-price-lines / T1 (S2) — pin of the shared resolver for the
    // quotation caller family: a variant with its own price keeps it, a
    // variant without one is quoted at its parent's price (D15).
    it('variants: an own PUBLICO price is kept, an unpriced variant takes the parent PUBLICO price', async () => {
      const f = await fixture();
      const tenantId = f.tenantId;
      const variantProduct = async (variantPublic: number) => {
        const product = await db.product.create({
          data: {
            tenantId,
            name: `Arnés ${variantPublic}`,
            hasVariants: true,
            sellInPos: true,
            useStock: false,
            ivaRate: 'IVA_16',
            chargeProductTaxes: true,
          },
        });
        const variant = await db.variant.create({
          data: { tenantId, productId: product.id, name: 'Mediano' },
        });
        const publicRow = await db.priceList.create({
          data: {
            tenantId,
            productId: product.id,
            globalPriceListId: publicListId,
            priceCents: 38_900,
          },
        });
        await db.variantPrice.create({
          data: {
            tenantId,
            variantId: variant.id,
            priceListId: publicRow.id,
            priceCents: variantPublic,
          },
        });
        return { productId: product.id, variantId: variant.id };
      };
      const own = await variantProduct(50_000);
      const inherits = await variantProduct(0);

      const opened = await f.run(() => quotations.openDraft(f.sellerId, {}));
      for (const p of [own, inherits]) {
        await f.run(() =>
          quotations.addItem(opened.id, { ...p, quantity: 1 } as never),
        );
      }
      const quoted = await f.run(() => quotations.findOne(opened.id));
      const price = (productId: string) =>
        quoted.items.find((i) => i.productId === productId)!.unitPriceCents;
      expect(price(own.productId)).toBe(50_000);
      expect(price(inherits.productId)).toBe(38_900);
    });
  },
);
