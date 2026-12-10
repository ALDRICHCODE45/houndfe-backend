/**
 * bot-sale-cancel / T2 (S9, S12) — schema + migration drift guard for
 * `20270105000000_bot_sale_cancel_t2_enums` and
 * `20270105000100_bot_sale_cancel_t2`. DB-free (fs only): pins what no unit
 * mock can prove (the enum value in its own migration, the CHECKs, the
 * wrapped link, the partial indexes the reminder sweep and the feed writer
 * rely on, the lock and runbook headers).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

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

describe('bot sale cancel T2 schema + migration drift guard', () => {
  const schemaText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'schema.prisma'),
    'utf8',
  );
  const enumsSql = read('20270105000000_bot_sale_cancel_t2_enums');
  const sql = read('20270105000100_bot_sale_cancel_t2');
  const enums = flatten(enumsSql);
  const flat = flatten(sql);
  const block = (kind: 'model' | 'enum', name: string): string =>
    schemaText.match(
      new RegExp(`${kind} ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('both set a local lock_timeout first and name the failed-deploy runbook', () => {
    for (const [text, name] of [
      [enumsSql, '20270105000000_bot_sale_cancel_t2_enums'],
      [sql, '20270105000100_bot_sale_cancel_t2'],
    ]) {
      expect(flatten(text).split(';')[0].trim()).toBe(
        "SET LOCAL lock_timeout = '5s'",
      );
      expect(text).toContain(`prisma migrate resolve --rolled-back ${name}`);
      expect(text).toContain('Rollback');
    }
  });

  it('CANCELLATION is added in its own migration (used by the next one)', () => {
    expect(enums).toContain(
      `ALTER TYPE "ChatbotRequestSubtype" ADD VALUE 'CANCELLATION'`,
    );
    expect(flat).not.toContain('ADD VALUE');
    expect(block('enum', 'ChatbotRequestSubtype')).toMatch(/\bCANCELLATION\b/);
  });

  it('the POS settings columns and their CHECKs', () => {
    expect(flat).toContain(
      `"botCancelMode" "BotCancelMode" NOT NULL DEFAULT 'INSTANT'`,
    );
    expect(flat).toContain(
      `"botCancelApprovalReminderHours" INTEGER NOT NULL DEFAULT 24`,
    );
    expect(flat).toContain(
      `CHECK ("botCancelApprovalReminderHours" BETWEEN 1 AND 168)`,
    );
    expect(flat).toContain(`"refundDeductionPercent" DECIMAL(5,2)`);
    expect(flat).toContain(
      `("refundDeductionType" <> 'PERCENT' AND "refundDeductionPercent" IS NULL)`,
    );
    const settings = block('model', 'TenantPosSettings');
    expect(settings).toMatch(
      /botCancelMode\s+BotCancelMode\s+@default\(INSTANT\)/,
    );
    expect(settings).toMatch(/refundDeductionPercent\s+Decimal\?/);
  });

  it('the refund gross / deductions / version and the history table', () => {
    expect(flat).toContain(`"deductions" JSONB NOT NULL DEFAULT '[]'`);
    expect(flat).toContain(`"version" INTEGER NOT NULL DEFAULT 1`);
    expect(flat).toContain('CREATE TABLE "sale_refund_events"');
    expect(flat).toContain(
      `FOREIGN KEY ("tenantId", "saleRefundId") REFERENCES "sale_refunds"("tenantId", "id")`,
    );
    expect(block('model', 'SaleRefund')).toMatch(/grossCents\s+Int\?/);
  });

  it('the CANCELLATION wrapped row, its tenant-consistent link and the CHECKs', () => {
    expect(flat).toContain('CREATE TABLE "sale_cancellation_requests"');
    expect(flat).toContain(
      `FOREIGN KEY ("tenantId", "saleCancellationRequestId") REFERENCES "sale_cancellation_requests"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    expect(flat).toContain(`'DISCOUNT', 'SHIPPING_CHARGE', 'CANCELLATION'))`);
    expect(flat).toContain(
      `("saleCancellationRequestId" IS NOT NULL) = ("subtype" = 'CANCELLATION')`,
    );
    expect(flat).toContain(
      `CREATE INDEX "sale_cancellation_requests_reminder_due_idx" ON "sale_cancellation_requests" ("nextReminderAt") WHERE "nextReminderAt" IS NOT NULL`,
    );
  });

  it('one sale cancel item per (request, type) — the writer ON CONFLICT DO NOTHING', () => {
    expect(flat).toContain(
      `CREATE UNIQUE INDEX "chatbot_feed_items_sale_cancel_request_uq" ON "chatbot_feed_items" ("tenantId", "type", (("payload" ->> 'requestId'))) WHERE "type" IN ('sale.cancel_approved', 'sale.cancel_rejected', 'sale.cancel_still_pending')`,
    );
  });
});
