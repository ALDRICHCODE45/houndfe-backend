/**
 * payment-reminders / T1 (S1-S4) — schema + migration drift guard for
 * `20261220000000_payment_reminders`. DB-free (fs only): pins what no unit
 * mock can prove (columns, defaults, CHECK, the partial indexes the sweep
 * and the feed dedup rely on, the lock and runbook header).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PAYMENT_REMINDER_OPEN_PREDICATE } from '../src/sales/payment-reminder-sweep.store';

const INDEX_PREDICATE =
  `"paymentReminderStage" < 2 AND "paymentDueAt" IS NOT NULL ` +
  `AND "status" = 'CONFIRMED' AND "channel" = 'ONLINE' ` +
  `AND "paymentStatus" = 'CREDIT' AND "paidCents" = 0 ` +
  `AND "paymentIntent" IS NULL AND "holdExpiresAt" IS NULL`;

describe('payment reminders schema + migration drift guard', () => {
  const schemaText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'schema.prisma'),
    'utf8',
  );
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'prisma',
      'migrations',
      '20261220000000_payment_reminders',
      'migration.sql',
    ),
    'utf8',
  );
  const ddl = sql.replace(/^\s*--.*$/gm, '');
  const flat = ddl.replace(/\s+/g, ' ').trim();
  const model = (name: string): string =>
    schemaText.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('sets a local lock_timeout before any DDL', () => {
    expect(ddl.trim().split(';')[0].trim()).toBe(
      "SET LOCAL lock_timeout = '5s'",
    );
  });

  it('the header names the failed-deploy runbook and a manual rollback', () => {
    expect(sql).toContain(
      'prisma migrate resolve --rolled-back 20261220000000_payment_reminders',
    );
    expect(sql).toMatch(/Rollback \(manual/);
  });

  it('S1/S4: Sale.paymentDueAt (nullable) and Sale.paymentReminderStage (default 0)', () => {
    expect(flat).toContain('ADD COLUMN "paymentDueAt" TIMESTAMP(3)');
    expect(flat).not.toMatch(/"paymentDueAt" TIMESTAMP\(3\) NOT NULL/);
    expect(flat).toContain(
      'ADD COLUMN "paymentReminderStage" INTEGER NOT NULL DEFAULT 0',
    );
    const sale = model('Sale');
    expect(sale).toMatch(/paymentDueAt\s+DateTime\?/);
    expect(sale).toMatch(/paymentReminderStage\s+Int\s+@default\(0\)/);
  });

  it('S1/S2: settings paymentDeadlineHours (48, CHECK 1..720) and paymentRemindersEnabled (false)', () => {
    expect(flat).toContain(
      'ADD COLUMN "paymentDeadlineHours" INTEGER NOT NULL DEFAULT 48',
    );
    expect(flat).toContain(
      'ADD COLUMN "paymentRemindersEnabled" BOOLEAN NOT NULL DEFAULT false',
    );
    expect(flat).toContain('CHECK ("paymentDeadlineHours" BETWEEN 1 AND 720)');
    const settings = model('ChatbotAttentionSettings');
    expect(settings).toMatch(/paymentDeadlineHours\s+Int\s+@default\(48\)/);
    expect(settings).toMatch(
      /paymentRemindersEnabled\s+Boolean\s+@default\(false\)/,
    );
  });

  it('S4: one feed item per (tenant, sale, type, kind) for sale.payment_reminder', () => {
    expect(flat).toContain(
      `CREATE UNIQUE INDEX "chatbot_feed_items_sale_payment_reminder_uq" ON "chatbot_feed_items" ("tenantId", "saleId", "type", (("payload" ->> 'kind'))) WHERE "type" = 'sale.payment_reminder'`,
    );
  });

  it('S4/R4-001: the sweep index covers only open candidates (stage < 2, deadline set, unpaid ONLINE CREDIT, no intent, no hold)', () => {
    expect(flat).toContain(
      `CREATE INDEX "sales_payment_reminder_due_idx" ON "sales" ("paymentDueAt") WHERE ${INDEX_PREDICATE}`,
    );
  });

  it('R4-001: the sweep statements repeat the index predicate exactly (so both stay on the partial index)', () => {
    expect(PAYMENT_REMINDER_OPEN_PREDICATE.replace(/\bs\./g, '')).toBe(
      INDEX_PREDICATE,
    );
  });

  it('R4-001: the index comment says rows past the deadline are closed whatever the switch', () => {
    expect(sql).toMatch(
      /closed at stage 2 by the sweep\s+--\s+whatever the switch/,
    );
  });

  it('R4-002: the header warns about the SHARE lock of CREATE INDEX on sales and why not CONCURRENTLY', () => {
    expect(sql).toMatch(/SHARE lock on "sales"/);
    expect(sql).toMatch(/CONCURRENTLY/);
    expect(sql).toMatch(/low traffic/);
  });

  it('is additive: no DROP, no backfill of paymentDueAt (D3: only new sales)', () => {
    expect(flat).not.toMatch(/\bDROP\b/);
    expect(flat).not.toMatch(/UPDATE "sales"/);
  });
});
