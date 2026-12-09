/**
 * branch-transfers / T1 — migration drift guard (fs only). The enum values go
 * in their own migration (PostgreSQL forbids using a value added in the same
 * transaction); the storage migration creates the cross-tenant transfer
 * tables, the per-tenant settings and the command records.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(process.cwd(), 'prisma');
const schemaText = fs.readFileSync(path.join(root, 'schema.prisma'), 'utf8');
const read = (name: string): string =>
  fs
    .readFileSync(path.join(root, 'migrations', name, 'migration.sql'), 'utf8')
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
const model = (name: string): string =>
  schemaText.match(
    new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
  )?.[1] ?? '';

describe('branch-transfers migrations (T1)', () => {
  const enums = read('20261224000000_branch_transfer_enums');
  const storage = read('20261224000100_branch_transfer_storage');

  it('adds only the transfer movement and group values, before the storage', () => {
    expect(enums).toBe(
      [
        `ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_OUT';`,
        `ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_IN';`,
        `ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_OUT_REVERSAL';`,
        `ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_SHORTAGE_RETURN';`,
        `ALTER TYPE "StockMovementGroupType" ADD VALUE IF NOT EXISTS 'TRANSFER';`,
      ].join(' '),
    );
    expect(
      '20261224000100_branch_transfer_storage' >
        '20261224000000_branch_transfer_enums',
    ).toBe(true);
    expect(
      '20261224000000_branch_transfer_enums' >
        '20261223000200_reserved_stock_shortage',
    ).toBe(true);
  });

  it('creates the four tables with the source/destination guard and tenant FKs', () => {
    for (const table of [
      'branch_transfers',
      'branch_transfer_lines',
      'branch_transfer_settings',
      'branch_transfer_commands',
    ])
      expect(storage).toContain(`CREATE TABLE "${table}"`);
    expect(storage).toContain(
      `CONSTRAINT "bt_distinct_tenants_check" CHECK ("sourceTenantId" <> "destTenantId")`,
    );
    expect(storage).toContain(
      `CREATE UNIQUE INDEX "bt_folio_key" ON "branch_transfers"("sourceTenantId", "folio");`,
    );
    expect(storage).toContain(`"folioPrefix" TEXT NOT NULL DEFAULT 'T'`);
    expect(storage).toContain(`"staleDays" INTEGER NOT NULL DEFAULT 3`);
    expect(storage).not.toMatch(/\bDROP\b|\bUPDATE "|\bDELETE FROM\b/);
  });

  it('keeps the transfer header without a single tenantId (cross-tenant row)', () => {
    expect(model('BranchTransfer')).not.toMatch(/^\s*tenantId\s/m);
    expect(model('BranchTransfer')).toMatch(/^\s*sourceTenantId\s+String/m);
    expect(model('BranchTransfer')).toMatch(/^\s*destTenantId\s+String/m);
    expect(model('BranchTransferSettings')).toMatch(
      /^\s*tenantId\s+String @id/m,
    );
    expect(model('BranchTransferCommand')).toMatch(/^\s*tenantId\s+String/m);
  });
});

describe('branch-transfers migrations (T2)', () => {
  const receive = read('20261224000200_branch_transfer_receive');

  it('runs after the T1 storage and is additive only', () => {
    expect(
      '20261224000200_branch_transfer_receive' >
        '20261224000100_branch_transfer_storage',
    ).toBe(true);
    expect(receive).not.toMatch(/\bDROP\b|\bUPDATE "|\bDELETE FROM\b/);
  });

  it('adds the receipt / resolution columns with their guards and the link table', () => {
    for (const column of [
      'destinationProductId',
      'destinationVariantId',
      'receivedQuantity',
      'surplusNote',
      'receiveWarnings',
      'shortageResolution',
      'shortageReason',
      'shortageResolvedAt',
      'shortageResolvedByActorId',
      'shortageResolvedByDisplayName',
    ])
      expect(receive).toContain(`ADD COLUMN "${column}"`);
    expect(receive).toContain('CONSTRAINT "bt_line_received_check"');
    expect(receive).toContain('CONSTRAINT "bt_line_resolution_check"');
    expect(receive).toContain('CREATE TABLE "branch_transfer_product_links"');
    expect(receive).toContain(
      'CONSTRAINT "bt_link_pk" PRIMARY KEY ("tenantId","sourceTenantId","sourceProductId","sourceVariantKey")',
    );
    expect(model('BranchTransferProductLink')).toMatch(
      /^\s*tenantId\s+String/m,
    );
  });
});
