/**
 * linked-products / T9 (doc 75 §6.5) — migration drift guard (fs only): the
 * invariants of «No son el mismo» live in
 * 20270109000000_product_link_dismissals.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const sql = fs
  .readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20270109000000_product_link_dismissals/migration.sql',
    ),
    'utf8',
  )
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

describe('product link dismissals migration (T9)', () => {
  it('bounds its locks', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it.each([
    // canonical order: also forbids a pair inside one branch
    `CHECK ("tenantAId" COLLATE "C" < "tenantBId" COLLATE "C")`,
    // one row per unordered pair
    `CREATE UNIQUE INDEX "product_link_dismissals_pair_key" ON "product_link_dismissals"("tenantAId", "productAId", "tenantBId", "productBId");`,
    `CREATE INDEX "product_link_dismissals_tenantBId_productBId_idx" ON "product_link_dismissals"("tenantBId", "productBId");`,
    // deleting either product deletes the dismissal
    `FOREIGN KEY ("tenantAId", "productAId") REFERENCES "products"("tenantId", "id") ON DELETE CASCADE`,
    `FOREIGN KEY ("tenantBId", "productBId") REFERENCES "products"("tenantId", "id") ON DELETE CASCADE`,
    `FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('only creates its own table', () => {
    const altered = [...sql.matchAll(/ALTER TABLE "([a-z_]+)"/g)].map(
      (m) => m[1],
    );
    expect(new Set(altered)).toEqual(new Set(['product_link_dismissals']));
    expect(sql).not.toMatch(/DROP |CREATE EXTENSION/);
  });
});
