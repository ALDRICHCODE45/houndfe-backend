/**
 * ProductsService — Variant SKU/Barcode Uniqueness Tests
 *
 * Validates W-02 fix: updateVariant must correctly exclude only the variant
 * being updated, rejecting duplicates against sibling variants and parent product.
 */
import { ProductsService } from './products.service';
import type { IProductRepository } from './domain/product.repository';
import {
  EntityAlreadyExistsError,
  BusinessRuleViolationError,
  EntityNotFoundError,
  InvalidArgumentError,
} from '../shared/domain/domain-error';
import { CatalogPublishMode, CatalogStockPresentation } from '@prisma/client';
import { Product } from './domain/product.entity';
import { BadRequestException } from '@nestjs/common';
import { PrismaProductRepository } from './infrastructure/prisma-product.repository';
import type { IStockAlertStateRepository } from '../stock-alerts/domain/stock-alert-state.repository';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';
import type { ProductStockJournal } from './infrastructure/product-stock-journal';

// ── Minimal mocks ──────────────────────────────────────────────────────

const PRODUCT_ID = 'prod-1';
const VARIANT_A_ID = 'var-a';
const VARIANT_B_ID = 'var-b';

function makeMockRepo(overrides: Partial<IProductRepository> = {}) {
  return {
    findById: jest.fn(),
    findBySku: jest.fn(),
    findByBarcode: jest.fn(),
    findAll: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    rearmAlertAfterEdit: jest
      .fn<Promise<void>, any>()
      .mockResolvedValue(undefined),
    isSkuTaken: jest.fn<Promise<boolean>, any>().mockResolvedValue(false),
    isBarcodeTaken: jest.fn<Promise<boolean>, any>().mockResolvedValue(false),
    ...overrides,
  } as jest.Mocked<IProductRepository>;
}

function makeMockPrisma() {
  return {
    variant: {
      findFirst: jest.fn().mockResolvedValue({
        id: VARIANT_A_ID,
        productId: PRODUCT_ID,
        name: 'Red',
        sku: 'SKU-RED',
        barcode: 'BC-RED',
        quantity: 10,
      }),
      update: jest.fn().mockImplementation((_args: any) =>
        Promise.resolve({
          id: VARIANT_A_ID,
          productId: PRODUCT_ID,
          name: 'Red',
          sku: 'SKU-RED',
          barcode: 'BC-RED',
          quantity: 10,
        }),
      ),
    },
    lot: {
      count: jest.fn().mockResolvedValue(0),
    },
    serviceDetail: {
      upsert: jest.fn().mockResolvedValue(undefined),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  } as any;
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
  filesService?: ReturnType<typeof makeMockFilesService>,
  satCatalog?: any,
) {
  // Edit-path tests need `runInTransaction` to be a passthrough so
  // that the production code's wrap is exercised without an actual
  // CLS-backed tx. The default impl here lets `runInTransaction(work)`
  // just call `work(prisma)` synchronously — tests that need to
  // assert the wrap (count calls, route writes through a tx client)
  // override the instance field after construction.
  const tenantPrisma = {
    getTenantId: jest.fn().mockReturnValue('tenant-1'),
    getClient: jest.fn().mockReturnValue(prisma),
    isInTransaction: jest.fn().mockReturnValue(false),
    runInTransaction: jest.fn(
      async (work: (client: unknown) => Promise<unknown>) => work(prisma),
    ),
  } as any;
  // ServiceDetail mock — the service calls
  // `tenantPrisma.getClient().serviceDetail.upsert/deleteMany` in the
  // create/update path. Inline `prisma` mocks above usually don't
  // include it, so we splice in no-op methods on the SAME object that
  // getClient() returns to keep all existing PRODUCT-path tests green.
  // restock-backorder / T5b — no reserved units, no active backorders by default.
  (prisma as any).backorder ??= {
    count: jest.fn().mockResolvedValue(0),
    groupBy: jest.fn().mockResolvedValue([]),
  };
  // reserved-stock / T1 — no deferred-sale holds by default.
  (prisma as { stockMovement?: unknown }).stockMovement ??= {
    groupBy: jest.fn().mockResolvedValue([]),
  };
  (prisma as any).serviceDetail = {
    upsert: jest.fn().mockResolvedValue(undefined),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  (prisma as any).lot = (prisma as any).lot ?? {
    count: jest.fn().mockResolvedValue(0),
  };
  // Existing update fixtures participate in lifecycle before the Product gate.
  (prisma as { $executeRaw?: jest.Mock }).$executeRaw ??= jest
    .fn()
    .mockResolvedValue(0);
  (prisma as { $queryRaw?: jest.Mock }).$queryRaw ??= jest
    .fn()
    .mockResolvedValue([{ id: PRODUCT_ID }]);
  return new ProductsService(
    repo,
    prisma,
    filesService ?? makeMockFilesService(),
    tenantPrisma,
    satCatalog ?? makeNoopSatCatalog(),
    makeStockJournalStub(),
  );
}

// Legacy add fixtures expose their tx through $transaction. Adapt only those
// fixtures to the ambient client contract used by addVariant.
function createVariantService(
  repo: IProductRepository,
  prisma: any,
  filesService?: ReturnType<typeof makeMockFilesService>,
  satCatalog?: any,
) {
  const service = createService(repo, prisma, filesService, satCatalog);
  const tenant = (service as any).tenantPrisma;
  tenant.runInTransaction.mockImplementation(
    async (work: () => Promise<unknown>) =>
      prisma.$transaction(async (tx: any) => {
        (tx as { $executeRaw?: jest.Mock }).$executeRaw = jest
          .fn()
          .mockResolvedValue(0);
        tx.$queryRaw = jest.fn().mockResolvedValue([{ id: PRODUCT_ID }]);
        // multi-axis-variants — legacy fixtures model products without axes.
        tx.productAxis ??= { findMany: jest.fn().mockResolvedValue([]) };
        tx.backorder ??= {
          count: jest.fn().mockResolvedValue(0),
          groupBy: jest.fn().mockResolvedValue([]),
        };
        (tx as { stockMovement?: unknown }).stockMovement ??= {
          groupBy: jest.fn().mockResolvedValue([]),
        };
        tenant.getClient.mockReturnValue(tx);
        try {
          return await work();
        } finally {
          tenant.getClient.mockReturnValue(prisma);
        }
      }),
  );
  return service;
}

function makeNoopSatCatalog() {
  return {
    assertExists: jest.fn().mockResolvedValue(undefined),
    search: jest.fn(),
    findByKey: jest.fn(),
  } as any;
}

function makeProduct(id = PRODUCT_ID) {
  return Product.create({ id, name: 'Product 1' });
}

function makePersistenceProduct(
  overrides: Partial<{
    id: string;
    name: string;
    quantity: number;
    hasVariants: boolean;
    createdAt: Date;
    updatedAt: Date;
  }> = {},
) {
  const now = new Date('2026-04-01T10:00:00.000Z');

  return {
    id: overrides.id ?? 'prod-default',
    name: overrides.name ?? 'Producto',
    location: null,
    description: null,
    type: 'PRODUCT',
    sku: null,
    barcode: null,
    unit: 'UNIDAD',
    satKey: null,
    categoryId: null,
    brandId: null,
    sellInPos: true,
    includeInOnlineCatalog: true,
    requiresPrescription: false,
    chargeProductTaxes: true,
    ivaRate: 'IVA_16',
    iepsRate: 'NO_APLICA',
    purchaseCostMode: 'NET',
    purchaseNetCostCents: 0,
    purchaseGrossCostCents: 0,
    useStock: true,
    useLotsAndExpirations: false,
    quantity: overrides.quantity ?? 0,
    minQuantity: 0,
    hasVariants: overrides.hasVariants ?? false,
    serviceDetail: null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

describe('ProductsService — PATCH Variant membership invariant', () => {
  function fixture(variantCount: number, hasVariants = true) {
    const product = makeProduct();
    product.hasVariants = hasVariants;
    const repo = makeMockRepo();
    repo.findById.mockResolvedValue(product);
    const tx = {
      $queryRaw: jest
        .fn<Promise<{ id: string }[]>, [unknown]>()
        .mockResolvedValue([{ id: PRODUCT_ID }]),
      variant: { count: jest.fn().mockResolvedValue(variantCount) },
      // multi-axis-variants T2 — disabling variants drops the axes.
      productAxis: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const service = createService(repo, tx);
    jest
      .spyOn(
        service as unknown as { buildFullResponse: () => Promise<unknown> },
        'buildFullResponse',
      )
      .mockResolvedValue({});
    return { service, repo, tx, product };
  }

  it('rejects disabling variants before any write with the exact domain code/details', async () => {
    const { service, repo, tx } = fixture(2);
    const result = service.update(PRODUCT_ID, {
      hasVariants: false,
      useStock: true,
    });
    await expect(result).rejects.toBeInstanceOf(BusinessRuleViolationError);
    await expect(result).rejects.toMatchObject({
      code: 'PRODUCT_HAS_VARIANTS',
      details: { productId: PRODUCT_ID, variantCount: 2 },
    });
    expect(repo.save.mock.calls).toHaveLength(0);
    expect(tx.variant.count).toHaveBeenCalledWith({
      where: { productId: PRODUCT_ID, tenantId: 'tenant-1' },
    });
    const query = tx.$queryRaw.mock.calls[1][0] as {
      strings: string[];
      values: unknown[];
    };
    expect(query.strings.join(' ')).toContain('FOR UPDATE');
    expect(query.values).toEqual(['tenant-1', PRODUCT_ID]);
    expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
      tx.variant.count.mock.invocationCallOrder[0],
    );
  });

  it('allows disabling variants when the qualified count is zero', async () => {
    const { service, repo, product, tx } = fixture(0);
    await service.update(PRODUCT_ID, {
      hasVariants: false,
      useStock: true,
    });
    expect(repo.save.mock.calls).toEqual([[product]]);
    expect(product.hasVariants).toBe(false);
    expect(tx.productAxis.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-1', productId: PRODUCT_ID },
    });
  });

  it('leaves unrelated updates of a Variant Product unchanged', async () => {
    const { service, repo, tx, product } = fixture(2);
    await service.update(PRODUCT_ID, { name: 'Renamed' });
    expect(repo.save.mock.calls).toEqual([[product]]);
    expect(product.hasVariants).toBe(true);
    expect(tx.variant.count).not.toHaveBeenCalled();
  });

  it('does not check membership when hasVariants is omitted, even on a legacy false flag', async () => {
    const { service, repo, tx } = fixture(2, false);
    await service.update(PRODUCT_ID, { name: 'Renamed' });
    expect(repo.save.mock.calls).toHaveLength(1);
    expect(tx.variant.count).not.toHaveBeenCalled();
  });

  it('journals the parent stock zeroing when enabling variants with zero Variants', async () => {
    const { service, product, tx } = fixture(0, false);
    await service.update(PRODUCT_ID, { hasVariants: true });
    expect(product.hasVariants).toBe(true);
    expect(product.quantity).toBe(0);
    expect(tx.variant.count).not.toHaveBeenCalled();
    const journal = (
      service as unknown as { stockJournal: ProductStockJournal }
    ).stockJournal;
    expect(journal.removeProductStock).toHaveBeenCalledWith(
      PRODUCT_ID,
      'FIRST_VARIANT_ZEROING',
    );
  });

  it.each([10, 0, null])(
    'rejects a PATCH carrying quantity %p with STOCK_QUANTITY_READ_ONLY before any write',
    async (quantity) => {
      const { service, repo, tx } = fixture(0, false);
      await expect(
        service.update(PRODUCT_ID, { name: 'Renamed', quantity } as never),
      ).rejects.toMatchObject({
        code: 'STOCK_QUANTITY_READ_ONLY',
        name: 'StockQuantityReadOnlyError',
      });
      expect(repo.findById).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    },
  );
});

// ── Tests ──────────────────────────────────────────────────────────────

describe('ProductsService — updateVariant uniqueness', () => {
  let repo: ReturnType<typeof makeMockRepo>;
  let prisma: ReturnType<typeof makeMockPrisma>;
  let service: ProductsService;

  beforeEach(() => {
    repo = makeMockRepo();
    prisma = makeMockPrisma();
    service = createService(repo, prisma);
  });

  // ── SKU ──

  describe('SKU uniqueness on variant update', () => {
    it('should pass when updating variant with its own unchanged SKU', async () => {
      // isSkuTaken returns false because the only match IS the variant itself (excluded)
      repo.isSkuTaken.mockResolvedValue(false);

      await expect(
        service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { sku: 'SKU-RED' }),
      ).resolves.toBeDefined();

      // Must pass variantId (NOT productId) so only this variant is excluded
      expect(repo.isSkuTaken).toHaveBeenCalledWith('SKU-RED', {
        variantId: VARIANT_A_ID,
      });
    });

    it('should reject when updating variant to a sibling variant SKU', async () => {
      // Sibling variant "Blue" has SKU-BLUE → repo says taken
      repo.isSkuTaken.mockResolvedValue(true);

      await expect(
        service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { sku: 'SKU-BLUE' }),
      ).rejects.toThrow(EntityAlreadyExistsError);

      expect(repo.isSkuTaken).toHaveBeenCalledWith('SKU-BLUE', {
        variantId: VARIANT_A_ID,
      });
    });

    it('should reject when updating variant to parent product SKU', async () => {
      // Product has SKU-PROD → repo says taken (no productId exclusion for variant updates)
      repo.isSkuTaken.mockResolvedValue(true);

      await expect(
        service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { sku: 'SKU-PROD' }),
      ).rejects.toThrow(EntityAlreadyExistsError);

      // Critically: only variantId is passed, NOT productId — so parent product is NOT excluded
      expect(repo.isSkuTaken).toHaveBeenCalledWith('SKU-PROD', {
        variantId: VARIANT_A_ID,
      });
    });

    it('should NOT call isSkuTaken when sku is undefined (not being updated)', async () => {
      await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { name: 'Rojo' });
      expect(repo.isSkuTaken).not.toHaveBeenCalled();
    });
  });

  // ── Barcode ──

  describe('Barcode uniqueness on variant update', () => {
    it('should pass when updating variant with its own unchanged barcode', async () => {
      repo.isBarcodeTaken.mockResolvedValue(false);

      await expect(
        service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { barcode: 'BC-RED' }),
      ).resolves.toBeDefined();

      expect(repo.isBarcodeTaken).toHaveBeenCalledWith('BC-RED', {
        variantId: VARIANT_A_ID,
      });
    });

    it('should reject when updating variant to sibling variant barcode', async () => {
      repo.isBarcodeTaken.mockResolvedValue(true);

      await expect(
        service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
          barcode: 'BC-BLUE',
        }),
      ).rejects.toThrow(EntityAlreadyExistsError);

      expect(repo.isBarcodeTaken).toHaveBeenCalledWith('BC-BLUE', {
        variantId: VARIANT_A_ID,
      });
    });

    it('should reject when updating variant to parent product barcode', async () => {
      repo.isBarcodeTaken.mockResolvedValue(true);

      await expect(
        service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
          barcode: 'BC-PROD',
        }),
      ).rejects.toThrow(EntityAlreadyExistsError);

      expect(repo.isBarcodeTaken).toHaveBeenCalledWith('BC-PROD', {
        variantId: VARIANT_A_ID,
      });
    });

    it('should NOT call isBarcodeTaken when barcode is undefined', async () => {
      await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { name: 'Rojo' });
      expect(repo.isBarcodeTaken).not.toHaveBeenCalled();
    });
  });
});

