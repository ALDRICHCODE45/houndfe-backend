/**
 * move-sale / T1 (doc 79 §1, §5, §6) — migration drift guard (fs only): the
 * invariants of 20270113000000_move_sale and the schema they mirror. The
 * database behaviour (labels exist, CHECKs accept / reject) is proven against
 * PostgreSQL in sale-moves.integration.spec.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const raw = fs.readFileSync(
  path.join(
    process.cwd(),
    'prisma/migrations/20270113000000_move_sale/migration.sql',
  ),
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
const block = (kind: 'enum' | 'model', name: string): string => {
  const match = new RegExp(`^${kind} ${name} \\{([\\s\\S]*?)^\\}`, 'm').exec(
    schema,
  );
  if (!match) throw new Error(`${kind} ${name} not found`);
  return match[1].replace(/\/\/.*$/gm, '');
};

describe('move-sale migration (T1)', () => {
  it('bounds its locks', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it('documents the failed-deploy recovery and a rollback', () => {
    expect(raw).toContain(
      'prisma migrate resolve --rolled-back 20270113000000_move_sale',
    );
    expect(raw).toContain('-- Rollback');
    expect(raw).toContain('DROP TABLE "sale_moves";');
  });

  it.each([
    `ALTER TYPE "SaleStatus" ADD VALUE IF NOT EXISTS 'MOVED';`,
    `ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'SALE_MOVE_RETURN';`,
    `ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'SALE_MOVE_SALE';`,
    `ALTER TYPE "CashMovementKind" ADD VALUE IF NOT EXISTS 'SALE_MOVED_OUT';`,
    `ALTER TYPE "CashMovementKind" ADD VALUE IF NOT EXISTS 'SALE_MOVED_IN';`,
    // MOVED sales carry no debt → the generated openDebtCents is 0.
    `ALTER TABLE "sales" ADD CONSTRAINT "sales_moved_no_debt_chk" CHECK ("status"::text <> 'MOVED' OR "debtCents" = 0) NOT VALID;`,
    `ALTER TABLE "cash_movements" ADD COLUMN "afterClose" BOOLEAN DEFAULT false;`,
    `ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_after_close_kind" CHECK ("afterClose" IS NOT TRUE OR "kind"::text = 'SALE_MOVED_OUT') NOT VALID;`,
    `CONSTRAINT "sale_moves_tenants_chk" CHECK ("originTenantId" <> "targetTenantId")`,
    `CONSTRAINT "sale_moves_reason_chk" CHECK (char_length(btrim("reason")) BETWEEN 3 AND 500)`,
    `CREATE UNIQUE INDEX "sale_moves_originSaleId_key" ON "sale_moves"("originSaleId");`,
    `CREATE UNIQUE INDEX "sale_moves_targetSaleId_key" ON "sale_moves"("targetSaleId");`,
    `CREATE UNIQUE INDEX "sale_moves_originTenantId_idempotencyKey_key" ON "sale_moves"("originTenantId", "idempotencyKey");`,
    `CREATE INDEX "sale_moves_originTenantId_movedAt_idx" ON "sale_moves"("originTenantId", "movedAt");`,
    `CREATE INDEX "sale_moves_targetTenantId_movedAt_idx" ON "sale_moves"("targetTenantId", "movedAt");`,
    `CREATE INDEX "sale_moves_movedById_idx" ON "sale_moves"("movedById");`,
    // composite (tenant, id) FKs: a sale / session of another sucursal can
    // never be referenced.
    `"sale_moves_originTenantId_originSaleId_fkey" FOREIGN KEY ("originTenantId", "originSaleId") REFERENCES "sales"("tenantId", "id") ON DELETE NO ACTION`,
    `"sale_moves_targetTenantId_targetSaleId_fkey" FOREIGN KEY ("targetTenantId", "targetSaleId") REFERENCES "sales"("tenantId", "id") ON DELETE NO ACTION`,
    `"sale_moves_originTenantId_originCashSessionId_fkey" FOREIGN KEY ("originTenantId", "originCashSessionId") REFERENCES "cash_sessions"("tenantId", "id") ON DELETE NO ACTION`,
    `"sale_moves_targetTenantId_targetCashSessionId_fkey" FOREIGN KEY ("targetTenantId", "targetCashSessionId") REFERENCES "cash_sessions"("tenantId", "id") ON DELETE NO ACTION`,
    `"sale_moves_originTenantId_fkey" FOREIGN KEY ("originTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE`,
    `"sale_moves_targetTenantId_fkey" FOREIGN KEY ("targetTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE`,
    `"sale_moves_movedById_fkey" FOREIGN KEY ("movedById") REFERENCES "users"("id") ON DELETE RESTRICT`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('recreates the direction CHECK with every previous branch verbatim plus the two move branches (zero still rejected)', () => {
    expect(sql).toContain(
      `ALTER TABLE "cash_movements" DROP CONSTRAINT "cash_movements_delta_direction";`,
    );
    const check =
      /ADD CONSTRAINT "cash_movements_delta_direction" CHECK \((.*?)\) NOT VALID;/.exec(
        sql,
      );
    expect(check).not.toBeNull();
    const branches = check![1]
      .split(' OR ')
      .map((b) => b.trim().replace(/^\(|\)$/g, ''));
    expect(branches).toEqual([
      `"kind" = 'SALE_PAYMENT' AND "deltaCents" > 0`,
      `"kind" = 'SALE_CHANGE' AND "deltaCents" < 0`,
      `"kind" = 'REFUND_SETTLEMENT' AND "deltaCents" < 0`,
      `"kind" = 'CASH_IN' AND "deltaCents" > 0`,
      `"kind" = 'CASH_OUT' AND "deltaCents" < 0`,
      `"kind"::text = 'DRIVER_HANDOVER' AND "deltaCents" > 0`,
      `"kind"::text = 'SALE_MOVED_OUT' AND "deltaCents" < 0`,
      `"kind"::text = 'SALE_MOVED_IN' AND "deltaCents" > 0`,
    ]);
    // every branch is a strict inequality: a zero delta matches none
    for (const b of branches) expect(b).toMatch(/"deltaCents" [<>] 0$/);
  });

  it('never USES a label added in the same transaction (text comparisons only)', () => {
    for (const label of [
      'MOVED',
      'SALE_MOVED_OUT',
      'SALE_MOVED_IN',
      'SALE_MOVE_RETURN',
      'SALE_MOVE_SALE',
    ]) {
      const uses = sql
        .split(';')
        .filter((s) => s.includes(`'${label}'`) && !s.includes('ADD VALUE'));
      for (const statement of uses) expect(statement).toMatch(/::text/);
    }
  });

  it('does not touch the generated openDebtCents column (no table rewrite, L3)', () => {
    expect(sql).not.toMatch(/openDebtCents/);
    expect(sql).not.toMatch(/ALTER TABLE "sales" (ALTER|DROP|ADD COLUMN)/);
  });

  it('mirrors the schema: enum values, afterClose and the SaleMove model', () => {
    expect(block('enum', 'SaleStatus')).toMatch(/\bMOVED\b/);
    expect(block('enum', 'StockMovementType')).toMatch(/\bSALE_MOVE_RETURN\b/);
    expect(block('enum', 'StockMovementType')).toMatch(/\bSALE_MOVE_SALE\b/);
    expect(block('enum', 'CashMovementKind')).toMatch(/\bSALE_MOVED_OUT\b/);
    expect(block('enum', 'CashMovementKind')).toMatch(/\bSALE_MOVED_IN\b/);
    expect(block('model', 'CashMovement')).toMatch(
      /afterClose\s+Boolean\?\s+@default\(false\)/,
    );
    const model = block('model', 'SaleMove');
    expect(model).toMatch(/@@map\("sale_moves"\)/);
    expect(model).toMatch(/originSaleId\s+String\s+@unique/);
    expect(model).toMatch(/targetSaleId\s+String\?\s+@unique/);
    expect(model).toMatch(/@@unique\(\[originTenantId, idempotencyKey\]\)/);
    // not tenant-scoped: no own "tenantId" column
    expect(model).not.toMatch(/^\s*tenantId\s/m);
  });
});
