/**
 * PRODUCTOS-08 — deleting a product that is referenced by history answers a
 * specific 409 (`PRODUCT_HAS_SALES`, …) instead of the generic Prisma 400
 * «Invalid relation reference». The check runs before any stock journaling
 * and the product is not deleted.
 */
import { Prisma } from '@prisma/client';
import { ProductsService } from './products.service';
import { Product } from './domain/product.entity';
import { EntityAlreadyExistsError } from '../shared/domain/domain-error';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

const TENANT = 'tenant-1';
const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';

type Counts = Partial<
  Record<
    | 'saleItem'
    | 'quotationItem'
    | 'orderItem'
    | 'backorder'
    | 'catalogEditorialState',
    number
  >
>;

function setup(counts: Counts = {}, deleteError?: unknown) {
  const finder = (model: keyof Counts) =>
    jest.fn(() => Promise.resolve((counts[model] ?? 0) > 0 ? { x: 1 } : null));
  const client = {
    saleItem: { findFirst: finder('saleItem') },
    quotationItem: { findFirst: finder('quotationItem') },
    orderItem: { findFirst: finder('orderItem') },
    backorder: { findFirst: finder('backorder') },
    catalogEditorialState: { findFirst: finder('catalogEditorialState') },
  };
  const repo = {
    findById: jest.fn(() =>
      Promise.resolve(Product.create({ id: PRODUCT_ID, name: 'Audit 2' })),
    ),
    delete: jest.fn(() =>
      deleteError ? Promise.reject(deleteError as Error) : Promise.resolve(),
    ),
  };
  const journal = makeStockJournalStub();
  const tenantPrisma = {
    getTenantId: jest.fn(() => TENANT),
    getClient: jest.fn(() => client),
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
  };
  const service = new ProductsService(
    repo as never,
    {} as never,
    {} as never,
    tenantPrisma as never,
    {} as never,
    journal,
  );
  // eslint-disable-next-line @typescript-eslint/unbound-method -- jest mock
  const removeProductStock = jest.mocked(journal.removeProductStock);
  return { service, repo, removeProductStock, client };
}

describe('ProductsService.remove — referenced products (PRODUCTOS-08)', () => {
  it('a product with sales → 409 PRODUCT_HAS_SALES, nothing deleted or journaled', async () => {
    const { service, repo, removeProductStock, client } = setup({
      saleItem: 1,
    });

    const error = await service.remove(PRODUCT_ID).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EntityAlreadyExistsError); // → HTTP 409
    expect(error).toMatchObject({ code: 'PRODUCT_HAS_SALES' });
    expect((error as Error).message).toContain('ventas');
    expect(repo.delete).not.toHaveBeenCalled();
    expect(removeProductStock).not.toHaveBeenCalled();
    // Tenant-scoped existence probe.
    expect(client.saleItem.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: TENANT, productId: PRODUCT_ID },
      }),
    );
  });

  it.each([
    ['quotationItem', 'PRODUCT_HAS_QUOTATIONS'],
    ['orderItem', 'PRODUCT_HAS_ORDERS'],
    ['backorder', 'PRODUCT_HAS_BACKORDERS'],
    ['catalogEditorialState', 'PRODUCT_HAS_EDITORIAL_CONTENT'],
  ] as const)('%s reference → 409 %s', async (model, code) => {
    const { service, repo } = setup({ [model]: 1 });
    await expect(service.remove(PRODUCT_ID)).rejects.toMatchObject({ code });
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('sales win over other references', async () => {
    const { service } = setup({ quotationItem: 1, saleItem: 1 });
    await expect(service.remove(PRODUCT_ID)).rejects.toMatchObject({
      code: 'PRODUCT_HAS_SALES',
    });
  });

  it('an unreferenced product is journaled and deleted', async () => {
    const { service, repo, removeProductStock } = setup();
    await service.remove(PRODUCT_ID);
    expect(removeProductStock).toHaveBeenCalledWith(
      PRODUCT_ID,
      'PRODUCT_DELETED',
    );
    expect(repo.delete).toHaveBeenCalledWith(PRODUCT_ID);
  });

  it('a racing FK violation (P2003) maps to a 409 code instead of the generic 400', async () => {
    const fk = new Prisma.PrismaClientKnownRequestError('fk', {
      code: 'P2003',
      clientVersion: 'test',
      meta: { field_name: 'sale_items_productId_fkey (index)' },
    });
    const { service } = setup({}, fk);
    const error = await service.remove(PRODUCT_ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EntityAlreadyExistsError);
    expect(error).toMatchObject({ code: 'PRODUCT_HAS_SALES' });

    const other = new Prisma.PrismaClientKnownRequestError('fk', {
      code: 'P2003',
      clientVersion: 'test',
      meta: { field_name: 'some_future_table_productId_fkey' },
    });
    await expect(
      setup({}, other).service.remove(PRODUCT_ID),
    ).rejects.toMatchObject({ code: 'PRODUCT_IN_USE' });
  });
});
