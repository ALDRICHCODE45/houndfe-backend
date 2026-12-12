/**
 * linked-products / T12 (doc 75 §8.1) — migration drift guard (fs only): the
 * event history columns and their indexes live in
 * 20270110000000_product_link_event_history, additive only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const read = (file: string) =>
  fs
    .readFileSync(path.join(process.cwd(), file), 'utf8')
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

const sql = read(
  'prisma/migrations/20270110000000_product_link_event_history/migration.sql',
);
const schema = read('prisma/schema.prisma');

describe('product link event history migration (T12)', () => {
  it('bounds its locks', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it.each([
    `ADD COLUMN "sourceProductId" TEXT`,
    `ADD COLUMN "targetProductId" TEXT`,
    `ADD COLUMN "excludedKeys" TEXT[] DEFAULT ARRAY[]::TEXT[]`,
    `ADD COLUMN "warnings" TEXT[] DEFAULT ARRAY[]::TEXT[]`,
    `ADD COLUMN "code" TEXT`,
    `CREATE INDEX "product_link_events_source_history_idx" ON "product_link_events"("sourceTenantId", "sourceProductId", "createdAt" DESC, "id" DESC);`,
    `CREATE INDEX "product_link_events_target_history_idx" ON "product_link_events"("targetTenantId", "targetProductId", "createdAt" DESC, "id" DESC);`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('is additive: no foreign key on the product ids, no backfill, nothing dropped', () => {
    expect(sql).not.toMatch(/FOREIGN KEY|UPDATE "|DELETE |DROP |NOT NULL/);
    const altered = [...sql.matchAll(/ALTER TABLE "([a-z_]+)"/g)].map(
      (m) => m[1],
    );
    expect(new Set(altered)).toEqual(new Set(['product_link_events']));
  });

  it('matches the Prisma model', () => {
    for (const fragment of [
      'sourceProductId String?',
      'targetProductId String?',
      'excludedKeys String[] @default([])',
      'warnings String[] @default([])',
      'code String?',
      '@@index([sourceTenantId, sourceProductId, createdAt(sort: Desc), id(sort: Desc)], map: "product_link_events_source_history_idx")',
      '@@index([targetTenantId, targetProductId, createdAt(sort: Desc), id(sort: Desc)], map: "product_link_events_target_history_idx")',
    ]) {
      expect(schema).toContain(fragment);
    }
  });
});
