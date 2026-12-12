/**
 * linked-products / T5 (S12, doc 75 §5.3) — the writes of one target branch
 * go through the SAME ProductsService use cases as the edit routes there
 * (PATCH /products/:id, PATCH price-lists/:id, PATCH variants/:id, PUT / DELETE
 * variant prices), merged per product / variant, in a fixed order. Requires
 * the caller's transaction (all-or-nothing per branch).
 */
import type { ProductsService } from '../../products/products.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { LinkedApplyExecutor } from './linked-apply.executor';
import type { LinkedWriteOp } from './linked-change.types';

function harness(inTx = true) {
  const calls: string[] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      return Promise.resolve({});
    };
  const products = {
    update: jest.fn(record('update')),
    updatePriceList: jest.fn(record('updatePriceList')),
    updateVariant: jest.fn(record('updateVariant')),
    upsertVariantPrice: jest.fn(record('upsertVariantPrice')),
    removeVariantPrice: jest.fn(record('removeVariantPrice')),
  };
  const tenantPrisma = { isInTransaction: () => inTx };
  const executor = new LinkedApplyExecutor(
    products as unknown as ProductsService,
    tenantPrisma as unknown as TenantPrismaService,
  );
  return { executor, products, calls };
}

describe('LinkedApplyExecutor (linked-products T5, S12)', () => {
  it('merges product and variant edits and runs every write through ProductsService in order', async () => {
    const { executor, calls } = harness();
    const custom = jest.fn(() => Promise.resolve());
    const ops: LinkedWriteOp[] = [
      {
        op: 'upsertVariantPrice',
        variantId: 'v1',
        priceListRowId: 'pl1',
        dto: { priceCents: 5 },
      },
      { op: 'updateVariant', variantId: 'v1', dto: { sku: 'A' } },
      { op: 'updateProduct', dto: { name: 'X' } },
      {
        op: 'updatePriceList',
        priceListRowId: 'pl2',
        dto: { priceCents: 7, tierPrices: [] },
      },
      { op: 'updateProduct', dto: { priceCents: 100 } },
      { op: 'updateVariant', variantId: 'v1', dto: { minQuantity: 2 } },
      { op: 'removeVariantPrice', variantId: 'v2', priceListRowId: 'pl1' },
      { op: 'custom', key: 'images', run: custom },
    ];
    await executor.run('p1', ops);
    expect(calls).toEqual([
      'update ["p1",{"name":"X","priceCents":100}]',
      'updatePriceList ["p1","pl2",{"priceCents":7,"tierPrices":[]}]',
      'updateVariant ["p1","v1",{"sku":"A","minQuantity":2}]',
      'upsertVariantPrice ["p1","v1","pl1",{"priceCents":5}]',
      'removeVariantPrice ["p1","v2","pl1"]',
    ]);
    expect(custom).toHaveBeenCalledWith('p1');
  });

  it('writes nothing for no ops', async () => {
    const { executor, calls } = harness();
    await executor.run('p1', []);
    expect(calls).toEqual([]);
  });

  it('refuses to run outside the target transaction', async () => {
    const { executor, calls } = harness(false);
    await expect(
      executor.run('p1', [{ op: 'updateProduct', dto: { name: 'X' } }]),
    ).rejects.toThrow(/transaction/);
    expect(calls).toEqual([]);
  });
});
