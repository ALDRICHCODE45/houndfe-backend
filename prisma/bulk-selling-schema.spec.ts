/**
 * bulk-selling / T1 (S1, S2, S5) — schema + migration drift guard.
 *
 * DB-free (fs only), like `branch-transfers-schema.spec.ts`. Pins the DSL and
 * the hand-written DDL of:
 *   - `products.soldInBulk` / `products.quantityScale` (CHECK IN (1, 1000),
 *     consistent with the flag) — option (b): no column type changes;
 *   - `stock_movements.quantityScale` (snapshot of the product scale at write);
 *   - the `UNIT_CONVERSION` movement type, in its OWN migration (an enum
 *     value cannot be used in the transaction that adds it);
 *   - `bulk_presentations` (tenant-scoped, barcode unique per tenant).
 * The PostgreSQL behaviour is proven by
 * `src/products/products-bulk.integration.spec.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TENANT_SCOPED_MODELS } from '../src/shared/tenant/tenant-scoped-models.constant';

const ENUMS = '20261227000000_bulk_selling_enums';
const STORAGE = '20261227000100_bulk_selling_storage';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const migration = (name: string) => {
  const file = path.join(
    process.cwd(),
    'prisma',
    'migrations',
    name,
    'migration.sql',
  );
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};
const flat = (text: string) =>
  text
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('bulk-selling schema + migration drift guard (T1)', () => {
  const schema = read('prisma', 'schema.prisma');
  const enums = flat(migration(ENUMS));
  const storage = flat(migration(STORAGE));
  const model = (name: string): string =>
    schema.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('adds UNIT_CONVERSION alone, in a migration before the storage one', () => {
    expect(enums).toBe(
      `ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'UNIT_CONVERSION';`,
    );
    expect(STORAGE > ENUMS).toBe(true);
    expect(ENUMS > '20261226000000_customer_credit_reminders').toBe(true);
  });

  it('declares the product flags with defaults and keeps quantity columns Int', () => {
    const product = model('Product');
    expect(product).toMatch(/soldInBulk\s+Boolean\s+@default\(false\)/);
    expect(product).toMatch(/quantityScale\s+Int\s+@default\(1\)/);
    expect(product).toMatch(/quantity\s+Int\s+@default\(0\)/);
    expect(product).toMatch(/bulkPresentations\s+BulkPresentation\[\]/);
    expect(model('StockMovement')).toMatch(
      /quantityScale\s+Int\s+@default\(1\)/,
    );
  });

  it('adds the columns with CHECKs and touches no existing data type', () => {
    expect(storage).toContain(
      `ALTER TABLE "products" ADD COLUMN "soldInBulk" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1;`,
    );
    expect(storage).toContain(
      `ADD CONSTRAINT "products_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000))`,
    );
    expect(storage).toContain(
      `ADD CONSTRAINT "products_sold_in_bulk_scale_check" CHECK (("soldInBulk" AND "quantityScale" = 1000) OR (NOT "soldInBulk" AND "quantityScale" = 1))`,
    );
    expect(storage).toContain(
      `ALTER TABLE "stock_movements" ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1;`,
    );
    expect(storage).toContain(
      `ADD CONSTRAINT "stock_movements_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000))`,
    );
    expect(storage).not.toMatch(/ALTER COLUMN|DROP /);
    // No data rewrite statements (FK `ON DELETE / ON UPDATE` clauses aside).
    expect(storage).not.toMatch(/(^|;\s*)(UPDATE|DELETE|INSERT)\b/);
  });

  it('creates bulk_presentations with its guards, FKs and the per-tenant barcode key', () => {
    expect(storage).toContain(`CREATE TABLE "bulk_presentations"`);
    for (const fragment of [
      `CONSTRAINT "bp_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 60)`,
      `CONSTRAINT "bp_base_quantity_check" CHECK ("baseQuantity" > 0)`,
      `CONSTRAINT "bp_fixed_price_check" CHECK ("fixedPriceCents" IS NULL OR "fixedPriceCents" > 0)`,
      `CONSTRAINT "bp_position_check" CHECK ("position" >= 0)`,
      `CREATE UNIQUE INDEX "bulk_presentations_tenantId_barcode_key" ON "bulk_presentations"("tenantId", "barcode");`,
      `CREATE INDEX "bulk_presentations_tenantId_productId_position_idx" ON "bulk_presentations"("tenantId", "productId", "position");`,
      `FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
      `FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
      `FOREIGN KEY ("variantId") REFERENCES "variants"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    ]) {
      expect(storage).toContain(fragment);
    }
    const presentation = model('BulkPresentation');
    expect(presentation).toMatch(/baseQuantity\s+Int/);
    expect(presentation).toMatch(/fixedPriceCents\s+Int\?/);
    expect(presentation).toMatch(/@@unique\(\[tenantId, barcode\]\)/);
    expect(presentation).toMatch(/@@map\("bulk_presentations"\)/);
  });

  it('registers BulkPresentation as tenant-scoped', () => {
    expect(TENANT_SCOPED_MODELS.has('BulkPresentation')).toBe(true);
  });
});
