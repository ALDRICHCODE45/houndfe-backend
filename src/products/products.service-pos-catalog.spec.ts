/**
 * ProductsService — POS Catalog Search Tests
 *
 * Tests for searchForPOS method: Prisma query generation, filters, pagination, mapping.
 */
import { ProductsService } from './products.service';
import type { IProductRepository } from './domain/product.repository';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

// ── Minimal mocks ──────────────────────────────────────────────────────

function makeMockRepo(overrides: Partial<IProductRepository> = {}) {
  return {
    findById: jest.fn(),
    findBySku: jest.fn(),
    findByBarcode: jest.fn(),
    findAll: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    isSkuTaken: jest.fn<Promise<boolean>, any>().mockResolvedValue(false),
    isBarcodeTaken: jest.fn<Promise<boolean>, any>().mockResolvedValue(false),
    ...overrides,
  } as jest.Mocked<IProductRepository>;
}

function makeMockPrisma() {
  return {
    product: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
      // pos-manager-approval / T4 (S6) — categoryCounts grouped read.
      groupBy: jest.fn().mockResolvedValue([]),
    },
    backorder: { groupBy: jest.fn().mockResolvedValue([]) },
    // reserved-stock / T1: deferred-sale holds.
    stockMovement: { groupBy: jest.fn().mockResolvedValue([]) },
  };
}

function makeMockFilesService() {
  return {
    uploadAndRegister: jest.fn(),
    delete: jest.fn(),
    findById: jest.fn(),
    findByIds: jest.fn(),
  } as any;
}