describe('ProductsService — findAll variant aggregates', () => {
  it('should resolve reads through tenant prisma client', async () => {
    const repo = makeMockRepo();
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as any;
    const tenantPrisma = {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    } as any;

    const service = new ProductsService(
      repo,
      prisma,
      makeMockFilesService(),
      tenantPrisma,
      makeNoopSatCatalog(),
      makeStockJournalStub(),
    );

    await service.findAll();

    expect(tenantPrisma.getClient).toHaveBeenCalled();
    expect(prisma.product.findMany).toHaveBeenCalled();
  });

  it('should return variantStockTotal=30 and variantCount=2 for product with variants', async () => {
    const repo = makeMockRepo();
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...makePersistenceProduct({
              id: 'prod-variants-2',
              hasVariants: true,
              quantity: 0,
            }),
            _count: { variants: 2 },
            variants: [{ quantity: 10 }, { quantity: 20 }],
          },
        ]),
      },
    } as any;

    const service = createService(repo, prisma);

    const [result] = await service.findAll();

    expect(result.hasVariants).toBe(true);
    expect(result).toHaveProperty('variantStockTotal', 30);
    expect(result).toHaveProperty('variantCount', 2);
    expect(repo.findAll).not.toHaveBeenCalled();
  });

  it('should return zero aggregates when hasVariants=true and product has no variants', async () => {
    const repo = makeMockRepo();
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...makePersistenceProduct({
              id: 'prod-variants-0',
              hasVariants: true,
              quantity: 0,
            }),
            _count: { variants: 0 },
            variants: [],
          },
        ]),
      },
    } as any;

    const service = createService(repo, prisma);

    const [result] = await service.findAll();

    expect(result.hasVariants).toBe(true);
    expect(result).toHaveProperty('variantStockTotal', 0);
    expect(result).toHaveProperty('variantCount', 0);
  });

  it('should omit variant aggregate keys when hasVariants=false', async () => {
    const repo = makeMockRepo();
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...makePersistenceProduct({
              id: 'prod-no-variants',
              hasVariants: false,
              quantity: 33,
            }),
            _count: { variants: 0 },
            variants: [],
          },
        ]),
      },
    } as any;

    const service = createService(repo, prisma);

    const [result] = await service.findAll();

    expect(result.hasVariants).toBe(false);
    expect(result.quantity).toBe(33);
    expect(result).not.toHaveProperty('variantStockTotal');
    expect(result).not.toHaveProperty('variantCount');
  });

  it('should compute aggregates independently for multiple products', async () => {
    const repo = makeMockRepo();
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...makePersistenceProduct({
              id: 'prod-a',
              hasVariants: true,
              quantity: 0,
            }),
            _count: { variants: 2 },
            variants: [{ quantity: 5 }, { quantity: 7 }],
          },
          {
            ...makePersistenceProduct({
              id: 'prod-b',
              hasVariants: true,
              quantity: 0,
            }),
            _count: { variants: 3 },
            variants: [{ quantity: 1 }, { quantity: 2 }, { quantity: 3 }],
          },
          {
            ...makePersistenceProduct({
              id: 'prod-c',
              hasVariants: false,
              quantity: 11,
            }),
            _count: { variants: 0 },
            variants: [],
          },
        ]),
      },
    } as any;

    const service = createService(repo, prisma);

    const [productA, productB, productC] = await service.findAll();

    expect(productA.id).toBe('prod-a');
    expect(productA).toHaveProperty('variantStockTotal', 12);
    expect(productA).toHaveProperty('variantCount', 2);

    expect(productB.id).toBe('prod-b');
    expect(productB).toHaveProperty('variantStockTotal', 6);
    expect(productB).toHaveProperty('variantCount', 3);

    expect(productC.id).toBe('prod-c');
    expect(productC).not.toHaveProperty('variantStockTotal');
    expect(productC).not.toHaveProperty('variantCount');
  });
});

describe('ProductsService — priceCents from PUBLICO list', () => {
  it('findAll should include priceCents and priceDecimal from PUBLICO list', async () => {
    const repo = makeMockRepo();
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...makePersistenceProduct({
              id: 'prod-publico-price',
              hasVariants: false,
              quantity: 10,
            }),
            _count: { variants: 0 },
            variants: [],
            priceLists: [{ priceCents: 30000 }],
          },
        ]),
      },
    } as any;

    const service = createService(repo, prisma);
    const [result] = await service.findAll();

    expect(result).toHaveProperty('priceCents', 30000);
    expect(result).toHaveProperty('priceDecimal', 300);
  });

  it('findAll should default priceCents to 0 when no PUBLICO list found', async () => {
    const repo = makeMockRepo();
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...makePersistenceProduct({
              id: 'prod-no-publico-price',
              hasVariants: false,
            }),
            _count: { variants: 0 },
            variants: [],
            priceLists: [],
          },
        ]),
      },
    } as any;

    const service = createService(repo, prisma);
    const [result] = await service.findAll();

    expect(result).toHaveProperty('priceCents', 0);
    expect(result).toHaveProperty('priceDecimal', 0);
  });
});

describe('ProductsService — image ownership validation', () => {
  it('should reject image creation when variant does not belong to product', async () => {
    const repo = makeMockRepo({
      findById: jest
        .fn()
        .mockResolvedValue(Product.create({ id: PRODUCT_ID, name: 'P1' })),
    });

    const prisma = {
      variant: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      productImage: {
        updateMany: jest.fn(),
        create: jest.fn(),
      },
    } as any;

    const service = createService(repo, prisma);

    await expect(
      service.addImage(PRODUCT_ID, {
        url: 'https://cdn.test/image.jpg',
        variantId: VARIANT_B_ID,
      }),
    ).rejects.toThrow(BusinessRuleViolationError);

    expect(prisma.productImage.create).not.toHaveBeenCalled();
  });
});

describe('ProductsService — pricing contract math', () => {
  it('should calculate margin amounts and integer percent for price list and tiers', () => {
    const repo = makeMockRepo();
    const prisma = makeMockPrisma();
    const service = createService(repo, prisma);

    const product = Product.create({
      id: PRODUCT_ID,
      name: 'P1',
      // IVA 0 % → price == net price; IVA 16 % math lives in
      // products.service-margin-without-iva.spec.ts (D7).
      ivaRate: 'IVA_0',
      purchaseCostMode: 'NET',
      purchaseCostValue: 1000,
    });

    const enriched = (service as any).enrichPriceListResponse(
      {
        id: 'pl-1',
        productId: PRODUCT_ID,
        globalPriceList: { name: 'PUBLICO' },
        priceCents: 1999,
        tierPrices: [
          { id: 't1', minQuantity: 0, priceCents: 1500 },
          { id: 't2', minQuantity: 10, priceCents: 0 },
        ],
      },
      product,
    );

    expect(enriched.margin).toEqual({
      amountCents: 999,
      amountDecimal: 9.99,
      percent: 50,
    });

    expect(enriched.tierPrices[0].margin).toEqual({
      amountCents: 500,
      amountDecimal: 5,
      percent: 33,
    });

    expect(enriched.tierPrices[1].margin.percent).toBe(0);
    expect(Number.isInteger(enriched.margin.percent)).toBe(true);
    expect(Number.isInteger(enriched.tierPrices[0].margin.percent)).toBe(true);
  });
});

describe('ProductsService — variant naming policy', () => {
  it('should persist name from value when option and value are provided', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const tx = {
      variant: {
        create: jest.fn().mockResolvedValue({ id: VARIANT_A_ID }),
      },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      variantPrice: {
        createMany: jest.fn(),
      },
      product: {
        update: jest.fn(),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);

    await service.addVariant(PRODUCT_ID, {
      name: 'Legacy Name',
      option: 'Color',
      value: 'Rojo',
      quantity: 0,
    });

    expect(tx.variant.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: 'Rojo',
          option: 'Color',
          value: 'Rojo',
        }),
      }),
    );
  });
});

describe('ProductsService — variant price matrix auto-create', () => {
  it('should create zeroed variant prices for all existing price lists on variant creation', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const tx = {
      variant: {
        create: jest.fn().mockResolvedValue({ id: VARIANT_A_ID }),
      },
      priceList: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'pl-publico' }, { id: 'pl-mayoreo' }]),
      },
      variantPrice: {
        createMany: jest.fn(),
      },
      product: {
        update: jest.fn(),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);

    await service.addVariant(PRODUCT_ID, { name: 'Rojo' });

    expect(tx.variantPrice.createMany).toHaveBeenCalledWith({
      data: [
        {
          variantId: VARIANT_A_ID,
          priceListId: 'pl-publico',
          priceCents: 0,
          tenantId: 'tenant-1',
        },
        {
          variantId: VARIANT_A_ID,
          priceListId: 'pl-mayoreo',
          priceCents: 0,
          tenantId: 'tenant-1',
        },
      ],
    });
  });

  it('should create product price lists for all global lists', async () => {
    const repo = makeMockRepo();

    const tx = {
      product: {
        create: jest.fn().mockResolvedValue({ id: PRODUCT_ID }),
      },
      globalPriceList: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'gl-publico', isDefault: true },
          { id: 'gl-mayoreo', isDefault: false },
        ]),
      },
      priceList: {
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);
    jest
      .spyOn(service as any, 'buildFullResponse')
      .mockResolvedValue({ id: PRODUCT_ID });

    await service.create({ name: 'Producto', priceCents: 1999 });

    expect(tx.priceList.createMany).toHaveBeenCalledTimes(1);
    const callData = tx.priceList.createMany.mock.calls[0][0].data;
    expect(callData).toHaveLength(2);
    // Same productId for both entries
    expect(callData[0].productId).toBe(callData[1].productId);
    // Correct global list mappings and prices
    expect(callData[0]).toMatchObject({
      globalPriceListId: 'gl-publico',
      priceCents: 1999,
    });
    expect(callData[1]).toMatchObject({
      globalPriceListId: 'gl-mayoreo',
      priceCents: 0,
    });
  });

  it('update should redirect priceCents to PUBLICO list', async () => {
    const product = makeProduct();
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(product),
      save: jest.fn().mockResolvedValue(product),
    });

    const prisma = {
      globalPriceList: {
        findFirst: jest.fn().mockResolvedValue({ id: 'gl-publico' }),
      },
      priceList: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    } as any;

    const service = createService(repo, prisma);
    jest
      .spyOn(service as any, 'buildFullResponse')
      .mockResolvedValue({ id: PRODUCT_ID });

    await service.update(PRODUCT_ID, { priceCents: 50000 });

    expect(prisma.globalPriceList.findFirst).toHaveBeenCalledWith({
      where: { isDefault: true },
      select: { id: true },
    });
    expect(prisma.priceList.updateMany).toHaveBeenCalledWith({
      where: {
        productId: PRODUCT_ID,
        globalPriceListId: 'gl-publico',
      },
      data: { priceCents: 50000 },
    });
  });
});

