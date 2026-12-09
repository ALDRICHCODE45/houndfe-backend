/**
 * owner decision 2026-12-09 (#3) — drift guard for the data-fix
 * `20270102090000_quotation_discarded_sale_revert`.
 *
 * DB-free (fs only). Pins: data-only (no DDL), fails fast on locks, touches
 * ONLY the orphan state (CONVERTED_TO_SALE with a NULL link) and writes the
 * state the runtime revert produces (SENT, no link, no conversion stamp),
 * so a second run matches nothing (idempotent). The PostgreSQL proof runs in
 * src/quotations/application/quotation-sale-conversion.integration.spec.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('quotation discarded-sale revert data-fix migration', () => {
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'prisma',
      'migrations',
      '20270102090000_quotation_discarded_sale_revert',
      'migration.sql',
    ),
    'utf8',
  );
  const ddl = sql.replace(/^\s*--.*$/gm, '');
  const statements = ddl
    .split(';')
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter((statement) => statement.length > 0);

  it('sets a local lock_timeout first and has no DDL', () => {
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s'");
    expect(ddl).not.toMatch(/\b(ALTER|CREATE|DROP|TRUNCATE|DELETE)\b/);
    expect(statements).toHaveLength(2);
  });

  it('reverts only orphan conversions to SENT with no link and no conversion stamp', () => {
    expect(statements[1]).toBe(
      'UPDATE "quotations" SET "status" = \'SENT\', "convertedAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP WHERE "status" = \'CONVERTED_TO_SALE\' AND "convertedSaleId" IS NULL',
    );
  });
});
