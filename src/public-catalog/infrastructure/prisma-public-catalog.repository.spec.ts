import { PrismaPublicCatalogRepository } from './prisma-public-catalog.repository';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { ProductWithIncludes } from '../application/mappers/public-product.mapper';
import type { ResolvedPublicCatalogContext } from '../application/ports/public-catalog.repository';

function makeProduct(
  id: string,
  priceCents: number,
  overrides: Partial<ProductWithIncludes> = {},
): ProductWithIncludes {
  return {
    id,
    name: `Product ${id}`,
    description: null,
    hasVariants: false,
    useStock: true,
    quantity: 50,
    minQuantity: 5,
    hidePriceInOnlineCatalog: false,
    requiresPrescription: false,
    category: { id: 'cat-1', name: 'Alimento' },
    brand: { name: 'Brand' },
    images: [{ url: `https://cdn.example.com/${id}.jpg` }],
    priceLists: [{ priceCents }],
    variants: [],
    ...overrides,
  };
}

describe('PrismaPublicCatalogRepository (WARNING-01 regression)', () => {
  let repo: PrismaPublicCatalogRepository;
  let mockFindMany: jest.Mock;
  let mockCount: jest.Mock;
  let mockTenantFindMany: jest.Mock;
  let mockTenantGetClient: jest.Mock;
  let mockQueryRaw: jest.Mock;

  beforeEach(() => {
    mockQueryRaw = jest.fn();
    mockFindMany = jest.fn();
    mockCount = jest.fn();
    mockTenantFindMany = jest.fn().mockResolvedValue([]);

    mockTenantGetClient = jest.fn(() => ({
      product: {
        findMany: mockFindMany,
        count: mockCount,
        groupBy: jest.fn().mockResolvedValue([]),
      },
      $queryRaw: mockQueryRaw,
    }));
    const mockTenantPrisma = {
      getClient: mockTenantGetClient,
      getTenantId: jest.fn(() => 'tenant-1'),
    } as unknown as TenantPrismaService;

    const mockPrisma = {
      category: { findMany: jest.fn().mockResolvedValue([]) },
      tenant: { findMany: mockTenantFindMany },
    } as unknown as PrismaService;

    repo = new PrismaPublicCatalogRepository(mockPrisma, mockTenantPrisma);
  });

  it('should sort price_asc by actual priceCents (cheapest first)', async () => {
    // Products returned from DB in arbitrary order
    mockFindMany.mockResolvedValue([
      makeProduct('expensive', 200000),
      makeProduct('cheap', 50000),
      makeProduct('mid', 100000),
    ]);
    mockCount.mockResolvedValue(3);

    const { items } = await repo.findProducts({
      sort: 'price_asc',
      page: 1,
      limit: 20,
    });

    // Must be sorted by priceCents ascending: 50000, 100000, 200000
    expect(items[0].priceLists[0].priceCents).toBe(50000);
    expect(items[1].priceLists[0].priceCents).toBe(100000);
    expect(items[2].priceLists[0].priceCents).toBe(200000);
  });

  it('should sort price_desc by actual priceCents (most expensive first)', async () => {
    mockFindMany.mockResolvedValue([
      makeProduct('cheap', 50000),
      makeProduct('mid', 100000),
      makeProduct('expensive', 200000),
    ]);
    mockCount.mockResolvedValue(3);

    const { items } = await repo.findProducts({
      sort: 'price_desc',
      page: 1,
      limit: 20,
    });

    // Must be sorted by priceCents descending: 200000, 100000, 50000
    expect(items[0].priceLists[0].priceCents).toBe(200000);
    expect(items[1].priceLists[0].priceCents).toBe(100000);
    expect(items[2].priceLists[0].priceCents).toBe(50000);
  });

  it('should place products with no price list last in price_asc', async () => {
    mockFindMany.mockResolvedValue([
      makeProduct('no-price', 0, { priceLists: [] }),
      makeProduct('cheap', 50000),
    ]);
    mockCount.mockResolvedValue(2);

    const { items } = await repo.findProducts({
      sort: 'price_asc',
      page: 1,
      limit: 20,
    });

    // Products with price come first, no-price products last
    expect(items[0].priceLists[0]?.priceCents).toBe(50000);
    expect(items[1].priceLists).toHaveLength(0);
  });

  it('should search by variant name and value when q is provided', async () => {
    let lastFindManyArgs: { where: { OR: unknown[] } } | undefined;

    mockFindMany.mockResolvedValue([]);
    mockFindMany.mockImplementation((args: { where: { OR: unknown[] } }) => {
      lastFindManyArgs = args;
      return Promise.resolve([]);
    });
    mockCount.mockResolvedValue(0);

    await repo.findProducts({
      q: '8 kg',
      sort: 'relevance',
      page: 1,
      limit: 20,
    });

    expect(lastFindManyArgs?.where.OR).toEqual(
      expect.arrayContaining([
        { name: { contains: '8 kg', mode: 'insensitive' } },
        {
          brand: {
            name: { contains: '8 kg', mode: 'insensitive' },
          },
        },
        {
          variants: {
            some: {
              catalogPublishMode: { not: 'OFF' },
              OR: [
                { name: { contains: '8 kg', mode: 'insensitive' } },
                { option: { contains: '8 kg', mode: 'insensitive' } },
                { value: { contains: '8 kg', mode: 'insensitive' } },
                // multi-axis-variants T3 (S8) — any axis value.
                {
                  optionValues: {
                    some: { value: { contains: '8 kg', mode: 'insensitive' } },
                  },
                },
              ],
            },
          },
        },
      ]),
    );
  });

  it('keeps the public multi-word q as one whole-phrase predicate (no token search)', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);
    const q = 'croquetas pedigree';

    await repo.findProducts({ q, sort: 'relevance', page: 1, limit: 20 });

    const text = { contains: q, mode: 'insensitive' };
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    expect(mockCount).toHaveBeenCalledTimes(1);
    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { name: text },
            { brand: { name: text } },
            {
              variants: {
                some: {
                  catalogPublishMode: { not: 'OFF' },
                  OR: [
                    { name: text },
                    { option: text },
                    { value: text },
                    { optionValues: { some: { value: text } } },
                  ],
                },
              },
            },
          ],
        }) as unknown,
        skip: 0,
        take: 20,
      }),
    );
  });

  describe('chatbot token search (opt-in)', () => {
    // `m0[i]` = whether token i of the (single) token set matches the product.
    const candidates = (rows: Array<{ id: string; m0: boolean[] }>) =>
      mockQueryRaw.mockResolvedValue(rows);
    const search = (q: string, limit = 10, page = 1) =>
      repo.findProducts({
        q,
        chatbotTokenSearch: true,
        sort: 'relevance',
        page,
        limit,
      });

    it('uses one tenant-scoped raw match query and never the whole-phrase predicate', async () => {
      candidates([]);
      mockFindMany.mockResolvedValue([]);

      const result = await search('croquetas pedigree');

      expect(result).toEqual({ items: [], total: 0 });
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockCount).not.toHaveBeenCalled();
    });

    it('prefers AND matches over OR matches once publication gates are applied', async () => {
      candidates([
        { id: 'or-only', m0: [true, false] },
        { id: 'both-a', m0: [true, true] },
        { id: 'gated-and', m0: [true, true] },
      ]);
      // Gate query: `gated-and` is excluded (e.g. not published), so the AND
      // phase is decided by the surviving rows only.
      mockFindMany
        .mockResolvedValueOnce([
          { id: 'or-only', createdAt: new Date(3) },
          { id: 'both-a', createdAt: new Date(2) },
        ])
        .mockResolvedValueOnce([makeProduct('both-a', 100)]);

      const result = await search('croquetas pedigree');

      expect(result.total).toBe(1);
      expect(result.items.map((i) => i.id)).toEqual(['both-a']);
      expect(result.matches).toEqual(new Map([['both-a', 'all']]));
    });

    it('falls back to OR ranked by matched-token count, then newest first, and paginates', async () => {
      candidates([
        { id: 'one-new', m0: [true, false, false] },
        { id: 'two-old', m0: [true, true, false] },
        { id: 'one-old', m0: [false, false, true] },
      ]);
      mockFindMany
        .mockResolvedValueOnce([
          { id: 'one-new', createdAt: new Date(3) },
          { id: 'one-old', createdAt: new Date(1) },
          { id: 'two-old', createdAt: new Date(0) },
        ])
        .mockResolvedValueOnce([
          makeProduct('one-new', 1),
          makeProduct('two-old', 2),
        ]);

      const result = await search('uno dos tres', 2);

      expect(result.total).toBe(3);
      expect(result.items.map((i) => i.id)).toEqual(['two-old', 'one-new']);
      expect(result.matches).toEqual(
        new Map([
          ['two-old', 'partial'],
          ['one-new', 'partial'],
        ]),
      );
    });

    it('ignores a token that matches no gated candidate when deciding all (S5)', async () => {
      // tokens: tiene, croquetas, cachorro. "tiene" matches nobody.
      candidates([
        { id: 'cachorro', m0: [false, false, true] },
        { id: 'croquetas', m0: [false, true, false] },
        { id: 'both', m0: [false, true, true] },
      ]);
      mockFindMany
        .mockResolvedValueOnce([
          { id: 'cachorro', createdAt: new Date(3) },
          { id: 'croquetas', createdAt: new Date(2) },
          { id: 'both', createdAt: new Date(1) },
        ])
        .mockResolvedValueOnce([makeProduct('both', 1)]);

      const result = await search('tiene croquetas cachorro');

      expect(result.items.map((i) => i.id)).toEqual(['both']);
      expect(result.matches).toEqual(new Map([['both', 'all']]));
    });

    it('judges "matches no product" after the publication gates', async () => {
      // "tiene" only matches a gated-out product, so it is ignored too.
      candidates([
        { id: 'gated', m0: [true, true] },
        { id: 'visible', m0: [false, true] },
      ]);
      mockFindMany
        .mockResolvedValueOnce([{ id: 'visible', createdAt: new Date(1) }])
        .mockResolvedValueOnce([makeProduct('visible', 1)]);

      const result = await search('tiene croquetas');

      expect(result.matches).toEqual(new Map([['visible', 'all']]));
    });

    it('returns no items when every word is unknown', async () => {
      candidates([]);

      const result = await search('zzz yyy');

      expect(result).toEqual({ items: [], total: 0 });
      expect(mockFindMany).not.toHaveBeenCalled();
    });

    it('returns no items when every candidate is gated out', async () => {
      candidates([{ id: 'gated', m0: [true] }]);
      mockFindMany.mockResolvedValueOnce([]);

      expect(await search('croquetas')).toEqual({ items: [], total: 0 });
    });
  });

  it('does not report matches for a public search', async () => {
    mockFindMany.mockResolvedValue([makeProduct('p1', 1)]);
    mockCount.mockResolvedValue(1);

    const result = await repo.findProducts({
      q: 'croquetas pedigree',
      sort: 'relevance',
      page: 1,
      limit: 10,
    });

    expect(result).not.toHaveProperty('matches');
  });

  describe('chatbot-only integer mg spacing', () => {
    function textPredicates(q: string) {
      const text = { contains: q, mode: 'insensitive' };
      return [
        { name: text },
        { brand: { name: text } },
        {
          variants: {
            some: {
              catalogPublishMode: { not: 'OFF' },
              OR: [
                { name: text },
                { option: text },
                { value: text },
                { optionValues: { some: { value: text } } },
              ],
            },
          },
        },
      ];
    }

    it.each([
      ['ibuprofeno de 400 mg', 'ibuprofeno de 400mg'],
      ['ibuprofeno de 400mg', 'ibuprofeno de 400 mg'],
      ['Compound Name 50mg', 'Compound Name 50 mg'],
      ['Compound Name 800 mg', 'Compound Name 800mg'],
      ['Compound Name 1400mg', 'Compound Name 1400 mg'],
      ['Compound Name 0050 Mg caja 20', 'Compound Name 0050Mg caja 20'],
      ['400MG', '400 MG'],
    ])('expands %s before pagination', async (q, variant) => {
      const product = makeProduct('zero-stock', 123, { quantity: 0 });
      mockFindMany.mockResolvedValue([product]);
      mockCount.mockResolvedValue(31);
      const params = {
        q,
        chatbotMgSpacing: true,
        categoryId: 'cat-1',
        sort: 'relevance' as const,
        page: 2,
        limit: 7,
      };

      const result = await repo.findProducts(params);

      const where = {
        includeInOnlineCatalog: true,
        archivedAt: null, // audit-fixes PRODUCTOS-08
        type: 'PRODUCT',
        AND: [
          {
            OR: [
              { hasVariants: false },
              { variants: { some: { catalogPublishMode: { not: 'OFF' } } } },
            ],
          },
        ],
        categoryId: 'cat-1',
        OR: [...textPredicates(q), ...textPredicates(variant)],
      };
      expect(mockFindMany).toHaveBeenCalledTimes(1);
      expect(mockCount).toHaveBeenCalledTimes(1);
      expect(mockTenantGetClient).toHaveBeenCalledTimes(1);
      expect(mockFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where,
          orderBy: [{ createdAt: 'desc' }],
          skip: 7,
          take: 7,
        }),
      );
      const [[listArgs]] = mockFindMany.mock.calls as [{ where: unknown }][];
      const [[countArgs]] = mockCount.mock.calls as [{ where: unknown }][];
      expect(countArgs.where).toBe(listArgs.where);
      expect(result).toEqual({ items: [product], total: 31 });
    });

    it.each([
      'Compound 0.400mg',
      'Compound 0,400mg',
      'Compound 250/400mg',
      'Compound 400mg/5ml',
      'Compound x400mg',
      'Compound 400mgazine',
      'Compound 400mg 50mg',
      'Compound 400mg 5ml',
      'Compound 400mg 2 g',
      'Compound 400  mg',
      'Compound 400\tmg',
      'Compound 400\u00a0mg',
      'Compound Name',
      'Compound 400 mcg',
      'Compound 400mg + 5 IU',
      'Compound 400mg 5 IU',
      'Compound 400mg 5 mcg',
      'Compound 400mg 5 µg',
      'Compound 250 - 400mg',
      'Compound ½ 400mg',
      'Compound 400\nmg',
    ])('keeps unsupported query unchanged: %s', async (q) => {
      mockFindMany.mockResolvedValue([]);
      mockCount.mockResolvedValue(0);
      await repo.findProducts({
        q,
        chatbotMgSpacing: true,
        sort: 'relevance',
        page: 1,
        limit: 10,
      });
      const [[args]] = mockFindMany.mock.calls as [
        { where: { OR: unknown } },
      ][];
      expect(args.where.OR).toEqual(textPredicates(q));
    });

    it.each([undefined, false])(
      'leaves public search unchanged with opt-in %s',
      async (chatbotMgSpacing) => {
        mockFindMany.mockResolvedValue([]);
        mockCount.mockResolvedValue(0);
        const q = 'ibuprofeno de 400 mg';
        await repo.findProducts({
          q,
          chatbotMgSpacing,
          sort: 'relevance',
          page: 1,
          limit: 10,
        });
        const [[args]] = mockFindMany.mock.calls as [
          { where: { OR: unknown } },
        ][];
        expect(args.where.OR).toEqual(textPredicates(q));
      },
    );
  });

  describe('findActiveBranches publication gate', () => {
    it('should only list tenants that are both active and catalog-published', async () => {
      await repo.findActiveBranches();

      expect(mockTenantFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { isActive: true, catalogPublished: true },
        }),
      );
    });

    it('should preserve branch mapping and name ordering', async () => {
      mockTenantFindMany.mockResolvedValue([
        {
          id: 'b1',
          name: 'Centro',
          slug: 'centro',
          address: 'Av. Juárez 123',
          phone: '+525512345678',
        },
        { id: 'b2', name: 'Norte', slug: 'norte', address: null, phone: null },
      ]);

      const branches = await repo.findActiveBranches();

      expect(mockTenantFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { name: 'asc' } }),
      );
      expect(branches).toEqual([
        {
          id: 'b1',
          name: 'Centro',
          slug: 'centro',
          address: 'Av. Juárez 123',
          phone: '+525512345678',
          whatsappNumber: null,
        },
        {
          id: 'b2',
          name: 'Norte',
          slug: 'norte',
          address: null,
          phone: null,
          whatsappNumber: null,
        },
      ]);
    });

    it('D32: projects each branch catalog WhatsApp number', async () => {
      mockTenantFindMany.mockResolvedValue([
        {
          id: 'b1',
          name: 'Centro',
          slug: 'centro',
          address: null,
          phone: null,
          catalogWhatsappNumber: '+5215512345678',
        },
      ]);

      const [branch] = await repo.findActiveBranches();

      expect(mockTenantFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ catalogWhatsappNumber: true }),
        }),
      );
      expect(branch.whatsappNumber).toBe('+5215512345678');
    });
  });
});

