/**
 * linked-customers / T15 (risk item 2, cross-tenant PII reads) — the
 * compare reads of CustomerDecisionStore name their tenant explicitly in
 * every query (the root client is not tenant-scoped), never filter out
 * archived customers, never select money / isTrusted / sale amounts, and
 * read one side in at most two queries (no N+1).
 */
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { CustomerDecisionStore } from './customer-decisions.store';

const CUSTOMER = {
  firstName: 'Roberto',
  lastName: 'Pérez',
  phoneCountryCode: '52',
  phone: '5512345678',
  email: 'roberto@mail.mx',
  rfc: 'PERR800101AB1',
  createdAt: new Date('2026-01-02T03:04:05.000Z'),
  tenant: { name: 'Norte' },
  addresses: [
    {
      street: 'Juárez',
      exteriorNumber: '10',
      neighborhood: 'Centro',
      city: 'Puebla',
      state: 'Puebla',
      zipCode: '72000',
    },
  ],
  _count: { pets: 3 },
};

function setup(customer: unknown = CUSTOMER, lastPurchase: Date | null = null) {
  const prisma = {
    customer: { findFirst: jest.fn(() => Promise.resolve(customer)) },
    sale: {
      aggregate: jest.fn(() =>
        Promise.resolve({ _max: { confirmedAt: lastPurchase } }),
      ),
    },
  };
  const store = new CustomerDecisionStore(prisma as unknown as PrismaService);
  return { prisma, store };
}

const MONEY_OR_TRUST =
  /cents|amount|total|balance|credit|debt|isTrusted|paid|price/i;

const allKeys = (value: unknown): string[] =>
  value && typeof value === 'object' && !(value instanceof Date)
    ? Object.entries(value).flatMap(([k, v]) => [k, ...allKeys(v)])
    : [];

describe('CustomerDecisionStore.compareSide', () => {
  it('detail: one customer query (oldest address, ACTIVE pets count) + one sale aggregate, all filtered by the tenant; archived not filtered', async () => {
    const { prisma, store } = setup(
      CUSTOMER,
      new Date('2026-12-01T10:00:00.000Z'),
    );
    expect(
      await store.compareSide({ tenantId: 'norte', customerId: 'n1' }, true),
    ).toEqual({
      customerName: 'Roberto Pérez',
      branchName: 'Norte',
      detail: {
        phoneCountryCode: '52',
        phone: '5512345678',
        email: 'roberto@mail.mx',
        rfc: 'PERR800101AB1',
        createdAt: new Date('2026-01-02T03:04:05.000Z'),
        firstAddress: CUSTOMER.addresses[0],
        petsCount: 3,
        lastPurchaseAt: new Date('2026-12-01T10:00:00.000Z'),
      },
    });
    expect(prisma.customer.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.sale.aggregate).toHaveBeenCalledTimes(1);

    const q = (prisma.customer.findFirst.mock.calls[0] as unknown[])[0] as {
      where: Record<string, unknown>;
      select: Record<string, unknown> & {
        addresses: { where: unknown; orderBy: unknown; take: number };
        _count: { select: { pets: { where: unknown } } };
      };
    };
    expect(q.where).toEqual({ id: 'n1', tenantId: 'norte' });
    expect(q.select.addresses.where).toEqual({ tenantId: 'norte' });
    expect(q.select.addresses.orderBy).toEqual([
      { createdAt: 'asc' },
      { id: 'asc' },
    ]);
    expect(q.select.addresses.take).toBe(1);
    expect(q.select._count.select.pets.where).toEqual({
      tenantId: 'norte',
      status: 'ACTIVE',
    });
    expect(allKeys(q.select).filter((k) => MONEY_OR_TRUST.test(k))).toEqual([]);
    expect(allKeys(q.select)).not.toContain('archivedAt');

    expect(prisma.sale.aggregate).toHaveBeenCalledWith({
      where: { tenantId: 'norte', customerId: 'n1', status: 'CONFIRMED' },
      _max: { confirmedAt: true },
    });
  });

  it('no address → firstAddress null; no confirmed sale → lastPurchaseAt null', async () => {
    const { store } = setup({
      ...CUSTOMER,
      addresses: [],
      _count: { pets: 0 },
    });
    const r = await store.compareSide(
      { tenantId: 'norte', customerId: 'n1' },
      true,
    );
    expect(r?.detail).toMatchObject({
      firstAddress: null,
      petsCount: 0,
      lastPurchaseAt: null,
    });
  });

  it('NONE side: name + branch only, one query, no sale read, no contact fields selected', async () => {
    const { prisma, store } = setup({
      firstName: 'Beto',
      lastName: null,
      tenant: { name: 'Norte' },
    });
    expect(
      await store.compareSide({ tenantId: 'norte', customerId: 'n1' }, false),
    ).toEqual({ customerName: 'Beto', branchName: 'Norte', detail: null });
    expect(prisma.sale.aggregate).not.toHaveBeenCalled();
    const q = (prisma.customer.findFirst.mock.calls[0] as unknown[])[0] as {
      where: unknown;
      select: Record<string, unknown>;
    };
    expect(q.where).toEqual({ id: 'n1', tenantId: 'norte' });
    expect(Object.keys(q.select).sort()).toEqual(
      ['firstName', 'lastName', 'tenant'].sort(),
    );
  });

  it('missing customer → null', async () => {
    const { store } = setup(null);
    expect(
      await store.compareSide({ tenantId: 'norte', customerId: 'n1' }, true),
    ).toBeNull();
  });
});
