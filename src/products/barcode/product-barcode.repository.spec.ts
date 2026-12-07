/**
 * barcode-assignment / T1 (S3, R4-002) — shape of the quick-load queue SQL
 * (mocked client; the rows themselves are proven by
 * product-barcode.integration.spec.ts): the thumbnail subselects run only
 * for the paged rows, and the count never computes them.
 */
import type { Prisma } from '@prisma/client';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { ProductBarcodeRepository } from './product-barcode.repository';

function setup() {
  const queries: Prisma.Sql[] = [];
  const db = {
    $queryRaw: jest.fn((sql: Prisma.Sql) => {
      queries.push(sql);
      return Promise.resolve(/count\(\*\)/.test(sql.sql) ? [{ total: 0 }] : []);
    }),
  };
  const tenantPrisma = {
    getClient: () => db,
    getTenantId: () => 't1',
  } as unknown as TenantPrismaService;
  return { repo: new ProductBarcodeRepository(tenantPrisma), queries };
}

const flat = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, ' ');

describe('ProductBarcodeRepository.listQueue SQL (R4-002)', () => {
  it('pages first (LIMIT/OFFSET in an inner query), then computes the thumbnails of the page only', async () => {
    const { repo, queries } = setup();
    await repo.listQueue({ page: 2, limit: 10, search: 'gato' });

    const items = queries.find((q) => !/count\(\*\)/.test(q.sql))!;
    const text = flat(items);
    const inner = text.match(/FROM \(SELECT (.*?) LIMIT \? OFFSET \?\) q/)?.[1];
    expect(inner).toBeDefined();
    // The paged inner query (the lines) computes no thumbnail …
    expect(inner).not.toContain('product_images');
    // … the outer one does, correlated to the paged row `q`.
    expect(text).toContain('i."productId" = q."productId"');
    expect(text).toContain('i."variantId" = q."variantId"');
    expect(items.values).toEqual(expect.arrayContaining([10, 10]));
  });

  it('the count query never computes the thumbnails', async () => {
    const { repo, queries } = setup();
    await repo.listQueue({ page: 1, limit: 50 });

    const count = queries.find((q) => /count\(\*\)/.test(q.sql))!;
    expect(flat(count)).not.toContain('product_images');
  });
});