function createService(
  repo: IProductRepository,
  prisma: ReturnType<typeof makeMockPrisma>,
) {
  return new ProductsService(
    repo,
    prisma as any,
    makeMockFilesService(),
    {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    } as any,
    {
      assertExists: jest.fn().mockResolvedValue(undefined),
      search: jest.fn(),
      findByKey: jest.fn(),
    } as any,
    makeStockJournalStub(),
  );
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('ProductsService — searchForPOS', () => {
  let repo: ReturnType<typeof makeMockRepo>;
  let prisma: ReturnType<typeof makeMockPrisma>;
  let service: ProductsService;

  beforeEach(() => {
    repo = makeMockRepo();
    prisma = makeMockPrisma();
    service = createService(repo, prisma);
  });

  it('should return paginated products with sellInPos=true', async () => {
    // Arrange
    const mockProducts = [
      {
        id: 'prod-1',
        name: 'Aspirina',
        sku: 'ASP-500',
        barcode: '7501234567890',
        unit: 'PIEZA',
        hasVariants: false,
        useStock: true,
        quantity: 120,
        minQuantity: 10,
        sellInPos: true,
        category: { id: 'cat-1', name: 'Medicamentos' },
        brand: { id: 'brand-1', name: 'Bayer' },
        images: [{ url: 'https://example.com/asp.jpg', isMain: true }],
        priceLists: [
          {
            priceCents: 5000,
            globalPriceList: { name: 'PUBLICO', isDefault: true },
          },
        ],
        variants: [],
      },
    ];

    prisma.product.findMany.mockResolvedValue(mockProducts);
    prisma.product.count.mockResolvedValue(1);

    // Act
    const result = await service.searchForPOS({ limit: 25, offset: 0 });

    // Assert
    expect(result.total).toBe(1);
    expect(result.limit).toBe(25);
    expect(result.offset).toBe(0);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('prod-1');
    expect(result.items[0].name).toBe('Aspirina');
    expect(result.items[0].mainImage).toBe('https://example.com/asp.jpg');
    expect(result.items[0].price).toEqual({
      priceCents: 5000,
      priceDecimal: 50,
      priceListName: 'PUBLICO',
    });
    expect(result.items[0].stock).toEqual({
      quantity: 120,
      minQuantity: 10,
      location: null,
      stockOnHand: 120,
      reservedForBackorders: 0,
      availableToSell: 120,
      reserved: { total: 0, backorders: 0, deferredSales: 0 },
      // bulk-selling / T1 (S6) — integer product: plain integer strings.
      quantityDisplay: '120',
      minQuantityDisplay: '10',
      stockOnHandDisplay: '120',
      availableToSellDisplay: '120',
      reservedTotalDisplay: '0',
    });
  });

  it('should query POS catalog using tenant prisma client', async () => {
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);

    const tenantPrisma = {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    };
    const serviceWithTenantSpy = new ProductsService(
      repo,
      prisma as any,
      makeMockFilesService(),
      tenantPrisma as any,
      {
        assertExists: jest.fn().mockResolvedValue(undefined),
        search: jest.fn(),
        findByKey: jest.fn(),
      } as any,
      makeStockJournalStub(),
    );

    await serviceWithTenantSpy.searchForPOS({ limit: 25, offset: 0 });

    expect(tenantPrisma.getClient).toHaveBeenCalled();
  });

  it('should filter by search query across product name, SKU, barcode', async () => {
    // Arrange
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);

    // Act
    await service.searchForPOS({ q: 'Aspirina', limit: 25, offset: 0 });

    // Assert
    const call = prisma.product.findMany.mock.calls[0][0];
    expect(call.where.OR).toBeDefined();
    expect(call.where.OR.length).toBeGreaterThan(0);
  });

  it('requires every word of a multi-word search (PRODUCTOS-11 / report 3.14)', async () => {
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);

    await service.searchForPOS({
      q: 'croquetas perro',
      inStock: true,
      limit: 25,
      offset: 0,
    });

    type Clause = { OR?: Array<{ name?: { contains?: string } }> };
    const { where } = (
      prisma.product.findMany.mock.calls[0] as [
        { where: { AND: Clause[]; OR?: unknown } },
      ]
    )[0];
    const words = where.AND.map((c) => c.OR?.[0]?.name?.contains).filter(
      Boolean,
    );
    expect(words).toEqual(['croqueta', 'perro']);
    expect(where.OR).toBeUndefined();
  });

  // bulk-read-gaps (FE report 1, 3) — presentations in the POS catalog.
  it('searches active presentation SKU / barcode (UPC-A ↔ EAN-13 twins) per word', async () => {
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);

    await service.searchForPOS({ q: '012345678912', limit: 25, offset: 0 });

    const call = (
      prisma.product.findMany.mock.calls[0] as [
        {
          where: { OR: unknown[] };
          include: { bulkPresentations: unknown };
        },
      ]
    )[0];
    expect(call.where.OR).toContainEqual({
      bulkPresentations: {
        some: {
          archivedAt: null,
          OR: [
            { sku: { contains: '012345678912', mode: 'insensitive' } },
            { barcode: { contains: '012345678912', mode: 'insensitive' } },
            { barcode: { in: ['012345678912', '0012345678912'] } },
          ],
        },
      },
    });
    expect(call.include.bulkPresentations).toMatchObject({
      where: { archivedAt: null },
    });
  });

  it('maps active presentations (pack price) and the presentation the query hit', async () => {
    const presentationRow = (over: Record<string, unknown>) => ({
      productId: 'prod-b',
      variantId: null,
      fixedPriceCents: null,
      sku: null,
      barcode: null,
      position: 0,
      archivedAt: null,
      createdAt: new Date('2026-12-08T18:00:00.000Z'),
      updatedAt: new Date('2026-12-08T18:00:00.000Z'),
      ...over,
    });
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'prod-b',
        name: 'Croqueta granel',
        sku: null,
        barcode: null,
        unit: 'KILOGRAMO',
        soldInBulk: true,
        quantityScale: 1000,
        hasVariants: false,
        useStock: true,
        quantity: 5000,
        minQuantity: 0,
        sellInPos: true,
        category: null,
        brand: null,
        images: [],
        priceLists: [
          {
            priceCents: 10000,
            globalPriceList: { name: 'PUBLICO', isDefault: true },
          },
        ],
        variants: [],
        bulkPresentations: [
          presentationRow({
            id: 'bp-sack',
            name: 'Costal 1 kg',
            baseQuantity: 1000,
            fixedPriceCents: 9000,
          }),
          presentationRow({
            id: 'bp-bag',
            name: 'Bolsa 400 g',
            baseQuantity: 400,
            sku: 'CROQ-400',
            barcode: '0012345678912',
            position: 1,
          }),
        ],
      },
    ]);
    prisma.product.count.mockResolvedValue(1);

    const scanned = await service.searchForPOS({
      q: ' 012345678912 ',
      limit: 25,
      offset: 0,
    });
    const item = scanned.items[0];
    expect(
      item.presentations.map((p) => [p.id, p.priceCents, p.priceSource]),
    ).toEqual([
      ['bp-sack', 9000, 'FIXED'],
      ['bp-bag', 4000, 'COMPUTED'],
    ]);
    expect(item.presentations[1]).toMatchObject({
      baseQuantity: 400,
      baseQuantityDisplay: '0.400',
      displayUnit: 'kg',
    });
    expect(item.matchedPresentation).toMatchObject({ id: 'bp-bag' });

    const bySku = await service.searchForPOS({ q: 'croq-400' });
    expect(bySku.items[0].matchedPresentation?.id).toBe('bp-bag');
    const byName = await service.searchForPOS({ q: 'croqueta' });
    expect(byName.items[0].matchedPresentation).toBeNull();
  });

  it('should filter by categoryId when provided', async () => {
    // Arrange
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);

    // Act
    await service.searchForPOS({
      categoryId: 'cat-1',
      limit: 25,
      offset: 0,
    });

    // Assert
    const call = prisma.product.findMany.mock.calls[0][0];
    expect(call.where.categoryId).toBe('cat-1');
  });

  it('should filter by brandId when provided', async () => {
    // Arrange
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);

    // Act
    await service.searchForPOS({ brandId: 'brand-1', limit: 25, offset: 0 });

    // Assert
    const call = prisma.product.findMany.mock.calls[0][0];
    expect(call.where.brandId).toBe('brand-1');
  });

  it('should apply pagination with limit and offset', async () => {
    // Arrange
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(60);

    // Act
    await service.searchForPOS({ limit: 25, offset: 25 });

    // Assert
    const call = prisma.product.findMany.mock.calls[0][0];
    expect(call.take).toBe(25);
    expect(call.skip).toBe(25);
  });

  it('should return product with variants when hasVariants=true', async () => {
    // Arrange
    const mockProducts = [
      {
        id: 'prod-2',
        name: 'Camisa',
        sku: null,
        barcode: null,
        unit: 'PIEZA',
        hasVariants: true,
        useStock: true,
        quantity: 0,
        minQuantity: 0,
        sellInPos: true,
        category: null,
        brand: null,
        images: [],
        priceLists: [],
        variants: [
          {
            id: 'var-1',
            name: 'Roja M',
            sku: 'CAM-R-M',
            barcode: '1234567890',
            quantity: 15,
            minQuantity: 5,
            images: [{ url: 'https://example.com/cam-r.jpg', isMain: true }],
            variantPrices: [
              {
                priceCents: 15000,
                priceList: {
                  globalPriceList: { name: 'PUBLICO', isDefault: true },
                },
              },
            ],
          },
        ],
      },
    ];

    prisma.product.findMany.mockResolvedValue(mockProducts);
    prisma.product.count.mockResolvedValue(1);

    // Act
    const result = await service.searchForPOS({ limit: 25, offset: 0 });

    // Assert
    expect(result.items[0].hasVariants).toBe(true);
    expect(result.items[0].price).toBeNull();
    expect(result.items[0].stock).toBeNull();
    expect(result.items[0].variants).toHaveLength(1);
    expect(result.items[0].variants[0].name).toBe('Roja M');
    expect(result.items[0].variants[0].mainImage).toBe(
      'https://example.com/cam-r.jpg',
    );
    expect(result.items[0].variants[0].price).toEqual({
      priceCents: 15000,
      priceDecimal: 150,
      priceListName: 'PUBLICO',
    });
  });

  it('should return null stock when useStock=false', async () => {
    // Arrange
    const mockProducts = [
      {
        id: 'prod-3',
        name: 'Service Item',
        sku: 'SRV-001',
        barcode: null,
        unit: 'SERVICIO',
        hasVariants: false,
        useStock: false,
        quantity: 0,
        minQuantity: 0,
        sellInPos: true,
        category: null,
        brand: null,
        images: [],
        priceLists: [
          {
            priceCents: 10000,
            globalPriceList: { name: 'PUBLICO', isDefault: true },
          },
        ],
        variants: [],
      },
    ];

    prisma.product.findMany.mockResolvedValue(mockProducts);
    prisma.product.count.mockResolvedValue(1);

    // Act
    const result = await service.searchForPOS({ limit: 25, offset: 0 });

    // Assert
    expect(result.items[0].stock).toBeNull();
  });

  it('should cap images array at 5 items', async () => {
    // Arrange
    const mockProducts = [
      {
        id: 'prod-4',
        name: 'Multi Image Product',
        sku: 'MIP-001',
        barcode: null,
        unit: 'PIEZA',
        hasVariants: false,
        useStock: false,
        quantity: 0,
        minQuantity: 0,
        sellInPos: true,
        category: null,
        brand: null,
        images: [
          { url: 'https://example.com/1.jpg', isMain: true },
          { url: 'https://example.com/2.jpg', isMain: false },
          { url: 'https://example.com/3.jpg', isMain: false },
          { url: 'https://example.com/4.jpg', isMain: false },
          { url: 'https://example.com/5.jpg', isMain: false },
          { url: 'https://example.com/6.jpg', isMain: false },
        ],
        priceLists: [
          {
            priceCents: 1000,
            globalPriceList: { name: 'PUBLICO', isDefault: true },
          },
        ],
        variants: [],
      },
    ];

    prisma.product.findMany.mockResolvedValue(mockProducts);
    prisma.product.count.mockResolvedValue(1);

    // Act
    const result = await service.searchForPOS({ limit: 25, offset: 0 });

    // Assert
    expect(result.items[0].images).toHaveLength(5);
  });

  it('should return default price 0 when no price list found', async () => {
    // Arrange
    const mockProducts = [
      {
        id: 'prod-5',
        name: 'No Price Product',
        sku: 'NPP-001',
        barcode: null,
        unit: 'PIEZA',
        hasVariants: false,
        useStock: false,
        quantity: 0,
        minQuantity: 0,
        sellInPos: true,
        category: null,
        brand: null,
        images: [],
        priceLists: [],
        variants: [],
      },
    ];

    prisma.product.findMany.mockResolvedValue(mockProducts);
    prisma.product.count.mockResolvedValue(1);

    // Act
    const result = await service.searchForPOS({ limit: 25, offset: 0 });

    // Assert
    expect(result.items[0].price).toEqual({
      priceCents: 0,
      priceDecimal: 0,
      priceListName: 'PUBLICO',
    });
  });
});

