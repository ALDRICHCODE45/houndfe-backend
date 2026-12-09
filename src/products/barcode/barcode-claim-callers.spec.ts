/**
 * barcode-assignment / T1 — every caller of the shared claimBarcode runs it
 * inside its write transaction (R3-002), and the create path's lock order and
 * error precedence (R4-001 / R3-006).
 *
 * claimBarcode's callers (exhaustive, `grep -rn "isBarcodeTaken\|claimBarcode\|claimCode" src`):
 *   - PrismaProductRepository.isBarcodeTaken, called by ProductsService.create
 *     (assertCreateBarcodesFree), .update (updateCoordinated), .addVariant and
 *     .updateVariant;
 *   - ProductBarcodeRepository.claimCode, called by ProductBarcodeService
 *     .assignProductBarcode and .assignVariantBarcode.
 *
 * The REAL repositories run on a fake tenant client whose `isInTransaction()`
 * is true only inside `runInTransaction`, so claimBarcode's own guard (a plain
 * Error outside a transaction) is what is exercised. The other holder of the
 * code exists, so each call ends in its mapped conflict error, never in the
 * guard's plain Error.
 */
import { HttpException } from '@nestjs/common';
import { Product } from '../domain/product.entity';
import { PrismaProductRepository } from '../infrastructure/prisma-product.repository';
import { makeStockJournalStub } from '../infrastructure/product-stock-journal.test-support';
import { ProductsService } from '../products.service';
import {
  EntityAlreadyExistsError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { ProductBarcodeRepository } from './product-barcode.repository';
import { ProductBarcodeService } from './product-barcode.service';

const TENANT_ID = 'tenant-1';
const PRODUCT_ID = 'prod-1';
const VARIANT_ID = 'var-1';
const EAN13 = '7501000000012';

type Raw = { sql?: string } | readonly string[];
const sqlOf = (query: Raw) =>
  (Array.isArray(query) ? query.join('?') : (query as { sql: string }).sql)
    .replace(/\s+/g, ' ')
    .trim();

function harness(
  options: {
    owner?: boolean;
    product?: { type?: 'PRODUCT' | 'SERVICE'; hasVariants?: boolean };
  } = {},
) {
  const events: string[] = [];
  let inTx = false;
  const record = (event: string) =>
    events.push(inTx ? event : `${event} (NO TX)`);
  const client = {
    $executeRaw: jest.fn((query: Raw) => {
      record(`exec ${sqlOf(query)}`);
      return Promise.resolve(0);
    }),
    $queryRaw: jest.fn((query: Raw) => {
      const sql = sqlOf(query);
      record(
        sql.includes('pg_advisory_xact_lock') ? 'advisory' : `query ${sql}`,
      );
      return Promise.resolve([
        {
          id: PRODUCT_ID,
          name: 'Parent',
          sku: null,
          type: options.product?.type ?? 'PRODUCT',
          hasVariants: options.product?.hasVariants ?? false,
        },
      ]);
    }),
    product: {
      // The owner lookup of claimBarcode (findBarcodeOwner).
      findFirst: jest.fn(() => {
        record('owner-lookup');
        return Promise.resolve(
          options.owner === false ? null : { id: 'other', name: 'Other' },
        );
      }),
      create: jest.fn(() => {
        record('product-create');
        return Promise.resolve({});
      }),
    },
    variant: {
      findFirst: jest.fn((args: { select?: { product?: unknown } }) => {
        if (args.select?.product) {
          record('owner-lookup');
          return Promise.resolve(null);
        }
        record('variant-read');
        return Promise.resolve({
          id: VARIANT_ID,
          productId: PRODUCT_ID,
          name: 'Red',
          sku: null,
          barcode: null,
          quantity: 0,
          minQuantity: 0,
          onlineStockPresentation: null,
          onlineStockPresentationCustomQty: null,
          product: { useStock: true },
        });
      }),
      create: jest.fn(() => {
        record('variant-create');
        return Promise.resolve({ id: VARIANT_ID });
      }),
    },
    backorder: { count: jest.fn(() => Promise.resolve(0)) },
    // bulk-selling / T1 — the owner lookup also covers bulk presentations
    // (last, after products and variants).
    bulkPresentation: { findFirst: jest.fn(() => Promise.resolve(null)) },
    // multi-axis-variants — a product without axes.
    productAxis: { findMany: jest.fn(() => Promise.resolve([])) },
    globalPriceList: { findMany: jest.fn(() => Promise.resolve([])) },
    priceList: { findMany: jest.fn(() => Promise.resolve([])) },
  };
  const tenantPrisma = {
    getTenantId: () => TENANT_ID,
    getClient: () => client,
    isInTransaction: () => inTx,
    runInTransaction: jest.fn(async (work: () => Promise<unknown>) => {
      if (inTx) return work();
      inTx = true;
      events.push('begin');
      try {
        return await work();
      } finally {
        inTx = false;
        events.push('end');
      }
    }),
  };
  const productRepo = new PrismaProductRepository(
    tenantPrisma as never,
    {} as never,
  );
  const repo = {
    findById: jest.fn(() =>
      Promise.resolve(Product.create({ id: PRODUCT_ID, name: 'Parent' })),
    ),
    isSkuTaken: jest.fn(() => Promise.resolve(false)),
    isBarcodeTaken: jest.fn((code: string, exclude?: object) =>
      productRepo.isBarcodeTaken(code, exclude),
    ),
  };
  const products = new ProductsService(
    repo as never,
    client as never,
    {} as never,
    tenantPrisma as never,
    { assertExists: jest.fn() } as never,
    makeStockJournalStub(),
  );
  jest
    .spyOn(
      products as unknown as { buildFullResponse: () => Promise<unknown> },
      'buildFullResponse',
    )
    .mockResolvedValue({ id: PRODUCT_ID });
  const barcodes = new ProductBarcodeService(
    new ProductBarcodeRepository(tenantPrisma as never),
  );
  return { events, client, repo, tenantPrisma, products, barcodes };
}

describe('R3-002 — every claimBarcode caller runs inside its write transaction', () => {
  it.each([
    [
      'ProductsService.create (product code)',
      (h: ReturnType<typeof harness>) =>
        h.products.create({ name: 'New', barcode: EAN13 } as never),
    ],
    [
      'ProductsService.create (inline variant code)',
      (h: ReturnType<typeof harness>) =>
        h.products.create({
          name: 'New',
          hasVariants: true,
          variants: [{ name: 'A', barcode: EAN13 }],
        } as never),
    ],
    [
      'ProductsService.update',
      (h: ReturnType<typeof harness>) =>
        h.products.update(PRODUCT_ID, { barcode: EAN13 } as never),
    ],
    [
      'ProductsService.addVariant',
      (h: ReturnType<typeof harness>) =>
        h.products.addVariant(PRODUCT_ID, {
          name: 'B',
          barcode: EAN13,
        } as never),
    ],
    [
      'ProductsService.updateVariant',
      (h: ReturnType<typeof harness>) =>
        h.products.updateVariant(PRODUCT_ID, VARIANT_ID, {
          barcode: EAN13,
        } as never),
    ],
  ])(
    '%s: the advisory lock and the owner lookup run in the transaction → mapped conflict, not the guard',
    async (_name, call) => {
      const h = harness();
      const err = await call(h).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(
        _name.includes('inline variant')
          ? InvalidArgumentError
          : EntityAlreadyExistsError,
      );
      expect((err as Error).message).not.toMatch(
        /claimBarcode must run inside/,
      );
      expect(h.repo.isBarcodeTaken).toHaveBeenCalledTimes(1);
      expect(h.events).toContain('advisory');
      expect(h.events.filter((e) => e.endsWith('(NO TX)'))).toEqual([]);
    },
  );

  it.each([
    [
      'ProductBarcodeService.assignProductBarcode',
      (h: ReturnType<typeof harness>) =>
        h.barcodes.assignProductBarcode(PRODUCT_ID, EAN13),
      { hasVariants: false },
    ],
    [
      'ProductBarcodeService.assignVariantBarcode',
      (h: ReturnType<typeof harness>) =>
        h.barcodes.assignVariantBarcode(PRODUCT_ID, VARIANT_ID, EAN13),
      { hasVariants: true },
    ],
  ])(
    '%s: claimCode runs in the transaction, after lifecycle + FOR UPDATE → 409 BARCODE_IN_USE',
    async (_name, call, product) => {
      const h = harness({ product });
      const err = await call(h).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(409);
      expect(h.events.filter((e) => e.endsWith('(NO TX)'))).toEqual([]);
      const lifecycle = h.events.indexOf(
        'exec LOCK TABLE "global_price_lists" IN SHARE MODE',
      );
      const rowLock = h.events.findIndex((e) => e.endsWith('FOR UPDATE'));
      const advisory = h.events.indexOf('advisory');
      expect(lifecycle).toBeGreaterThan(-1);
      expect(rowLock).toBeGreaterThan(lifecycle);
      expect(advisory).toBeGreaterThan(rowLock);
    },
  );

  it('the guard itself: isBarcodeTaken outside a transaction throws (so the pins above are meaningful)', async () => {
    const h = harness();
    const repo = new PrismaProductRepository(
      h.tenantPrisma as never,
      {} as never,
    );
    await expect(repo.isBarcodeTaken(EAN13)).rejects.toThrow(
      'claimBarcode must run inside the write transaction',
    );
  });
});

describe('R4-001 / R3-006 — create: lock order and error precedence', () => {
  it('a successful create takes ONLY the barcode advisory locks (first thing in the transaction): no lifecycle lock, no row lock on an existing row', async () => {
    const h = harness({ owner: false });
    await h.products.create({
      name: 'New',
      barcode: EAN13,
      hasVariants: false,
    } as never);
    expect(h.client.$executeRaw).not.toHaveBeenCalled();
    expect(h.events).toEqual([
      'begin',
      'advisory',
      'owner-lookup',
      'owner-lookup',
      'product-create',
      'end',
    ]);
  });

  it('with inline variants too: every advisory lock precedes every insert', async () => {
    const h = harness({ owner: false });
    await h.products.create({
      name: 'New',
      hasVariants: true,
      variants: [
        { name: 'A', barcode: '036000291452' },
        { name: 'B', barcode: 'FREE-1' },
      ],
    } as never);
    expect(h.client.$executeRaw).not.toHaveBeenCalled();
    const lastAdvisory = h.events.lastIndexOf('advisory');
    const firstInsert = h.events.indexOf('product-create');
    expect(h.events.filter((e) => e === 'advisory')).toHaveLength(2);
    expect(lastAdvisory).toBeLessThan(firstInsert);
    expect(h.events).toContain('variant-create');
    expect(h.events.filter((e) => e.startsWith('query '))).toEqual([]);
  });

  it('precedence: a taken product SKU → 409 SKU before any barcode claim (even when the barcode is taken too)', async () => {
    const h = harness({ owner: true });
    h.repo.isSkuTaken.mockResolvedValue(true);
    await expect(
      h.products.create({ name: 'New', sku: 'S-1', barcode: EAN13 } as never),
    ).rejects.toThrow(new EntityAlreadyExistsError('SKU', 'S-1'));
    expect(h.repo.isBarcodeTaken).not.toHaveBeenCalled();
    expect(h.tenantPrisma.runInTransaction).not.toHaveBeenCalled();
  });

  it('precedence: a taken inline variant SKU → 400 variants[i].sku before the product barcode claim', async () => {
    const h = harness({ owner: true });
    h.repo.isSkuTaken.mockResolvedValue(true);
    const err = await h.products
      .create({
        name: 'New',
        hasVariants: true,
        variants: [{ name: 'A', sku: 'VS-1', barcode: EAN13 }],
      } as never)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidArgumentError);
    expect((err as Error).message).toBe(
      'variants[0].sku: SKU "VS-1" already exists',
    );
    expect(h.repo.isBarcodeTaken).not.toHaveBeenCalled();
  });

  it('precedence: free SKU + taken barcode → 409 Barcode', async () => {
    const h = harness({ owner: true });
    await expect(
      h.products.create({ name: 'New', sku: 'S-1', barcode: EAN13 } as never),
    ).rejects.toThrow(new EntityAlreadyExistsError('Barcode', EAN13));
    expect(h.client.product.create).not.toHaveBeenCalled();
  });
});
