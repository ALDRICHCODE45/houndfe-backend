/**
 * bulk-selling / T3 (S7) — schema + migration drift guard of the receipt and
 * transfer line scale snapshots. DB-free (fs only), like
 * `bulk-selling-lines-schema.spec.ts`. The PostgreSQL behaviour is proven by
 * `src/procurement/receiving/receiving.integration.spec.ts` and
 * `src/transfers/transfers.integration.spec.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIGRATION = '20261229000000_bulk_selling_receiving_transfers';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const flat = (text: string) =>
  text
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('bulk-selling receipt / transfer line scale drift guard (T3)', () => {
  const schema = read('prisma', 'schema.prisma');
  const sql = flat(read('prisma', 'migrations', MIGRATION, 'migration.sql'));
  const model = (name: string): string =>
    schema.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('runs after the T2 lines migration', () => {
    expect(MIGRATION > '20261228000000_bulk_selling_lines').toBe(true);
  });

  it.each([
    ['ProcurementGoodsReceiptLine', 'procurement_goods_receipt_lines', 'gr'],
    ['BranchTransferLine', 'branch_transfer_lines', 'bt'],
  ])(
    '%s declares quantityScale (default 1) with its CHECK',
    (name, table, prefix) => {
      expect(model(name)).toMatch(/quantityScale\s+Int\s+@default\(1\)/);
      expect(sql).toContain(
        `ALTER TABLE "${table}" ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1;`,
      );
      expect(sql).toContain(
        `ALTER TABLE "${table}" ADD CONSTRAINT "${prefix}_line_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000));`,
      );
    },
  );

  it('backfills lines written for an already-bulk product from their stock movements', () => {
    expect(sql).toContain(
      `UPDATE "procurement_goods_receipt_lines" l SET "quantityScale" = 1000`,
    );
    expect(sql).toContain(`m."groupType" = 'PURCHASE_RECEIPT'`);
    expect(sql).toContain(
      `UPDATE "branch_transfer_lines" l SET "quantityScale" = 1000`,
    );
    expect(sql).toContain(`m."type" = 'TRANSFER_OUT'`);
  });
});
