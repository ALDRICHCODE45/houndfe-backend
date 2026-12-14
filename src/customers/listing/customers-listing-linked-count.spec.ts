/**
 * linked-customers / T2 (S3, doc 76 §3.2) — `GET /customers/listing` rows
 * carry `linkedBranchCount`: the OTHER branches of the customer's link group
 * (0 unlinked, 0 for a group left with one member). It is one LATERAL
 * subquery of the page statement (like `activePetsCount`), with the session
 * branch named explicitly for the customer's own member row: no per-row
 * query.
 */
import { Prisma } from '@prisma/client';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { CustomersListingReadInput } from './customer-listing.types';
import { buildListingPageSql } from './customers-listing.sql';
import { PrismaCustomersListingReader } from './prisma-customers-listing.reader';

const TENANT = 'tenant-linked-count';

const input: CustomersListingReadInput = {
  filters: {},
  sortBy: 'createdAt',
  sortOrder: 'desc',
  page: 1,
  limit: 20,
  metrics: null,
};

const pageRecord = (id: string, linkedBranchCount?: number) => ({
  id,
  firstName: 'Ana',
  lastName: null,
  businessName: null,
  phoneCountryCode: null,
  phone: null,
  email: null,
  globalPriceListId: null,
  globalPriceListName: null,
  rfc: null,
  fiscalRegime: null,
  preferredPaymentMethod: null,
  isTrusted: false,
  createdAt: new Date('2026-12-12T10:00:00.000Z'),
  addressId: null,
  addressNeighborhood: null,
  addressMunicipality: null,
  addressCity: null,
  addressState: null,
  addressZipCode: null,
  activePetsCount: 0,
  petSpecies: [],
  matchedPetName: null,
  ...(linkedBranchCount === undefined ? {} : { linkedBranchCount }),
});

function reader(rows: unknown[]) {
  const $queryRaw = jest.fn().mockResolvedValue(rows);
  const tenantPrisma = {
    getTenantId: () => TENANT,
    getClient: () => ({ $queryRaw }),
  } as unknown as TenantPrismaService;
  return { reader: new PrismaCustomersListingReader(tenantPrisma), $queryRaw };
}

describe('customers listing — linkedBranchCount (linked-customers T2, S3)', () => {
  it('selects the count from customer_link_members in the page statement, the own member row filtered by the session branch', () => {
    const sql: Prisma.Sql = buildListingPageSql(TENANT, input);
    const text = sql.text.replace(/\s+/g, ' ');

    expect(text).toContain('lk."linkedBranchCount"');
    expect(text).toMatch(
      /FROM "customer_link_members" lm JOIN "customer_link_members" gm ON gm\."groupId" = lm\."groupId" WHERE lm\."tenantId" = \$\d+ AND lm\."customerId" = pg\."id"/,
    );
    // The session tenant is a bound parameter of that subquery.
    const lmParam = Number(
      /lm\."tenantId" = \$(\d+)/.exec(text)?.[1] ?? Number.NaN,
    );
    expect(sql.values[lmParam - 1]).toBe(TENANT);
  });

  it('maps the count onto each row; 0 when the column is absent (older doubles)', async () => {
    const { reader: r, $queryRaw } = reader([
      pageRecord('a', 2),
      pageRecord('b', 0),
      pageRecord('c'),
    ]);

    const rows = await r.findPage(input);

    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect(rows.map((row) => [row.id, row.linkedBranchCount])).toEqual([
      ['a', 2],
      ['b', 0],
      ['c', 0],
    ]);
  });
});
