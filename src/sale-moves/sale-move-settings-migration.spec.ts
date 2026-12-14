/**
 * move-sale / T4 (L23) — drift guard (fs only) of
 * 20270113000300_move_sale_settings: the per-branch setting
 * `saleMove.closedTillCorrectionMaxDays` is a nullable column of
 * tenant_pos_settings, default 30 (null = no limit), bounded by a CHECK.
 * The database behaviour is proven in sale-moves-reads.integration.spec.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const NAME = '20270113000300_move_sale_settings';
const raw = fs.readFileSync(
  path.join(process.cwd(), `prisma/migrations/${NAME}/migration.sql`),
  'utf8',
);
const sql = raw
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();
const schema = fs.readFileSync(
  path.join(process.cwd(), 'prisma/schema.prisma'),
  'utf8',
);
const block = (name: string): string => {
  const match = new RegExp(`^model ${name} \\{([\\s\\S]*?)^\\}`, 'm').exec(
    schema,
  );
  if (!match) throw new Error(`model ${name} not found`);
  return match[1].replace(/\/\/.*$/gm, '');
};

describe('move-sale settings migration (T4, L23)', () => {
  it('bounds its locks and documents recovery and rollback', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
    expect(raw).toContain(`prisma migrate resolve --rolled-back ${NAME}`);
    expect(raw).toContain('-- Rollback');
  });

  it('adds the nullable column with default 30 and a 0..3650 CHECK', () => {
    expect(sql).toContain(
      'ALTER TABLE "tenant_pos_settings" ADD COLUMN "saleMoveClosedTillCorrectionMaxDays" INTEGER DEFAULT 30;',
    );
    expect(sql).toContain(
      'CHECK ("saleMoveClosedTillCorrectionMaxDays" IS NULL OR "saleMoveClosedTillCorrectionMaxDays" BETWEEN 0 AND 3650)',
    );
    expect(sql).not.toMatch(/NOT NULL/);
  });

  it('the schema declares it nullable with default 30', () => {
    expect(block('TenantPosSettings')).toMatch(
      /saleMoveClosedTillCorrectionMaxDays\s+Int\?\s+@default\(30\)/,
    );
  });
});
