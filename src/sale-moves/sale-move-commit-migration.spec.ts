/**
 * move-sale / T2 (phase-1 verify L2, L3) — drift guard (fs only) of
 * 20270113000100_move_sale_commit: cash_movements."afterClose" becomes
 * NOT NULL (default false kept, no table rewrite) and sale_moves gets the
 * session indexes the till reads need. The database behaviour is proven in
 * sale-moves-commit.integration.spec.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const NAME = '20270113000100_move_sale_commit';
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

describe('move-sale commit migration (T2)', () => {
  it('bounds its locks and documents recovery and rollback', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
    expect(raw).toContain(`prisma migrate resolve --rolled-back ${NAME}`);
    expect(raw).toContain('-- Rollback');
  });

  it.each([
    // Defensive backfill (no row is NULL: the column default is false).
    `UPDATE "cash_movements" SET "afterClose" = false WHERE "afterClose" IS NULL;`,
    `ALTER TABLE "cash_movements" ALTER COLUMN "afterClose" SET DEFAULT false, ALTER COLUMN "afterClose" SET NOT NULL;`,
    `CREATE INDEX "sale_moves_originCashSessionId_idx" ON "sale_moves"("originCashSessionId");`,
    `CREATE INDEX "sale_moves_targetCashSessionId_idx" ON "sale_moves"("targetCashSessionId");`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('never rewrites a table (no type change, no volatile default)', () => {
    expect(sql).not.toMatch(/ALTER COLUMN "afterClose" TYPE/);
    expect(sql).not.toMatch(/ADD COLUMN/);
  });

  it('mirrors the schema', () => {
    expect(block('CashMovement')).toMatch(
      /afterClose\s+Boolean\s+@default\(false\)/,
    );
    const model = block('SaleMove');
    expect(model).toMatch(/@@index\(\[originCashSessionId\]\)/);
    expect(model).toMatch(/@@index\(\[targetCashSessionId\]\)/);
  });
});

describe('move-sale negative stock migration (T2, S6)', () => {
  const NEG = '20270113000200_move_sale_negative_stock';
  const negRaw = fs.readFileSync(
    path.join(process.cwd(), `prisma/migrations/${NEG}/migration.sql`),
    'utf8',
  );
  const negSql = negRaw
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

  it('bounds its locks and documents recovery and rollback', () => {
    expect(negSql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
    expect(negRaw).toContain(`prisma migrate resolve --rolled-back ${NEG}`);
    expect(negRaw).toContain('-- Rollback');
  });

  it('recreates the balance CHECK: the old rule, or SALE_MOVE_SALE, or an increase, or a stocked variant', () => {
    expect(negSql).toContain(
      `ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_balance_check";`,
    );
    const check =
      /ADD CONSTRAINT "stock_movements_balance_check" CHECK \( (.*?) \) NOT VALID;/.exec(
        negSql,
      );
    expect(check).not.toBeNull();
    expect(check![1].split(' OR ')).toEqual([
      `("balanceAfter" >= 0 AND "productBalanceAfter" >= 0)`,
      `"type"::text = 'SALE_MOVE_SALE'`,
      `"delta" > 0`,
      `("balanceAfter" >= 0 AND "bucketKind" = 'VARIANT')`,
    ]);
  });

  it('touches nothing else', () => {
    const statements = negSql
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(3);
  });
});
