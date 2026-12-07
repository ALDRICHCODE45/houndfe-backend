/**
 * audit-decisions-r2 / T7 (S9, owner L4/L21) — schema + migration drift guard
 * for `20261218000000_driver_cash_custody`.
 *
 * DB-free (fs only). Pins what no unit mock can prove:
 *   - LOW-1 / R3-002: the migration fails fast on locks (`SET LOCAL
 *     lock_timeout`, the 20261111100000 pattern) — the ONLY lock protection.
 *     The CHECK is a plain ADD CONSTRAINT: Prisma runs the file in one
 *     transaction, so a NOT VALID + VALIDATE split would keep the ACCESS
 *     EXCLUSIVE lock until COMMIT anyway; the header must not promise that
 *     POS writes keep flowing;
 *   - R4-002: the header runbook names `prisma migrate resolve --rolled-back`
 *     for a failed deploy;
 *   - L21 shortfall model: a custody row is either a COLLECTION (one CASH sale
 *     payment) or a SHORTFALL (expected − received of a received handover,
 *     linked to that handover and to the entry it remains from), enforced by
 *     a CHECK, with one shortfall per source entry at most;
 *   - R4-003: the RECEIVED list has its (tenantId, status, receivedAt) index;
 *   - R3-002: user FKs stay RESTRICT (money custody keeps who held it).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('driver cash custody schema + migration drift guard (S9)', () => {
  const schemaText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'schema.prisma'),
    'utf8',
  );
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'prisma',
      'migrations',
      '20261218000000_driver_cash_custody',
      'migration.sql',
    ),
    'utf8',
  );
  const ddl = sql.replace(/^\s*--.*$/gm, '');
  const ddlFlat = ddl.replace(/\s+/g, ' ').trim();
  const model = (name: string): string =>
    schemaText.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';
  const enumMembers = (name: string): string[] =>
    (
      schemaText.match(
        new RegExp(`enum ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
      )?.[1] ?? ''
    )
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').trim())
      .filter((line) => line.length > 0);

  it('LOW-1: sets a local lock_timeout before any DDL', () => {
    const firstStatement = ddl.trim().split(';')[0].trim();
    expect(firstStatement).toBe("SET LOCAL lock_timeout = '5s'");
  });

  it('R3-002: recreates the delta-direction CHECK with a plain ADD CONSTRAINT and an honest lock note', () => {
    expect(ddlFlat).toMatch(
      /ADD CONSTRAINT "cash_movements_delta_direction" CHECK \([\s\S]*?"kind"::text = 'DRIVER_HANDOVER' AND "deltaCents" > 0\) \);/,
    );
    expect(ddlFlat).not.toContain('NOT VALID');
    expect(ddlFlat).not.toContain('VALIDATE CONSTRAINT');
    expect(sql).not.toMatch(/keep flowing/i);
    expect(sql).toMatch(/ACCESS EXCLUSIVE[\s\S]*until COMMIT/);
    expect(sql).toMatch(/lock_timeout[\s\S]*only protection/i);
  });

  it('R4-002: the header runbook names the migrate resolve step for a failed deploy', () => {
    expect(sql).toContain(
      'prisma migrate resolve --rolled-back 20261218000000_driver_cash_custody',
    );
  });

  it('L21: custody rows are COLLECTION or SHORTFALL, each with its own required links', () => {
    expect(enumMembers('DriverCashCustodyKind')).toEqual([
      'COLLECTION',
      'SHORTFALL',
    ]);
    expect(ddlFlat).toContain(
      `CREATE TYPE "DriverCashCustodyKind" AS ENUM ('COLLECTION', 'SHORTFALL');`,
    );
    expect(ddlFlat).toContain(
      `"kind" "DriverCashCustodyKind" NOT NULL DEFAULT 'COLLECTION'`,
    );
    expect(ddlFlat).toContain(`"salePaymentId" TEXT,`);
    expect(ddlFlat).toContain(
      'CONSTRAINT "driver_cash_custody_kind_shape" CHECK ( ' +
        `("kind" = 'COLLECTION' AND "salePaymentId" IS NOT NULL ` +
        `AND "originHandoverId" IS NULL AND "sourceEntryId" IS NULL) ` +
        `OR ("kind" = 'SHORTFALL' AND "salePaymentId" IS NULL ` +
        `AND "originHandoverId" IS NOT NULL AND "sourceEntryId" IS NOT NULL) )`,
    );
    expect(ddlFlat).toContain(
      'CREATE UNIQUE INDEX "driver_cash_custody_sourceEntryId_key" ON "driver_cash_custody"("sourceEntryId");',
    );
    expect(ddlFlat).toContain(
      'FOREIGN KEY ("tenantId", "originHandoverId") REFERENCES "driver_cash_handovers"("tenantId", "id") ON DELETE NO ACTION',
    );
    expect(ddlFlat).toContain(
      'FOREIGN KEY ("sourceEntryId") REFERENCES "driver_cash_custody"("id") ON DELETE NO ACTION',
    );

    const custody = model('DriverCashCustody');
    expect(custody).toMatch(/kind\s+DriverCashCustodyKind\s+@default\(COLLECTION\)/);
    expect(custody).toMatch(/salePaymentId\s+String\?\s+@unique/);
    expect(custody).toMatch(/originHandoverId\s+String\?/);
    expect(custody).toMatch(/sourceEntryId\s+String\?\s+@unique/);
  });

  it('R4-003: the RECEIVED handover list is indexed by (tenantId, status, receivedAt)', () => {
    expect(ddlFlat).toContain(
      'CREATE INDEX "driver_cash_handovers_tenantId_status_receivedAt_idx" ON "driver_cash_handovers"("tenantId", "status", "receivedAt");',
    );
    expect(model('DriverCashHandover')).toContain(
      '@@index([tenantId, status, receivedAt])',
    );
  });

  it('R3-002: every user FK stays RESTRICT and the header says why', () => {
    for (const fk of [
      'driver_cash_custody_driverUserId_fkey',
      'driver_cash_handovers_driverUserId_fkey',
      'driver_cash_handovers_receivedByUserId_fkey',
    ]) {
      expect(ddlFlat).toMatch(
        new RegExp(`"${fk}" FOREIGN KEY \\([^)]*\\) REFERENCES "users"\\("id"\\) ON DELETE RESTRICT`),
      );
    }
    expect(sql).toMatch(/RESTRICT[\s\S]*who held/i);
  });
});
