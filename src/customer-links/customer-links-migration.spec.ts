/**
 * linked-customers / T1 (S1, S4, S8) — migration drift guard (fs only): the
 * invariants of doc 76 §1-§2 live in 20270111000000_linked_customers.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const sql = fs
  .readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20270111000000_linked_customers/migration.sql',
    ),
    'utf8',
  )
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

describe('linked-customers migration (T1)', () => {
  it('bounds its locks', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it.each([
    `CREATE TYPE "CustomerLinkOrigin" AS ENUM ('COPY', 'LINK', 'DUPLICATE_CHECK');`,
    `CREATE TYPE "CustomerPairDecisionStatus" AS ENUM ('PENDING', 'DISTINCT');`,
    // the composite FK target: (tenantId, id) of customers
    `CREATE UNIQUE INDEX "customers_tenantId_id_key" ON "customers"("tenantId", "id");`,
    // one group per customer; one customer per branch per group
    `CREATE UNIQUE INDEX "customer_link_members_tenantId_customerId_key" ON "customer_link_members"("tenantId", "customerId");`,
    `CREATE UNIQUE INDEX "customer_link_members_groupId_tenantId_key" ON "customer_link_members"("groupId", "tenantId");`,
    // deleting a customer removes its membership and its pair decisions
    `"customer_link_members_tenantId_customerId_fkey" FOREIGN KEY ("tenantId", "customerId") REFERENCES "customers"("tenantId", "id") ON DELETE CASCADE`,
    `"customer_pair_decisions_tenantAId_customerAId_fkey" FOREIGN KEY ("tenantAId", "customerAId") REFERENCES "customers"("tenantId", "id") ON DELETE CASCADE`,
    `"customer_pair_decisions_tenantBId_customerBId_fkey" FOREIGN KEY ("tenantBId", "customerBId") REFERENCES "customers"("tenantId", "id") ON DELETE CASCADE`,
    // one row per unordered pair of different branches
    `CONSTRAINT "customer_pair_decisions_canonical_pair_check" CHECK ("tenantAId" COLLATE "C" < "tenantBId" COLLATE "C")`,
    `CONSTRAINT "customer_pair_decisions_matched_by_check" CHECK ("matchedBy" IS NOT NULL AND cardinality("matchedBy") > 0 AND "matchedBy" <@ ARRAY['PHONE', 'EMAIL']::TEXT[])`,
    `CREATE UNIQUE INDEX "customer_pair_decisions_pair_key" ON "customer_pair_decisions"("tenantAId", "customerAId", "tenantBId", "customerBId");`,
    `CREATE INDEX "customer_pair_decisions_tenantBId_customerBId_idx" ON "customer_pair_decisions"("tenantBId", "customerBId");`,
    // attribution only
    `"customer_pair_decisions_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL`,
    `"customer_pair_decisions_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE SET NULL`,
    // audit survives a dissolve and the deletion of its customers
    `"customer_link_events_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "customer_link_groups"("id") ON DELETE SET NULL`,
    `"customer_link_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT`,
    `CREATE INDEX "customer_link_events_groupId_createdAt_idx" ON "customer_link_events"("groupId", "createdAt");`,
    `CREATE INDEX "customer_link_events_source_history_idx" ON "customer_link_events"("sourceTenantId", "sourceCustomerId", "createdAt" DESC, "id" DESC);`,
    `CREATE INDEX "customer_link_events_target_history_idx" ON "customer_link_events"("targetTenantId", "targetCustomerId", "createdAt" DESC, "id" DESC);`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('keeps no foreign key on the customer ids of the audit (S8 history)', () => {
    expect(sql).not.toMatch(
      /customer_link_events[^;]*FOREIGN KEY \("(source|target)TenantId", "(source|target)CustomerId"\)/,
    );
  });

  it('only creates objects: no existing table is altered', () => {
    const altered = [...sql.matchAll(/ALTER TABLE "([a-z_]+)"/g)].map(
      (m) => m[1],
    );
    expect(new Set(altered)).toEqual(
      new Set([
        'customer_link_groups',
        'customer_link_members',
        'customer_pair_decisions',
        'customer_link_events',
      ]),
    );
    // the only object added to an existing table is the (tenantId, id) index
    expect(sql).not.toMatch(/ALTER TABLE "customers"/);
    expect(sql).not.toMatch(/\b(DROP|TRUNCATE)\b|\bUPDATE "|DELETE FROM/);
  });
});