describe('ProductsService — findOneForPOS', () => {
  let repo: ReturnType<typeof makeMockRepo>;
  let prisma: ReturnType<typeof makeMockPrisma>;
  let service: ProductsService;

  beforeEach(() => {
    repo = makeMockRepo();
    prisma = makeMockPrisma();
    service = createService(repo, prisma);
  });

  it('should read detail through tenant prisma client', async () => {
    prisma.product.findFirst.mockResolvedValue(null);

    const tenantPrisma = {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    };
    const serviceWithTenantSpy = new ProductsService(
      repo,
      prisma as any,
      makeMockFilesService(),
      tenantPrisma as any,
      {
        assertExists: jest.fn().mockResolvedValue(undefined),
        search: jest.fn(),
        findByKey: jest.fn(),
      } as any,
      makeStockJournalStub(),
    );

    await serviceWithTenantSpy.findOneForPOS('prod-1');

    expect(tenantPrisma.getClient).toHaveBeenCalled();
  });

  it('should return a single product with description, location, and enabledForPos', async () => {
    const mockProduct = {
      id: 'prod-1',
      name: 'Alimento para perro',
      description: 'Alimento premium para perros adultos',
      sku: 'ALI-001',
      barcode: '7501234567890',
      unit: 'UNIDAD',
      hasVariants: false,
      useStock: true,
      quantity: 15,
      minQuantity: 5,
      location: 'Estante B',
      sellInPos: true,
      category: { id: 'cat-1', name: 'Alimento' },
      brand: { id: 'brand-1', name: 'PERRO FELIZ' },
      images: [{ url: 'https://cdn.example.com/main.jpg', isMain: true }],
      priceLists: [
        {
          priceCents: 40000,
          globalPriceList: { name: 'PUBLICO', isDefault: true },
        },
      ],
      variants: [],
    };

    prisma.product.findFirst.mockResolvedValue(mockProduct);

    const result = await service.findOneForPOS('prod-1');

    expect(result).not.toBeNull();
    if (!result) throw new Error('Expected product result');
    expect(result.id).toBe('prod-1');
    expect(result.name).toBe('Alimento para perro');
    expect(result.description).toBe('Alimento premium para perros adultos');
    expect(result.enabledForPos).toBe(true);
    expect(result.stock).toEqual({
      quantity: 15,
      minQuantity: 5,
      location: 'Estante B',
      stockOnHand: 15,
      reservedForBackorders: 0,
      availableToSell: 15,
      reserved: { total: 0, backorders: 0, deferredSales: 0 },
      // bulk-selling / T1 (S6) — integer product: plain integer strings.
      quantityDisplay: '15',
      minQuantityDisplay: '5',
      stockOnHandDisplay: '15',
      availableToSellDisplay: '15',
      reservedTotalDisplay: '0',
    });
    expect(result.price).toEqual({
      priceCents: 40000,
      priceDecimal: 400,
      priceListName: 'PUBLICO',
    });
  });

  it('should return null when product not found or not sellInPos', async () => {
    prisma.product.findFirst.mockResolvedValue(null);

    const result = await service.findOneForPOS('missing-id');

    expect(result).toBeNull();
    expect(prisma.product.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'missing-id', sellInPos: true, archivedAt: null },
      }),
    );
  });

  it('should include variants with stock.location from product', async () => {
    const mockProduct = {
      id: 'prod-2',
      name: 'Camisa',
      description: null,
      sku: null,
      barcode: null,
      unit: 'PIEZA',
      hasVariants: true,
      useStock: true,
      quantity: 0,
      minQuantity: 0,
      location: 'Rack A',
      sellInPos: true,
      category: null,
      brand: null,
      images: [],
      priceLists: [],
      variants: [
        {
          id: 'var-1',
          name: 'Roja M',
          sku: 'CAM-R-M',
          barcode: null,
          quantity: 10,
          minQuantity: 2,
          images: [],
          variantPrices: [
            {
              priceCents: 15000,
              priceList: {
                globalPriceList: { name: 'PUBLICO', isDefault: true },
              },
            },
          ],
        },
      ],
    };

    prisma.product.findFirst.mockResolvedValue(mockProduct);

    const result = await service.findOneForPOS('prod-2');

    if (!result) throw new Error('Expected product with variants');
    expect(result.hasVariants).toBe(true);
    expect(result.description).toBeNull();
    expect(result.variants[0].stock).toEqual({
      quantity: 10,
      minQuantity: 2,
      location: 'Rack A',
      stockOnHand: 10,
      reservedForBackorders: 0,
      availableToSell: 10,
      reserved: { total: 0, backorders: 0, deferredSales: 0 },
      // bulk-selling / T1 (S6) — integer product: plain integer strings.
      quantityDisplay: '10',
      minQuantityDisplay: '2',
      stockOnHandDisplay: '10',
      availableToSellDisplay: '10',
      reservedTotalDisplay: '0',
    });
  });

  it('should return null description when product has no description', async () => {
    const mockProduct = {
      id: 'prod-3',
      name: 'Simple Product',
      sku: null,
      barcode: null,
      unit: 'PIEZA',
      hasVariants: false,
      useStock: false,
      quantity: 0,
      minQuantity: 0,
      sellInPos: true,
      category: null,
      brand: null,
      images: [],
      priceLists: [],
      variants: [],
    };

    prisma.product.findFirst.mockResolvedValue(mockProduct);

    const result = await service.findOneForPOS('prod-3');

    if (!result) throw new Error('Expected product result');
    expect(result.description).toBeNull();
    expect(result.stock).toBeNull();
    expect(result.enabledForPos).toBe(true);
  });
});
