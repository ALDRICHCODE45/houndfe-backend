/**
 * barcode-assignment / T1 (S2) — schema + migration drift guard for
 * `20261219000000_product_barcode_assignment`.
 *
 * DB-free (fs only). Pins:
 *   - a barcode is unique per tenant in `products` and in `variants` (the
 *     race-safe DB backstop of the 409 BARCODE_IN_USE; the cross-table case
 *     is serialized by an advisory lock in ProductBarcodeService because no
 *     single index spans both tables);
 *   - the unique indexes REPLACE the global-search lookup indexes (same
 *     columns, so `GET /search` exact keeps an index probe);
 *   - the migration fails fast on locks and refuses to run over duplicates
 *     with an actionable message instead of a raw unique-violation;
 *   - the header carries the rollback / failed-deploy runbook (including the
 *     `_prisma_migrations` row) and states the real lock (ACCESS EXCLUSIVE).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIGRATION = '20261219000000_product_barcode_assignment';

describe('product barcode uniqueness — schema + migration drift guard', () => {
  const schemaText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'schema.prisma'),
    'utf8',
  );
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'migrations', MIGRATION, 'migration.sql'),
    'utf8',
  );
  const ddl = sql.replace(/^\s*--.*$/gm, '');
  const ddlFlat = ddl.replace(/\s+/g, ' ').trim();
  const model = (name: string): string =>
    schemaText.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it.each(['Product', 'Variant'])(
    '%s: @@unique([tenantId, barcode]) replaces @@index([tenantId, barcode])',
    (name) => {
      const body = model(name);
      expect(body).toMatch(/@@unique\(\[tenantId, barcode\]\)/);
      expect(body).not.toMatch(/@@index\(\[tenantId, barcode\]\)/);
    },
  );

  it('sets a local lock_timeout before any DDL', () => {
    expect(ddl.trim().split(';')[0].trim()).toBe(
      "SET LOCAL lock_timeout = '5s'",
    );
  });

  it.each(['products', 'variants'])(
    '%s: drops the lookup index and creates the unique one (Prisma names)',
    (table) => {
      expect(ddlFlat).toContain(
        `DROP INDEX IF EXISTS "${table}_tenantId_barcode_idx";`,
      );
      expect(ddlFlat).toContain(
        `CREATE UNIQUE INDEX "${table}_tenantId_barcode_key" ON "${table}"("tenantId", "barcode");`,
      );
    },
  );

  it('refuses to run over duplicate barcodes with an actionable error, before creating the indexes', () => {
    const guard = ddlFlat.indexOf('RAISE EXCEPTION');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(ddlFlat.indexOf('CREATE UNIQUE INDEX'));
    expect(ddlFlat).toMatch(/BARCODE_DUPLICATES/);
    expect(ddlFlat).toMatch(/GROUP BY "tenantId", "barcode" HAVING count\(\*\) > 1/);
  });

  it('the header documents the rollback and the failed-deploy runbook', () => {
    expect(sql).toContain(
      `prisma migrate resolve --rolled-back ${MIGRATION}`,
    );
    expect(sql).toMatch(/Rollback \(manual\)/);
  });

  it('the header states the real lock: DROP INDEX takes ACCESS EXCLUSIVE until COMMIT (reads wait too)', () => {
    const header = sql.slice(0, sql.indexOf('SET LOCAL'));
    expect(header).toMatch(/DROP INDEX[\s\S]*ACCESS EXCLUSIVE/);
    expect(header).toMatch(/reads/i);
    expect(header).not.toMatch(/holds a SHARE lock on each table until COMMIT, so product\s+--\s+writes wait/);
  });

  it('the manual rollback also deletes the _prisma_migrations row (else the next deploy skips the migration)', () => {
    const rollback = sql.slice(sql.indexOf('Rollback (manual)'), sql.indexOf('SET LOCAL'));
    expect(rollback).toMatch(
      new RegExp(`DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${MIGRATION}'`),
    );
    expect(rollback.indexOf('_prisma_migrations')).toBeGreaterThan(
      rollback.indexOf('CREATE INDEX IF NOT EXISTS "variants_tenantId_barcode_idx"'),
    );
  });
});
