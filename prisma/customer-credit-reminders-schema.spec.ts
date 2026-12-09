/**
 * customer-credit / T2 (S7, S8) — migration drift guard (fs only): the
 * reminder switch and offsets on the branch settings, the two tenant-scoped
 * tracking tables (overdue alert per customer and day, reminder stage per
 * customer + due day + offset), the customer-level subject of the bot feed
 * and the open-debt index of the sweeps. Additive only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(process.cwd(), 'prisma');
const schemaText = fs.readFileSync(path.join(root, 'schema.prisma'), 'utf8');
const MIGRATION = '20261226000000_customer_credit_reminders';
const raw = fs.readFileSync(
  path.join(root, 'migrations', MIGRATION, 'migration.sql'),
  'utf8',
);
const sql = raw
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();
const block = (name: string): string =>
  schemaText.match(
    new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
  )?.[1] ?? '';

describe('customer-credit reminders migration (T2)', () => {
  it('runs after the T1 credit storage migration', () => {
    const names = fs
      .readdirSync(path.join(root, 'migrations'))
      .filter((name) => /^\d{14}_/.test(name))
      .sort();
    expect(names.indexOf(MIGRATION)).toBeGreaterThan(
      names.indexOf('20261225000000_customer_credit_storage'),
    );
  });

  it('adds the reminder switch (OFF) and the offsets ([-3, 0, 7]) to the branch settings', () => {
    const settings = block('TenantPosSettings');
    expect(settings).toMatch(
      /creditRemindersEnabled\s+Boolean\s+@default\(false\)/,
    );
    expect(settings).toMatch(
      /creditReminderOffsetsDays\s+Int\[\]\s+@default\(\[-3, 0, 7\]\)/,
    );
    expect(sql).toContain(
      `ADD COLUMN "creditRemindersEnabled" BOOLEAN NOT NULL DEFAULT false`,
    );
    expect(sql).toContain(
      `ADD COLUMN "creditReminderOffsetsDays" INTEGER[] NOT NULL DEFAULT ARRAY[-3, 0, 7]::INTEGER[]`,
    );
  });

  it('creates the two tenant-scoped tracking tables keyed for once-only writes', () => {
    expect(block('CustomerCreditOverdueAlert')).toMatch(
      /^\s*tenantId\s+String/m,
    );
    expect(block('CustomerCreditOverdueAlert')).toMatch(
      /@@id\(\[tenantId, customerId, day\]\)/,
    );
    expect(block('CustomerCreditReminderStage')).toMatch(
      /^\s*tenantId\s+String/m,
    );
    expect(block('CustomerCreditReminderStage')).toMatch(
      /@@id\(\[tenantId, customerId, dueDate, offsetDays\]\)/,
    );
    expect(sql).toContain(`CREATE TABLE "customer_credit_overdue_alerts"`);
    expect(sql).toContain(`CREATE TABLE "customer_credit_reminder_stages"`);
    expect(sql).toContain(`CHECK ("outcome" IN ('SENT', 'NO_PHONE'))`);
  });

  it('widens the feed subject to a customer-level item with its once-only index', () => {
    expect(block('ChatbotFeedItem')).toMatch(/customerId\s+String\?/);
    expect(sql).toContain(
      `CHECK (num_nonnulls("requestId", "saleId", "backorderId", "customerId") = 1)`,
    );
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "chatbot_feed_items_customer_reminder_uq"`,
    );
  });

  it('is additive only (no data rewrite, no dropped column)', () => {
    expect(sql).not.toMatch(
      /\bDROP COLUMN\b|\bDROP TABLE\b|\bUPDATE "|\bDELETE FROM\b/,
    );
    expect(sql).not.toMatch(/ALTER TYPE/);
  });
});