/** Shape of the Prisma query args captured from the mocked client (F1.WU5b). */
interface CapturedProductsQuery {
  include?: {
    priceLists?: { where?: { globalPriceListId?: string } };
    variants?: {
      select?: {
        variantPrices?: {
          where?: { priceList?: { globalPriceListId?: string } };
        };
      };
      include?: {
        variantPrices?: {
          where?: { priceList?: { globalPriceListId?: string } };
        };
      };
    };
  };
}

describe('F1.WU5b tenant catalog-default price context', () => {
  let repo: PrismaPublicCatalogRepository;
  let mockFindMany: jest.Mock;
  let mockCount: jest.Mock;
  let mockProductFindFirst: jest.Mock;
  let mockBindingFindFirst: jest.Mock;

  beforeEach(() => {
    mockFindMany = jest.fn().mockResolvedValue([]);
    mockCount = jest.fn().mockResolvedValue(0);
    mockProductFindFirst = jest.fn().mockResolvedValue(null);
    mockBindingFindFirst = jest.fn().mockResolvedValue(null);

    const mockTenantPrisma = {
      getClient: () => ({
        product: {
          findMany: mockFindMany,
          count: mockCount,
          findFirst: mockProductFindFirst,
          groupBy: jest.fn().mockResolvedValue([]),
        },
        tenantCatalogPriceList: { findFirst: mockBindingFindFirst },
      }),
      getTenantId: () => 'tenant-1',
    } as unknown as TenantPrismaService;

    const mockPrisma = {
      category: { findMany: jest.fn().mockResolvedValue([]) },
      tenant: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    repo = new PrismaPublicCatalogRepository(mockPrisma, mockTenantPrisma);
  });

  it('resolves the tenant catalog-default global price list ID', async () => {
    mockBindingFindFirst.mockResolvedValue({ globalPriceListId: 'gpl-A' });

    const id = await repo.findTenantCatalogDefaultPriceListId();

    expect(id).toBe('gpl-A');
    expect(mockBindingFindFirst).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-1', isCatalogDefault: true },
      select: { globalPriceListId: true },
    });
  });

  it('returns null when the tenant has no catalog-default binding', async () => {
    mockBindingFindFirst.mockResolvedValue(null);

    expect(await repo.findTenantCatalogDefaultPriceListId()).toBeNull();
  });

  it('findProducts filters product and variant prices by the threaded ID only', async () => {
    let capturedArgs: unknown;
    mockFindMany.mockImplementation((args: unknown) => {
      capturedArgs = args;
      return Promise.resolve([]);
    });

    await repo.findProducts({
      sort: 'relevance',
      page: 1,
      limit: 20,
      globalPriceListId: 'gpl-A',
    });

    const args = capturedArgs as CapturedProductsQuery;

    expect(args.include?.priceLists?.where).toEqual({
      globalPriceListId: 'gpl-A',
    });
    expect(args.include?.variants?.select?.variantPrices?.where).toEqual({
      priceList: { globalPriceListId: 'gpl-A' },
    });
    expect(JSON.stringify(capturedArgs)).not.toContain('isDefault');
  });

  it('findProducts threads a different resolved ID unchanged', async () => {
    let capturedArgs: unknown;
    mockFindMany.mockImplementation((args: unknown) => {
      capturedArgs = args;
      return Promise.resolve([]);
    });

    await repo.findProducts({
      sort: 'relevance',
      page: 1,
      limit: 20,
      globalPriceListId: 'gpl-B',
    });

    const args = capturedArgs as CapturedProductsQuery;

    expect(args.include?.priceLists?.where).toEqual({
      globalPriceListId: 'gpl-B',
    });
    expect(args.include?.variants?.select?.variantPrices?.where).toEqual({
      priceList: { globalPriceListId: 'gpl-B' },
    });
  });

  it('findProductById filters product and variant prices by the threaded ID only', async () => {
    let capturedArgs: unknown;
    mockProductFindFirst.mockImplementation((args: unknown) => {
      capturedArgs = args;
      return Promise.resolve(null);
    });

    await repo.findProductById('prod-1', 'gpl-A');

    const args = capturedArgs as CapturedProductsQuery;

    expect(args.include?.priceLists?.where).toEqual({
      globalPriceListId: 'gpl-A',
    });
    expect(args.include?.variants?.include?.variantPrices?.where).toEqual({
      priceList: { globalPriceListId: 'gpl-A' },
    });
    expect(JSON.stringify(capturedArgs)).not.toContain('isDefault');
  });
});