describe('ProductsService — variant minQuantity and purchase cost', () => {
  it('should create variant with explicit minQuantity', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const tx = {
      variant: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: data.name,
            option: data.option,
            value: data.value,
            sku: data.sku,
            barcode: data.barcode,
            quantity: data.quantity,
            minQuantity: data.minQuantity,
            purchaseNetCostCents: data.purchaseNetCostCents,
          }),
        ),
      },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      variantPrice: {
        createMany: jest.fn(),
      },
      product: {
        update: jest.fn(),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);

    const created: any = await service.addVariant(PRODUCT_ID, {
      name: 'Rojo',
      minQuantity: 5,
    });

    expect(created.minQuantity).toBe(5);
  });

  it('should default minQuantity to zero when omitted', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const tx = {
      variant: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: data.name,
            sku: data.sku,
            barcode: data.barcode,
            quantity: data.quantity,
            minQuantity: data.minQuantity,
            purchaseNetCostCents: data.purchaseNetCostCents,
          }),
        ),
      },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      variantPrice: {
        createMany: jest.fn(),
      },
      product: {
        update: jest.fn(),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);

    const created: any = await service.addVariant(PRODUCT_ID, {
      name: 'Rojo',
    });

    expect(created.minQuantity).toBe(0);
  });

  it('should normalize variant minQuantity to zero when product useStock is false', async () => {
    const repo = makeMockRepo({
      findById: jest
        .fn()
        .mockResolvedValue(
          Product.create({ id: PRODUCT_ID, name: 'P1', useStock: false }),
        ),
    });

    const tx = {
      variant: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: data.name,
            quantity: data.quantity,
            minQuantity: data.minQuantity,
            purchaseNetCostCents: data.purchaseNetCostCents,
            sku: data.sku,
            barcode: data.barcode,
          }),
        ),
      },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      variantPrice: {
        createMany: jest.fn(),
      },
      product: {
        update: jest.fn(),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);

    const created: any = await service.addVariant(PRODUCT_ID, {
      name: 'Rojo',
      minQuantity: 9,
    });

    expect(created.minQuantity).toBe(0);
  });

  it('should update variant minQuantity', async () => {
    const repo = makeMockRepo();

    const prisma = {
      variant: {
        findFirst: jest.fn().mockResolvedValue({
          id: VARIANT_A_ID,
          productId: PRODUCT_ID,
          name: 'Red',
          option: null,
          value: null,
          sku: 'SKU-RED',
          barcode: 'BC-RED',
          quantity: 10,
          minQuantity: 1,
          purchaseNetCostCents: null,
          product: { useStock: true },
        }),
        update: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: 'Red',
            option: null,
            value: null,
            sku: 'SKU-RED',
            barcode: 'BC-RED',
            quantity: 10,
            minQuantity: data.minQuantity,
            purchaseNetCostCents: null,
          }),
        ),
      },
    } as any;

    const service = createService(repo, prisma);
    const updated: any = await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
      minQuantity: 10,
    });

    expect(updated.minQuantity).toBe(10);
  });

  it('should cascade minQuantity reset on product useStock false', async () => {
    const repo = makeMockRepo({
      findById: jest
        .fn()
        .mockResolvedValue(
          Product.create({ id: PRODUCT_ID, name: 'P1', useStock: true }),
        ),
      save: jest.fn().mockResolvedValue(makeProduct()),
    });

    const prisma = {
      variant: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: null } }),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    } as any;

    const service = createService(repo, prisma);
    jest
      .spyOn(service as any, 'buildFullResponse')
      .mockResolvedValue({ id: PRODUCT_ID });

    await service.update(PRODUCT_ID, { useStock: false });

    expect(prisma.variant.updateMany).toHaveBeenCalledWith({
      where: { productId: PRODUCT_ID },
      data: { minQuantity: 0 },
    });
  });

  it('should return purchaseNetCostCents null and null decimal when omitted', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const tx = {
      variant: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: data.name,
            quantity: data.quantity,
            minQuantity: data.minQuantity,
            purchaseNetCostCents: data.purchaseNetCostCents,
            sku: data.sku,
            barcode: data.barcode,
          }),
        ),
      },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      variantPrice: {
        createMany: jest.fn(),
      },
      product: {
        update: jest.fn(),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);
    const created = await service.addVariant(PRODUCT_ID, { name: 'Rojo' });

    expect(created.purchaseNetCostCents).toBeNull();
    expect(created.purchaseNetCostDecimal).toBeNull();
  });

  it('should return purchaseNetCostDecimal from variant override cost', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const tx = {
      variant: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: data.name,
            quantity: data.quantity,
            minQuantity: data.minQuantity,
            purchaseNetCostCents: data.purchaseNetCostCents,
            sku: data.sku,
            barcode: data.barcode,
          }),
        ),
      },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      variantPrice: {
        createMany: jest.fn(),
      },
      product: {
        update: jest.fn(),
      },
    };

    const prisma = {
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    const service = createVariantService(repo, prisma);
    const created = await service.addVariant(PRODUCT_ID, {
      name: 'Rojo',
      purchaseNetCostCents: 4500,
    });

    expect(created.purchaseNetCostCents).toBe(4500);
    expect(created.purchaseNetCostDecimal).toBe(45);
  });

  it('should calculate variant margin using variant purchase cost override', () => {
    const repo = makeMockRepo();
    const prisma = makeMockPrisma();
    const service = createService(repo, prisma);
    const product = Product.create({
      id: PRODUCT_ID,
      name: 'P1',
      ivaRate: 'IVA_0', // D7: isolate the cost-override rule from IVA.
      purchaseCostMode: 'NET',
      purchaseCostValue: 3000,
    });

    const enriched = (service as any).enrichVariantPriceResponse(
      {
        id: 'vp-1',
        variantId: VARIANT_A_ID,
        priceListId: 'pl-1',
        priceCents: 9900,
        priceList: { id: 'pl-1', globalPriceList: { name: 'PUBLICO' } },
        tierPrices: [{ id: 'vt-1', minQuantity: 0, priceCents: 9900 }],
      },
      product,
      4500,
    );

    expect(enriched.margin.amountCents).toBe(5400);
    expect(enriched.tierPrices[0].margin.amountCents).toBe(5400);
  });

  it('should calculate variant margin using product purchase cost when override is null', () => {
    const repo = makeMockRepo();
    const prisma = makeMockPrisma();
    const service = createService(repo, prisma);
    const product = Product.create({
      id: PRODUCT_ID,
      name: 'P1',
      ivaRate: 'IVA_0', // D7: isolate the cost-override rule from IVA.
      purchaseCostMode: 'NET',
      purchaseCostValue: 3000,
    });

    const enriched = (service as any).enrichVariantPriceResponse(
      {
        id: 'vp-1',
        variantId: VARIANT_A_ID,
        priceListId: 'pl-1',
        priceCents: 9900,
        priceList: { id: 'pl-1', globalPriceList: { name: 'PUBLICO' } },
        tierPrices: [],
      },
      product,
      null,
    );

    expect(enriched.margin.amountCents).toBe(6900);
  });

  it('should update variant purchaseNetCostCents with zero', async () => {
    const repo = makeMockRepo();

    const prisma = {
      variant: {
        findFirst: jest.fn().mockResolvedValue({
          id: VARIANT_A_ID,
          productId: PRODUCT_ID,
          name: 'Red',
          option: null,
          value: null,
          sku: 'SKU-RED',
          barcode: 'BC-RED',
          quantity: 10,
          minQuantity: 1,
          purchaseNetCostCents: 4500,
          product: { useStock: true },
        }),
        update: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: 'Red',
            option: null,
            value: null,
            sku: 'SKU-RED',
            barcode: 'BC-RED',
            quantity: 10,
            minQuantity: 1,
            purchaseNetCostCents: data.purchaseNetCostCents,
          }),
        ),
      },
    } as any;

    const service = createService(repo, prisma);
    const updated = await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
      purchaseNetCostCents: 0,
    });

    expect(updated.purchaseNetCostCents).toBe(0);
    expect(updated.purchaseNetCostDecimal).toBe(0);
  });

  it('should update variant purchaseNetCostCents with null to inherit product cost', async () => {
    const repo = makeMockRepo();

    const prisma = {
      variant: {
        findFirst: jest.fn().mockResolvedValue({
          id: VARIANT_A_ID,
          productId: PRODUCT_ID,
          name: 'Red',
          option: null,
          value: null,
          sku: 'SKU-RED',
          barcode: 'BC-RED',
          quantity: 10,
          minQuantity: 1,
          purchaseNetCostCents: 4500,
          product: { useStock: true },
        }),
        update: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: VARIANT_A_ID,
            productId: PRODUCT_ID,
            name: 'Red',
            option: null,
            value: null,
            sku: 'SKU-RED',
            barcode: 'BC-RED',
            quantity: 10,
            minQuantity: 1,
            purchaseNetCostCents: data.purchaseNetCostCents,
          }),
        ),
      },
    } as any;

    const service = createService(repo, prisma);
    const updated = await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
      purchaseNetCostCents: null,
    });

    expect(updated.purchaseNetCostCents).toBeNull();
    expect(updated.purchaseNetCostDecimal).toBeNull();
  });
});

describe('ProductsService — variant tier upsert 3-state semantics', () => {
  function setup() {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const tx = {
      variantPrice: {
        upsert: jest.fn().mockResolvedValue({ id: 'vp-1' }),
      },
      variantTierPrice: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
    };

    const prisma = {
      variant: {
        // F1.WU4d2b — ensureProductAndVariant reads via the tenant client.
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: VARIANT_A_ID, productId: PRODUCT_ID }),
      },
      priceList: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'pl-1',
          productId: PRODUCT_ID,
          globalPriceList: { isDefault: false },
        }),
      },
      $executeRaw: jest.fn().mockResolvedValue(0),
      variantTierPrice: tx.variantTierPrice,
      variantPrice: {
        upsert: tx.variantPrice.upsert,
        findUnique: jest.fn().mockResolvedValue({
          id: 'vp-1',
          variantId: VARIANT_A_ID,
          priceListId: 'pl-1',
          priceCents: 1200,
          priceList: { id: 'pl-1', globalPriceList: { name: 'VIP' } },
          tierPrices: [],
        }),
      },
      $transaction: jest.fn(async (callback: any) => callback(tx)),
    } as any;

    return { service: createService(repo, prisma), tx };
  }

  it('omitted tierPrices should keep existing tiers (no tier operations)', async () => {
    const { service, tx } = setup();

    await service.upsertVariantPrice(PRODUCT_ID, VARIANT_A_ID, 'pl-1', {
      priceCents: 1200,
    });

    expect(tx.variantTierPrice.deleteMany).not.toHaveBeenCalled();
    expect(tx.variantTierPrice.createMany).not.toHaveBeenCalled();
  });

  it('empty tierPrices should clear tiers', async () => {
    const { service, tx } = setup();

    await service.upsertVariantPrice(PRODUCT_ID, VARIANT_A_ID, 'pl-1', {
      priceCents: 1200,
      tierPrices: [],
    });

    expect(tx.variantTierPrice.deleteMany).toHaveBeenCalledWith({
      where: { variantPriceId: 'vp-1', tenantId: 'tenant-1' },
    });
    expect(tx.variantTierPrice.createMany).not.toHaveBeenCalled();
  });

  it('provided tierPrices should replace tiers', async () => {
    const { service, tx } = setup();

    await service.upsertVariantPrice(PRODUCT_ID, VARIANT_A_ID, 'pl-1', {
      priceCents: 1200,
      tierPrices: [
        { minQuantity: 0, priceCents: 1200 },
        { minQuantity: 10, priceCents: 1000 },
      ],
    });

    expect(tx.variantTierPrice.deleteMany).toHaveBeenCalledWith({
      where: { variantPriceId: 'vp-1', tenantId: 'tenant-1' },
    });
    expect(tx.variantTierPrice.createMany).toHaveBeenCalledWith({
      data: [
        {
          variantPriceId: 'vp-1',
          minQuantity: 0,
          priceCents: 1200,
          tenantId: 'tenant-1',
        },
        {
          variantPriceId: 'vp-1',
          minQuantity: 10,
          priceCents: 1000,
          tenantId: 'tenant-1',
        },
      ],
    });
  });
});

describe('ProductsService — variant price delete protection', () => {
  it('should reject deleting PUBLICO variant price', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const prisma = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      variant: {
        // F1.WU4d2b — ensureProductAndVariant reads via the tenant client.
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: VARIANT_A_ID, productId: PRODUCT_ID }),
      },
      priceList: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'pl-publico',
          productId: PRODUCT_ID,
          globalPriceList: { isDefault: true },
        }),
      },
      variantPrice: {
        findUnique: jest.fn(),
        delete: jest.fn(),
      },
    } as any;

    const service = createService(repo, prisma);

    await expect(
      service.removeVariantPrice(PRODUCT_ID, VARIANT_A_ID, 'pl-publico'),
    ).rejects.toMatchObject({
      code: 'DEFAULT_PRICE_LIST_PROTECTED',
    });

    expect(prisma.variantPrice.delete).not.toHaveBeenCalled();
  });
});

// ── Image deletion with file storage integration ──────────────────────

describe('ProductsService - Image deletion with file storage', () => {
  it('should delete associated FileObject when removing image with fileId', async () => {
    // Arrange
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const mockFilesService = {
      delete: jest.fn().mockResolvedValue(undefined),
    };

    const prisma = {
      productImage: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'img-1',
          productId: PRODUCT_ID,
          fileId: 'file-123',
          url: 'https://example.com/image.jpg',
        }),
        delete: jest.fn().mockResolvedValue(undefined),
      },
    } as any;

    const service = new ProductsService(
      repo,
      prisma,
      mockFilesService as any,
      {
        getTenantId: jest.fn().mockReturnValue('tenant-1'),
        getClient: jest.fn().mockReturnValue(prisma),
      } as any,
      makeNoopSatCatalog(),
      makeStockJournalStub(),
    );

    // Act
    await service.removeImage(PRODUCT_ID, 'img-1');

    // Assert
    expect(prisma.productImage.delete).toHaveBeenCalledWith({
      where: { id: 'img-1' },
    });
    expect(mockFilesService.delete).toHaveBeenCalledWith('file-123');
  });

  it('should NOT call FilesService when removing image without fileId (legacy URL-only)', async () => {
    // Arrange
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });

    const mockFilesService = {
      delete: jest.fn().mockResolvedValue(undefined),
    };

    const prisma = {
      productImage: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'img-2',
          productId: PRODUCT_ID,
          fileId: null,
          url: 'https://example.com/legacy.jpg',
        }),
        delete: jest.fn().mockResolvedValue(undefined),
      },
    } as any;

    const service = new ProductsService(
      repo,
      prisma,
      mockFilesService as any,
      {
        getTenantId: jest.fn().mockReturnValue('tenant-1'),
        getClient: jest.fn().mockReturnValue(prisma),
      } as any,
      makeNoopSatCatalog(),
      makeStockJournalStub(),
    );

    // Act
    await service.removeImage(PRODUCT_ID, 'img-2');

    // Assert
    expect(prisma.productImage.delete).toHaveBeenCalledWith({
      where: { id: 'img-2' },
    });
    expect(mockFilesService.delete).not.toHaveBeenCalled();
  });
});

