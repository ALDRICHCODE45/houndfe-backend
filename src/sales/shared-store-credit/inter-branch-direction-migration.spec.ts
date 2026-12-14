/**
 * linked-customers / T14 (S6, doc 76 §9.8) — migration drift guard (fs
 * only): the inter-branch account's source columns are renamed (the debtor of
 * a USE / REVERSAL is now the SOURCE sucursal, so "creditor…" would name the
 * wrong side). Renames only: no data rewrite, no drop.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const file = path.join(
  process.cwd(),
  'prisma/migrations/20270112000200_inter_branch_direction/migration.sql',
);
const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const sql = raw
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();
const schema = fs.readFileSync(
  path.join(process.cwd(), 'prisma/schema.prisma'),
  'utf8',
);

describe('inter-branch direction migration (T14)', () => {
  it('exists and bounds its locks', () => {
    expect(raw).not.toBe('');
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it('states that pre-existing USE / REVERSAL rows keep the old orientation', () => {
    expect(raw).toMatch(/pre-existing USE \/ REVERSAL rows/i);
    expect(raw).toMatch(/old orientation/i);
  });

  it.each([
    `ALTER TABLE "inter_branch_store_credit_movements" RENAME COLUMN "creditorCustomerId" TO "sourceCustomerId";`,
    `ALTER TABLE "inter_branch_store_credit_movements" RENAME COLUMN "creditorMovementId" TO "sourceMovementId";`,
    `RENAME CONSTRAINT "inter_branch_store_credit_movements_creditorCustomerId_fkey" TO "inter_branch_store_credit_movements_sourceCustomerId_fkey";`,
    `RENAME CONSTRAINT "inter_branch_store_credit_movements_creditorMovementId_fkey" TO "inter_branch_store_credit_movements_sourceMovementId_fkey";`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('renames only (no DROP / UPDATE / DELETE / ADD)', () => {
    expect(sql).not.toMatch(/DROP |UPDATE "|DELETE FROM| ADD /);
  });

  it('the Prisma model names the source columns', () => {
    const model = schema.slice(
      schema.indexOf('model InterBranchStoreCreditMovement {'),
    );
    const body = model.slice(0, model.indexOf('\n}'));
    expect(body).toMatch(/\bsourceCustomerId\s+String\?/);
    expect(body).toMatch(/\bsourceMovementId\s+String\?/);
    expect(body).not.toMatch(/creditorCustomerId|creditorMovementId/);
  });
});
