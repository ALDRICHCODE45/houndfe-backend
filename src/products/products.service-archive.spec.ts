/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- jest mock call args are untyped */
/**
 * audit-fixes PRODUCTOS-08 — «Archivar» a product instead of deleting it
 * (frontend addendum L6: «Retirar de la venta»). An archived product is
 * hidden from the POS catalog, the online store and the default
 * `GET /products` list (`?archived=include|only` to see it), cannot be added
 * to a new sale line, and its history (sales, quotations, kardex) is not
 * touched. Archive / restore are idempotent.
 */
import { ProductsService } from './products.service';
import type { IProductRepository } from './domain/product.repository';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';
import { EntityNotFoundError } from '../shared/domain/domain-error';

const PRODUCT_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = 'user-1';

function makePrisma() {
  return {
    product: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    priceList: { findFirst: jest.fn().mockResolvedValue({ priceCents: 1000 }) },
    productImage: { findFirst: jest.fn().mockResolvedValue(null) },
    backorder: { groupBy: jest.fn().mockResolvedValue([]) },
    // reserved-stock / T1: deferred-sale holds.
    stockMovement: { groupBy: jest.fn().mockResolvedValue([]) },
  };
}

function createService(
  prisma: ReturnType<typeof makePrisma>,
  repo: Partial<IProductRepository> = {},
) {
  const service = new ProductsService(
    {
      findById: jest.fn().mockResolvedValue({ id: PRODUCT_ID }),
      ...repo,
    } as unknown as IProductRepository,
    prisma as never,
    { findById: jest.fn(), findByIds: jest.fn() } as never,
    {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    } as never,
    { assertExists: jest.fn(), findByKey: jest.fn() } as never,
    makeStockJournalStub(),
  );
  const buildFullResponse = jest
    .spyOn(service as any, 'buildFullResponse')
    .mockResolvedValue({ id: PRODUCT_ID, archivedAt: 'stub' });
  return { service, buildFullResponse };
}

describe('ProductsService archive / restore (PRODUCTOS-08)', () => {
  it('archives an active product with who and when, then answers the detail', async () => {
    const prisma = makePrisma();
    const { service, buildFullResponse } = createService(prisma);

    const result = await service.archive(PRODUCT_ID, USER_ID);

    expect(prisma.product.updateMany).toHaveBeenCalledWith({
      where: { id: PRODUCT_ID, archivedAt: null },
      data: { archivedAt: expect.any(Date), archivedBy: USER_ID },
    });
    expect(buildFullResponse).toHaveBeenCalledWith(PRODUCT_ID);
    expect(result).toEqual({ id: PRODUCT_ID, archivedAt: 'stub' });
  });

  it('restores an archived product (clears both fields)', async () => {
    const prisma = makePrisma();
    const { service } = createService(prisma);

    await service.restore(PRODUCT_ID);

    expect(prisma.product.updateMany).toHaveBeenCalledWith({
      where: { id: PRODUCT_ID, archivedAt: { not: null } },
      data: { archivedAt: null, archivedBy: null },
    });
  });

  it('404 for an unknown (or foreign-tenant) product, nothing written', async () => {
    const prisma = makePrisma();
    const { service } = createService(prisma, {
      findById: jest.fn().mockResolvedValue(null),
    });

    await expect(service.archive(PRODUCT_ID, USER_ID)).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
    await expect(service.restore(PRODUCT_ID)).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
    expect(prisma.product.updateMany).not.toHaveBeenCalled();
  });
});

describe('GET /products archived filter (PRODUCTOS-08)', () => {
  const whereOf = (prisma: ReturnType<typeof makePrisma>) =>
    prisma.product.findMany.mock.calls[0][0].where;

  it('hides archived products by default', async () => {
    const prisma = makePrisma();
    const { service } = createService(prisma);
    await service.findAll({} as never);
    expect(whereOf(prisma)).toEqual({ archivedAt: null });
  });

  it('keeps the archived filter next to search and type', async () => {
    const prisma = makePrisma();
    const { service } = createService(prisma);
    await service.findAll({ type: 'PRODUCT' } as never);
    expect(whereOf(prisma)).toEqual({ type: 'PRODUCT', archivedAt: null });
  });

  it('?archived=include lists everyone; ?archived=only only archived', async () => {
    const include = makePrisma();
    await createService(include).service.findAll({
      archived: 'include',
    } as never);
    expect(include.product.findMany.mock.calls[0][0].where).toBeUndefined();

    const only = makePrisma();
    await createService(only).service.findAll({ archived: 'only' } as never);
    expect(whereOf(only)).toEqual({ archivedAt: { not: null } });
  });
});

describe('POS catalog hides archived products (PRODUCTOS-08)', () => {
  it('search, total and category counts exclude archived products', async () => {
    const prisma = makePrisma();
    const { service } = createService(prisma);

    await service.searchForPOS({ limit: 25, offset: 0 });

    expect(prisma.product.findMany.mock.calls[0][0].where).toEqual({
      sellInPos: true,
      archivedAt: null,
    });
    expect(prisma.product.count.mock.calls[0][0].where).toEqual({
      sellInPos: true,
      archivedAt: null,
    });
    expect(prisma.product.groupBy.mock.calls[0][0].where).toMatchObject({
      archivedAt: null,
    });
  });

  it('the POS detail of an archived product is not found', async () => {
    const prisma = makePrisma();
    const { service } = createService(prisma);

    await service.findOneForPOS(PRODUCT_ID);

    expect(prisma.product.findFirst.mock.calls[0][0].where).toEqual({
      id: PRODUCT_ID,
      sellInPos: true,
      archivedAt: null,
    });
  });

  it('flags an archived product to the sale / quotation add-item callers (they refuse new lines)', async () => {
    const prisma = makePrisma();
    prisma.product.findUnique.mockResolvedValue({
      id: PRODUCT_ID,
      name: 'Pelota',
      sellInPos: true,
      hasVariants: false,
      ivaRate: 'IVA_16',
      chargeProductTaxes: true,
      archivedAt: new Date('2026-12-05T10:00:00.000Z'),
    });
    const { service } = createService(prisma);

    const info = await service.getProductInfoForSale(PRODUCT_ID, null);

    expect(info.archived).toBe(true);
  });
});
