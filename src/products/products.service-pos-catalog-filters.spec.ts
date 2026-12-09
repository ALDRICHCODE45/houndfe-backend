/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- jest mock call args are untyped */
/**
 * pos-manager-approval / T4 (S6) — GET /sales/pos-catalog filters:
 *
 *  - `inStock=true`: server-side filter on the same stock notion the catalog
 *    shows per line (`stock.quantity` === `availableToSell`, i.e. the row's
 *    `quantity`); untracked products (`useStock=false`) never run out and stay
 *    listed; variant products match when any variant has stock and only their
 *    in-stock variants are returned. `total` uses the same WHERE.
 *  - `categoryCounts`: ONE grouped read with the item WHERE minus the selected
 *    category (search + inStock + brand honoured), only count > 0, uncategorized
 *    products omitted, sorted by name.
 */
import { ProductsService } from './products.service';
import type { IProductRepository } from './domain/product.repository';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

const IN_STOCK_CLAUSE = {
  OR: [
    { useStock: false },
    { useStock: true, hasVariants: false, quantity: { gt: 0 } },
    {
      useStock: true,
      hasVariants: true,
      variants: { some: { quantity: { gt: 0 } } },
    },
  ],
};

function makePrisma() {
  return {
    product: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    backorder: { groupBy: jest.fn().mockResolvedValue([]) },
    // reserved-stock / T1: deferred-sale holds.
    stockMovement: { groupBy: jest.fn().mockResolvedValue([]) },
  };
}

function createService(prisma: ReturnType<typeof makePrisma>) {
  return new ProductsService(
    {} as IProductRepository,
    prisma as never,
    { findById: jest.fn(), findByIds: jest.fn() } as never,
    {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    } as never,
    { assertExists: jest.fn() } as never,
    makeStockJournalStub(),
  );
}

const posVariant = (id: string, quantity: number) => ({
  id,
  name: id,
  sku: null,
  barcode: null,
  quantity,
  minQuantity: 0,
  images: [],
  variantPrices: [],
});

const posProduct = (overrides: Record<string, unknown>) => ({
  id: 'prod-1',
  name: 'Camisa',
  description: null,
  sku: null,
  barcode: null,
  unit: 'PIEZA',
  hasVariants: true,
  useStock: true,
  quantity: 0,
  minQuantity: 0,
  location: null,
  sellInPos: true,
  category: null,
  brand: null,
  images: [],
  priceLists: [],
  variants: [posVariant('v-empty', 0), posVariant('v-full', 3)],
  ...overrides,
});

describe('ProductsService.searchForPOS — inStock filter (S6)', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let service: ProductsService;

  beforeEach(() => {
    prisma = makePrisma();
    service = createService(prisma);
  });

  it('without inStock the item and total WHERE are unchanged (regression)', async () => {
    await service.searchForPOS({ limit: 25, offset: 0 });
    await service.searchForPOS({ limit: 25, offset: 0, inStock: false });

    for (const call of [0, 1]) {
      // PRODUCTOS-08 — archived products never reach the POS catalog.
      expect(prisma.product.findMany.mock.calls[call][0].where).toEqual({
        sellInPos: true,
        archivedAt: null,
      });
      expect(prisma.product.count.mock.calls[call][0].where).toEqual({
        sellInPos: true,
        archivedAt: null,
      });
    }
  });

  it('inStock=true adds the stock clause to items AND total, next to the search OR', async () => {
    await service.searchForPOS({ q: 'cam', inStock: true });

    const where = prisma.product.findMany.mock.calls[0][0].where;
    expect(where.sellInPos).toBe(true);
    // search keeps its own OR (name, sku, barcode, brand — PRODUCTOS-11 —
    // variant fields and — bulk-read-gaps — active presentation codes)
    expect(where.OR).toHaveLength(6);
    expect(where.AND).toEqual([IN_STOCK_CLAUSE]);
    expect(prisma.product.count.mock.calls[0][0].where).toEqual(where);
  });

  it('inStock=true returns only the in-stock variants of a tracked product; absent returns all', async () => {
    prisma.product.findMany.mockResolvedValue([posProduct({})]);
    prisma.product.count.mockResolvedValue(1);

    const filtered = await service.searchForPOS({ inStock: true });
    expect(filtered.items[0].variants.map((v) => v.id)).toEqual(['v-full']);

    const all = await service.searchForPOS({});
    expect(all.items[0].variants.map((v) => v.id)).toEqual([
      'v-empty',
      'v-full',
    ]);
  });

  it('inStock=true keeps every variant of an untracked (useStock=false) product', async () => {
    prisma.product.findMany.mockResolvedValue([
      posProduct({ useStock: false }),
    ]);
    prisma.product.count.mockResolvedValue(1);

    const result = await service.searchForPOS({ inStock: true });

    expect(result.items[0].variants).toHaveLength(2);
  });
});

describe('ProductsService.searchForPOS — categoryCounts (S6)', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let service: ProductsService;

  beforeEach(() => {
    prisma = makePrisma();
    service = createService(prisma);
  });

  it('ONE grouped read with the item WHERE minus the selected category; names in ONE lookup; sorted by name; count > 0 only', async () => {
    prisma.product.groupBy.mockResolvedValue([
      { categoryId: 'cat-z', _count: { _all: 2 } },
      { categoryId: 'cat-a', _count: { _all: 5 } },
      { categoryId: 'cat-zero', _count: { _all: 0 } },
    ]);
    prisma.category.findMany.mockResolvedValue([
      { id: 'cat-a', name: 'Alimento' },
      { id: 'cat-z', name: 'Zapatos' },
      { id: 'cat-zero', name: 'Vacía' },
    ]);

    const result = await service.searchForPOS({
      q: 'cro',
      inStock: true,
      brandId: 'brand-1',
      categoryId: 'cat-z',
    });

    expect(prisma.product.groupBy).toHaveBeenCalledTimes(1);
    const args = prisma.product.groupBy.mock.calls[0][0];
    const itemWhere = prisma.product.findMany.mock.calls[0][0].where;
    expect(itemWhere.categoryId).toBe('cat-z');
    const withoutCategory = { ...itemWhere };
    delete withoutCategory.categoryId;
    expect(args).toMatchObject({
      by: ['categoryId'],
      where: { ...withoutCategory, categoryId: { not: null } },
      _count: { _all: true },
    });
    expect(prisma.category.findMany).toHaveBeenCalledTimes(1);
    expect(result.categoryCounts).toEqual([
      { categoryId: 'cat-a', name: 'Alimento', count: 5 },
      { categoryId: 'cat-z', name: 'Zapatos', count: 2 },
    ]);
  });

  it('selecting a category does not change the counts query', async () => {
    await service.searchForPOS({ q: 'cro', inStock: true });
    await service.searchForPOS({
      q: 'cro',
      inStock: true,
      categoryId: 'cat-1',
    });

    expect(prisma.product.groupBy.mock.calls[1][0]).toEqual(
      prisma.product.groupBy.mock.calls[0][0],
    );
  });

  it('no matching categories → [] and no name lookup', async () => {
    const result = await service.searchForPOS({});

    expect(result.categoryCounts).toEqual([]);
    expect(prisma.category.findMany).not.toHaveBeenCalled();
  });
});
