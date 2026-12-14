/**
 * linked-customers / T5 follow-up (S7, L11) — drift guard (fs only) of the
 * migration-only expression index that serves the e-mail side of
 * `POST /customers/duplicate-check` (called debounced while typing) and of
 * the copy duplicate lookup. Prisma cannot model an expression index, so
 * this spec ties the three texts together: the migration's index
 * expression, the schema's "Migration-only" note and the store predicates.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIGRATION = '20270111000100_customer_email_lookup_index';
const INDEX = 'customers_tenantId_email_lower_idx';

const read = (...parts: string[]) =>
  fs.readFileSync(path.join(process.cwd(), ...parts), 'utf8');

const raw = read('prisma/migrations', MIGRATION, 'migration.sql');
const sql = raw
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

describe(`${MIGRATION} (migration-only expression index)`, () => {
  it('bounds its lock wait', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it('creates exactly the partial expression index on (tenantId, lower(btrim(email)))', () => {
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "${INDEX}" ON "customers"("tenantId", lower(btrim("email"))) WHERE "email" IS NOT NULL;`,
    );
    // One statement besides the lock bound: additive only.
    expect(sql.split(';').filter((s) => s.trim()).length).toBe(2);
    expect(sql).not.toMatch(/\b(DROP|ALTER|TRUNCATE|UPDATE|DELETE)\b/);
  });

  it('documents the SHARE lock, the drift rule and the rollback in its header', () => {
    expect(raw).toMatch(/SHARE lock/);
    expect(raw).toMatch(
      /Prisma's DSL cannot express an\s+(--\s+)?expression index/,
    );
    expect(raw).toContain(`prisma migrate resolve --rolled-back ${MIGRATION}`);
    expect(raw).toContain(`DROP INDEX IF EXISTS "${INDEX}";`);
  });

  it('is declared Migration-only on the Customer model (never "fixed" by a drift report)', () => {
    const schema = read('prisma', 'schema.prisma');
    const customer = schema.slice(
      schema.indexOf('model Customer {'),
      schema.indexOf('@@map("customers")'),
    );
    expect(customer).toContain(
      `Migration-only expression index (${MIGRATION})`,
    );
    expect(customer).toContain(INDEX);
    // Prisma cannot declare it: no @@index on email.
    expect(customer).not.toMatch(/@@index\(\[tenantId, email\]/);
  });

  it.each([
    'src/customer-links/duplicates/duplicate-check.store.ts',
    'src/customer-links/copies/customer-link-copy.store.ts',
  ])(
    '%s compares exactly the index expression (lower(btrim(c."email"))) so the planner can use it',
    (file) => {
      const source = read(file);
      expect(source).toContain('lower(btrim(c."email")) = ${');
      expect(source).not.toMatch(/ILIKE|mode: 'insensitive'/);
    },
  );
});
