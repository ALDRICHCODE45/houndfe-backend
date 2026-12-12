/**
 * linked-customers / T13a (S6, doc 76 §9.7, §9.8) — migration drift guard
 * (fs only): payment sources on sale_payments and the inter-branch store
 * credit account, additive only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const sql = fs
  .readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20270112000100_shared_store_credit/migration.sql',
    ),
    'utf8',
  )
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

describe('shared store credit migration (T13a)', () => {
  it('bounds its locks', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it.each([
    // payment sources: nullable, both or neither, store credit only, never own
    `ALTER TABLE "sale_payments" ADD COLUMN "storeCreditSourceTenantId" TEXT, ADD COLUMN "storeCreditSourceCustomerId" TEXT;`,
    `"method" = 'STORE_CREDIT' AND "storeCreditSourceTenantId" <> "tenantId"`,
    `) NOT VALID;`,
    `CREATE TYPE "InterBranchStoreCreditMovementKind" AS ENUM ('USE', 'REVERSAL', 'SETTLEMENT');`,
    `CHECK ("debtorTenantId" <> "creditorTenantId")`,
    `CHECK ("amountCents" > 0)`,
    `ON "inter_branch_store_credit_movements"("debtorTenantId", "creditorTenantId", "createdAt");`,
    `ON "inter_branch_store_credit_movements"("creditorTenantId", "createdAt");`,
    // one USE and one REVERSAL per payment row
    `ON "inter_branch_store_credit_movements"("salePaymentId") WHERE "kind" = 'USE';`,
    `ON "inter_branch_store_credit_movements"("salePaymentId") WHERE "kind" = 'REVERSAL';`,
    `FOREIGN KEY ("debtorTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE`,
    `FOREIGN KEY ("creditorTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE`,
    `FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE SET NULL`,
    `FOREIGN KEY ("salePaymentId") REFERENCES "sale_payments"("id") ON DELETE SET NULL`,
    `FOREIGN KEY ("creditorMovementId") REFERENCES "customer_store_credit_movements"("id") ON DELETE SET NULL`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('is additive only (no DROP / UPDATE / DELETE; only sale_payments is altered besides the new table)', () => {
    expect(sql).not.toMatch(/DROP |UPDATE "|DELETE FROM/);
    expect(sql).not.toMatch(
      /ALTER TABLE "(?!sale_payments"|inter_branch_store_credit_movements")/,
    );
  });

  it('the new table has no tenantId (not tenant-scoped)', () => {
    const table = sql.slice(
      sql.indexOf('CREATE TABLE "inter_branch_store_credit_movements"'),
    );
    expect(table.slice(0, table.indexOf(');'))).not.toContain('"tenantId"');
  });
});
