/**
 * zero-price-lines / T2 (S3, S4) — schema + migration drift guard for
 * `20261221000000_zero_price_gift`. DB-free (fs only).
 *
 *   - the audit kinds UNPRICED_LINE_ZERO and GIFT exist in the schema enum
 *     and the migration adds exactly those values;
 *   - the line flag enum + four nullable sale_items columns match the
 *     migration (additive only: no NOT NULL, no default, no FK);
 *   - the migration fails fast on locks;
 *   - the audit CHECK keeps «approver required» for every approved row and
 *     makes the reason optional only for UNPRICED_LINE_ZERO / GIFT.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('zero price gift schema + migration drift guard (S3, S4)', () => {
  const schemaText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'schema.prisma'),
    'utf8',
  );
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'prisma',
      'migrations',
      '20261221000000_zero_price_gift',
      'migration.sql',
    ),
    'utf8',
  );
  const ddl = sql.replace(/^\s*--.*$/gm, '');
  const ddlFlat = ddl.replace(/\s+/g, ' ').trim();
  const block = (kind: 'model' | 'enum', name: string): string =>
    schemaText.match(
      new RegExp(`${kind} ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';
  const enumMembers = (name: string): string[] =>
    block('enum', name)
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').trim())
      .filter((line) => line.length > 0);

  it('sets a local lock_timeout before any DDL', () => {
    expect(ddl.trim().split(';')[0].trim()).toBe(
      "SET LOCAL lock_timeout = '5s'",
    );
  });

  it('adds the UNPRICED_LINE_ZERO and GIFT audit kinds', () => {
    expect(enumMembers('SaleManualPriceChangeKind')).toEqual([
      'PRICE_OVERRIDE',
      'DISCOUNT',
      'ZERO_TOTAL',
      'UNPRICED_LINE_ZERO',
      'GIFT',
    ]);
    expect(ddlFlat).toContain(
      `ALTER TYPE "SaleManualPriceChangeKind" ADD VALUE 'UNPRICED_LINE_ZERO';`,
    );
    expect(ddlFlat).toContain(
      `ALTER TYPE "SaleManualPriceChangeKind" ADD VALUE 'GIFT';`,
    );
  });

  it('creates the line flag enum and four nullable sale_items columns', () => {
    expect(enumMembers('SaleItemZeroPriceKind')).toEqual([
      'GIFT',
      'UNPRICED_APPROVED',
    ]);
    expect(ddlFlat).toContain(
      `CREATE TYPE "SaleItemZeroPriceKind" AS ENUM ('GIFT', 'UNPRICED_APPROVED');`,
    );
    const saleItem = block('model', 'SaleItem');
    for (const [column, type] of [
      ['zeroPriceKind', 'SaleItemZeroPriceKind?'],
      ['zeroPriceApproverUserId', 'String?'],
      ['zeroPriceApproverName', 'String?'],
      ['zeroPriceReason', 'String?'],
    ] as const) {
      expect(saleItem).toMatch(
        new RegExp(`\\n\\s*${column}\\s+${type.replace('?', '\\?')}\\s*\\n`),
      );
    }
    expect(ddlFlat).toContain(
      'ALTER TABLE "sale_items" ADD COLUMN "zeroPriceKind" "SaleItemZeroPriceKind", ADD COLUMN "zeroPriceApproverUserId" TEXT, ADD COLUMN "zeroPriceApproverName" TEXT, ADD COLUMN "zeroPriceReason" TEXT;',
    );
    const saleItemsDdl = ddlFlat.match(/ALTER TABLE "sale_items"[^;]*;/)?.[0];
    expect(saleItemsDdl).toBeDefined();
    expect(saleItemsDdl).not.toMatch(/NOT NULL|DEFAULT|REFERENCES/);
  });

  // verify L4 — the rollback runbook states its data loss and its
  // precondition.
  it('the rollback runbook states the lost gift marks on confirmed sales and clearing draft gifts first', () => {
    const header = sql
      .split('\n')
      .filter((line) => line.trim().startsWith('--'))
      .join(' ')
      .replace(/--/g, ' ')
      .replace(/\s+/g, ' ');
    expect(header).toMatch(
      /loses the gift \/ approved-unpriced marks .* on CONFIRMED sales/,
    );
    expect(header).toContain('keeps its 100% manual line discount');
    expect(header).toMatch(/Clear DRAFT gifts first/);
  });

  it('relaxes the audit CHECK only for the new kinds: approver always, reason optional', () => {
    expect(ddlFlat).toContain(
      'ALTER TABLE "sale_manual_price_audits" DROP CONSTRAINT "sale_manual_price_audits_approver_when_required", ADD CONSTRAINT "sale_manual_price_audits_approver_when_required" CHECK ( NOT "approvalRequired" OR ( "approverUserId" IS NOT NULL AND ("reason" IS NOT NULL OR "kind"::text IN (\'UNPRICED_LINE_ZERO\', \'GIFT\')) ) );',
    );
  });
});
