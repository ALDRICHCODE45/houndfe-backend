/**
 * branch-transfers zero receive — drift guard of the relaxed
 * `bt_line_received_check`: a received line names its destination product
 * only when something arrived (receivedQuantity > 0); a 0 line keeps the
 * destination null. DB-free (fs only); the behaviour is proven by
 * `src/transfers/transfers.integration.spec.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIGRATION = '20270101000000_branch_transfer_zero_receive';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');
const flat = (text: string) =>
  text
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('branch transfer zero receive drift guard', () => {
  const sql = flat(read('prisma', 'migrations', MIGRATION, 'migration.sql'));

  it('runs after every earlier migration', () => {
    const names = fs
      .readdirSync(path.join(process.cwd(), 'prisma', 'migrations'), {
        withFileTypes: true,
      })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(names).toContain(MIGRATION);
    expect(MIGRATION > '20261231000000_branch_transfer_read_gaps').toBe(true);
  });

  it('replaces bt_line_received_check with the relaxed rule in one statement', () => {
    expect(sql).toBe(
      'ALTER TABLE "branch_transfer_lines" ' +
        'DROP CONSTRAINT "bt_line_received_check", ' +
        'ADD CONSTRAINT "bt_line_received_check" CHECK ( ' +
        '("receivedQuantity" IS NULL AND "destinationProductId" IS NULL AND "destinationVariantId" IS NULL) ' +
        'OR ("receivedQuantity" > 0 AND "destinationProductId" IS NOT NULL) ' +
        'OR ("receivedQuantity" = 0 AND ("destinationProductId" IS NOT NULL OR "destinationVariantId" IS NULL)));',
    );
  });

  it('only relaxes: every row valid under the old rule stays valid', () => {
    // Old: (NULL, NULL, NULL) OR (q >= 0 AND product NOT NULL). q > 0 keeps
    // the product requirement; q = 0 accepts the old rows (product set) and
    // the new ones (no product, no variant). Nothing is backfilled.
    expect(sql).not.toMatch(/\b(UPDATE|DELETE|DROP TABLE|DROP COLUMN)\b/);
    expect(sql).not.toMatch(/NOT VALID/);
  });
});
