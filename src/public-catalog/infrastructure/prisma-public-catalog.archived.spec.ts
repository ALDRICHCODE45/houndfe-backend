/* eslint-disable @typescript-eslint/no-unsafe-member-access -- jest mock call args are untyped */
/**
 * audit-fixes PRODUCTOS-08 — an archived product (`products.archivedAt` set)
 * is hidden from the online store exactly like `includeInOnlineCatalog =
 * false`: listings, facets, detail and the cart validation never offer it.
 */
import { PrismaPublicCatalogRepository } from './prisma-public-catalog.repository';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';

function setup() {
  const product = {
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
    groupBy: jest.fn().mockResolvedValue([]),
  };
  const client = { product, $queryRaw: jest.fn().mockResolvedValue([]) };
  const tenantPrisma = {
    getClient: jest.fn(() => client),
    getTenantId: jest.fn(() => 'tenant-1'),
  } as unknown as TenantPrismaService;
  const prisma = {
    category: { findMany: jest.fn().mockResolvedValue([]) },
  } as unknown as PrismaService;
  return {
    repo: new PrismaPublicCatalogRepository(prisma, tenantPrisma),
    product,
  };
}

describe('Public catalog hides archived products (PRODUCTOS-08)', () => {
  it('product listing', async () => {
    const { repo, product } = setup();
    await repo.findProducts({ sort: 'name_asc', page: 1, limit: 20 } as never);
    expect(product.findMany.mock.calls[0][0].where).toMatchObject({
      includeInOnlineCatalog: true,
      archivedAt: null,
    });
  });

  it('category facets', async () => {
    const { repo, product } = setup();
    await repo.findCategoryFacets({});
    expect(product.groupBy.mock.calls[0][0].where).toMatchObject({
      archivedAt: null,
    });
  });

  it('product detail', async () => {
    const { repo, product } = setup();
    await repo.findProductById('prod-1');
    expect(product.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'prod-1',
      includeInOnlineCatalog: true,
      archivedAt: null,
    });
  });

  it('cart validation sees an archived product as not in the catalog', async () => {
    const { repo, product } = setup();
    product.findMany.mockResolvedValue([
      {
        id: 'prod-archived',
        name: 'Pelota',
        type: 'PRODUCT',
        includeInOnlineCatalog: true,
        archivedAt: new Date('2026-12-05T10:00:00.000Z'),
        hasVariants: false,
        useStock: false,
        quantity: 0,
        minQuantity: 0,
        hidePriceInOnlineCatalog: false,
        requiresPrescription: false,
        images: [],
        catalogPriceLists: [],
        priceLists: [{ priceCents: 1000 }],
        variants: [],
      },
    ]);

    const [candidate] = await repo.findPublicCartCandidates({
      productIds: ['prod-archived'],
      variantIds: [],
      context: {
        globalPriceListId: 'gpl-1',
        requiresPublishedEditorial: false,
      },
    } as never);

    expect(product.findMany.mock.calls[0][0].select).toMatchObject({
      archivedAt: true,
    });
    expect(candidate.includeInOnlineCatalog).toBe(false);
  });
});
