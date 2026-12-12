/**
 * linked-customers / T5 follow-up (S7, L11) — the e-mail side of
 * `POST /customers/duplicate-check` is index-backed on real PostgreSQL:
 * the migration-only expression index
 * `customers_tenantId_email_lower_idx` ("tenantId", lower(btrim("email")))
 * WHERE "email" IS NOT NULL exists after `prisma migrate deploy`, and the
 * planner can serve the store's predicate `lower(btrim(c."email")) = $1`
 * from it (the partial predicate is implied by the strict `=`).
 */
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  disconnectIntegrationPrisma,
  integrationPrisma,
} from '../../../test/integration/reset-db';
import { DuplicateCheckStore } from './duplicate-check.store';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

const INDEX = 'customers_tenantId_email_lower_idx';

describeIfDb('customers e-mail lookup index (PostgreSQL)', () => {
  const db = () => integrationPrisma();
  const tenants: string[] = [];

  afterAll(async () => {
    if (tenants.length) {
      await db().tenant.deleteMany({ where: { id: { in: tenants } } });
    }
    await disconnectIntegrationPrisma();
  });

  it('exists with exactly the expression and partial predicate of the store', async () => {
    const rows = await db().$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
       WHERE tablename = 'customers' AND indexname = ${INDEX}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toMatch(
      /^CREATE INDEX "customers_tenantId_email_lower_idx" ON public\.customers USING btree \("tenantId", lower\(btrim\(email\)\)\) WHERE \(email IS NOT NULL\)$/,
    );
  });

  it('the planner serves the duplicate-check e-mail predicate from it', async () => {
    const plan = await db().$transaction(async (tx) => {
      // Plan choice on near-empty test tables flips with stats; forbid the
      // sequential scan so the test asserts the index is USABLE.
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      const rows = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>`
        EXPLAIN SELECT c."id" FROM "customers" c
         WHERE c."tenantId" = ${randomUUID()}
           AND lower(btrim(c."email")) = ${'roberto@mail.mx'}`;
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain(INDEX);
  });

  it('the store still finds a match with other case and spaces', async () => {
    const tenantId = randomUUID();
    await db().tenant.create({
      data: { id: tenantId, name: 'Índice', slug: `cei-${tenantId}` },
    });
    tenants.push(tenantId);
    const tag = randomUUID().slice(0, 8);
    const c = await db().customer.create({
      data: {
        tenantId,
        firstName: 'Rob',
        email: `  Roberto-${tag}@Mail.MX `,
      },
    });
    const prisma = Object.assign(
      Object.create(PrismaService.prototype) as PrismaService,
      integrationPrisma(),
    );
    const rows = await new DuplicateCheckStore(prisma).find({
      tenantIds: [tenantId],
      phonePairs: [],
      email: `roberto-${tag}@mail.mx`,
      source: null,
      excludeCustomerIds: [],
      limitPerTenant: 20,
    });
    expect(rows.map((r) => r.id)).toEqual([c.id]);
  });
});
