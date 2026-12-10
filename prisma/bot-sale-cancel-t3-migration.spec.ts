/**
 * bot-sale-cancel / T3 (S10, S13) — schema + migration drift guard for
 * `20270106000000_bot_sale_cancel_t3`. DB-free (fs only): pins what no unit
 * mock can prove (the destination columns and their CHECKs, the settlement
 * method type swap, the partial unique index of `refund.settled`, the lock
 * and runbook headers).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const NAME = '20270106000000_bot_sale_cancel_t3';
const sql = fs.readFileSync(
  path.join(process.cwd(), 'prisma', 'migrations', NAME, 'migration.sql'),
  'utf8',
);
const flat = sql
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();
const schemaText = fs.readFileSync(
  path.join(process.cwd(), 'prisma', 'schema.prisma'),
  'utf8',
);
const block = (kind: 'model' | 'enum', name: string): string =>
  schemaText.match(
    new RegExp(`${kind} ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
  )?.[1] ?? '';

describe('bot sale cancel T3 schema + migration drift guard', () => {
  it('sets a local lock_timeout first and names the failed-deploy runbook', () => {
    expect(flat.split(';')[0].trim()).toBe("SET LOCAL lock_timeout = '5s'");
    expect(sql).toContain(`prisma migrate resolve --rolled-back ${NAME}`);
    expect(sql).toContain('Rollback');
    expect(flat).not.toContain('ADD VALUE');
  });

  it('the refund destination columns and their CHECK', () => {
    expect(flat).toContain(
      `CREATE TYPE "RefundDestinationType" AS ENUM ('BANK_TRANSFER', 'STORE_CREDIT')`,
    );
    expect(flat).toContain(
      `ADD COLUMN "destinationType" "RefundDestinationType"`,
    );
    expect(flat).toContain(`ADD CONSTRAINT "sale_refunds_destination_chk"`);
    expect(flat).toContain(`"destinationClabe" ~ '^[0-9]{18}$'`);
    const refund = block('model', 'SaleRefund');
    expect(refund).toMatch(/destinationType\s+RefundDestinationType\?/);
    expect(refund).toMatch(/destinationClabe\s+String\?/);
    expect(refund).toMatch(/destinationHolderName\s+String\?/);
  });

  it('the CANCELLATION request keeps the destination for the approval', () => {
    expect(flat).toContain(
      `ADD CONSTRAINT "sale_cancellation_requests_refund_destination_chk"`,
    );
    const wrapped = block('model', 'SaleCancellationRequest');
    expect(wrapped).toMatch(/refundDestinationType\s+RefundDestinationType\?/);
    expect(wrapped).toMatch(/refundClabe\s+String\?/);
    expect(wrapped).toMatch(/refundHolderName\s+String\?/);
  });

  it('settlement methods move to their own enum (sale tenders + BANK_TRANSFER + STORE_CREDIT)', () => {
    expect(flat).toContain(
      `ALTER COLUMN "method" TYPE "SaleRefundSettlementMethod" USING ("method"::text::"SaleRefundSettlementMethod")`,
    );
    const values = block('enum', 'SaleRefundSettlementMethod')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[A-Z_]+$/.test(line));
    const sale = block('enum', 'SalePaymentMethod')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[A-Z_]+$/.test(line));
    expect(values).toEqual(
      expect.arrayContaining([...sale, 'BANK_TRANSFER', 'STORE_CREDIT']),
    );
    expect(block('model', 'SaleRefundSettlement')).toMatch(
      /method\s+SaleRefundSettlementMethod/,
    );
  });

  it('at most one refund.settled feed item per refund', () => {
    expect(flat).toContain(
      `CREATE UNIQUE INDEX "chatbot_feed_items_refund_settled_uq" ON "chatbot_feed_items" ("tenantId", (("payload" ->> 'refundId'))) WHERE "type" = 'refund.settled'`,
    );
  });
});
