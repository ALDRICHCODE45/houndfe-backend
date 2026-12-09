/**
 * customer-credit / T1 — migration drift guard (fs only). Only NEW enums are
 * created (no value is added to an existing enum), so one storage migration
 * carries the enums, the branch defaults, the customer override columns and
 * the credit override audit table.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(process.cwd(), 'prisma');
const schemaText = fs.readFileSync(path.join(root, 'schema.prisma'), 'utf8');
const MIGRATION = '20261225000000_customer_credit_storage';
const sql = fs
  .readFileSync(
    path.join(root, 'migrations', MIGRATION, 'migration.sql'),
    'utf8',
  )
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();
const block = (kind: 'model' | 'enum', name: string): string =>
  schemaText.match(
    new RegExp(`${kind} ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
  )?.[1] ?? '';
const members = (name: string) =>
  block('enum', name)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('//'));

describe('customer-credit migration (T1)', () => {
  it('runs after the branch-transfer migrations', () => {
    const names = fs
      .readdirSync(path.join(root, 'migrations'))
      .filter((name) => /^\d{14}_/.test(name))
      .sort();
    expect(names.indexOf(MIGRATION)).toBeGreaterThan(
      names.indexOf('20261224000200_branch_transfer_receive'),
    );
  });

  it('creates the two policy enums with the contracted members and defaults', () => {
    expect(members('CreditOverLimitPolicy')).toEqual([
      'ALLOW',
      'WARN',
      'ALLOW_WITH_PIN',
      'BLOCK',
    ]);
    expect(members('CreditOverduePolicy')).toEqual([
      'OFF',
      'WARN',
      'ALLOW_WITH_PIN',
      'BLOCK',
    ]);
    expect(sql).toContain(
      `CREATE TYPE "CreditOverLimitPolicy" AS ENUM ('ALLOW', 'WARN', 'ALLOW_WITH_PIN', 'BLOCK');`,
    );
    expect(sql).toContain(
      `CREATE TYPE "CreditOverduePolicy" AS ENUM ('OFF', 'WARN', 'ALLOW_WITH_PIN', 'BLOCK');`,
    );
    expect(sql).not.toMatch(/ALTER TYPE/);
  });

  it('adds the branch defaults (15 days, no limit, WARN, OFF) with range checks', () => {
    const settings = block('model', 'TenantPosSettings');
    expect(settings).toMatch(/defaultCreditDays\s+Int\s+@default\(15\)/);
    expect(settings).toMatch(/defaultCreditLimitCents\s+Int\?/);
    expect(settings).toMatch(
      /creditOverLimitPolicy\s+CreditOverLimitPolicy @default\(WARN\)/,
    );
    expect(settings).toMatch(
      /creditOverduePolicy\s+CreditOverduePolicy\s+@default\(OFF\)/,
    );
    expect(sql).toContain(
      `ADD COLUMN "defaultCreditDays" INTEGER NOT NULL DEFAULT 15`,
    );
    expect(sql).toContain(`ADD COLUMN "defaultCreditLimitCents" INTEGER,`);
    expect(sql).toContain(`CHECK ("defaultCreditDays" BETWEEN 1 AND 365)`);
  });

  it('adds the nullable customer override columns (null = follow the branch)', () => {
    const customer = block('model', 'Customer');
    for (const column of [
      /creditEnabled\s+Boolean\?/,
      /creditLimitCents\s+Int\?/,
      /creditDays\s+Int\?/,
      /creditNote\s+String\?/,
    ])
      expect(customer).toMatch(column);
    expect(sql).toContain(
      `ADD COLUMN "creditEnabled" BOOLEAN, ADD COLUMN "creditLimitCents" INTEGER, ADD COLUMN "creditDays" INTEGER, ADD COLUMN "creditNote" TEXT`,
    );
  });

  it('creates the tenant-scoped audit table and is additive only', () => {
    expect(block('model', 'SaleCreditOverride')).toMatch(
      /^\s*tenantId\s+String/m,
    );
    expect(sql).toContain(`CREATE TABLE "sale_credit_overrides"`);
    expect(sql).toContain(`CHECK ("overLimit" OR "overdue")`);
    expect(sql).not.toMatch(/\bDROP\b|\bUPDATE "|\bDELETE FROM\b/);
  });
});
