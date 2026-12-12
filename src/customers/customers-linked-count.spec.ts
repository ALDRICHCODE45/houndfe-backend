/**
 * linked-customers / T2 (S3, doc 76 §3.2) — every `GET /customers` item
 * carries `linkedBranchCount`: the number of OTHER branches in the
 * customer's link group. 0 when unlinked; a group left with one member (a
 * deleted customer cascades its member row without dissolving the group)
 * also reads 0.
 *
 * The count rides on the page's own customer query (a relation include
 * through the composite (tenantId, customerId) FK), so a list never costs
 * one query per customer.
 */
import { CustomersService } from './customers.service';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';

const now = new Date('2026-12-12T10:00:00.000Z');

function row(
  id: string,
  members: number | null,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    firstName: `Cliente ${id}`,
    lastName: null,
    phoneCountryCode: null,
    phone: null,
    email: null,
    globalPriceListId: null,
    comments: null,
    preferredPaymentMethod: null,
    isTrusted: false,
    businessName: null,
    fiscalZipCode: null,
    rfc: null,
    fiscalRegime: null,
    billingStreet: null,
    billingExteriorNumber: null,
    billingInteriorNumber: null,
    billingZipCode: null,
    billingNeighborhood: null,
    billingMunicipality: null,
    billingCity: null,
    billingState: null,
    createdAt: now,
    updatedAt: now,
    globalPriceList: null,
    addresses: [],
    linkMember: members === null ? null : { group: { _count: { members } } },
    ...extra,
  };
}

function service(rows: unknown[]) {
  const findMany = jest.fn().mockResolvedValue(rows);
  const client = {
    customer: { findMany },
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'b' }]),
  };
  const tenantPrisma = {
    getTenantId: jest.fn().mockReturnValue('tenant-1'),
    getClient: jest.fn().mockReturnValue(client),
  };
  const svc = new CustomersService(
    {} as never,
    {} as PrismaService,
    tenantPrisma as unknown as TenantPrismaService,
  );
  return { svc, findMany };
}

const LINK_COUNT_INCLUDE = {
  select: { group: { select: { _count: { select: { members: true } } } } },
};

describe('CustomersService.findAll — linkedBranchCount (linked-customers T2, S3)', () => {
  it('is 0 for an unlinked customer and N-1 for a group of N branches', async () => {
    const { svc } = service([row('a', null), row('b', 3), row('c', 2)]);

    const rows = await svc.findAll();

    expect(rows.map((r) => [r.id, r.linkedBranchCount])).toEqual([
      ['a', 0],
      ['b', 2],
      ['c', 1],
    ]);
  });

  it('reads a group left with a single member as unlinked (0)', async () => {
    const { svc } = service([row('solo', 1)]);

    const [only] = await svc.findAll();

    expect(only.linkedBranchCount).toBe(0);
  });

  it('never exposes the raw link relation on the item', async () => {
    const { svc } = service([row('a', 2)]);

    const [item] = await svc.findAll();

    expect(item).not.toHaveProperty('linkMember');
  });

  it('loads the count in the page query itself, with and without search (no per-customer query)', async () => {
    const plain = service([row('a', 2), row('b', null)]);
    await plain.svc.findAll();
    expect(plain.findMany).toHaveBeenCalledTimes(1);
    const [args] = plain.findMany.mock.calls[0] as [
      { include: { linkMember: unknown } },
    ];
    expect(args.include.linkMember).toEqual(LINK_COUNT_INCLUDE);

    const searched = service([row('b', 3, { pets: [] })]);
    const [item] = await searched.svc.findAll('cliente');
    expect(searched.findMany).toHaveBeenCalledTimes(1);
    const [searchArgs] = searched.findMany.mock.calls[0] as [
      { include: { linkMember: unknown } },
    ];
    expect(searchArgs.include.linkMember).toEqual(LINK_COUNT_INCLUDE);
    expect(item.linkedBranchCount).toBe(2);
  });
});
