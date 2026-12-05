/**
 * global-search / T5 (S10) — `quotationFolio` next to `quotationId` on the
 * sale responses. PostgreSQL integration: convert a quotation that carries a
 * folio into a DRAFT sale, then read it back through the draft responses
 * (conversion result, GET draft, draft list) and, once confirmed, through
 * GET /sales/:id. A plain draft carries neither key.
 *
 * Real adapters (PrismaQuotationRepository, PrismaSaleRepository, the
 * conversion store, ProductsService catalog/stock reads, SalesService and
 * QuotationsService) against the guarded integration test database. The
 * promotion engine applies nothing. Every test owns a fresh tenant.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import type { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { PrismaQuotationRepository } from '../quotations/infrastructure/prisma-quotation.repository';
import { PrismaQuotationSaleConversionStore } from '../quotations/infrastructure/prisma-quotation-sale-conversion.store';
import { QuotationsService } from '../quotations/application/quotations.service';
import { QuotationSaleConversionService } from '../quotations/application/quotation-sale-conversion.service';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SalesService } from './sales.service';
import { ProductsService } from '../products/products.service';
import type {
  IPosEvaluatePromotionsUseCase,
  PosEvalInput,
  PosEvalResult,
} from '../promotions/application/ports/pos-evaluate-promotions.port';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

const FOLIO = 'C-202612-000045';

describeDb('Sale responses — quotationFolio (PostgreSQL, S10)', () => {
  let db: PrismaClient;
  let cls: ClsService<TenantClsStore>;
  let conversion: QuotationSaleConversionService;
  let saleRepo: PrismaSaleRepository;
  let sales: SalesService;
  const ownedTenants: string[] = [];

  const engine: IPosEvaluatePromotionsUseCase = {
    evaluate: (input: PosEvalInput): Promise<PosEvalResult> =>
      Promise.resolve({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: input.optedInManualPromotionIds,
        promotionCapacityDemands: [],
        capacityExcludedPromotionIds: [],
      }),
  };

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[sale-quote-folio]');
    db = new PrismaClient();
    cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
    // SAFETY: TenantPrismaService only needs the root Prisma client API.
    const tenantPrisma = new TenantPrismaService(db as PrismaService, cls);
    // SAFETY: the conversion only calls catalog/stock/price reads that run
    // through `tenantPrisma` and `stockJournal.expiredLotQuantity`.
    const products = new ProductsService(
      undefined as never,
      db as PrismaService,
      undefined as never,
      tenantPrisma,
      undefined as never,
      { expiredLotQuantity: () => Promise.resolve(0) } as never,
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
      // getSaleDetail only reads the active comments.
      { findActiveBySale: () => Promise.resolve([]) } as never,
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
      data: { id: tenantId, name: 'Sale quotation folio', slug: tenantId },
    });
    await db.user.create({
      data: {
        id: cashierId,
        name: 'Cajero',
        email: `${cashierId}@sale-quote-folio.invalid`,
        hashedPassword: 'not-a-login-hash',
      },
    });
    const product = await db.product.create({
      data: {
        tenantId,
        name: 'Playera',
        useStock: true,
        quantity: 10,
        ivaRate: 'IVA_16',
        chargeProductTaxes: true,
      },
    });
    const run = <T>(work: () => Promise<T>): Promise<T> =>
      cls.runWith({ tenantId, userId: cashierId, isSuperAdmin: false }, work);
    return { tenantId, cashierId, productId: product.id, run };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function quotation(f: Fixture, folio: string | null) {
    const id = randomUUID();
    await db.quotation.create({
      data: {
        id,
        tenantId: f.tenantId,
        sellerUserId: f.cashierId,
        status: 'SENT',
        folio,
        subtotalCents: 12_345,
        totalCents: 12_345,
        items: {
          create: [
            {
              tenantId: f.tenantId,
              productId: f.productId,
              productName: 'Playera',
              quantity: 1,
              unitPriceCents: 12_345,
              priceSource: 'CUSTOM',
              customPriceCents: 12_345,
            },
          ],
        },
      } as never,
    });
    return id;
  }

  /** Marks the converted draft as charged so GET /sales/:id can read it. */
  async function confirm(saleId: string) {
    await db.sale.update({
      where: { id: saleId },
      data: {
        status: 'CONFIRMED',
        folio: `V-${randomUUID().slice(0, 8)}`,
        confirmedAt: new Date(),
      },
    });
  }

  it('converted draft and GET /sales/:id expose quotationFolio next to quotationId', async () => {
    const f = await fixture();
    const quotationId = await quotation(f, FOLIO);

    const result = await f.run(() =>
      conversion.convertToSale(quotationId, f.cashierId, 'key-folio'),
    );
    const saleId = result.sale.id;

    expect(FOLIO).toMatch(/^C-\d{6}-\d{6}$/);
    expect(result.sale).toMatchObject({ quotationId, quotationFolio: FOLIO });

    const draft = await f.run(() => saleRepo.findDraftResponseById(saleId));
    expect(draft).toMatchObject({ quotationId, quotationFolio: FOLIO });

    const list = await f.run(() =>
      saleRepo.findDraftResponsesByUserId(f.cashierId),
    );
    expect(list.find((d) => d.id === saleId)).toMatchObject({
      quotationId,
      quotationFolio: FOLIO,
    });

    await confirm(saleId);
    const detail = await f.run(() => sales.getSaleDetail(saleId));
    expect(detail).toMatchObject({ quotationId, quotationFolio: FOLIO });
  });

  it('a legacy quotation without folio yields quotationFolio: null', async () => {
    const f = await fixture();
    const quotationId = await quotation(f, null);

    const result = await f.run(() =>
      conversion.convertToSale(quotationId, f.cashierId, 'key-legacy'),
    );
    expect(result.sale.quotationId).toBe(quotationId);
    expect(result.sale).toHaveProperty('quotationFolio', null);

    await confirm(result.sale.id);
    const detail = await f.run(() => sales.getSaleDetail(result.sale.id));
    expect(detail).toHaveProperty('quotationFolio', null);
  });

  it('a sale not born from a quotation carries neither key', async () => {
    const f = await fixture();
    const saleId = randomUUID();
    await db.sale.create({
      data: {
        id: saleId,
        tenantId: f.tenantId,
        userId: f.cashierId,
        status: 'DRAFT',
      },
    });

    const draft = await f.run(() => saleRepo.findDraftResponseById(saleId));
    expect(draft).not.toHaveProperty('quotationId');
    expect(draft).not.toHaveProperty('quotationFolio');

    await confirm(saleId);
    const detail = await f.run(() => sales.getSaleDetail(saleId));
    expect(detail).not.toHaveProperty('quotationId');
    expect(detail).not.toHaveProperty('quotationFolio');
  });
});
