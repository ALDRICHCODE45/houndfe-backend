/**
 * audit-fixes-backend / PRODUCTOS-23 — whoever can read a product
 * (`GET /products/:id`, `read:Product`) sees its SAT key with the catalog
 * description («10121600 — Alimento para pájaros y aves de corral») without
 * also needing `read:SatKey` for `GET /sat-keys/:key`: the detail carries
 * `satKeyDescription` (null without a key or for a key not in the catalog).
 */
import { ProductsService } from './products.service';
import { Product } from './domain/product.entity';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

function makeService(product: Product, findByKey: jest.Mock) {
  const prisma = {
    product: { findUnique: jest.fn().mockResolvedValue(null) },
    priceList: { findMany: jest.fn().mockResolvedValue([]) },
    variant: { findMany: jest.fn().mockResolvedValue([]) },
    productImage: { findMany: jest.fn().mockResolvedValue([]) },
    lot: { findMany: jest.fn().mockResolvedValue([]) },
    backorder: { groupBy: jest.fn().mockResolvedValue([]) },
    // reserved-stock / T1: deferred-sale holds.
    stockMovement: { groupBy: jest.fn().mockResolvedValue([]) },
  };
  return new ProductsService(
    { findById: jest.fn().mockResolvedValue(product) } as never,
    prisma as never,
    {} as never,
    {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    } as never,
    { assertExists: jest.fn(), findByKey } as never,
    makeStockJournalStub(),
  );
}

describe('GET /products/:id — satKeyDescription (PRODUCTOS-23)', () => {
  it('carries the SAT catalog description of the product key', async () => {
    const findByKey = jest.fn().mockResolvedValue({
      key: '10121600',
      description: 'Alimento para pájaros y aves de corral',
    });
    const service = makeService(
      Product.create({
        id: 'p1',
        name: 'Audit Producto 1',
        satKey: '10121600',
      }),
      findByKey,
    );

    const detail = await service.findOne('p1');

    expect(findByKey).toHaveBeenCalledWith('10121600');
    expect(detail).toMatchObject({
      satKey: '10121600',
      satKeyDescription: 'Alimento para pájaros y aves de corral',
    });
  });

  it('is null without a key (no catalog read) and for a key not in the catalog', async () => {
    const findByKey = jest.fn().mockResolvedValue(null);
    const withoutKey = makeService(
      Product.create({ id: 'p1', name: 'Sin clave' }),
      findByKey,
    );
    expect(await withoutKey.findOne('p1')).toMatchObject({
      satKeyDescription: null,
    });
    expect(findByKey).not.toHaveBeenCalled();

    const unknownKey = makeService(
      Product.create({ id: 'p2', name: 'Clave vieja', satKey: '99999999' }),
      findByKey,
    );
    expect(await unknownKey.findOne('p2')).toMatchObject({
      satKeyDescription: null,
    });
  });
});
