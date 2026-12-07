/**
 * barcode-assignment — the shared barcode ownership check (mocked client).
 * PostgreSQL behavior (locks, races) is proven by
 * product-barcode.integration.spec.ts.
 */
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { barcodeLockKey } from './barcode-format';
import { claimBarcode, findBarcodeOwner } from './barcode-ownership';

function fakeTenantPrisma(inTx = true) {
  const db = {
    $queryRaw: jest.fn().mockResolvedValue([{}]),
    product: { findFirst: jest.fn().mockResolvedValue(null) },
    variant: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const tenantPrisma = {
    getClient: () => db,
    getTenantId: () => 't1',
    isInTransaction: () => inTx,
  } as unknown as TenantPrismaService;
  return { db, tenantPrisma };
}

describe('claimBarcode / findBarcodeOwner', () => {
  it('locks the twin-shared key, then looks for every twin in products and variants, excluding the target', async () => {
    const { db, tenantPrisma } = fakeTenantPrisma();
    db.variant.findFirst.mockResolvedValue({
      id: 'v1',
      name: 'Chico',
      product: { id: 'p1', name: 'Arena' },
    });

    const owner = await claimBarcode(tenantPrisma, '036000291452', {
      productId: 'p9',
    });

    expect(owner).toEqual({
      productId: 'p1',
      variantId: 'v1',
      name: 'Arena',
      variantName: 'Chico',
    });
    const [sql] = db.$queryRaw.mock.calls[0] as [{ values: unknown[] }];
    expect(sql.values).toEqual([barcodeLockKey('t1', '0036000291452')]);
    expect(db.product.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 't1',
          barcode: { in: ['036000291452', '0036000291452'] },
          id: { not: 'p9' },
        },
      }),
    );
    expect(db.variant.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 't1',
          barcode: { in: ['036000291452', '0036000291452'] },
        },
      }),
    );
  });

  it('refuses to run outside a transaction (the advisory lock would protect nothing)', async () => {
    const { db, tenantPrisma } = fakeTenantPrisma(false);
    await expect(claimBarcode(tenantPrisma, 'ABC', {})).rejects.toThrow(
      /inside the write transaction/,
    );
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('findBarcodeOwner takes no lock; a product holder wins over a variant one', async () => {
    const { db, tenantPrisma } = fakeTenantPrisma(false);
    db.product.findFirst.mockResolvedValue({ id: 'p2', name: 'Plato' });

    expect(await findBarcodeOwner(tenantPrisma, 'ABC', { variantId: 'v1' })).toEqual({
      productId: 'p2',
      variantId: null,
      name: 'Plato',
      variantName: null,
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.variant.findFirst).not.toHaveBeenCalled();
  });
});
