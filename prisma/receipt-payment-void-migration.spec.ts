/**
 * po-receiving / reversed-receipt payment — schema + migration drift guard
 * of the VOID payment status. DB-free (fs only), like
 * `bulk-selling-receiving-transfers-schema.spec.ts`. The PostgreSQL behaviour
 * (reverse OWED → VOID, the CHECK, the list filter) is proven by
 * `src/procurement/receiving/receiving.integration.spec.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ENUMS = '20261230000000_receipt_payment_void_enum';
const STORAGE = '20261230000100_receipt_payment_void_storage';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const flat = (text: string) =>
  text
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('receipt payment VOID drift guard', () => {
  const schema = read('prisma', 'schema.prisma');
  const enumsSql = flat(read('prisma', 'migrations', ENUMS, 'migration.sql'));
  const sql = flat(read('prisma', 'migrations', STORAGE, 'migration.sql'));

  it('runs after the last receiving migration, enum before storage', () => {
    expect(ENUMS > '20261229000000_bulk_selling_receiving_transfers').toBe(
      true,
    );
    expect(STORAGE > ENUMS).toBe(true);
  });

  it('declares VOID in the schema enum', () => {
    expect(schema).toMatch(
      /enum ProcurementGoodsReceiptPaymentStatus\s*\{\s*PAID\s+OWED\s+VOID\s*\}/,
    );
  });

  it('adds the value alone in its own migration (ADD VALUE cannot be used in the same transaction)', () => {
    expect(enumsSql).toBe(
      `ALTER TYPE "ProcurementGoodsReceiptPaymentStatus" ADD VALUE 'VOID';`,
    );
  });

  it('backfills already-reversed OWED receipts to VOID idempotently, before the CHECK', () => {
    const backfill =
      `UPDATE "procurement_goods_receipts" SET "paymentStatus" = 'VOID', "paymentDueDate" = NULL, ` +
      `"version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP ` +
      `WHERE "status" = 'REVERSED' AND "paymentStatus" = 'OWED';`;
    expect(sql).toContain(backfill);
    const check =
      `ALTER TABLE "procurement_goods_receipts" ADD CONSTRAINT "gr_payment_check" CHECK (` +
      `("paymentStatus" = 'OWED' OR "paymentDueDate" IS NULL) ` +
      `AND ("status" = 'ACTIVE' OR "paymentStatus" <> 'OWED') ` +
      `AND ("status" = 'REVERSED' OR "paymentStatus" <> 'VOID'));`;
    expect(sql).toContain(
      `ALTER TABLE "procurement_goods_receipts" DROP CONSTRAINT "gr_payment_check";`,
    );
    expect(sql).toContain(check);
    expect(sql.indexOf(backfill)).toBeLessThan(sql.indexOf(check));
  });
});
