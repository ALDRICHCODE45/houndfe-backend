/**
 * linked-products / T8 (S7, doc 75 §3.3) — `GET /products/:id` variants carry
 * `variantLinkKey`: the ProductVariantLink key of that variant in the
 * session branch, so the FE maps `variant:<key>:<field>` (differingFields /
 * differingValues, preview) to a row. null when the variant is not linked or
 * its group has <= 1 member (a group left alone reads as unlinked).
 *
 * The key rides on the detail's own variant query (an include filtered by
 * the session tenant): no query per variant. Only the detail carries it.
 */
import { ProductsService } from './products.service';
import { Product } from './domain/product.entity';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

const now = new Date('2026-12-12T10:00:00.000Z');

function variantRow(
  id: string,
  link?: { key: string; members: number } | null,
): Record<string, unknown> {
  return {
    id,
    productId: 'p1',
    name: `Variante ${id}`,
    sku: null,
    barcode: null,
    quantity: 0,
    minQuantity: 0,
    purchaseNetCostCents: 0,
    createdAt: now,
    updatedAt: now,
    images: [],
    variantPrices: [],
    optionValues: [],
    // undefined = a mock that knows nothing of the relation (older specs).
    ...(link === undefined
      ? {}
      : {
          linkRows: link
            ? [
                {
                  variantLinkKey: link.key,
                  member: {
                    group: { _count: { members: link.members } },
                  },
                },
              ]
            : [],
        }),
  };
}

type FindManyArgs = { include: Record<string, unknown> };

function makeService(variants: unknown[]) {
  const variantFindMany = jest
    .fn<Promise<unknown[]>, [FindManyArgs]>()
    .mockResolvedValue(variants);
  const prisma = {
    product: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    priceList: { findMany: jest.fn().mockResolvedValue([]) },
    variant: { findMany: variantFindMany },
    productImage: { findMany: jest.fn().mockResolvedValue([]) },
    lot: { findMany: jest.fn().mockResolvedValue([]) },
    backorder: { groupBy: jest.fn().mockResolvedValue([]) },
    stockMovement: { groupBy: jest.fn().mockResolvedValue([]) },
  };
  const product = Product.create({
    id: 'p1',
    name: 'Croquetas',
    hasVariants: true,
  } as never);
  const svc = new ProductsService(
    { findById: jest.fn().mockResolvedValue(product) } as never,
    prisma as never,
    {} as never,
    {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    } as never,
    { assertExists: jest.fn(), findByKey: jest.fn() } as never,
    makeStockJournalStub(),
  );
  return { svc, variantFindMany };
}

describe('GET /products/:id — variantLinkKey (linked-products T8, S7)', () => {
  it('gives each variant its key: linked → key; unlinked or singleton group → null', async () => {
    const { svc } = makeService([
      variantRow('v-linked', { key: 'k-1', members: 2 }),
      variantRow('v-unlinked', null),
      variantRow('v-alone', { key: 'k-2', members: 1 }),
    ]);

    const detail = await svc.findOne('p1');

    expect(
      (detail.variants as Array<{ id: string; variantLinkKey: unknown }>).map(
        (v) => [v.id, v.variantLinkKey],
      ),
    ).toEqual([
      ['v-linked', 'k-1'],
      ['v-unlinked', null],
      ['v-alone', null],
    ]);
  });

  it('reads the key in the same variant query, filtered by the session tenant', async () => {
    const { svc, variantFindMany } = makeService([
      variantRow('v-linked', { key: 'k-1', members: 3 }),
    ]);

    await svc.findOne('p1');

    expect(variantFindMany).toHaveBeenCalledTimes(1);
    const [args] = variantFindMany.mock.calls[0];
    expect(args.include.linkRows).toMatchObject({
      where: { tenantId: 'tenant-1' },
    });
  });

  it('leaves other product reads unchanged (e.g. POST /products/:id/restore)', async () => {
    const { svc, variantFindMany } = makeService([
      variantRow('v-linked', { key: 'k-1', members: 2 }),
    ]);

    const detail = await svc.restore('p1');

    const [args] = variantFindMany.mock.calls[0];
    // Not loaded (Prisma `false`) and not shown.
    expect(args.include.linkRows).toBe(false);
    expect(detail.variants[0]).not.toHaveProperty('variantLinkKey');
  });

  it('tolerates a variant read without the relation (null)', async () => {
    const { svc } = makeService([variantRow('v-old')]);

    const detail = await svc.findOne('p1');

    expect(detail.variants).toEqual([
      expect.objectContaining({ id: 'v-old', variantLinkKey: null }),
    ]);
  });
});
