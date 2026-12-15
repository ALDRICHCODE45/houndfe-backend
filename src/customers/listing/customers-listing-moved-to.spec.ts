/**
 * move-user-customer / T8 (doc 80 §4.4) — every `GET /customers/listing` row
 * carries `movedTo { tenantId, name, customerId }` (null unless the customer
 * was archived by a move), the same shape as `GET /customers`. The target
 * branch name comes from one LEFT JOIN of the page statement: no per-row
 * query.
 */
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { CustomersListingReadInput } from './customer-listing.types';
import { buildListingPageSql } from './customers-listing.sql';
import { PrismaCustomersListingReader } from './prisma-customers-listing.reader';

const TENANT = 'tenant-moved-to';

const input: CustomersListingReadInput = {
  filters: {},
  sortBy: 'createdAt',
  sortOrder: 'desc',
  page: 1,
  limit: 20,
  metrics: null,
};

const pageRecord = (id: string, moved: Record<string, unknown> = {}) => ({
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
  createdAt: new Date('2026-12-15T10:00:00.000Z'),
  addressId: null,
  addressNeighborhood: null,
  addressMunicipality: null,
  addressCity: null,
  addressState: null,
  addressZipCode: null,
  activePetsCount: 0,
  petSpecies: [],
  matchedPetName: null,
  ...moved,
});

describe('customers listing — movedTo (move-user-customer T8)', () => {
  it('selects the moved columns and joins the target branch name in the page statement', () => {
    const text = buildListingPageSql(TENANT, input).text.replace(/\s+/g, ' ');
    expect(text).toContain('pg."movedToTenantId", pg."movedToCustomerId"');
    expect(text).toContain('mt."name" AS "movedToTenantName"');
    expect(text).toContain(
      'LEFT JOIN "tenants" mt ON mt."id" = pg."movedToTenantId"',
    );
  });

  it('maps movedTo on each row; null when not moved or the columns are absent', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([
      pageRecord('moved', {
        movedToTenantId: 'norte',
        movedToCustomerId: 'c-norte',
        movedToTenantName: 'Norte',
      }),
      pageRecord('manual', {
        movedToTenantId: null,
        movedToCustomerId: null,
        movedToTenantName: null,
      }),
      pageRecord('older'),
    ]);
    const reader = new PrismaCustomersListingReader({
      getTenantId: () => TENANT,
      getClient: () => ({ $queryRaw }),
    } as unknown as TenantPrismaService);

    const rows = await reader.findPage(input);

    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect(rows.map((row) => [row.id, row.movedTo])).toEqual([
      ['moved', { tenantId: 'norte', name: 'Norte', customerId: 'c-norte' }],
      ['manual', null],
      ['older', null],
    ]);
  });
});
