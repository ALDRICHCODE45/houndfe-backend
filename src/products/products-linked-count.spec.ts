/**
 * linked-products / T2 (S6, doc 75 §3.2) — every `GET /products` row carries
 * `linkedBranchCount`: the number of OTHER branches in the product's link
 * group. 0 when unlinked; a group left with one member (a deleted product
 * cascades its member row without dissolving the group) also reads 0.
 *
 * The count rides on the page's own product query (a relation include
 * through the composite (tenantId, productId) FK), so a page never costs one
 * query per product.
 */
import { ProductsService } from './products.service';
import type { IProductRepository } from './domain/product.repository';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

const now = new Date('2026-12-11T10:00:00.000Z');

function row(id: string, members: number | null) {
  return {
    id,
    name: `Producto ${id}`,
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
    quantity: 1,
    minQuantity: 0,
    hasVariants: false,
    createdAt: now,
    updatedAt: now,
    category: null,
    brand: null,
    _count: { variants: 0 },
    variants: [],
    priceLists: [],
    linkMember: members === null ? null : { group: { _count: { members } } },
  };
}

function service(rows: unknown[]) {
  const findMany = jest.fn().mockResolvedValue(rows);
  const prisma = {
    product: { findMany },
    backorder: { groupBy: jest.fn().mockResolvedValue([]) },
    stockMovement: { groupBy: jest.fn().mockResolvedValue([]) },
  };
  const tenantPrisma = {
    getTenantId: jest.fn().mockReturnValue('tenant-1'),
    getClient: jest.fn().mockReturnValue(prisma),
  };
  const svc = new ProductsService(
    {} as IProductRepository,
    prisma as never,
    {} as never,
    tenantPrisma as never,
    {} as never,
    makeStockJournalStub(),
  );
  return { svc, findMany };
}

describe('ProductsService.findAll — linkedBranchCount (linked-products T2, S6)', () => {
  it('is 0 for an unlinked product and N-1 for a group of N branches', async () => {
    const { svc } = service([row('a', null), row('b', 3), row('c', 2)]);

    const rows = await svc.findAll();

    expect(rows.map((r) => [r.id, r.linkedBranchCount])).toEqual([
      ['a', 0],
      ['b', 2],
      ['c', 1],
    ]);
  });

  it('reads a group left with a single member as unlinked (0)', async () => {
    const { svc } = service([row('solo', 1)]);

    const [only] = await svc.findAll();

    expect(only.linkedBranchCount).toBe(0);
  });

  it('loads the count in the page query itself (no per-product query)', async () => {
    const { svc, findMany } = service([row('a', 2), row('b', null)]);

    await svc.findAll();

    expect(findMany).toHaveBeenCalledTimes(1);
    const [args] = findMany.mock.calls[0] as [
      { include: { linkMember: unknown } },
    ];
    expect(args.include.linkMember).toEqual({
      select: { group: { select: { _count: { select: { members: true } } } } },
    });
  });
});
