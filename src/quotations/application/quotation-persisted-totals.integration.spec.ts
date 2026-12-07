/**
 * audit-decisions-r2 T9 / S14 — PostgreSQL integration: the root
 * `quotations.subtotalCents / discountCents / totalCents` columns are written
 * on every save with the numbers the API returns, so the list min/max total
 * filter, the sort by total and global search read real totals (they were
 * always 0 since aad6e4dd).
 *
 * Every quotation is built through the REAL `QuotationsService` (real price
 * resolver, promotion engine and repository) — never by inserting
 * `totalCents` directly. Every test owns a fresh tenant.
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

describeDb(
  'Quotation persisted totals equal the API totals (PostgreSQL, T9 / S14)',
  () => {
    let db: PrismaClient;
    let cls: ClsService<TenantClsStore>;
    let quotations: QuotationsService;
    let conversion: QuotationSaleConversionService;
    let publicListId: string;
    const ownedTenants: string[] = [];
    const ownedGlobalLists: string[] = [];

    beforeAll(async () => {
      normalizeTestDatabaseUrl(
        process.env.DATABASE_URL,
        '[quotation-persisted-totals]',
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
      const saleRepo = new PrismaSaleRepository(tenantPrisma);
      quotations = new QuotationsService(
        quotationRepo,
        tenantPrisma,
        products,
        engine,
        { send: () => Promise.resolve(undefined) } as never,
        // `send()` renders the PDF before the SENT flip; a stub buffer is
        // enough here (no email is sent).
        {
          renderQuotationPdfToBuffer: () => Promise.resolve(Buffer.from('')),
        } as never,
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
          data: { name: `PUBLICO-q-t9-${randomUUID()}`, isDefault: true },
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
        data: { id: tenantId, name: 'Quotation totals', slug: tenantId },
      });
      await db.user.create({
        data: {
          id: sellerId,
          name: 'Vendedor',
          email: `${sellerId}@quotation-totals.invalid`,
          hashedPassword: 'not-a-login-hash',
        },
      });
      const product = async (name: string, priceCents: number) => {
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
        await db.priceList.create({
          data: {
            tenantId,
            productId: row.id,
            globalPriceListId: publicListId,
            priceCents,
          },
        });
        return row.id;
      };
      const run = <T>(work: () => Promise<T>): Promise<T> =>
        cls.runWith({ tenantId, userId: sellerId, isSuperAdmin: false }, work);
      const row = (id: string) =>
        db.quotation.findUniqueOrThrow({
          where: { id },
          select: {
            subtotalCents: true,
            discountCents: true,
            totalCents: true,
          },
        });
      /** A draft with one line of `qty` × `priceCents`. */
      const quote = async (productId: string, qty: number) => {
        const opened = await run(() => quotations.openDraft(sellerId, {}));
        await run(() =>
          quotations.addItem(opened.id, { productId, quantity: qty } as never),
        );
        return opened.id;
      };
      return { tenantId, sellerId, product, run, row, quote };
    }

    const totalsOf = (q: {
      subtotalCents: number;
      discountCents: number;
      totalCents: number;
    }) => ({
      subtotalCents: q.subtotalCents,
      discountCents: q.discountCents,
      totalCents: q.totalCents,
    });

    it('create + line edits: the DB row equals the API totals after every save', async () => {
      const f = await fixture();
      const croquetas = await f.product('Croquetas', 1_450);
      const arena = await f.product('Arena', 2_000);

      const qid = await f.quote(croquetas, 3);
      const created = await f.run(() => quotations.findOne(qid));
      expect(created.totalCents).toBe(4_350);
      expect(await f.row(qid)).toEqual(totalsOf(created));

      const line = created.items[0];
      const edited = await f.run(() =>
        quotations.updateItemQuantity(qid, line.id, { quantity: 5 } as never),
      );
      expect(edited.totalCents).toBe(7_250);
      expect(await f.row(qid)).toEqual(totalsOf(edited));

      const added = await f.run(() =>
        quotations.addItem(qid, { productId: arena, quantity: 1 } as never),
      );
      expect(added.totalCents).toBe(9_250);
      expect(await f.row(qid)).toEqual(totalsOf(added));

      const removed = await f.run(() => quotations.removeItem(qid, line.id));
      expect(removed.totalCents).toBe(2_000);
      expect(await f.row(qid)).toEqual(totalsOf(removed));
    });

    it('send freezes the stored totals on the frozen lines; conversion keeps them', async () => {
      const f = await fixture();
      const croquetas = await f.product('Croquetas', 1_450);
      const qid = await f.quote(croquetas, 2);
      const draft = await f.run(() => quotations.findOne(qid));

      await f.run(() => quotations.send(qid, false));
      const sent = await f.run(() => quotations.findOne(qid));
      expect(sent.status).toBe('SENT');
      expect(sent.totalCents).toBe(2_900);
      expect(await f.row(qid)).toEqual(totalsOf(draft));
      expect(await f.row(qid)).toEqual(totalsOf(sent));

      await f.run(() =>
        conversion.convertToSale(qid, f.sellerId, `q-t9-${randomUUID()}`),
      );
      const converted = await f.run(() => quotations.findOne(qid));
      expect(converted.status).toBe('CONVERTED_TO_SALE');
      expect(await f.row(qid)).toEqual(totalsOf(converted));
    });

    const PAGE = { page: 1, limit: 20 };

    it('the list min/max total filter and the sort by total read the real totals', async () => {
      const f = await fixture();
      const croquetas = await f.product('Croquetas', 1_000);
      const small = await f.quote(croquetas, 1); // 1 000
      const medium = await f.quote(croquetas, 3); // 3 000
      const large = await f.quote(croquetas, 7); // 7 000

      const inRange = await f.run(() =>
        quotations.findAll({
          ...PAGE,
          minTotalCents: 2_000,
          maxTotalCents: 5_000,
        }),
      );
      expect(inRange.data.map((q) => q.id)).toEqual([medium]);
      expect(inRange.data[0].totalCents).toBe(3_000);

      const atLeast = await f.run(() =>
        quotations.findAll({ ...PAGE, minTotalCents: 3_000 }),
      );
      expect(atLeast.data.map((q) => q.id).sort()).toEqual(
        [medium, large].sort(),
      );

      const ascending = await f.run(() =>
        quotations.findAll({ ...PAGE, sortBy: 'totalCents', sortOrder: 'asc' }),
      );
      expect(ascending.data.map((q) => q.id)).toEqual([small, medium, large]);
      const descending = await f.run(() =>
        quotations.findAll({
          ...PAGE,
          sortBy: 'totalCents',
          sortOrder: 'desc',
        }),
      );
      expect(descending.data.map((q) => q.id)).toEqual([large, medium, small]);
    });
  },
);