describe('ProductsService - tenant-scoped create contract', () => {
  it('creates a product without tenantId in DTO input', async () => {
    const repo = makeMockRepo({
      isSkuTaken: jest.fn().mockResolvedValue(false),
      isBarcodeTaken: jest.fn().mockResolvedValue(false),
      save: jest.fn(async (p) => p),
      findById: jest.fn().mockResolvedValue(makeProduct('prod-created')),
    });

    const prisma = {
      $transaction: jest.fn().mockImplementation(async (cb: any) =>
        cb({
          product: { create: jest.fn().mockResolvedValue({}) },
          variant: { create: jest.fn() },
          lot: { create: jest.fn() },
          globalPriceList: { findMany: jest.fn().mockResolvedValue([]) },
          priceList: { create: jest.fn() },
          variantPrice: { create: jest.fn() },
          productImage: { create: jest.fn() },
        }),
      ),
      product: {
        update: jest.fn(),
        findUnique: jest.fn().mockResolvedValue({
          category: null,
          brand: null,
        }),
      },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
      },
      variant: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      lot: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        create: jest.fn(),
      },
      productImage: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn(),
        create: jest.fn(),
      },
    } as any;

    const service = createVariantService(repo, prisma);

    await service.create({
      name: 'Sin Tenant ID',
    } as any);

    expect(prisma.$transaction).toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });
});

// ── Slice D — SAT catalog validation (create + update change-detection) ──

