/**
 * branch-transfers read gaps — schema + migration drift guard of the link
 * provenance (`linkedFromTransferId`) and the destination names frozen on the
 * received lines. DB-free (fs only); the behaviour is proven by
 * `src/transfers/transfers.integration.spec.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIGRATION = '20261231000000_branch_transfer_read_gaps';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const flat = (text: string) =>
  text
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('branch transfer read gaps drift guard', () => {
  const schema = read('prisma', 'schema.prisma');
  const sql = flat(read('prisma', 'migrations', MIGRATION, 'migration.sql'));
  const model = (name: string): string =>
    schema.match(
      new RegExp(`model ${name}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm'),
    )?.[1] ?? '';

  it('runs after every earlier migration', () => {
    const names = fs
      .readdirSync(path.join(process.cwd(), 'prisma', 'migrations'), {
        withFileTypes: true,
      })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(names).toContain(MIGRATION);
    expect(MIGRATION > '20261230000100_receipt_payment_void_storage').toBe(
      true,
    );
  });

  it('links keep the transfer that saved them (nullable, no FK)', () => {
    expect(model('BranchTransferProductLink')).toMatch(
      /linkedFromTransferId\s+String\?/,
    );
    expect(sql).toContain(
      'ALTER TABLE "branch_transfer_product_links" ADD COLUMN "linkedFromTransferId" TEXT;',
    );
    expect(sql).not.toMatch(/FOREIGN KEY|REFERENCES/);
  });

  it('lines freeze the destination product / variant names (nullable)', () => {
    const line = model('BranchTransferLine');
    expect(line).toMatch(/destinationProductName\s+String\?/);
    expect(line).toMatch(/destinationVariantName\s+String\?/);
    expect(sql).toContain(
      'ALTER TABLE "branch_transfer_lines" ADD COLUMN "destinationProductName" TEXT, ADD COLUMN "destinationVariantName" TEXT;',
    );
  });

  it('is additive only', () => {
    expect(sql).not.toMatch(/\b(DROP|UPDATE|DELETE|NOT NULL)\b/);
  });
});
