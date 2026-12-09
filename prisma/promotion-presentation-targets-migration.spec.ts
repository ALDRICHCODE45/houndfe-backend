/**
 * bulk-selling L4 (owner 2026-12-09, 9b-b) — schema + migration drift guard
 * of the pack (presentation) promotion targets. DB-free (fs only). The
 * PostgreSQL behaviour is proven by
 * `src/sales/bulk-selling-pos.integration.spec.ts` (L4 describes).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIGRATION = '20270103000000_promotion_presentation_targets';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const flat = (text: string) =>
  text
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('promotion presentation targets drift guard (L4)', () => {
  const schema = read('prisma', 'schema.prisma');
  const sql = flat(read('prisma', 'migrations', MIGRATION, 'migration.sql'));
  const statements = sql
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  const model = (name: string): string =>
    schema.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('is the latest migration so far and runs after the presentations table', () => {
    expect(MIGRATION > '20270102090000_quotation_discarded_sale_revert').toBe(
      true,
    );
    expect(MIGRATION > '20261227000100_bulk_selling_storage').toBe(true);
  });

  it('declares a nullable presentationId with a cascading relation and no Prisma unique', () => {
    const body = model('PromotionTargetItem');
    expect(body).toMatch(/presentationId\s+String\?/);
    expect(body).toMatch(
      /presentation\s+BulkPresentation\?\s+@relation\(fields: \[presentationId\], references: \[id\], onDelete: Cascade\)/,
    );
    expect(body).toMatch(/@@index\(\[presentationId\]\)/);
    expect(body).not.toMatch(/@@unique/);
    expect(model('BulkPresentation')).toMatch(
      /promotionTargets\s+PromotionTargetItem\[\]/,
    );
  });

  it('adds the column, FK, index and the presentation-aware unique key; fails fast on locks', () => {
    expect(statements).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'ALTER TABLE "promotion_target_items" ADD COLUMN "presentationId" TEXT',
      'ALTER TABLE "promotion_target_items" ADD CONSTRAINT "promotion_target_items_presentationId_fkey" FOREIGN KEY ("presentationId") REFERENCES "bulk_presentations"("id") ON DELETE CASCADE ON UPDATE CASCADE',
      'CREATE INDEX "promotion_target_items_presentationId_idx" ON "promotion_target_items"("presentationId")',
      'DROP INDEX "promotion_target_items_promotionId_side_targetType_targetId_key"',
      'CREATE UNIQUE INDEX "promotion_target_items_target_key" ON "promotion_target_items"("promotionId", "side", "targetType", "targetId", COALESCE("presentationId", \'\'))',
    ]);
  });

  it('is additive: no type change, no data rewrite', () => {
    expect(sql).not.toMatch(/ALTER COLUMN/);
    expect(sql).not.toMatch(/(^|;\s*)(UPDATE|DELETE|INSERT)\b/);
  });
});