describe('ProductsService — SAT catalog validation (Slice D)', () => {
  function makeSpySatCatalog(opts: { exists?: boolean } = {}) {
    const exists = opts.exists ?? true;
    return {
      assertExists: jest.fn(async (key: string) => {
        if (!exists) {
          throw new BadRequestException({
            error: 'SAT_KEY_NOT_FOUND',
            message: `SAT key "${key}" is not in the catalog. Use GET /sat-keys?search=... to find a valid key.`,
          });
        }
      }),
      search: jest.fn(),
      findByKey: jest.fn(),
    } as any;
  }

  function makeProductWithSatKey(satKey: string | null) {
    return Product.fromPersistence({
      ...makePersistenceProduct({ id: PRODUCT_ID }),
      satKey,
    });
  }

  // ── CREATE path ──

  describe('create() — satKey validation (D.2)', () => {
    function setupCreateMocks() {
      const tx = {
        product: {
          create: jest.fn().mockResolvedValue({ id: PRODUCT_ID }),
        },
        variant: { create: jest.fn() },
        lot: { create: jest.fn() },
        globalPriceList: { findMany: jest.fn().mockResolvedValue([]) },
        priceList: { createMany: jest.fn(), create: jest.fn() },
        variantPrice: { createMany: jest.fn(), create: jest.fn() },
        productImage: { createMany: jest.fn(), create: jest.fn() },
      };
      const prisma = {
        $transaction: jest.fn(async (cb: any) => cb(tx)),
      } as any;
      const repo = makeMockRepo();
      return { repo, prisma };
    }

    it('accepts a satKey that exists in the catalog (D.2.1)', async () => {
      const { repo, prisma } = setupCreateMocks();
      const satCatalog = makeSpySatCatalog({ exists: true });
      const service = createVariantService(repo, prisma, undefined, satCatalog);
      jest
        .spyOn(service as any, 'buildFullResponse')
        .mockResolvedValue({ id: PRODUCT_ID });

      await service.create({ name: 'P1', satKey: '01010101' } as any);

      expect(satCatalog.assertExists).toHaveBeenCalledWith('01010101');
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('rejects with 400 SAT_KEY_NOT_FOUND when satKey is not in the catalog (D.2.1)', async () => {
      const { repo, prisma } = setupCreateMocks();
      const satCatalog = makeSpySatCatalog({ exists: false });
      const service = createService(repo, prisma, undefined, satCatalog);

      await expect(
        service.create({ name: 'P1', satKey: '99999999' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);

      // Re-do to capture the response shape (the rejection was consumed above)
      await expect(
        service.create({ name: 'P1', satKey: '99999999' } as any),
      ).rejects.toMatchObject({
        response: { error: 'SAT_KEY_NOT_FOUND' },
      });

      expect(satCatalog.assertExists).toHaveBeenCalledWith('99999999');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('succeeds with satKey=null and skips catalog lookup when the field is omitted (D.2.1)', async () => {
      const { repo, prisma } = setupCreateMocks();
      const satCatalog = makeSpySatCatalog({ exists: false });
      const service = createVariantService(repo, prisma, undefined, satCatalog);
      jest
        .spyOn(service as any, 'buildFullResponse')
        .mockResolvedValue({ id: PRODUCT_ID });

      await service.create({ name: 'P1' } as any);

      expect(satCatalog.assertExists).not.toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalled();
    });
  });

  // ── UPDATE path — change-detection (validate-only-on-change) ──

  describe('update() — satKey change-detection (D.3)', () => {
    function setupUpdateMocks(opts: { product?: Product } = {}) {
      const product = opts.product ?? makeProduct();
      const repo = makeMockRepo({
        findById: jest.fn().mockResolvedValue(product),
        save: jest.fn(async (p: any) => p),
      });
      const prisma = makeMockPrisma();
      return { repo, prisma, product };
    }

    it('does NOT call assertExists when satKey === current value (legacy key unchanged, D.3.1)', async () => {
      const legacyProduct = makeProductWithSatKey('LEGACY_NOT_IN_CATALOG');
      const { repo, prisma } = setupUpdateMocks({ product: legacyProduct });
      const satCatalog = makeSpySatCatalog({ exists: false });
      const service = createService(repo, prisma, undefined, satCatalog);
      jest
        .spyOn(service as any, 'buildFullResponse')
        .mockResolvedValue({ id: PRODUCT_ID });

      await service.update(PRODUCT_ID, { satKey: 'LEGACY_NOT_IN_CATALOG' });

      expect(satCatalog.assertExists).not.toHaveBeenCalled();
      expect(repo.save).toHaveBeenCalled();
      const savedEntity = repo.save.mock.calls[0][0];
      expect(savedEntity.satKey).toBe('LEGACY_NOT_IN_CATALOG');
    });

    it('does NOT call assertExists when satKey is not in dto (other-field edits, D.3.2)', async () => {
      const legacyProduct = makeProductWithSatKey('LEGACY_NOT_IN_CATALOG');
      const { repo, prisma } = setupUpdateMocks({ product: legacyProduct });
      const satCatalog = makeSpySatCatalog({ exists: false });
      const service = createService(repo, prisma, undefined, satCatalog);
      jest
        .spyOn(service as any, 'buildFullResponse')
        .mockResolvedValue({ id: PRODUCT_ID });

      await service.update(PRODUCT_ID, { name: 'Nuevo' });

      expect(satCatalog.assertExists).not.toHaveBeenCalled();
      expect(repo.save).toHaveBeenCalled();
      const savedEntity = repo.save.mock.calls[0][0];
      expect(savedEntity.satKey).toBe('LEGACY_NOT_IN_CATALOG');
    });

    it('rejects with 400 SAT_KEY_NOT_FOUND when satKey changes to an unknown key (D.3.3)', async () => {
      const existingProduct = makeProductWithSatKey('01010101');
      const { repo, prisma } = setupUpdateMocks({ product: existingProduct });
      const satCatalog = makeSpySatCatalog({ exists: false });
      const service = createService(repo, prisma, undefined, satCatalog);

      await expect(
        service.update(PRODUCT_ID, { satKey: '99999999' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(satCatalog.assertExists).toHaveBeenCalledWith('99999999');
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('accepts and persists a satKey change to a valid known key (D.3.3)', async () => {
      const existingProduct = makeProductWithSatKey('01010101');
      const { repo, prisma } = setupUpdateMocks({ product: existingProduct });
      const satCatalog = makeSpySatCatalog({ exists: true });
      const service = createService(repo, prisma, undefined, satCatalog);
      jest
        .spyOn(service as any, 'buildFullResponse')
        .mockResolvedValue({ id: PRODUCT_ID });

      await service.update(PRODUCT_ID, { satKey: '01010102' });

      expect(satCatalog.assertExists).toHaveBeenCalledWith('01010102');
      expect(repo.save).toHaveBeenCalled();
      const savedEntity = repo.save.mock.calls[0][0];
      expect(savedEntity.satKey).toBe('01010102');
    });

    it('accepts clearing satKey to null without calling assertExists (next === null)', async () => {
      const existingProduct = makeProductWithSatKey('01010101');
      const { repo, prisma } = setupUpdateMocks({ product: existingProduct });
      const satCatalog = makeSpySatCatalog({ exists: false });
      const service = createService(repo, prisma, undefined, satCatalog);
      jest
        .spyOn(service as any, 'buildFullResponse')
        .mockResolvedValue({ id: PRODUCT_ID });

      await service.update(PRODUCT_ID, { satKey: null } as any);

      expect(satCatalog.assertExists).not.toHaveBeenCalled();
      expect(repo.save).toHaveBeenCalled();
      const savedEntity = repo.save.mock.calls[0][0];
      expect(savedEntity.satKey).toBeNull();
    });
  });
});

// ── Edit-path re-arm (low-stock-rearm-on-edit) ─────────────────────────
//
// Service wraps the persistence tail in tenantPrisma.runInTransaction so
// priceList + product + variant (useStock-off cascade) + rearm commit
// atomically. Validation stays OUTSIDE the wrap. The change-gate
// (`dto.quantity !== undefined || dto.minQuantity !== undefined`) drives
// whether `rearmAlertAfterEdit` fires.

describe('ProductsService — update() edit-path re-arm', () => {
  function makePersistenceProductWithStock(
    overrides: Partial<{
      id: string;
      useStock: boolean;
      quantity: number;
      minQuantity: number;
      previousUseStock: boolean;
    }> = {},
  ) {
    const now = new Date('2026-04-01T10:00:00.000Z');
    return {
      id: overrides.id ?? PRODUCT_ID,
      name: 'Stocked Product',
      location: null,
      description: null,
      type: 'PRODUCT',
      sku: 'SKU-1',
      barcode: null,
      unit: 'UNIDAD',
      satKey: null,
      categoryId: null,
      brandId: null,
      sellInPos: true,
      includeInOnlineCatalog: true,
      requiresPrescription: false,
      chargeProductTaxes: true,
      ivaRate: 'IVA_16',
      iepsRate: 'NO_APLICA',
      purchaseCostMode: 'NET',
      purchaseNetCostCents: 0,
      purchaseGrossCostCents: 0,
      useStock: overrides.useStock ?? true,
      useLotsAndExpirations: false,
      quantity: overrides.quantity ?? 5,
      minQuantity: overrides.minQuantity ?? 3,
      hasVariants: false,
      serviceDetail: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * W-1 helper: construct a service backed by a REAL
   * `PrismaProductRepository` with a mocked `IStockAlertStateRepository`
   * seam. The previous W-1 assertion `(repo as any).seedAndFlip).toBeUndefined()`
   * was tautological because `IProductRepository` never exposes
   * `seedAndFlip` — that method lives on `IStockAlertStateRepository`,
   * which is consumed by the adapter. Only by wiring the real adapter
   * do we expose the `alertStateMock.seedAndFlip` method to the
   * production code path. If the edit path ever routed through
   * `alertState.seedAndFlip`, the mock would record the call and the
   * load-bearing assertion would FAIL.
   *
   * The mocked `$queryRaw` returns `[{q:10, m:3}]` so the adapter's
   * STRICT `>` gate fires (q > m) and `rearmAlertAfterEdit` actually
   * calls `alertState.rearm`. The W-1 assertion is `seedAndFlip not
   * called`; the rearm call count is a sanity check that the wiring
   * is real.
   */
  function setupServiceWithRealAdapter(
    opts: {
      product?: ReturnType<typeof makePersistenceProductWithStock>;
    } = {},
  ) {
    const product = Product.fromPersistence(
      opts.product ?? makePersistenceProductWithStock(),
    );

    const alertStateMock: jest.Mocked<IStockAlertStateRepository> = {
      seedAndFlip: jest.fn().mockResolvedValue(undefined),
      rearm: jest.fn().mockResolvedValue(undefined),
    } as any;

    // Tx client. $queryRaw returns q>m so the adapter's STRICT >
    // gate fires (q=10 > m=3) → rearm is exercised when
    // rearmAlertAfterEdit is called. product.upsert is stubbed for
    // the service's save call (the real adapter's save goes through
    // prisma.product.upsert).
    const txMock: any = {
      product: {
        findUnique: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve({
            id: where?.id ?? PRODUCT_ID,
            tenantId: 'tenant-1',
            useStock: true,
          }),
        ),
        upsert: jest.fn().mockImplementation(({ create, update }: any) =>
          Promise.resolve({
            id: update?.id ?? create?.id ?? PRODUCT_ID,
            ...create,
            ...update,
          }),
        ),
      },
      serviceDetail: {
        upsert: jest.fn().mockResolvedValue(undefined),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      lot: { count: jest.fn().mockResolvedValue(0) },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn(
        (query: { strings: readonly string[] } | TemplateStringsArray) =>
          Promise.resolve(
            /FOR (SHARE|UPDATE)/.test(
              ('strings' in query ? query.strings : query).join(' '),
            )
              ? [{ id: PRODUCT_ID }]
              : [{ q: 10, m: 3 }],
          ),
      ),
    };

    const tenantPrisma = {
      getClient: jest.fn().mockReturnValue(txMock),
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      // Ambient-tx guard: rearmAlertAfterEdit throws unless
      // isInTransaction() returns true. The real adapter checks this
      // BEFORE touching the client.
      isInTransaction: jest.fn().mockReturnValue(true),
      runInTransaction: jest.fn(
        async (work: (client: typeof txMock) => Promise<unknown>) =>
          work(txMock),
      ),
    };

    const realRepo = new PrismaProductRepository(
      tenantPrisma as any,
      alertStateMock,
    );

    const prisma = {
      globalPriceList: {
        findFirst: jest.fn().mockResolvedValue({ id: 'gl-publico' }),
      },
      priceList: { updateMany: jest.fn() },
      variant: { updateMany: jest.fn() },
      serviceDetail: {
        upsert: jest.fn().mockResolvedValue(undefined),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      lot: { count: jest.fn().mockResolvedValue(0) },
    } as any;

    const service = createService(realRepo as any, prisma);
    (service as any).tenantPrisma = tenantPrisma;

    jest
      .spyOn(service as any, 'buildFullResponse')
      .mockResolvedValue({ id: PRODUCT_ID });

    return {
      service,
      realRepo,
      tenantPrisma,
      prisma,
      product,
      alertStateMock,
    };
  }

  function setupService(
    opts: {
      product?: ReturnType<typeof makePersistenceProductWithStock>;
    } = {},
  ) {
    const product = Product.fromPersistence(
      opts.product ?? makePersistenceProductWithStock(),
    );

    // ── W-2 containment proof ─────────────────────────────────────────
    // The runInTransaction wrap toggles `insideTx` while the callback
    // runs; tx-client writes + the repo's `save`/`rearmAlertAfterEdit`
    // mocks capture the flag at call time so the test can prove every
    // write happened INSIDE the wrap (not just AFTER it).
    const txState = { insideTx: false };
    const txCaptures: Array<{ method: string; insideTx: boolean }> = [];
    const recordCall = (method: string) => {
      txCaptures.push({ method, insideTx: txState.insideTx });
    };

    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(product),
      save: jest.fn(async (p: any) => {
        recordCall('repo.save');
        return p;
      }),
      rearmAlertAfterEdit: jest.fn(async () => {
        recordCall('repo.rearmAlertAfterEdit');
        return undefined;
      }),
    });

    // tenantPrisma exposes runInTransaction (the wrap the service must
    // use) and isInTransaction. We use a "tx client" object that
    // captures the writes routed through it (priceList, variant,
    // save's underlying upsert).
    const txClient = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([{ id: PRODUCT_ID }]),
      globalPriceList: {
        findFirst: jest.fn().mockResolvedValue({ id: 'gl-publico' }),
      },
      priceList: {
        updateMany: jest.fn().mockImplementation(() => {
          recordCall('txClient.priceList.updateMany');
          return Promise.resolve({ count: 1 });
        }),
      },
      variant: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: null } }),
        updateMany: jest.fn().mockImplementation(() => {
          recordCall('txClient.variant.updateMany');
          return Promise.resolve({ count: 0 });
        }),
      },
      serviceDetail: {
        upsert: jest.fn().mockImplementation(() => {
          recordCall('txClient.serviceDetail.upsert');
          return Promise.resolve(undefined);
        }),
        deleteMany: jest.fn().mockImplementation(() => {
          recordCall('txClient.serviceDetail.deleteMany');
          return Promise.resolve({ count: 0 });
        }),
      },
      lot: {
        count: jest.fn().mockImplementation(() => {
          recordCall('txClient.lot.count');
          return Promise.resolve(0);
        }),
      },
    };
    const tenantPrisma = {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(txClient),
      isInTransaction: jest.fn().mockReturnValue(false),
      runInTransaction: jest.fn(
        async (work: (client: typeof txClient) => Promise<unknown>) => {
          const previous = txState.insideTx;
          txState.insideTx = true;
          try {
            return await work(txClient);
          } finally {
            txState.insideTx = previous;
          }
        },
      ),
    };
    const prisma = {
      globalPriceList: {
        findFirst: jest.fn().mockResolvedValue({ id: 'gl-publico' }),
      },
      // raw prisma fallbacks must NOT be called inside the wrap.
      priceList: { updateMany: jest.fn() },
      variant: { updateMany: jest.fn() },
    } as any;

    const service = createService(repo, prisma);
    // Inject the real tenantPrisma (createService builds its own).
    (service as any).tenantPrisma = tenantPrisma;

    jest
      .spyOn(service as any, 'buildFullResponse')
      .mockResolvedValue({ id: PRODUCT_ID });

    return {
      service,
      repo,
      tenantPrisma,
      txClient,
      prisma,
      product,
      txCaptures,
    };
  }

  it('keeps save + rearm within the outer transaction and tail join when minQuantity is provided — Sc.1', async () => {
    const { service, repo, tenantPrisma, txClient, prisma, txCaptures } =
      setupService();

    await service.update(PRODUCT_ID, { minQuantity: 10 });

    // Outer operation and persistence tail join the same transaction.
    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(2);
    // priceList UPDATE is conditional on dto.priceCents and was not
    // provided → no call (raw OR tx).
    expect(txClient.priceList.updateMany).not.toHaveBeenCalled();
    expect(prisma.priceList.updateMany).not.toHaveBeenCalled();
    // save was called and lives inside the wrap.
    expect(repo.save).toHaveBeenCalled();
    // rearmAlertAfterEdit was called with the simple-product key.
    expect(repo.rearmAlertAfterEdit).toHaveBeenCalledWith({
      productId: PRODUCT_ID,
      variantId: null,
    });

    // ── W-2 containment proof: every write happened INSIDE the wrap ──
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('repo.save').length).toBeGreaterThan(0);
    expect(calls('repo.save').every((c) => c.insideTx)).toBe(true);
    expect(calls('repo.rearmAlertAfterEdit').length).toBeGreaterThan(0);
    expect(calls('repo.rearmAlertAfterEdit').every((c) => c.insideTx)).toBe(
      true,
    );
  });

  it('routes priceList through the tx client when priceCents is in the DTO', async () => {
    const { service, tenantPrisma, txClient, prisma, txCaptures } =
      setupService();

    await service.update(PRODUCT_ID, { priceCents: 50000, minQuantity: 10 });

    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(2);
    // priceList UPDATE was routed through the tx client, not the raw
    // prisma.
    expect(txClient.priceList.updateMany).toHaveBeenCalledWith({
      where: { productId: PRODUCT_ID, globalPriceListId: 'gl-publico' },
      data: { priceCents: 50000 },
    });
    // raw prisma.priceList was NOT called.
    expect(prisma.priceList.updateMany).not.toHaveBeenCalled();

    // ── W-2 containment proof: priceList write + save + rearm all
    //    observed with insideTx=true. If any of them moved outside the
    //    callback (e.g. after `await runInTransaction(...)` resolved),
    //    the wrap toggle would already be back to false and the
    //    captures would record insideTx=false — failing this assertion.
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('txClient.priceList.updateMany').length).toBe(1);
    expect(
      calls('txClient.priceList.updateMany').every((c) => c.insideTx),
    ).toBe(true);
    expect(calls('repo.save').every((c) => c.insideTx)).toBe(true);
    expect(calls('repo.rearmAlertAfterEdit').every((c) => c.insideTx)).toBe(
      true,
    );
  });

  it('wraps in runInTransaction when ONLY minQuantity is provided (RESULTING pair) — Sc.3', async () => {
    const { service, repo, tenantPrisma, txClient, txCaptures } =
      setupService();

    await service.update(PRODUCT_ID, { minQuantity: 1 });

    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(2);
    expect(txClient.priceList.updateMany).not.toHaveBeenCalled();
    expect(repo.save).toHaveBeenCalled();
    expect(repo.rearmAlertAfterEdit).toHaveBeenCalledWith({
      productId: PRODUCT_ID,
      variantId: null,
    });

    // ── W-2 containment proof ──
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('repo.save').every((c) => c.insideTx)).toBe(true);
    expect(calls('repo.rearmAlertAfterEdit').every((c) => c.insideTx)).toBe(
      true,
    );
  });

  it('does NOT call rearmAlertAfterEdit when neither quantity nor minQuantity is in the DTO — Sc.4', async () => {
    const { service, repo, tenantPrisma, txCaptures } = setupService();

    await service.update(PRODUCT_ID, { name: 'New name' });

    // runInTransaction still wraps the persistence tail (priceList is
    // conditional and absent here) — the wrap is what makes the
    // persistence atomic. The rearm call MUST be skipped.
    expect(repo.rearmAlertAfterEdit).not.toHaveBeenCalled();
    // save ran.
    expect(repo.save).toHaveBeenCalled();
    // Wrap still ran exactly once (persistence is atomic).
    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(2);

    // ── W-2 containment proof: save happened inside the wrap; rearm
    //    was correctly gated out (and therefore not called at all).
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('repo.save').length).toBeGreaterThan(0);
    expect(calls('repo.save').every((c) => c.insideTx)).toBe(true);
    expect(calls('repo.rearmAlertAfterEdit').length).toBe(0);
  });

  it('edit path NEVER calls seedAndFlip on the alertState seam; rearm fires only on upward crossings — Sc.5', async () => {
    // Spec scenario 5: a manual downward edit lands stock <= min.
    // The edit path MUST NOT seed a new StockAlertState row and
    // MUST NOT call seedAndFlip; it only flips a possibly-existing
    // alerted row back to false (rearm). We assert that rearm is
    // called (the adapter is the q>m gate — the service's job is
    // to call it on qty/min change) and that no other alerting
    // primitive runs. The previous assertion
    // `(repo as any).seedAndFlip).toBeUndefined()` was tautological:
    // IProductRepository NEVER exposes seedAndFlip (it lives on
    // IStockAlertStateRepository). Wiring a real
    // PrismaProductRepository with a mocked alertState makes the
    // assertion load-bearing — if the production code ever routed
    // the edit path through seedAndFlip (e.g. by mistake or
    // regression), the mock would record the call and the test
    // would fail.
    const { service, alertStateMock, realRepo } = setupServiceWithRealAdapter();
    const rearmSpy = jest.spyOn(realRepo, 'rearmAlertAfterEdit');

    // Downward edit (would falsely fire on the old path) — the
    // service still calls the adapter (its job is qty/min
    // change-detection); the adapter's STRICT > gate decides.
    await service.update(PRODUCT_ID, { minQuantity: 10 });
    // Upward edit (the happy path) — rearm is the only alert
    // primitive.
    await service.update(PRODUCT_ID, { minQuantity: 3 });
    // Field-only edit.
    await service.update(PRODUCT_ID, { name: 'X' });

    // rearmAlertAfterEdit fires on the two edits that carried
    // quantity/minQuantity — never on the name-only edit. We spy on
    // the real adapter's method (not the mock) so the assertion still
    // pins the service-level contract.
    expect(rearmSpy).toHaveBeenCalledTimes(2);
    // Load-bearing W-1 assertion: the edit path MUST NEVER seed a new
    // StockAlertState row (seedAndFlip is the charge-time primitive;
    // rearmAlertAfterEdit is the only edit-path primitive). The
    // alertStateMock is wired through the real PrismaProductRepository,
    // so any production code path that called alertState.seedAndFlip
    // (directly, or by routing the edit through charge-time
    // semantics) would be observed here and FAIL this test.
    expect(alertStateMock.seedAndFlip).not.toHaveBeenCalled();
    // Rearm did fire on the qty/min edits — the production adapter's
    // STRICT `>` gate decides (q=10 > m=3 ⇒ rearm). This is a
    // sanity check that the wiring is real (the spy + alertState
    // mock ARE reachable from the production code path).
    expect(alertStateMock.rearm).toHaveBeenCalled();
  });

  it('routes the useStock-false cascade variant.updateMany through the tx client — atomic with save + rearm', async () => {
    // Transition useStock true → false: the variant cascade
    // (minQuantity:0) MUST join the same tx as save and rearm so a
    // rollback does not leave a half-cascaded product behind.
    const { service, tenantPrisma, txClient, repo, txCaptures } = setupService({
      product: makePersistenceProductWithStock({
        useStock: true,
        previousUseStock: true, // matches persisted value → transition triggers
        quantity: 0, // tracking can only go off at zero stock (L8)
        minQuantity: 3,
      }),
    });
    // We need previousUseStock !== false to trigger the cascade. The
    // service captures it from the persisted product; override the
    // product's useStock to true (already) and the dto to false to
    // force the transition.
    await service.update(PRODUCT_ID, { useStock: false });

    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(2);
    // variant cascade was routed through the tx client.
    expect(txClient.variant.updateMany).toHaveBeenCalledWith({
      where: { productId: PRODUCT_ID },
      data: { minQuantity: 0 },
    });
    // raw prisma.variant was NOT used for the cascade.
    expect((service as any).prisma.variant.updateMany).not.toHaveBeenCalled();
    expect(repo.save).toHaveBeenCalled();

    // ── W-2 containment proof: variant cascade + save happened
    //    INSIDE the wrap. A regression that moved the cascade outside
    //    runInTransaction (but still used getClient()) would be caught
    //    here.
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('txClient.variant.updateMany').length).toBe(1);
    expect(calls('txClient.variant.updateMany').every((c) => c.insideTx)).toBe(
      true,
    );
    expect(calls('repo.save').every((c) => c.insideTx)).toBe(true);
  });
});

describe('ProductsService — updateVariant() edit-path re-arm', () => {
  function setupService(
    opts: {
      product?: { useStock: boolean; quantity?: number; minQuantity?: number };
      variantRow?: any;
    } = {},
  ) {
    const productRow = opts.product ?? {
      useStock: true,
      quantity: 5,
      minQuantity: 3,
    };
    const variantRow = opts.variantRow ?? {
      id: VARIANT_A_ID,
      productId: PRODUCT_ID,
      name: 'Red',
      option: null,
      value: null,
      sku: 'SKU-RED',
      barcode: null,
      quantity: 3,
      minQuantity: 3,
      purchaseNetCostCents: null,
      product: { useStock: productRow.useStock },
    };

    // ── W-2 containment proof ─────────────────────────────────────────────
    // runInTransaction toggles `insideTx` while the callback runs;
    // txClient writes + repo.rearmAlertAfterEdit capture the flag at
    // call time so the test can prove the writes happened INSIDE the
    // wrap (not just AFTER it). Same pattern as the update() suite.
    const txState = { insideTx: false };
    const txCaptures: Array<{ method: string; insideTx: boolean }> = [];
    const recordCall = (method: string) => {
      txCaptures.push({ method, insideTx: txState.insideTx });
    };

    const repo = makeMockRepo({
      rearmAlertAfterEdit: jest.fn(async () => {
        recordCall('repo.rearmAlertAfterEdit');
        return undefined;
      }),
    });

    const txClient = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([{ id: PRODUCT_ID }]),
      variant: {
        // The fresh read is routed through the transaction client after its gate.
        findFirst: jest.fn().mockResolvedValue(variantRow),
        update: jest.fn().mockImplementation((args: any) => {
          recordCall('txClient.variant.update');
          return Promise.resolve({
            ...variantRow,
            quantity: args.data?.quantity ?? variantRow.quantity,
            minQuantity: args.data?.minQuantity ?? variantRow.minQuantity,
            purchaseNetCostCents:
              args.data?.purchaseNetCostCents ??
              variantRow.purchaseNetCostCents,
          });
        }),
      },
    };
    const tenantPrisma = {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(txClient),
      isInTransaction: jest.fn().mockReturnValue(false),
      runInTransaction: jest.fn(
        async (work: (client: typeof txClient) => Promise<unknown>) => {
          txState.insideTx = true;
          try {
            return await work(txClient);
          } finally {
            txState.insideTx = false;
          }
        },
      ),
    };
    const prisma = {
      variant: {
        findFirst: jest.fn().mockResolvedValue(variantRow),
        // Raw prisma.variant.update MUST NOT be called after the
        // wrap is in place — the service routes through the tx
        // client. In the RED state the service still calls the
        // raw prisma; we mock it to return a resolvable promise
        // so the existing `.then(...)` chain does not throw, and
        // our assertion that the raw call is NOT made is the
        // load-bearing check.
        update: jest.fn().mockResolvedValue(variantRow),
      },
    } as any;

    const service = createService(repo, prisma);
    (service as any).tenantPrisma = tenantPrisma;

    return { service, repo, tenantPrisma, txClient, prisma, txCaptures };
  }

  it('wraps variant.update + rearm in ONE runInTransaction when minQuantity is provided — Sc.2', async () => {
    const { service, repo, tenantPrisma, txClient, prisma, txCaptures } =
      setupService();

    const updated = await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
      minQuantity: 10,
    });

    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    // variant.update was routed through the tx client.
    expect(txClient.variant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: VARIANT_A_ID,
          productId: PRODUCT_ID,
          tenantId: 'tenant-1',
        },
        data: expect.objectContaining({ minQuantity: 10 }),
      }),
    );
    // raw prisma.variant.update was NOT called.
    expect(prisma.variant.update).not.toHaveBeenCalled();
    // rearm was called with the variantId key.
    expect(repo.rearmAlertAfterEdit).toHaveBeenCalledWith({
      productId: PRODUCT_ID,
      variantId: VARIANT_A_ID,
    });
    // The .then(enrichVariantCostResponse) chain still produced a
    // response object.
    expect(updated).toBeDefined();

    // ── W-2 containment proof: variant.update + rearm both observed
    //    with insideTx=true. If either moved outside the wrap (but
    //    still used getClient()), the toggle would be false and the
    //    captures would fail.
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('txClient.variant.update').length).toBeGreaterThan(0);
    expect(calls('txClient.variant.update').every((c) => c.insideTx)).toBe(
      true,
    );
    expect(calls('repo.rearmAlertAfterEdit').every((c) => c.insideTx)).toBe(
      true,
    );
  });

  it('does NOT call rearmAlertAfterEdit when neither quantity nor minQuantity is in the DTO', async () => {
    const { service, repo, tenantPrisma, txClient, txCaptures } =
      setupService();

    await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { name: 'New' });

    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    expect(txClient.variant.update).toHaveBeenCalled();
    expect(repo.rearmAlertAfterEdit).not.toHaveBeenCalled();

    // ── W-2 containment proof: variant.update happened inside the
    //    wrap; rearm was correctly gated out (and therefore not called).
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('txClient.variant.update').length).toBeGreaterThan(0);
    expect(calls('txClient.variant.update').every((c) => c.insideTx)).toBe(
      true,
    );
    expect(calls('repo.rearmAlertAfterEdit').length).toBe(0);
  });

  it('wraps in runInTransaction when ONLY minQuantity is provided (RESULTING pair)', async () => {
    const { service, repo, tenantPrisma, txClient, txCaptures } =
      setupService();

    await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { minQuantity: 1 });

    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    expect(txClient.variant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ minQuantity: 1 }),
      }),
    );
    expect(repo.rearmAlertAfterEdit).toHaveBeenCalledWith({
      productId: PRODUCT_ID,
      variantId: VARIANT_A_ID,
    });

    // ── W-2 containment proof ──
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('txClient.variant.update').every((c) => c.insideTx)).toBe(
      true,
    );
    expect(calls('repo.rearmAlertAfterEdit').every((c) => c.insideTx)).toBe(
      true,
    );
  });

  it('on parent useStock=false, the service still issues the wrap (adapter handles the useStock gate) — Sc.8', async () => {
    // The service's job is qty/min change-detection + atomic wrap.
    // The adapter's job is the STRICT > with useStock JOIN gate. The
    // service calls the adapter when qty/min changes; whether the
    // adapter actually fires `rearm` is the adapter spec's concern
    // (see prisma-product.repository.spec.ts Sc.8 — JOIN returns 0
    // rows on a useStock=false parent). Here we only assert the
    // service contract: wrap still runs, adapter is invoked.
    const { service, repo, tenantPrisma, txCaptures } = setupService({
      product: { useStock: false, quantity: 0, minQuantity: 0 },
    });

    await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, { minQuantity: 5 });

    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    expect(repo.rearmAlertAfterEdit).toHaveBeenCalledWith({
      productId: PRODUCT_ID,
      variantId: VARIANT_A_ID,
    });

    // ── W-2 containment proof: variant.update + rearm both observed
    //    with insideTx=true on the wrap path.
    const calls = (method: string) =>
      txCaptures.filter((c) => c.method === method);
    expect(calls('txClient.variant.update').length).toBeGreaterThan(0);
    expect(calls('txClient.variant.update').every((c) => c.insideTx)).toBe(
      true,
    );
    expect(calls('repo.rearmAlertAfterEdit').every((c) => c.insideTx)).toBe(
      true,
    );
  });
});

