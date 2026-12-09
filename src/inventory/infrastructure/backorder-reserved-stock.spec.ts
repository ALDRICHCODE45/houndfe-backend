/**
 * restock-backorder / T5b — the one batched read behind the stock fields
 * (contract v1 §3, §9.4): Σ RESERVED backorder quantities per product/variant,
 * tenant-scoped, ONE query for any number of products.
 */
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  backorderStockFields,
  loadReservedStock,
  reservedBreakdown,
} from './backorder-reserved-stock';

function makeTenantPrisma(
  rows: Array<{
    productId: string;
    variantId: string | null;
    _sum: { quantity: number | null };
  }>,
  holdRows: Array<{
    productId: string;
    variantId: string | null;
    _sum: { delta: number | null };
  }> = [],
) {
  const groupBy = jest.fn().mockResolvedValue(rows);
  const holdGroupBy = jest.fn().mockResolvedValue(holdRows);
  const tenantPrisma = {
    getTenantId: () => 'tenant-1',
    getClient: () => ({
      backorder: { groupBy },
      stockMovement: { groupBy: holdGroupBy },
    }),
  };
  return {
    groupBy,
    holdGroupBy,
    tenantPrisma: tenantPrisma as unknown as TenantPrismaService,
  };
}

describe('loadReservedStock', () => {
  it('runs no query when there are no products', async () => {
    const { tenantPrisma, groupBy } = makeTenantPrisma([]);

    const index = await loadReservedStock(tenantPrisma, []);

    expect(groupBy).not.toHaveBeenCalled();
    expect(index.forProduct('p1')).toBe(0);
    expect(index.forLine('p1', null)).toBe(0);
  });

  it('reads every product in ONE tenant-scoped groupBy over RESERVED backorders', async () => {
    const { tenantPrisma, groupBy } = makeTenantPrisma([]);

    await loadReservedStock(tenantPrisma, ['p1', 'p2', 'p1', 'p3']);

    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(groupBy).toHaveBeenCalledWith({
      by: ['productId', 'variantId'],
      where: {
        tenantId: 'tenant-1',
        status: 'RESERVED',
        productId: { in: ['p1', 'p2', 'p3'] },
      },
      _sum: { quantity: true },
    });
  });

  it('indexes product level (variantId null), each variant and the product total', async () => {
    const { tenantPrisma } = makeTenantPrisma([
      { productId: 'p1', variantId: null, _sum: { quantity: 4 } },
      { productId: 'p2', variantId: 'v1', _sum: { quantity: 2 } },
      { productId: 'p2', variantId: 'v2', _sum: { quantity: 3 } },
      { productId: 'p3', variantId: null, _sum: { quantity: null } },
    ]);

    const index = await loadReservedStock(tenantPrisma, ['p1', 'p2', 'p3']);

    expect(index.forLine('p1', null)).toBe(4);
    expect(index.forProduct('p1')).toBe(4);
    expect(index.forLine('p2', 'v1')).toBe(2);
    expect(index.forLine('p2', 'v2')).toBe(3);
    expect(index.forLine('p2', null)).toBe(0);
    expect(index.forProduct('p2')).toBe(5);
    expect(index.forProduct('p3')).toBe(0);
    expect(index.forLine('p9', 'vx')).toBe(0);
  });
});

describe('backorderStockFields', () => {
  it('keeps availableToSell as the sellable quantity and adds the reserved units back for stockOnHand', () => {
    expect(backorderStockFields(7, 3)).toEqual({
      stockOnHand: 10,
      reservedForBackorders: 3,
      availableToSell: 7,
      reserved: { total: 3, backorders: 3, deferredSales: 0 },
    });
    expect(backorderStockFields(0, 0)).toEqual({
      stockOnHand: 0,
      reservedForBackorders: 0,
      availableToSell: 0,
      reserved: { total: 0, backorders: 0, deferredSales: 0 },
    });
  });

  it('reserved-stock T1: stockOnHand is available plus backorders plus deferred sales', () => {
    expect(
      backorderStockFields(790, { backorders: 5, deferredSales: 15 }),
    ).toEqual({
      stockOnHand: 810,
      reservedForBackorders: 5,
      availableToSell: 790,
      reserved: { total: 20, backorders: 5, deferredSales: 15 },
    });
  });
});

describe('loadReservedStock — deferred-sale holds (reserved-stock T1)', () => {
  it('sums the open SALE_RESERVE/SALE_RELEASE rows per line in ONE grouped read', async () => {
    const { tenantPrisma, holdGroupBy } = makeTenantPrisma(
      [{ productId: 'p1', variantId: null, _sum: { quantity: 2 } }],
      [
        { productId: 'p1', variantId: null, _sum: { delta: -3 } },
        { productId: 'p2', variantId: 'v1', _sum: { delta: -4 } },
        { productId: 'p2', variantId: 'v2', _sum: { delta: 0 } },
      ],
    );

    const index = await loadReservedStock(tenantPrisma, ['p1', 'p2']);

    expect(holdGroupBy).toHaveBeenCalledTimes(1);
    expect(holdGroupBy).toHaveBeenCalledWith({
      by: ['productId', 'variantId'],
      where: {
        tenantId: 'tenant-1',
        productId: { in: ['p1', 'p2'] },
        type: { in: ['SALE_RESERVE', 'SALE_RELEASE'] },
      },
      _sum: { delta: true },
    });
    expect(index.deferredForLine('p1', null)).toBe(3);
    expect(index.deferredForProduct('p2')).toBe(4);
    expect(index.deferredForLine('p2', 'v2')).toBe(0);
    // The backorder figure is unchanged.
    expect(index.forProduct('p1')).toBe(2);
    expect(reservedBreakdown(index, 'p1')).toEqual({
      backorders: 2,
      deferredSales: 3,
    });
    expect(reservedBreakdown(index, 'p2', 'v1')).toEqual({
      backorders: 0,
      deferredSales: 4,
    });
  });

  it('skips the journal read when asked for backorders only', async () => {
    const { tenantPrisma, holdGroupBy } = makeTenantPrisma([]);

    await loadReservedStock(tenantPrisma, ['p1'], { deferredSales: false });

    expect(holdGroupBy).not.toHaveBeenCalled();
  });
});
