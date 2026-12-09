/**
 * bulk-selling / T2 (S4, S5, S6, S9) — schema + migration drift guard of the
 * sale / quotation line columns. DB-free (fs only), like
 * `bulk-selling-schema.spec.ts`. The PostgreSQL behaviour is proven by
 * `src/sales/bulk-selling-pos.integration.spec.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const LINES = '20261228000000_bulk_selling_lines';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const flat = (text: string) =>
  text
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('bulk-selling line columns drift guard (T2)', () => {
  const schema = read('prisma', 'schema.prisma');
  const sql = flat(read('prisma', 'migrations', LINES, 'migration.sql'));
  const model = (name: string): string =>
    schema.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('runs after the T1 storage migration', () => {
    expect(LINES > '20261227000100_bulk_selling_storage').toBe(true);
  });

  it.each([
    ['SaleItem', 'sale_items'],
    ['QuotationItem', 'quotation_items'],
  ])(
    '%s declares the bulk snapshot with a scale default of 1',
    (name, table) => {
      const body = model(name);
      expect(body).toMatch(/quantityScale\s+Int\s+@default\(1\)/);
      expect(body).toMatch(/quantityUnit\s+String\?/);
      expect(body).toMatch(/presentationId\s+String\?/);
      expect(body).toMatch(/presentationName\s+String\?/);
      expect(body).toMatch(/presentationBaseQuantity\s+Int\?/);
      expect(body).toMatch(/requestedAmountCents\s+Int\?/);
      expect(body).toMatch(
        /presentation\s+BulkPresentation\?\s+@relation\(fields: \[presentationId\], references: \[id\], onDelete: SetNull\)/,
      );
      expect(body).toMatch(/quantity\s+Int\b/);

      expect(sql).toContain(
        `ALTER TABLE "${table}" ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1, ADD COLUMN "quantityUnit" TEXT, ADD COLUMN "presentationId" TEXT, ADD COLUMN "presentationName" TEXT, ADD COLUMN "presentationBaseQuantity" INTEGER, ADD COLUMN "requestedAmountCents" INTEGER;`,
      );
      for (const fragment of [
        `"${table}_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000))`,
        `"${table}_quantity_unit_check" CHECK ("quantityUnit" IS NULL OR "quantityUnit" IN ('kg', 'l'))`,
        `"${table}_scale_unit_check" CHECK ("quantityScale" = 1 OR "quantityUnit" IS NOT NULL)`,
        `"${table}_presentation_check" CHECK ( ("presentationBaseQuantity" IS NULL AND "presentationName" IS NULL) OR ("presentationBaseQuantity" > 0 AND "presentationName" IS NOT NULL AND "quantityScale" = 1 AND "quantityUnit" IS NOT NULL))`,
        `"${table}_requested_amount_check" CHECK ( "requestedAmountCents" IS NULL OR ("requestedAmountCents" > 0 AND "quantityScale" = 1000))`,
        `CREATE INDEX "${table}_presentationId_idx" ON "${table}"("presentationId");`,
        `ALTER TABLE "${table}" ADD CONSTRAINT "${table}_presentationId_fkey" FOREIGN KEY ("presentationId") REFERENCES "bulk_presentations"("id") ON DELETE SET NULL ON UPDATE CASCADE;`,
      ]) {
        expect(sql).toContain(fragment);
      }
    },
  );

  it('is additive: no type change, no data rewrite', () => {
    expect(sql).not.toMatch(/ALTER COLUMN|DROP /);
    expect(sql).not.toMatch(/(^|;\s*)(UPDATE|DELETE|INSERT)\b/);
  });
});