// ── F1.WU4b2 — authenticated product scalar catalog round trip ──────────

describe('ProductsService — online catalog scalar fields (WU4b2)', () => {
  function catalogRow(
    fields: Partial<{
      hidePriceInOnlineCatalog: boolean;
      onlineStockPresentation: CatalogStockPresentation | null;
      onlineStockPresentationCustomQty: number | null;
    }> = {},
  ) {
    return {
      ...makePersistenceProduct({ id: PRODUCT_ID }),
      hidePriceInOnlineCatalog: fields.hidePriceInOnlineCatalog ?? false,
      onlineStockPresentation: fields.onlineStockPresentation ?? null,
      onlineStockPresentationCustomQty:
        fields.onlineStockPresentationCustomQty ?? null,
    };
  }

  function makeUpdatePrisma() {
    const productFindUnique = jest
      .fn()
      .mockResolvedValue({ category: null, brand: null });
    return {
      productFindUnique,
      product: { findUnique: productFindUnique },
      priceList: { findMany: jest.fn().mockResolvedValue([]) },
      productImage: { findMany: jest.fn().mockResolvedValue([]) },
    };
  }

  function makeUpdateSetup(stored: Parameters<typeof catalogRow>[0]) {
    const product = Product.fromPersistence(catalogRow(stored));
    const save = jest.fn((p: Product) => Promise.resolve(p));
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(product),
      save,
    });
    const prisma = makeUpdatePrisma();
    const service = createService(repo, prisma);
    return { repo, prisma, service, product, save };
  }

  it('create persists admitted catalog scalars (defaults false/null/null when omitted)', async () => {
    const txProductCreate = jest.fn().mockResolvedValue({ id: PRODUCT_ID });
    const txVariantCreate = jest.fn().mockResolvedValue({ id: VARIANT_A_ID });
    const txClient = {
      product: { create: txProductCreate },
      variant: { create: txVariantCreate },
      lot: { create: jest.fn() },
      globalPriceList: { findMany: jest.fn().mockResolvedValue([]) },
      priceList: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn(),
        create: jest.fn(),
      },
      variantPrice: { create: jest.fn() },
      productImage: { create: jest.fn() },
    };
    const prisma = {
      $transaction: jest.fn((cb: (tx: typeof txClient) => Promise<unknown>) =>
        cb(txClient),
      ),
      ...makeUpdatePrisma(),
    };
    const service = createVariantService(
      makeMockRepo({
        findById: jest.fn().mockResolvedValue(makeProduct('prod-created')),
      }),
      prisma,
    );

    await service.create({
      name: 'Catalog Product',
      hidePriceInOnlineCatalog: true,
      onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
      onlineStockPresentationCustomQty: 7,
    });
    await service.create({
      name: 'Plain Product',
      hasVariants: true,
      variants: [{ name: 'Inline Red' }],
    });

    const [provided, defaults] = (
      txProductCreate.mock.calls as Array<[{ data: Record<string, unknown> }]>
    ).map((c) => c[0].data);
    expect(provided.hidePriceInOnlineCatalog).toBe(true);
    expect(provided.onlineStockPresentation).toBe(
      CatalogStockPresentation.CUSTOM_QUANTITY,
    );
    expect(provided.onlineStockPresentationCustomQty).toBe(7);
    expect(defaults.hidePriceInOnlineCatalog).toBe(false);
    expect(defaults.onlineStockPresentation).toBeNull();
    expect(defaults.onlineStockPresentationCustomQty).toBeNull();

    // F1.WU4d2 — inline product-create variants start in full inheritance.
    expect(txVariantCreate).toHaveBeenCalledTimes(1);
    const [inlineVariant] = (
      txVariantCreate.mock.calls as Array<[{ data: Record<string, unknown> }]>
    ).map((c) => c[0].data);
    expect(inlineVariant.catalogPublishMode).toBe(CatalogPublishMode.INHERIT);
    expect(inlineVariant.onlineStockPresentation).toBeNull();
    expect(inlineVariant.onlineStockPresentationCustomQty).toBeNull();
  });

  it('PATCH omitting mode re-validates the merged CUSTOM_QUANTITY state and persists the new quantity', async () => {
    const { save, service } = makeUpdateSetup({
      hidePriceInOnlineCatalog: false,
      onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
      onlineStockPresentationCustomQty: 5,
    });

    const result = await service.update(PRODUCT_ID, {
      hidePriceInOnlineCatalog: true,
      onlineStockPresentationCustomQty: 8,
    });

    expect(save).toHaveBeenCalledTimes(1);
    expect(result.hidePriceInOnlineCatalog).toBe(true);
    expect(result.onlineStockPresentation).toBe(
      CatalogStockPresentation.CUSTOM_QUANTITY,
    );
    expect(result.onlineStockPresentationCustomQty).toBe(8);
  });

  it('PATCH omitting mode with a quantity over stored non-custom mode rejects before any durable write', async () => {
    const { prisma, save, service } = makeUpdateSetup({
      onlineStockPresentation: null,
      onlineStockPresentationCustomQty: null,
    });

    await expect(
      service.update(PRODUCT_ID, {
        onlineStockPresentationCustomQty: 5,
      }),
    ).rejects.toThrow(InvalidArgumentError);

    expect(save).not.toHaveBeenCalled();
    expect(prisma.productFindUnique).not.toHaveBeenCalled();
  });

  it('rejected mixed PATCH leaves unrelated fields unchanged and performs no durable write', async () => {
    const { save, service, product } = makeUpdateSetup({
      onlineStockPresentation: null,
      onlineStockPresentationCustomQty: null,
    });
    const nameBefore = product.name;

    await expect(
      service.update(PRODUCT_ID, {
        name: 'Renamed',
        onlineStockPresentationCustomQty: 5,
      }),
    ).rejects.toThrow(InvalidArgumentError);

    // Merged validation runs before any aggregate mutation, so the loaded
    // instance (the same object the mock repo returned) keeps its stored
    // name value object untouched and the rejected write never reaches
    // persistence.
    expect(product.name).toBe(nameBefore);
    expect(product.name.productName).toBe('Producto');
    expect(save).not.toHaveBeenCalled();
  });

  it('PATCH switching from stored CUSTOM_QUANTITY to a non-custom mode clears the stale quantity instead of rejecting', async () => {
    const { save, service } = makeUpdateSetup({
      onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
      onlineStockPresentationCustomQty: 5,
    });

    const result = await service.update(PRODUCT_ID, {
      onlineStockPresentation: CatalogStockPresentation.HIDDEN,
    });

    expect(save).toHaveBeenCalledTimes(1);
    expect(result.onlineStockPresentation).toBe(
      CatalogStockPresentation.HIDDEN,
    );
    expect(result.onlineStockPresentationCustomQty).toBeNull();
  });

  it('PATCH with an explicit non-custom mode and an explicit quantity rejects before any durable write', async () => {
    const { save, service } = makeUpdateSetup({
      onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
      onlineStockPresentationCustomQty: 5,
    });

    await expect(
      service.update(PRODUCT_ID, {
        onlineStockPresentation: CatalogStockPresentation.HIDDEN,
        onlineStockPresentationCustomQty: 5,
      }),
    ).rejects.toThrow(InvalidArgumentError);

    expect(save).not.toHaveBeenCalled();
  });

  it('PATCH omitted catalog fields preserve the stored scalar state', async () => {
    const { service, product } = makeUpdateSetup({
      hidePriceInOnlineCatalog: true,
      onlineStockPresentation: CatalogStockPresentation.SYSTEM_STATUS,
      onlineStockPresentationCustomQty: null,
    });

    await service.update(PRODUCT_ID, { name: 'Renamed' });

    expect(product.name.productName).toBe('Renamed');
    expect(product.hidePriceInOnlineCatalog).toBe(true);
    expect(product.onlineStockPresentation).toBe(
      CatalogStockPresentation.SYSTEM_STATUS,
    );
    expect(product.onlineStockPresentationCustomQty).toBeNull();
  });

  it('findAll reconstructs the catalog scalars from persisted rows', async () => {
    const prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([
          catalogRow({
            hidePriceInOnlineCatalog: true,
            onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
            onlineStockPresentationCustomQty: 9,
          }),
        ]),
      },
    };
    const service = createService(makeMockRepo(), prisma);

    const [item] = await service.findAll();

    expect(item.hidePriceInOnlineCatalog).toBe(true);
    expect(item.onlineStockPresentation).toBe(
      CatalogStockPresentation.CUSTOM_QUANTITY,
    );
    expect(item.onlineStockPresentationCustomQty).toBe(9);
  });

  it('findOne (buildFullResponse) exposes the stored catalog scalars', async () => {
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(
        Product.fromPersistence(
          catalogRow({
            hidePriceInOnlineCatalog: true,
            onlineStockPresentation: CatalogStockPresentation.HIDDEN,
            onlineStockPresentationCustomQty: null,
          }),
        ),
      ),
    });
    const service = createService(repo, makeUpdatePrisma());

    const result = await service.findOne(PRODUCT_ID);

    expect(result.hidePriceInOnlineCatalog).toBe(true);
    expect(result.onlineStockPresentation).toBe(
      CatalogStockPresentation.HIDDEN,
    );
    expect(result.onlineStockPresentationCustomQty).toBeNull();
  });
});

