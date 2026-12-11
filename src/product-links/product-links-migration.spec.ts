/**
 * linked-products / T1 (S4) — migration drift guard (fs only): the
 * invariants of doc 75 §1-§2 live in 20270108000000_linked_products.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const sql = fs
  .readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20270108000000_linked_products/migration.sql',
    ),
    'utf8',
  )
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

describe('linked-products migration (T1)', () => {
  it('bounds its locks', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it.each([
    // one group per product; one product per branch per group
    `CREATE UNIQUE INDEX "product_link_members_tenantId_productId_key" ON "product_link_members"("tenantId", "productId");`,
    `CREATE UNIQUE INDEX "product_link_members_groupId_tenantId_key" ON "product_link_members"("groupId", "tenantId");`,
    `CREATE UNIQUE INDEX "product_variant_links_tenantId_variantId_key" ON "product_variant_links"("tenantId", "variantId");`,
    `CREATE UNIQUE INDEX "product_variant_links_groupId_variantLinkKey_tenantId_key" ON "product_variant_links"("groupId", "variantLinkKey", "tenantId");`,
    `CREATE INDEX "product_link_events_groupId_createdAt_idx" ON "product_link_events"("groupId", "createdAt");`,
    // deleting a product / variant removes its link rows
    `FOREIGN KEY ("tenantId", "productId") REFERENCES "products"("tenantId", "id") ON DELETE CASCADE`,
    `FOREIGN KEY ("variantId") REFERENCES "variants"("id") ON DELETE CASCADE`,
    `FOREIGN KEY ("groupId", "tenantId") REFERENCES "product_link_members"("groupId", "tenantId") ON DELETE CASCADE`,
    // audit survives a dissolve; preferences die with the person
    `"product_link_events_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "product_link_groups"("id") ON DELETE SET NULL`,
    `"user_preferences_pkey" PRIMARY KEY ("userId","key")`,
    `"user_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('only creates objects: no existing table is altered', () => {
    const altered = [...sql.matchAll(/ALTER TABLE "([a-z_]+)"/g)].map(
      (m) => m[1],
    );
    expect(new Set(altered)).toEqual(
      new Set([
        'product_link_groups',
        'product_link_members',
        'product_variant_links',
        'product_link_events',
        'user_preferences',
      ]),
    );
  });
});