/**
 * F1.WU5c1 — the single publication-survivorship predicate every catalog
 * query must reuse. A product survives when it has no variants, or when
 * at least one variant is not OFF (INHERIT/ON). ON can never widen a
 * false parent gate because this is always ANDed with the parent gates.
 */
const PUBLICATION_SURVIVORSHIP = {
  OR: [
    { hasVariants: false },
    { variants: { some: { catalogPublishMode: { not: 'OFF' } } } },
  ],
};

describe('F1.WU5c1 repository publication gates', () => {
  let repo: PrismaPublicCatalogRepository;
  let findManyArgs: unknown;
  let countArgs: unknown;
  let groupByArgs: unknown;
  let findFirstArgs: unknown;

  beforeEach(() => {
    findManyArgs = undefined;
    countArgs = undefined;
    groupByArgs = undefined;
    findFirstArgs = undefined;

    const mockTenantPrisma = {
      getClient: () => ({
        product: {
          findMany: jest.fn().mockImplementation((args: unknown) => {
            findManyArgs = args;
            return Promise.resolve([]);
          }),
          count: jest.fn().mockImplementation((args: unknown) => {
            countArgs = args;
            return Promise.resolve(0);
          }),
          groupBy: jest.fn().mockImplementation((args: unknown) => {
            groupByArgs = args;
            return Promise.resolve([]);
          }),
          findFirst: jest.fn().mockImplementation((args: unknown) => {
            findFirstArgs = args;
            return Promise.resolve(null);
          }),
        },
      }),
      getTenantId: () => 'tenant-1',
    } as unknown as TenantPrismaService;

    const mockPrisma = {
      category: { findMany: jest.fn().mockResolvedValue([]) },
      tenant: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    repo = new PrismaPublicCatalogRepository(mockPrisma, mockTenantPrisma);
  });

  it('list findMany keeps parent gates and adds the survivorship predicate', async () => {
    await repo.findProducts({ sort: 'relevance', page: 1, limit: 20 });

    const where = (findManyArgs as { where: Record<string, unknown> }).where;

    expect(where['includeInOnlineCatalog']).toBe(true);
    expect(where['type']).toBe('PRODUCT');
    expect(where['AND']).toEqual([PUBLICATION_SURVIVORSHIP]);
  });

  it('count reuses the exact survivorship where as findMany', async () => {
    await repo.findProducts({
      sort: 'relevance',
      page: 1,
      limit: 20,
      q: 'bottle',
    });

    const listWhere = (findManyArgs as { where: unknown }).where;
    const countWhere = (countArgs as { where: unknown }).where;

    expect(countWhere).toEqual(listWhere);
    expect(countWhere).toHaveProperty('AND', [PUBLICATION_SURVIVORSHIP]);
  });

  it('category facets group by the same survivorship predicate', async () => {
    await repo.findCategoryFacets({});

    const where = (groupByArgs as { where: Record<string, unknown> }).where;

    expect(where['includeInOnlineCatalog']).toBe(true);
    expect(where['type']).toBe('PRODUCT');
    expect(where['AND']).toEqual([PUBLICATION_SURVIVORSHIP]);
  });

  it('detail adds the missing type PRODUCT gate plus survivorship', async () => {
    await repo.findProductById('prod-1');

    const args = findFirstArgs as { where: unknown; include: unknown };

    expect(args.where).toEqual({
      id: 'prod-1',
      includeInOnlineCatalog: true,
      // audit-fixes PRODUCTOS-08 — archived products leave the store.
      archivedAt: null,
      type: 'PRODUCT',
      AND: [PUBLICATION_SURVIVORSHIP],
    });
    expect(args.include).toBeDefined();
  });

  it('list variant projection filters out OFF variants', async () => {
    await repo.findProducts({ sort: 'relevance', page: 1, limit: 20 });

    const variants = (
      findManyArgs as {
        include: {
          variants: {
            where?: unknown;
            select?: unknown;
          };
        };
      }
    ).include.variants;

    expect(variants.where).toEqual({
      catalogPublishMode: { not: 'OFF' },
    });
    expect(variants.select).toBeDefined();
  });

  it('detail variant projection filters out OFF variants', async () => {
    await repo.findProductById('prod-1');

    const variants = (
      findFirstArgs as {
        include: { variants: { where?: unknown; include?: unknown } };
      }
    ).include.variants;

    expect(variants.where).toEqual({
      catalogPublishMode: { not: 'OFF' },
    });
    expect(variants.include).toBeDefined();
  });

  it('variant text search cannot be revealed by an OFF variant', async () => {
    await repo.findProducts({
      q: '8 kg',
      sort: 'relevance',
      page: 1,
      limit: 20,
    });

    const or = (
      findManyArgs as {
        where: { OR: Array<{ variants?: { some?: unknown } }> };
      }
    ).where.OR;

    const variantClause = or.find((c) => 'variants' in c);

    expect(variantClause?.variants?.some).toEqual({
      catalogPublishMode: { not: 'OFF' },
      OR: [
        { name: { contains: '8 kg', mode: 'insensitive' } },
        { option: { contains: '8 kg', mode: 'insensitive' } },
        { value: { contains: '8 kg', mode: 'insensitive' } },
        {
          optionValues: {
            some: { value: { contains: '8 kg', mode: 'insensitive' } },
          },
        },
      ],
    });
  });

  it('survivorship admits non-variant and INHERIT/ON products but not all-OFF', async () => {
    await repo.findProducts({ sort: 'relevance', page: 1, limit: 20 });

    const predicate = ((
      findManyArgs as {
        where: { AND: Record<string, unknown>[] };
      }
    ).where.AND ?? [])[0];

    expect(predicate).toEqual({
      OR: [
        { hasVariants: false },
        { variants: { some: { catalogPublishMode: { not: 'OFF' } } } },
      ],
    });
  });

  it('survivorship never widens a false parent gate (ANDed, not ORed)', async () => {
    await repo.findProducts({ sort: 'relevance', page: 1, limit: 20 });

    const where = (findManyArgs as { where: Record<string, unknown> }).where;

    // Parent gate stays a sibling requirement: only the AND conjunction
    // carries survivorship, so includeInOnlineCatalog=false still excludes.
    expect(where['includeInOnlineCatalog']).toBe(true);
    expect(where).not.toHaveProperty('OR');
  });
});

/**
 * F1.WU5c2 — the repository must carry catalogPublishMode through both
 * variant projections so the mapper can defensively enforce publication
 * for alternate/legacy callers that bypass the SQL gates.
 */
describe('F1.WU5c2 repository variant-mode projection', () => {
  let repo: PrismaPublicCatalogRepository;
  let findManyArgs: unknown;
  let findFirstArgs: unknown;

  beforeEach(() => {
    findManyArgs = undefined;
    findFirstArgs = undefined;

    const mockTenantPrisma = {
      getClient: () => ({
        product: {
          findMany: jest.fn().mockImplementation((args: unknown) => {
            findManyArgs = args;
            return Promise.resolve([]);
          }),
          count: jest.fn().mockResolvedValue(0),
          groupBy: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn().mockImplementation((args: unknown) => {
            findFirstArgs = args;
            return Promise.resolve(null);
          }),
        },
      }),
      getTenantId: () => 'tenant-1',
    } as unknown as TenantPrismaService;

    const mockPrisma = {
      category: { findMany: jest.fn().mockResolvedValue([]) },
      tenant: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    repo = new PrismaPublicCatalogRepository(mockPrisma, mockTenantPrisma);
  });

  it('list variant projection carries catalogPublishMode to the mapper (F1.WU5c2)', async () => {
    await repo.findProducts({ sort: 'relevance', page: 1, limit: 20 });

    const variants = (
      findManyArgs as {
        include: { variants: { select?: Record<string, unknown> } };
      }
    ).include.variants;

    expect(variants.select?.catalogPublishMode).toBe(true);
  });

  it('detail variant projection carries catalogPublishMode to the mapper (F1.WU5c2)', async () => {
    await repo.findProductById('prod-1');

    const variants = (
      findFirstArgs as {
        include: {
          variants: {
            where?: unknown;
            select?: unknown;
            include?: unknown;
          };
        };
      }
    ).include.variants;

    // The detail projection is include-based: every variant scalar —
    // catalogPublishMode included — reaches the mapper for its defensive
    // OFF filter. If this ever becomes a restrictive select, the mode must
    // be added explicitly.
    expect(variants.where).toEqual({ catalogPublishMode: { not: 'OFF' } });
    expect(variants.select).toBeUndefined();
    expect(variants.include).toBeDefined();
  });
});

describe('F2.WU6 resolveTenantCatalogContext', () => {
  const OK = {
    globalPriceListId: 'gpl-1',
    isCatalogDefault: false,
    globalPriceList: { name: 'Lista Mayoreo' },
    tenant: {
      id: 'tenant-1',
      slug: 'ctx-tenant',
      isActive: true,
      catalogPublished: true,
      catalogStockPresentationDefault: 'CUSTOM_QUANTITY',
      catalogStockPresentationDefaultCustomQty: 25,
    },
  };
  const STOCK_DEFAULTS = {
    catalogStockPresentationDefault: 'CUSTOM_QUANTITY',
    catalogStockPresentationDefaultCustomQty: 25,
  };
  const setup = (binding: unknown) => {
    const findFirst = jest.fn().mockResolvedValue(binding);
    const repo = new PrismaPublicCatalogRepository(
      {} as unknown as PrismaService,
      {
        getClient: () => ({ tenantCatalogPriceList: { findFirst } }),
      } as unknown as TenantPrismaService,
    );
    return { findFirst, repo };
  };

  it('resolves omitted (default) and supplied IDs through one exact predicate', async () => {
    const { findFirst, repo } = setup({ ...OK, isCatalogDefault: true });

    await expect(
      repo.resolveTenantCatalogContext?.('ctx-tenant'),
    ).resolves.toEqual({
      tenantId: 'tenant-1',
      tenantSlug: 'ctx-tenant',
      globalPriceListId: 'gpl-1',
      name: 'Lista Mayoreo',
      isCatalogDefault: true,
      stockPresentationDefaults: STOCK_DEFAULTS,
      // P4 S2 — the published-editorial switch rides the same lookup.
      requiresPublishedEditorial: false,
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isCatalogDefault: true } }),
    );

    findFirst.mockResolvedValue(OK);
    await expect(
      repo.resolveTenantCatalogContext?.('ctx-tenant', 'gpl-9'),
    ).resolves.toMatchObject({ globalPriceListId: 'gpl-1' });
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { globalPriceListId: 'gpl-9' } }),
    );
  });

  it('carries tenant stock-presentation defaults from the same one-query lookup (F3.WU9 slice 5)', async () => {
    const { findFirst, repo } = setup({ ...OK, isCatalogDefault: true });

    // Omitted resolution: one query, defaults projected from the tenant.
    await expect(
      repo.resolveTenantCatalogContext?.('ctx-tenant'),
    ).resolves.toMatchObject({ stockPresentationDefaults: STOCK_DEFAULTS });
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          tenant: {
            select: expect.objectContaining({
              catalogStockPresentationDefault: true,
              catalogStockPresentationDefaultCustomQty: true,
            }),
          },
        }),
      }),
    );

    // Explicit resolution: same single lookup, same tenant defaults.
    findFirst.mockClear();
    findFirst.mockResolvedValue(OK);
    await expect(
      repo.resolveTenantCatalogContext?.('ctx-tenant', 'gpl-9'),
    ).resolves.toMatchObject({ stockPresentationDefaults: STOCK_DEFAULTS });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('D33: the context name is the customer-facing name, falling back to the internal name', async () => {
    const { findFirst, repo } = setup({
      ...OK,
      globalPriceList: {
        name: 'PUBLICO',
        customerFacingName: 'Precio regular',
      },
    });
    await expect(
      repo.resolveTenantCatalogContext?.('ctx-tenant'),
    ).resolves.toMatchObject({ name: 'Precio regular' });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          globalPriceList: { select: { name: true, customerFacingName: true } },
        }),
      }),
    );

    findFirst.mockResolvedValue({
      ...OK,
      globalPriceList: { name: 'Mayoreo', customerFacingName: null },
    });
    await expect(
      repo.resolveTenantCatalogContext?.('ctx-tenant'),
    ).resolves.toMatchObject({ name: 'Mayoreo' });
  });

  it('collapses every miss into one null with exactly one lookup each', async () => {
    const { findFirst, repo } = setup(null);
    await expect(
      repo.resolveTenantCatalogContext?.('ctx-tenant', 'gpl-404'),
    ).resolves.toBeNull();

    // Slug mismatch and inactive/unpublished tenant rows fail closed too.
    findFirst
      .mockResolvedValueOnce({ ...OK, tenant: { ...OK.tenant, slug: 'other' } })
      .mockResolvedValueOnce({
        ...OK,
        tenant: { ...OK.tenant, isActive: false },
      })
      .mockResolvedValueOnce({
        ...OK,
        tenant: { ...OK.tenant, catalogPublished: false },
      });
    for (let i = 0; i < 3; i++) {
      await expect(
        repo.resolveTenantCatalogContext?.('ctx-tenant'),
      ).resolves.toBeNull();
    }
    expect(findFirst).toHaveBeenCalledTimes(4);
  });
});