// F1.WU4c4 — authenticated product allowlist READ closure. findAll()
// must load the unfiltered ProductCatalogPriceList relation so a narrowed
// product reports its exact IDs with supportsAllCatalogPriceLists=false;
// an empty relation reports all-public=true; a stale-only relation is
// retained and stays false. findOne/buildFullResponse must keep exposing
// the aggregate-loaded IDs through the same response contract.
describe('ProductsService — catalog allowlist read (F1.WU4c4)', () => {
  const LIST_A = '550e8400-e29b-41d4-a716-446655440000';
  const LIST_B = '660e8400-e29b-41d4-a716-446655440001';
  const STALE = '770e8400-e29b-41d4-a716-446655440002';

  function allowlistRow(
    catalogPriceLists: Array<{ globalPriceListId: string }>,
  ) {
    return {
      ...makePersistenceProduct({ id: PRODUCT_ID }),
      catalogPriceLists,
    };
  }

  function makeListPrisma(rows: unknown[] = []) {
    const calls: Array<{ include: Record<string, unknown> }> = [];
    const findMany = jest
      .fn<Promise<unknown[]>, [{ include: Record<string, unknown> }]>()
      .mockImplementation((args) => {
        calls.push(args);
        return Promise.resolve(rows);
      });
    return { findMany, product: { findMany }, calls };
  }

  function makeDetailService(supportedCatalogPriceListIds: string[]) {
    const findById = jest.fn<Promise<Product>, [string]>().mockResolvedValue(
      Product.fromPersistence({
        ...makePersistenceProduct({ id: PRODUCT_ID }),
        supportedCatalogPriceListIds,
      }),
    );
    const repo = makeMockRepo({ findById });
    const findUnique = jest
      .fn<Promise<{ category: unknown; brand: unknown }>, []>()
      .mockResolvedValue({ category: null, brand: null });
    const prisma = {
      product: { findUnique },
      priceList: {
        findMany: jest.fn<Promise<unknown[]>, []>().mockResolvedValue([]),
      },
      productImage: {
        findMany: jest.fn<Promise<unknown[]>, []>().mockResolvedValue([]),
      },
    };
    return createService(repo, prisma);
  }

  it('findAll reports narrowed [A,B] membership with supportsAllCatalogPriceLists=false', async () => {
    const prisma = makeListPrisma([
      allowlistRow([
        { globalPriceListId: LIST_B },
        { globalPriceListId: LIST_A },
      ]),
    ]);
    const service = createService(makeMockRepo(), prisma);

    const [item] = await service.findAll();

    expect(item.supportedCatalogPriceListIds).toEqual(
      expect.arrayContaining([LIST_A, LIST_B]),
    );
    expect(item.supportedCatalogPriceListIds).toHaveLength(2);
    expect(item.supportsAllCatalogPriceLists).toBe(false);
  });

  it('findAll requests the exact unfiltered catalogPriceLists include shape', async () => {
    const prisma = makeListPrisma();
    const service = createService(makeMockRepo(), prisma);

    await service.findAll();

    expect(prisma.calls).toHaveLength(1);
    expect(prisma.calls[0].include.catalogPriceLists).toEqual({
      select: { globalPriceListId: true },
    });
  });

  it('findAll reports an empty allowlist as supportsAllCatalogPriceLists=true', async () => {
    const prisma = makeListPrisma([allowlistRow([])]);
    const service = createService(makeMockRepo(), prisma);

    const [item] = await service.findAll();

    expect(item.supportedCatalogPriceListIds).toEqual([]);
    expect(item.supportsAllCatalogPriceLists).toBe(true);
  });

  it('findAll retains a stale-only allowlist row with supportsAllCatalogPriceLists=false', async () => {
    const prisma = makeListPrisma([
      allowlistRow([{ globalPriceListId: STALE }]),
    ]);
    const service = createService(makeMockRepo(), prisma);

    const [item] = await service.findAll();

    expect(item.supportedCatalogPriceListIds).toEqual([STALE]);
    expect(item.supportsAllCatalogPriceLists).toBe(false);
  });

  it('findOne returns the exact narrowed allowlist IDs with supportsAllCatalogPriceLists=false', async () => {
    const service = makeDetailService([LIST_A, LIST_B]);

    const result = await service.findOne(PRODUCT_ID);

    expect(result.supportedCatalogPriceListIds).toEqual([LIST_A, LIST_B]);
    expect(result.supportsAllCatalogPriceLists).toBe(false);
  });

  it('findOne retains a stale-only relation with supportsAllCatalogPriceLists=false', async () => {
    const service = makeDetailService([STALE]);

    const result = await service.findOne(PRODUCT_ID);

    expect(result.supportedCatalogPriceListIds).toEqual([STALE]);
    expect(result.supportsAllCatalogPriceLists).toBe(false);
  });

  it('findOne returns an empty allowlist as [] with supportsAllCatalogPriceLists=true', async () => {
    const service = makeDetailService([]);

    const result = await service.findOne(PRODUCT_ID);

    expect(result.supportedCatalogPriceListIds).toEqual([]);
    expect(result.supportsAllCatalogPriceLists).toBe(true);
  });
});

// ── F1.WU4d2a — variant catalog round-trips + merged-state PATCH gate ────────
describe('ProductsService — variant catalog round-trips (F1.WU4d2a)', () => {
  function catalogVariantRow(
    fields: Partial<{
      catalogPublishMode: CatalogPublishMode;
      onlineStockPresentation: CatalogStockPresentation | null;
      onlineStockPresentationCustomQty: number | null;
    }> = {},
  ) {
    return {
      id: VARIANT_A_ID,
      productId: PRODUCT_ID,
      name: 'Red',
      option: null,
      value: null,
      sku: 'SKU-RED',
      barcode: null,
      quantity: 3,
      minQuantity: 1,
      purchaseNetCostCents: null,
      product: { useStock: true },
      images: [],
      variantPrices: [],
      catalogPublishMode:
        fields.catalogPublishMode ?? CatalogPublishMode.INHERIT,
      onlineStockPresentation: fields.onlineStockPresentation ?? null,
      onlineStockPresentationCustomQty:
        fields.onlineStockPresentationCustomQty ?? null,
    };
  }

  function makeVariantPrisma(row = catalogVariantRow()) {
    return {
      // bulk-selling / T1 — bulk flags read of getVariants (integer product).
      product: { findFirst: jest.fn().mockResolvedValue(null) },
      variant: {
        findFirst: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([row]),
        update: jest.fn(
          ({
            data,
          }: {
            where: { id: string; productId: string; tenantId: string };
            data: Record<string, unknown>;
          }) => Promise.resolve({ ...row, ...data }),
        ),
      },
    };
  }

  it('addVariant persists explicit catalog defaults (INHERIT / null / null)', async () => {
    const txVariantCreate = jest.fn().mockResolvedValue({ id: VARIANT_A_ID });
    const tx = {
      variant: { create: txVariantCreate },
      priceList: { findMany: jest.fn().mockResolvedValue([]) },
      variantPrice: { createMany: jest.fn() },
      product: { update: jest.fn() },
    };
    const transaction = jest.fn((cb: (client: typeof tx) => Promise<unknown>) =>
      cb(tx),
    );
    const prisma = { $transaction: transaction };
    const service = createVariantService(
      makeMockRepo({ findById: jest.fn().mockResolvedValue(makeProduct()) }),
      prisma,
    );

    await service.addVariant(PRODUCT_ID, { name: 'Red' });

    const [data] = (
      txVariantCreate.mock.calls as Array<[{ data: Record<string, unknown> }]>
    ).map((c) => c[0].data);
    expect(data.catalogPublishMode).toBe(CatalogPublishMode.INHERIT);
    expect(data.onlineStockPresentation).toBeNull();
    expect(data.onlineStockPresentationCustomQty).toBeNull();
  });

  it('getVariants reads tenant-scoped and returns persisted catalog scalars', async () => {
    const prisma = makeVariantPrisma(
      catalogVariantRow({
        catalogPublishMode: CatalogPublishMode.OFF,
        onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
        onlineStockPresentationCustomQty: 4,
      }),
    );
    const service = createService(
      makeMockRepo({ findById: jest.fn().mockResolvedValue(makeProduct()) }),
      prisma,
    );

    const [variant] = await service.getVariants(PRODUCT_ID);

    expect(prisma.variant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { productId: PRODUCT_ID, tenantId: 'tenant-1' },
      }),
    );
    expect(variant.catalogPublishMode).toBe(CatalogPublishMode.OFF);
    expect(variant.onlineStockPresentation).toBe(
      CatalogStockPresentation.CUSTOM_QUANTITY,
    );
    expect(variant.onlineStockPresentationCustomQty).toBe(4);
  });

  it('findOne (buildFullResponse) exposes embedded variant catalog scalars', async () => {
    const prisma = {
      product: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ category: null, brand: null }),
      },
      priceList: { findMany: jest.fn().mockResolvedValue([]) },
      variant: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            catalogVariantRow({ catalogPublishMode: CatalogPublishMode.ON }),
          ]),
      },
      productImage: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = createService(
      makeMockRepo({
        findById: jest
          .fn()
          .mockResolvedValue(
            Product.fromPersistence(
              makePersistenceProduct({ id: PRODUCT_ID, hasVariants: true }),
            ),
          ),
      }),
      prisma,
    );

    const result = await service.findOne(PRODUCT_ID);

    expect(result.variants[0].catalogPublishMode).toBe(CatalogPublishMode.ON);
    expect(result.variants[0].onlineStockPresentation).toBeNull();
    expect(result.variants[0].onlineStockPresentationCustomQty).toBeNull();
  });

  it('PATCH with explicit CUSTOM_QUANTITY and qty 0 persists the merged state', async () => {
    const prisma = makeVariantPrisma();
    const service = createService(makeMockRepo(), prisma);

    await expect(
      service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
        catalogPublishMode: CatalogPublishMode.ON,
        onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
        onlineStockPresentationCustomQty: 0,
      }),
    ).resolves.toMatchObject({ onlineStockPresentationCustomQty: 0 });

    expect(prisma.variant.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: VARIANT_A_ID,
          productId: PRODUCT_ID,
          tenantId: 'tenant-1',
        },
      }),
    );
    const updateCall = prisma.variant.update.mock.calls[0]?.[0];
    expect(updateCall?.where).toEqual({
      id: VARIANT_A_ID,
      productId: PRODUCT_ID,
      tenantId: 'tenant-1',
    });
    expect(updateCall?.data).toMatchObject({
      catalogPublishMode: CatalogPublishMode.ON,
      onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
      onlineStockPresentationCustomQty: 0,
    });
  });

  it('PATCH omitting presentation resolves against the stored presentation', async () => {
    const prisma = makeVariantPrisma(
      catalogVariantRow({
        onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
        onlineStockPresentationCustomQty: 5,
      }),
    );
    const service = createService(makeMockRepo(), prisma);

    await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
      onlineStockPresentationCustomQty: 8,
    });

    const { data } = prisma.variant.update.mock.calls[0][0];
    expect(data.onlineStockPresentationCustomQty).toBe(8);
    expect(data.catalogPublishMode).toBeUndefined();
    expect(data.onlineStockPresentation).toBeUndefined();
  });

  it('PATCH with a quantity over a stored non-custom state rejects before any write', async () => {
    const prisma = makeVariantPrisma();
    const service = createService(makeMockRepo(), prisma);

    await expect(
      service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
        onlineStockPresentationCustomQty: 5,
      }),
    ).rejects.toThrow(InvalidArgumentError);
    expect(prisma.variant.update).not.toHaveBeenCalled();
  });

  it.each([
    ['HIDDEN', CatalogStockPresentation.HIDDEN],
    ['null', null],
  ])(
    'PATCH switching the stored presentation to %s clears the stale quantity',
    async (_label, presentation) => {
      const prisma = makeVariantPrisma(
        catalogVariantRow({
          onlineStockPresentation: CatalogStockPresentation.CUSTOM_QUANTITY,
          onlineStockPresentationCustomQty: 5,
        }),
      );
      const service = createService(makeMockRepo(), prisma);

      await service.updateVariant(PRODUCT_ID, VARIANT_A_ID, {
        onlineStockPresentation: presentation,
      });

      const { data } = prisma.variant.update.mock.calls[0][0];
      expect(data.onlineStockPresentation).toBe(presentation);
      expect(data.onlineStockPresentationCustomQty).toBeNull();
    },
  );
});

