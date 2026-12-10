/**
 * bot-sale-cancel / T1 (S5, S6, S7) — schema + migration drift guard for
 * `20270104000000_bot_sale_cancel`. DB-free (fs only): pins what no unit mock
 * can prove (the enum and nullable column, the new cancel reason, the partial
 * unique index the feed writer's ON CONFLICT relies on, the lock and runbook
 * header).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('bot sale cancel schema + migration drift guard', () => {
  const schemaText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'schema.prisma'),
    'utf8',
  );
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'prisma',
      'migrations',
      '20270104000000_bot_sale_cancel',
      'migration.sql',
    ),
    'utf8',
  );
  const ddl = sql.replace(/^\s*--.*$/gm, '');
  const flat = ddl.replace(/\s+/g, ' ').trim();
  const block = (kind: 'model' | 'enum', name: string): string =>
    schemaText.match(
      new RegExp(`${kind} ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('sets a local lock_timeout before any DDL', () => {
    expect(ddl.trim().split(';')[0].trim()).toBe(
      "SET LOCAL lock_timeout = '5s'",
    );
  });

  it('the header names the failed-deploy runbook and a manual rollback', () => {
    expect(sql).toContain(
      'prisma migrate resolve --rolled-back 20270104000000_bot_sale_cancel',
    );
    expect(sql).toMatch(/Rollback \(manual/);
  });

  it('S6: enum SaleCancelChannel BOT | POS | SYSTEM and a nullable Sale.canceledVia (no backfill)', () => {
    expect(flat).toContain(
      `CREATE TYPE "SaleCancelChannel" AS ENUM ('BOT', 'POS', 'SYSTEM')`,
    );
    expect(flat).toContain(
      'ALTER TABLE "sales" ADD COLUMN "canceledVia" "SaleCancelChannel";',
    );
    expect(flat).not.toMatch(/UPDATE "sales"/);
    expect(block('enum', 'SaleCancelChannel').split(/\s+/)).toEqual(
      expect.arrayContaining(['BOT', 'POS', 'SYSTEM']),
    );
    expect(block('model', 'Sale')).toMatch(/canceledVia\s+SaleCancelChannel\?/);
  });

  it('S5: ChatbotRequestCancelReason gains SALE_CANCELED', () => {
    expect(flat).toContain(
      `ALTER TYPE "ChatbotRequestCancelReason" ADD VALUE 'SALE_CANCELED'`,
    );
    expect(block('enum', 'ChatbotRequestCancelReason')).toContain(
      'SALE_CANCELED',
    );
  });

  it('S7: one sale.canceled_by_staff feed item per sale (partial unique index)', () => {
    expect(flat).toContain(
      `CREATE UNIQUE INDEX "chatbot_feed_items_sale_canceled_by_staff_uq" ON "chatbot_feed_items" ("tenantId", "saleId") WHERE "type" = 'sale.canceled_by_staff';`,
    );
    expect(schemaText).toContain(
      'chatbot_feed_items_sale_canceled_by_staff_uq',
    );
  });
});