interface CartCandidatesQuery {
  where?: Record<string, unknown>;
  select?: {
    priceLists?: { where?: Record<string, unknown> };
    variants?: {
      where?: Record<string, unknown>;
      select?: { variantPrices?: { where?: Record<string, unknown> } };
    };
    images?: { where?: Record<string, unknown> };
    catalogPriceLists?: { where?: Record<string, unknown> };
    [field: string]: unknown;
  };
}

/**
 * F2.WU7 slice 1 — dormant `findPublicCartCandidates` seam. Pure bulk-load:
 * tenant/context mismatch never reaches the database, nested predicates
 * repeat same-tenant ownership so a mutation cannot widen disclosure, and
 * no publication/stock/price decision is applied (OFF/excluded retained).
 */
describe('F2.WU7 slice 1 findPublicCartCandidates', () => {
  const context = (globalPriceListId: string) => ({
    tenantId: 'tenant-1',
    tenantSlug: 'ctx-tenant',
    globalPriceListId,
    name: 'Lista',
    isCatalogDefault: false,
    stockPresentationDefaults: {
      catalogStockPresentationDefault: 'SYSTEM_STATUS',
      catalogStockPresentationDefaultCustomQty: null,
    },
  });
  const baseInput = {
    tenantId: 'tenant-1',
    context: context('gpl-A'),
    productIds: ['p-1', 'p-2'],
    variantIds: ['v-1'],
  };
  const WRITE_DELEGATES =
    'create update upsert delete createMany updateMany deleteMany'.split(' ');

  let findMany: jest.Mock<Promise<unknown[]>, [CartCandidatesQuery]>;
  let writeDelegates: jest.Mock<Promise<unknown>, []>[];

  const buildRepo = () =>
    new PrismaPublicCatalogRepository(
      {} as unknown as PrismaService,
      {
        getClient: () => ({
          product: {
            findMany,
            ...Object.fromEntries(
              WRITE_DELEGATES.map((name, i) => [name, writeDelegates[i]]),
            ),
          },
        }),
        getTenantId: () => 'tenant-1',
      } as unknown as TenantPrismaService,
    );

  beforeEach(() => {
    findMany = jest
      .fn<Promise<unknown[]>, [CartCandidatesQuery]>()
      .mockResolvedValue([]);
    writeDelegates = WRITE_DELEGATES.map((name) =>
      jest.fn<Promise<unknown>, []>().mockName(name),
    );
  });

  it('returns no candidates on tenant/context mismatch without any database call', async () => {
    const repo = buildRepo();

    const result = await repo.findPublicCartCandidates({
      ...baseInput,
      tenantId: 'tenant-2',
    });

    expect(result).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
    writeDelegates.forEach((d) => expect(d).not.toHaveBeenCalled());
  });

  it('issues exactly one tenant-scoped product.findMany limited to requested IDs', async () => {
    const repo = buildRepo();

    await repo.findPublicCartCandidates(baseInput);

    expect(findMany).toHaveBeenCalledTimes(1);
    const args = findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      tenantId: 'tenant-1',
      id: { in: ['p-1', 'p-2'] },
    });
    expect(args.select).toBeDefined();
    writeDelegates.forEach((d) => expect(d).not.toHaveBeenCalled());
  });

  it('projects exact selected-context positive prices; different lists differ', async () => {
    const repo = buildRepo();

    await repo.findPublicCartCandidates(baseInput);
    await repo.findPublicCartCandidates({
      ...baseInput,
      context: context('gpl-B'),
    });

    const [a, b] = findMany.mock.calls.map((c) => c[0]);
    expect(a.select?.priceLists?.where).toEqual({
      tenantId: 'tenant-1',
      globalPriceListId: 'gpl-A',
      priceCents: { gt: 0 },
    });
    expect(a.select?.variants?.select?.variantPrices?.where).toEqual({
      tenantId: 'tenant-1',
      priceList: { tenantId: 'tenant-1', globalPriceListId: 'gpl-A' },
      priceCents: { gt: 0 },
    });
    expect(b.select?.priceLists?.where).toEqual({
      tenantId: 'tenant-1',
      globalPriceListId: 'gpl-B',
      priceCents: { gt: 0 },
    });
    expect(a.select?.priceLists?.where).not.toEqual(
      b.select?.priceLists?.where,
    );
    expect(a.select?.variants?.select?.variantPrices?.where).not.toEqual(
      b.select?.variants?.select?.variantPrices?.where,
    );
  });

  it('empty variantIds loads no variants; requested variants stay tenant-scoped', async () => {
    const repo = buildRepo();

    await repo.findPublicCartCandidates({ ...baseInput, variantIds: [] });
    expect(findMany.mock.calls[0][0].select?.variants?.where).toEqual({
      tenantId: 'tenant-1',
      id: { in: [] },
    });

    await repo.findPublicCartCandidates({
      ...baseInput,
      variantIds: ['v-1', 'v-2'],
    });
    expect(findMany.mock.calls[1][0].select?.variants?.where).toEqual({
      tenantId: 'tenant-1',
      id: { in: ['v-1', 'v-2'] },
    });
  });

  it('projects main image, allowlist rows, and stock fields without default/fallback/write queries', async () => {
    const repo = buildRepo();

    await repo.findPublicCartCandidates(baseInput);

    const args = findMany.mock.calls[0][0];
    expect(args.select?.images?.where).toEqual({
      isMain: true,
      variantId: null,
    });
    expect(args.select?.catalogPriceLists?.where).toEqual({
      tenantId: 'tenant-1',
    });
    for (const field of [
      'type',
      'includeInOnlineCatalog',
      'hasVariants',
      'useStock',
      'quantity',
      'minQuantity',
      'hidePriceInOnlineCatalog',
      'requiresPrescription',
    ]) {
      expect(args.select?.[field]).toBe(true);
    }
    const serialized = JSON.stringify(args);
    expect(serialized).not.toContain('isDefault');
    expect(serialized).not.toContain('OFF');
    writeDelegates.forEach((d) => expect(d).not.toHaveBeenCalled());
  });

  it('retains excluded/SERVICE products and OFF variants with empty exact prices for later reconciliation', async () => {
    findMany.mockResolvedValue([
      {
        id: 'p-svc',
        name: 'Servicio',
        type: 'SERVICE',
        includeInOnlineCatalog: true,
        hasVariants: false,
        useStock: true,
        quantity: 0,
        minQuantity: 1,
        hidePriceInOnlineCatalog: false,
        requiresPrescription: false,
        images: [{ url: 'https://cdn.example.com/main.jpg' }],
        catalogPriceLists: [{ globalPriceListId: 'gpl-A' }],
        priceLists: [],
        variants: [],
      },
      {
        id: 'p-off',
        name: 'Con OFF',
        type: 'PRODUCT',
        includeInOnlineCatalog: false,
        hasVariants: true,
        useStock: false,
        quantity: 9,
        minQuantity: 2,
        hidePriceInOnlineCatalog: true,
        requiresPrescription: false,
        images: [],
        catalogPriceLists: [],
        priceLists: [{ priceCents: 1200 }],
        variants: [
          {
            id: 'v-1',
            name: 'V1',
            catalogPublishMode: 'OFF',
            quantity: 4,
            minQuantity: 1,
            variantPrices: [],
          },
        ],
      },
    ]);
    const repo = buildRepo();

    const candidates = await repo.findPublicCartCandidates(baseInput);

    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      type: 'SERVICE',
      includeInOnlineCatalog: true,
      priceLists: [],
      images: [{ url: 'https://cdn.example.com/main.jpg' }],
      catalogPriceLists: [{ globalPriceListId: 'gpl-A' }],
    });
    expect(candidates[1]).toMatchObject({
      includeInOnlineCatalog: false,
      useStock: false,
      quantity: 9,
      minQuantity: 2,
      priceLists: [{ priceCents: 1200 }],
      variants: [
        {
          id: 'v-1',
          catalogPublishMode: 'OFF',
          quantity: 4,
          minQuantity: 1,
          variantPrices: [],
        },
      ],
    });
  });
});