// ── F1.WU4d2b — remaining variant tenant-scope hardening ────────────────────
describe('ProductsService — remaining variant tenant-scope hardening (F1.WU4d2b)', () => {
  const TENANT_ID = 'tenant-1';

  function d2bVariantRow(
    overrides: Partial<{ id: string; productId: string }> = {},
  ) {
    return {
      id: overrides.id ?? VARIANT_A_ID,
      productId: overrides.productId ?? PRODUCT_ID,
      tenantId: TENANT_ID,
      name: 'Red',
      purchaseNetCostCents: null,
    };
  }

  // Distinct raw vs tenant clients prove the remaining variant
  // existence/read/write paths stopped using the raw prisma delegate.
  function makeD2bService({
    tenantVariantRow = d2bVariantRow(),
    remainingCount = 0,
  }: {
    tenantVariantRow?: ReturnType<typeof d2bVariantRow> | null;
    remainingCount?: number;
  } = {}) {
    const tenantClient = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([{ id: PRODUCT_ID }]),
      product: { update: jest.fn().mockResolvedValue(undefined) },
      // T8(b): no backorder references the variant.
      backorder: { count: jest.fn().mockResolvedValue(0) },
      variant: {
        findFirst: jest.fn().mockResolvedValue(tenantVariantRow),
        delete: jest.fn().mockResolvedValue(tenantVariantRow),
        count: jest.fn().mockResolvedValue(remainingCount),
      },
      // multi-axis-variants T2 — the last variant out drops the axes.
      productAxis: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const rawPrisma = {
      variant: {
        findFirst: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
      },
      product: { update: jest.fn() },
      productImage: {
        create: jest.fn().mockResolvedValue({ id: 'img-1' }),
      },
      variantPrice: { findMany: jest.fn().mockResolvedValue([]) },
      lot: { count: jest.fn().mockResolvedValue(0) },
      serviceDetail: {
        upsert: jest.fn().mockResolvedValue(undefined),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const filesService = {
      uploadAndRegister: jest.fn(),
      delete: jest.fn(),
      findById: jest.fn(),
      findByIds: jest.fn(),
    };
    const repo = makeMockRepo({
      findById: jest.fn().mockResolvedValue(makeProduct()),
    });
    const service = createService(repo, rawPrisma, filesService);
    const tenantPrisma = (
      service as unknown as {
        tenantPrisma: {
          getClient: {
            mockReturnValue(value: typeof tenantClient): void;
          };
        };
      }
    ).tenantPrisma;
    tenantPrisma.getClient.mockReturnValue(tenantClient);
    return { service, repo, rawPrisma, tenantClient, filesService };
  }

  it('removeVariant pre-reads tenant-scoped, deletes single-row on the tenant client, and maintains hasVariants', async () => {
    const { service, rawPrisma, tenantClient } = makeD2bService({
      remainingCount: 0,
    });

    await service.removeVariant(PRODUCT_ID, VARIANT_A_ID);

    expect(tenantClient.variant.findFirst).toHaveBeenCalledWith({
      where: { id: VARIANT_A_ID, productId: PRODUCT_ID, tenantId: TENANT_ID },
    });
    expect(tenantClient.variant.delete).toHaveBeenCalledTimes(1);
    expect(tenantClient.variant.delete).toHaveBeenCalledWith({
      where: { id: VARIANT_A_ID, productId: PRODUCT_ID, tenantId: TENANT_ID },
    });
    expect(tenantClient.variant.count).toHaveBeenCalledWith({
      where: { productId: PRODUCT_ID, tenantId: TENANT_ID },
    });
    expect(tenantClient.product.update).toHaveBeenCalledWith({
      where: { id: PRODUCT_ID, tenantId: TENANT_ID },
      data: { hasVariants: false },
    });
    expect(tenantClient.productAxis.deleteMany).toHaveBeenCalledWith({
      where: { productId: PRODUCT_ID, tenantId: TENANT_ID },
    });
    expect(rawPrisma.product.update).not.toHaveBeenCalled();
    expect(rawPrisma.variant.findFirst).not.toHaveBeenCalled();
    expect(rawPrisma.variant.delete).not.toHaveBeenCalled();
    expect(rawPrisma.variant.count).not.toHaveBeenCalled();
  });

  it('removeVariant keeps hasVariants true when sibling variants remain', async () => {
    const { service, rawPrisma, tenantClient } = makeD2bService({
      remainingCount: 2,
    });

    await service.removeVariant(PRODUCT_ID, VARIANT_A_ID);

    expect(tenantClient.variant.delete).toHaveBeenCalledTimes(1);
    expect(tenantClient.product.update).not.toHaveBeenCalled();
    expect(tenantClient.productAxis.deleteMany).not.toHaveBeenCalled();
    expect(rawPrisma.product.update).not.toHaveBeenCalled();
  });

  it.each([
    ['a variant missing from this product', null],
    ['a cross-product/cross-tenant variant id', null],
  ])('removeVariant rejects %s without deleting', async (_label, row) => {
    const { service, rawPrisma, tenantClient } = makeD2bService({
      tenantVariantRow: row,
    });

    await expect(
      service.removeVariant(PRODUCT_ID, VARIANT_A_ID),
    ).rejects.toThrow(EntityNotFoundError);

    expect(tenantClient.variant.delete).not.toHaveBeenCalled();
    expect(tenantClient.variant.count).not.toHaveBeenCalled();
    expect(rawPrisma.product.update).not.toHaveBeenCalled();
  });

  it('addImage checks variant ownership through the tenant client with explicit predicates and still creates the image', async () => {
    const { service, rawPrisma, tenantClient } = makeD2bService();

    const image = await service.addImage(PRODUCT_ID, {
      url: 'https://cdn.test/image.jpg',
      variantId: VARIANT_A_ID,
    });

    expect(tenantClient.variant.findFirst).toHaveBeenCalledWith({
      where: { id: VARIANT_A_ID, productId: PRODUCT_ID, tenantId: TENANT_ID },
      select: { id: true },
    });
    expect(image).toMatchObject({ id: 'img-1' });
    expect(rawPrisma.variant.findFirst).not.toHaveBeenCalled();
  });

  it('addImage rejects a variant not belonging to the product/tenant before any image write', async () => {
    const { service, rawPrisma } = makeD2bService({
      tenantVariantRow: null,
    });

    await expect(
      service.addImage(PRODUCT_ID, {
        url: 'https://cdn.test/image.jpg',
        variantId: VARIANT_B_ID,
      }),
    ).rejects.toMatchObject({ code: 'VARIANT_PRODUCT_MISMATCH' });

    expect(rawPrisma.productImage.create).not.toHaveBeenCalled();
    expect(rawPrisma.variant.findFirst).not.toHaveBeenCalled();
  });

  it('uploadVariantImage rejects a variant not belonging to the product/tenant before any file upload', async () => {
    const { service, rawPrisma, tenantClient, filesService } = makeD2bService({
      tenantVariantRow: null,
    });

    await expect(
      service.uploadVariantImage(
        PRODUCT_ID,
        VARIANT_A_ID,
        {
          buffer: Buffer.from('x'),
          mimetype: 'image/png',
          originalname: 'a.png',
        } as Express.Multer.File,
        'user-1',
      ),
    ).rejects.toThrow(EntityNotFoundError);

    expect(tenantClient.variant.findFirst).toHaveBeenCalledWith({
      where: { id: VARIANT_A_ID, productId: PRODUCT_ID, tenantId: TENANT_ID },
    });
    expect(filesService.uploadAndRegister).not.toHaveBeenCalled();
    expect(rawPrisma.productImage.create).not.toHaveBeenCalled();
    expect(rawPrisma.variant.findFirst).not.toHaveBeenCalled();
  });

  it('getVariantPrices resolves the variant through the tenant client with explicit tenant predicate', async () => {
    const { service, rawPrisma, tenantClient } = makeD2bService();

    await expect(
      service.getVariantPrices(PRODUCT_ID, VARIANT_A_ID),
    ).resolves.toEqual([]);

    expect(tenantClient.variant.findFirst).toHaveBeenCalledWith({
      where: { id: VARIANT_A_ID, tenantId: TENANT_ID },
      select: { id: true, productId: true, purchaseNetCostCents: true },
    });
    expect(rawPrisma.variant.findUnique).not.toHaveBeenCalled();
    expect(rawPrisma.variantPrice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { variantId: VARIANT_A_ID } }),
    );
  });

  it('getVariantPrices rejects a cross-tenant variant as not found before reading prices', async () => {
    const { service, rawPrisma } = makeD2bService({
      tenantVariantRow: null,
    });

    await expect(
      service.getVariantPrices(PRODUCT_ID, VARIANT_A_ID),
    ).rejects.toThrow(EntityNotFoundError);

    expect(rawPrisma.variantPrice.findMany).not.toHaveBeenCalled();
    expect(rawPrisma.variant.findUnique).not.toHaveBeenCalled();
  });

  it('getVariantPrices preserves the VARIANT_PRODUCT_MISMATCH contract for cross-product variant ids', async () => {
    const { service, rawPrisma } = makeD2bService({
      tenantVariantRow: d2bVariantRow({ productId: 'prod-other' }),
    });

    await expect(
      service.getVariantPrices(PRODUCT_ID, VARIANT_A_ID),
    ).rejects.toMatchObject({ code: 'VARIANT_PRODUCT_MISMATCH' });

    expect(rawPrisma.variantPrice.findMany).not.toHaveBeenCalled();
    expect(rawPrisma.variant.findUnique).not.toHaveBeenCalled();
  });
});

// ── barcode-assignment — the create path claims its barcodes in the tx ──

describe('ProductsService.create — barcode claims (shared lock, request-order errors)', () => {
  const claim = (repo: jest.Mocked<IProductRepository>) => {
    const service = createService(repo, makeMockPrisma()) as unknown as {
      assertCreateBarcodesFree: (dto: object) => Promise<void>;
    };
    return (dto: object) => service.assertCreateBarcodesFree(dto);
  };

  const dto = {
    name: 'P',
    barcode: ' PROD-1 ',
    hasVariants: true,
    variants: [
      { name: 'A', barcode: 'VAR-A' },
      { name: 'B' },
      { name: 'C', barcode: 'VAR-C' },
    ],
  };

  it('claims every code once, in lock-key order (two creates never deadlock), with the raw value', async () => {
    const repo = makeMockRepo();
    await claim(repo)(dto);
    const { barcodeLockKey } = await import('./barcode/barcode-format');
    const expected = [' PROD-1 ', 'VAR-A', 'VAR-C']
      .map((raw) => ({ raw, lockKey: barcodeLockKey('tenant-1', raw.trim()) }))
      .sort((left, right) => (left.lockKey < right.lockKey ? -1 : 1))
      .map(({ raw }) => raw);
    expect(repo.isBarcodeTaken.mock.calls.map(([raw]) => raw)).toEqual(
      expected,
    );
  });

  it('a taken product code → 409 Barcode "…" already exists, even when a variant code is taken too', async () => {
    const repo = makeMockRepo({
      isBarcodeTaken: jest.fn(async () => true),
    });
    await expect(claim(repo)(dto)).rejects.toThrow(
      new EntityAlreadyExistsError('Barcode', ' PROD-1 '),
    );
  });

  it('a taken variant code → 400 variants[i].barcode (the first in request order)', async () => {
    const repo = makeMockRepo({
      isBarcodeTaken: jest.fn(async (raw: string) => raw.startsWith('VAR')),
    });
    const err = await claim(repo)(dto).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidArgumentError);
    expect((err as Error).message).toBe(
      'variants[0].barcode: Barcode "VAR-A" already exists',
    );
  });

  it('no barcode → no claim', async () => {
    const repo = makeMockRepo();
    await claim(repo)({ name: 'P' });
    expect(repo.isBarcodeTaken).not.toHaveBeenCalled();
  });
});

// ── R3-001 — in-request twins are computed from the trimmed value ──

describe('ProductsService.create — whitespace-padded UPC-A/EAN-13 twins in one request (R3-001)', () => {
  it.each([
    [' 036000291452 ', '0036000291452'],
    ['036000291452', '\t0036000291452 '],
    [' 0036000291452', '036000291452 '],
  ])(
    'variants %j and %j → 400 duplicate within the same request, before any DB call',
    async (first, second) => {
      const repo = makeMockRepo();
      const service = createService(repo, makeMockPrisma());
      const err = await service
        .create({
          name: 'P',
          hasVariants: true,
          variants: [
            { name: 'A', barcode: first },
            { name: 'B', barcode: second },
          ],
        } as never)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidArgumentError);
      expect((err as Error).message).toBe(
        `variants[1].barcode: Duplicate barcode "${second}" within the same request`,
      );
      expect(repo.isBarcodeTaken).not.toHaveBeenCalled();
    },
  );

  it('a padded product code and its variant twin → 400 duplicate within the same request', async () => {
    const repo = makeMockRepo();
    const service = createService(repo, makeMockPrisma());
    await expect(
      service.create({
        name: 'P',
        barcode: '  036000291452  ',
        hasVariants: true,
        variants: [{ name: 'A', barcode: '0036000291452' }],
      } as never),
    ).rejects.toThrow(
      'variants[0].barcode: Duplicate barcode "0036000291452" within the same request',
    );
  });
});
