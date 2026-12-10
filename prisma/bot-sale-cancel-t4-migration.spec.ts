/**
 * bot-sale-cancel / T4 (S11 store credit) — schema + migration drift guard for
 * `20270107000000_bot_sale_cancel_t4_enums` and
 * `20270107000100_bot_sale_cancel_t4`. DB-free (fs only): pins what no unit
 * mock can prove (the enum values in their own migration, the balance and
 * ledger CHECKs, the insertion-order column, the lock and runbook headers).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ENUMS = '20270107000000_bot_sale_cancel_t4_enums';
const MAIN = '20270107000100_bot_sale_cancel_t4';
const PAYOUTS = '20270107000200_bot_sale_cancel_t4_payouts';
const read = (name: string) =>
  fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'migrations', name, 'migration.sql'),
    'utf8',
  );
const flatten = (sql: string) =>
  sql
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
const enumsSql = read(ENUMS);
const mainSql = read(MAIN);
const payoutsSql = read(PAYOUTS);
const payouts = flatten(payoutsSql);
const enums = flatten(enumsSql);
const main = flatten(mainSql);
const schemaText = fs.readFileSync(
  path.join(process.cwd(), 'prisma', 'schema.prisma'),
  'utf8',
);
const block = (kind: 'model' | 'enum', name: string): string =>
  schemaText.match(
    new RegExp(`${kind} ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
  )?.[1] ?? '';
const values = (name: string) =>
  block('enum', name)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[A-Z_]+$/.test(line));

describe('bot sale cancel T4 schema + migration drift guard', () => {
  it('both migrations set a local lock_timeout first and name the failed-deploy runbook', () => {
    for (const [name, sql, flat] of [
      [ENUMS, enumsSql, enums],
      [MAIN, mainSql, main],
      [PAYOUTS, payoutsSql, payouts],
    ] as const) {
      expect(flat.split(';')[0].trim()).toBe("SET LOCAL lock_timeout = '5s'");
      expect(sql).toContain(`prisma migrate resolve --rolled-back ${name}`);
      expect(sql).toContain('Rollback');
    }
    expect(main).not.toContain('ADD VALUE');
  });

  it('STORE_CREDIT is a sale tender, added in the enum-only migration', () => {
    expect(enums).toContain(
      `ALTER TYPE "SalePaymentMethod" ADD VALUE 'STORE_CREDIT'`,
    );
    expect(values('SalePaymentMethod')).toContain('STORE_CREDIT');
    expect(enums).toContain(
      `CREATE TYPE "StoreCreditMovementType" AS ENUM ('REFUND_CREDIT', 'SALE_DEBIT', 'SALE_CANCEL_RESTORE', 'MANUAL_ADJUST', 'PAYOUT_TO_TRANSFER')`,
    );
    expect(values('StoreCreditMovementType')).toEqual([
      'REFUND_CREDIT',
      'SALE_DEBIT',
      'SALE_CANCEL_RESTORE',
      'MANUAL_ADJUST',
      'PAYOUT_TO_TRANSFER',
    ]);
  });

  it('the customer balance never goes negative (CHECK)', () => {
    expect(main).toContain(
      `ADD COLUMN "storeCreditBalanceCents" INTEGER NOT NULL DEFAULT 0`,
    );
    expect(main).toContain(
      `ADD CONSTRAINT "customers_store_credit_balance_chk" CHECK ("storeCreditBalanceCents" >= 0)`,
    );
    expect(block('model', 'Customer')).toMatch(
      /storeCreditBalanceCents\s+Int\s+@default\(0\)/,
    );
  });

  it('the append-only ledger: signed non-zero amount, balance after ≥ 0, insertion order, FKs', () => {
    expect(main).toContain(`CREATE TABLE "customer_store_credit_movements"`);
    expect(main).toContain(`"seq" SERIAL NOT NULL`);
    expect(main).toContain(
      `CONSTRAINT "customer_store_credit_movements_amount_chk" CHECK ("amountCents" <> 0)`,
    );
    expect(main).toContain(
      `CONSTRAINT "customer_store_credit_movements_balance_chk" CHECK ("balanceAfterCents" >= 0)`,
    );
    expect(main).toContain(
      `FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE`,
    );
    expect(main).toContain(
      `FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE SET NULL`,
    );
    const model = block('model', 'CustomerStoreCreditMovement');
    expect(model).toMatch(/type\s+StoreCreditMovementType/);
    expect(model).toMatch(/seq\s+Int\s+@default\(autoincrement\(\)\)/);
    expect(model).not.toMatch(/updatedAt/);
  });

  it('the refund remembers what went to store credit at creation (≤ settled)', () => {
    expect(main).toContain(
      `ADD CONSTRAINT "sale_refunds_store_credited_chk" CHECK ("storeCreditedCents" >= 0 AND "storeCreditedCents" <= "settledCents")`,
    );
    expect(block('model', 'SaleRefund')).toMatch(
      /storeCreditedCents\s+Int\s+@default\(0\)/,
    );
  });

  it('payouts: refunds without sale, origin backfilled SALE_CANCEL, CHECK per origin, customer RESTRICT', () => {
    expect(payouts).toContain(
      `CREATE TYPE "SaleRefundOrigin" AS ENUM ('SALE_CANCEL', 'STORE_CREDIT_PAYOUT')`,
    );
    expect(payouts).toContain(
      `ADD COLUMN "origin" "SaleRefundOrigin" NOT NULL DEFAULT 'SALE_CANCEL'`,
    );
    expect(payouts).toContain(`ALTER COLUMN "saleId" DROP NOT NULL`);
    expect(payouts).toContain(
      `ADD CONSTRAINT "sale_refunds_origin_chk" CHECK ( ("origin" = 'SALE_CANCEL' AND "saleId" IS NOT NULL) OR ("origin" = 'STORE_CREDIT_PAYOUT' AND "saleId" IS NULL AND "customerId" IS NOT NULL AND "destinationType" = 'BANK_TRANSFER') )`,
    );
    expect(payouts).toContain(
      `FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT`,
    );
    const refund = block('model', 'SaleRefund');
    expect(refund).toMatch(/saleId\s+String\?/);
    expect(refund).toMatch(
      /origin\s+SaleRefundOrigin\s+@default\(SALE_CANCEL\)/,
    );
    expect(refund).toMatch(/customerId\s+String\?/);
    expect(values('SaleRefundOrigin')).toEqual([
      'SALE_CANCEL',
      'STORE_CREDIT_PAYOUT',
    ]);
  });
});