/**
 * F3.WU9 slice 8 — transport-only contextual list projection: the
 * publication-gated `listPublicProducts` seam additionally carries the
 * persisted product-level stock-presentation override scalars and the
 * internal `stockPresentationParticipants` snapshot. No public list/card
 * presentation behavior, response shape, or count metadata changes.
 */
describe('F3.WU9 slice 8 listPublicProducts transport-only projection', () => {
  const CONTEXT = {
    tenantId: 'tenant-1',
    tenantSlug: 'ctx-tenant',
    globalPriceListId: 'gpl-A',
    name: 'Lista',
    isCatalogDefault: false,
    stockPresentationDefaults: {
      catalogStockPresentationDefault: 'SYSTEM_STATUS',
      catalogStockPresentationDefaultCustomQty: null,
    },
  };
  const FILTERS = { sort: 'relevance' as const, page: 1, limit: 20 };

  let findMany: jest.Mock;
  let count: jest.Mock;
  let groupBy: jest.Mock;
  let categoryFindMany: jest.Mock;

  const buildRepo = () =>
    new PrismaPublicCatalogRepository(
      {
        category: { findMany: categoryFindMany },
      } as unknown as PrismaService,
      {
        getClient: () => ({
          product: { findMany, count, groupBy },
          // D15 — own-price read for variants that could inherit.
          variantPrice: { findMany: variantPriceFindMany },
        }),
      } as unknown as TenantPrismaService,
    );

  let variantPriceFindMany: jest.Mock;

  beforeEach(() => {
    findMany = jest.fn().mockResolvedValue([]);
    count = jest.fn().mockResolvedValue(1);
    groupBy = jest.fn().mockResolvedValue([]);
    categoryFindMany = jest.fn().mockResolvedValue([]);
    variantPriceFindMany = jest.fn().mockResolvedValue([]);
  });

  const list = () =>
    buildRepo().listPublicProducts({
      tenantId: 'tenant-1',
      context: CONTEXT,
      filters: FILTERS,
    });

  it('transports persisted product overrides through the deliberate root include and preserves custom quantity 0', async () => {
    findMany.mockResolvedValue([
      {
        id: 'p-simple',
        name: 'Simple',
        description: null,
        hasVariants: false,
        useStock: true,
        quantity: 7,
        minQuantity: 2,
        hidePriceInOnlineCatalog: false,
        requiresPrescription: false,
        category: { id: 'cat-1', name: 'Alimento' },
        brand: { name: 'Brand' },
        images: [{ url: 'https://cdn.example.com/p.jpg' }],
        priceLists: [{ priceCents: 1500 }],
        variants: [],
        onlineStockPresentation: 'CUSTOM_QUANTITY',
        onlineStockPresentationCustomQty: 0,
      },
    ]);

    const result = await list();

    // The list query keeps its root `include` (no restrictive root
    // `select`), so every persisted product scalar — the stock-presentation
    // overrides included — reaches the projection contract.
    const args = findMany.mock.calls[0][0];
    expect(args.include).toBeDefined();
    expect(args.select).toBeUndefined();

    expect(result.items[0].onlineStockPresentation).toBe('CUSTOM_QUANTITY');
    // Explicit custom quantity `0` survives — it is not collapsed to null.
    expect(result.items[0].onlineStockPresentationCustomQty).toBe(0);
  });

  it('snapshots every same-tenant non-OFF variant before display eligibility, including unpriced, zero-priced, and context-less rows', async () => {
    findMany.mockResolvedValue([
      {
        id: 'p-var',
        name: 'Con variantes',
        description: null,
        hasVariants: true,
        useStock: true,
        quantity: 0,
        minQuantity: 1,
        hidePriceInOnlineCatalog: false,
        requiresPrescription: false,
        category: { id: 'cat-1', name: 'Alimento' },
        brand: { name: 'Brand' },
        images: [],
        priceLists: [{ priceCents: 1500 }],
        variants: [
          // Unpriced in the selected context (empty variantPrices).
          {
            id: 'v-1',
            name: 'A',
            option: 'x',
            value: 'a',
            quantity: 3,
            minQuantity: 1,
            catalogPublishMode: 'ON',
            variantPrices: [],
          },
          // Zero-priced: excluded from variantPrices (gt: 0), never from participants.
          {
            id: 'v-2',
            name: 'B',
            option: 'x',
            value: 'b',
            quantity: 0,
            minQuantity: 0,
            catalogPublishMode: 'INHERIT',
            variantPrices: [],
          },
          // Priced in the selected context.
          {
            id: 'v-3',
            name: 'C',
            option: 'x',
            value: 'c',
            quantity: 12,
            minQuantity: 4,
            catalogPublishMode: 'INHERIT',
            variantPrices: [{ priceCents: 900 }],
          },
        ],
        onlineStockPresentation: null,
        onlineStockPresentationCustomQty: null,
      },
      {
        id: 'p-plain',
        name: 'Simple',
        description: null,
        hasVariants: false,
        useStock: true,
        quantity: 7,
        minQuantity: 2,
        hidePriceInOnlineCatalog: false,
        requiresPrescription: false,
        category: { id: 'cat-1', name: 'Alimento' },
        brand: { name: 'Brand' },
        images: [],
        priceLists: [{ priceCents: 1500 }],
        variants: [],
        onlineStockPresentation: null,
        onlineStockPresentationCustomQty: null,
      },
    ]);

    const result = await list();

    // Exact-shape equality proves each participant carries ONLY
    // quantity/minQuantity — no IDs, publish modes, or other operational
    // values — and that unpriced/zero-priced variants still participate.
    expect(result.items[0].stockPresentationParticipants).toEqual([
      { quantity: 3, minQuantity: 1 },
      { quantity: 0, minQuantity: 0 },
      { quantity: 12, minQuantity: 4 },
    ]);
    expect(result.items[1].stockPresentationParticipants).toEqual([]);
  });

  it('keeps the existing same-tenant non-OFF variant gates so OFF/cross-tenant variants never participate', async () => {
    await list();

    const args = findMany.mock.calls[0][0];
    expect(args.include?.variants?.where).toEqual({
      tenantId: 'tenant-1',
      catalogPublishMode: { not: 'OFF' },
    });
  });

  it('keeps the public list response shape, pagination inputs, and count metadata unchanged', async () => {
    const rows = [
      {
        id: 'p-simple',
        name: 'Simple',
        description: null,
        hasVariants: false,
        useStock: true,
        quantity: 7,
        minQuantity: 2,
        hidePriceInOnlineCatalog: false,
        requiresPrescription: false,
        category: { id: 'cat-1', name: 'Alimento' },
        brand: { name: 'Brand' },
        images: [{ url: 'https://cdn.example.com/p.jpg' }],
        priceLists: [{ priceCents: 1500 }],
        variants: [],
        onlineStockPresentation: null,
        onlineStockPresentationCustomQty: null,
      },
    ];
    let capturedArgs: unknown;
    findMany.mockImplementation((args: unknown) => {
      capturedArgs = args;
      return Promise.resolve(rows);
    });
    // First count = eligible, second count = base (both before pagination).
    count.mockReset().mockResolvedValueOnce(2).mockResolvedValueOnce(5);
    groupBy.mockResolvedValue([{ categoryId: 'cat-1', _count: { id: 2 } }]);
    categoryFindMany.mockResolvedValue([{ id: 'cat-1', name: 'Alimento' }]);

    const result = await list();

    expect(Object.keys(result).sort()).toEqual([
      'categories',
      'excludedCount',
      'items',
      'total',
    ]);
    expect(result.total).toBe(2);
    expect(result.excludedCount).toBe(3);
    // Facets still resolve names through the global category table.
    expect(result.categories).toEqual([
      { id: 'cat-1', name: 'Alimento', count: 2 },
    ]);
    // Pagination inputs are untouched by the transport-only projection.
    expect(capturedArgs).toMatchObject({ skip: 0, take: 20 });
    // Transport-only: items gain participants but no public presentation surface.
    expect(result.items[0]).toMatchObject({
      id: 'p-simple',
      priceLists: [{ priceCents: 1500 }],
      stockPresentationParticipants: [],
    });
    expect(result.items[0]).not.toHaveProperty('stockPresentation');
  });
});

interface CardImageQuery {
  include?: {
    images?: {
      where?: Record<string, unknown>;
      orderBy?: Record<string, unknown>[];
      take?: number;
      select?: Record<string, unknown>;
    };
  };
}

/**
 * Public-catalog card image fallback — the two list projections must select
 * the same product-level image the detail projection already selects: a main
 * product image wins, otherwise the lowest `sortOrder` product-level image,
 * and a variant image (`variantId != null`) never fills a card.
 */
describe('public catalog card image fallback (list projections)', () => {
  const EXPECTED_IMAGES_SELECTOR = {
    where: { variantId: null },
    orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
    take: 1,
    select: { url: true },
  };

  const CONTEXT: ResolvedPublicCatalogContext = {
    tenantId: 'tenant-1',
    tenantSlug: 'ctx-tenant',
    globalPriceListId: 'gpl-A',
    name: 'Lista',
    isCatalogDefault: false,
    stockPresentationDefaults: {
      catalogStockPresentationDefault: 'SYSTEM_STATUS',
      catalogStockPresentationDefaultCustomQty: null,
    },
  };

  let findMany: jest.Mock<Promise<unknown[]>, [CardImageQuery]>;

  const buildRepo = () =>
    new PrismaPublicCatalogRepository(
      {
        category: { findMany: jest.fn().mockResolvedValue([]) },
      } as unknown as PrismaService,
      {
        getClient: () => ({
          product: {
            findMany,
            count: jest.fn().mockResolvedValue(0),
            groupBy: jest.fn().mockResolvedValue([]),
          },
        }),
      } as unknown as TenantPrismaService,
    );

  beforeEach(() => {
    findMany = jest
      .fn<Promise<unknown[]>, [CardImageQuery]>()
      .mockResolvedValue([]);
  });

  it('findProducts projects a main product image first, then the lowest sortOrder, never a variant image', async () => {
    await buildRepo().findProducts({
      sort: 'relevance',
      page: 1,
      limit: 20,
    });

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].include?.images).toEqual(
      EXPECTED_IMAGES_SELECTOR,
    );
  });

  it('listPublicProducts projects the same product-level card image selector', async () => {
    await buildRepo().listPublicProducts({
      tenantId: 'tenant-1',
      context: CONTEXT,
      filters: { sort: 'relevance', page: 1, limit: 20 },
    });

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].include?.images).toEqual(
      EXPECTED_IMAGES_SELECTOR,
    );
  });
});
