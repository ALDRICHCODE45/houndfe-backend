/**
 * linked-customers / T7 (S4, doc 76 §5.2) — onDuplicate LINK removes every
 * PENDING decision among the customers of the resulting group (not only the
 * copied pair's), in the link transaction, with one statement (same as
 * CustomerLinkStore.removePendingAmong). DISTINCT decisions stay.
 */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { CustomerLinkCopyStore } from './customer-link-copy.store';

function fakeTx(opts: {
  groups: Record<string, string | null>;
  members: Array<{ tenantId: string; customerId: string }>;
}) {
  const calls: string[] = [];
  const queryRaw = jest.fn<Promise<unknown[]>, [Prisma.Sql]>((sql) => {
    calls.push(
      /DELETE FROM "customer_pair_decisions"/.test(sql.sql)
        ? 'removePending'
        : 'lock',
    );
    return Promise.resolve([]);
  });
  const tx = {
    $queryRaw: queryRaw,
    customerLinkMember: {
      findUnique: jest.fn(
        (args: {
          where: {
            tenantId_customerId?: { tenantId: string; customerId: string };
          };
        }) => {
          const key = args.where.tenantId_customerId;
          if (!key) return Promise.resolve(null);
          const g = opts.groups[`${key.tenantId}:${key.customerId}`];
          return Promise.resolve(g ? { groupId: g } : null);
        },
      ),
      findMany: jest.fn(() => {
        calls.push('members');
        return Promise.resolve(opts.members);
      }),
      create: jest.fn(() => {
        calls.push('addMember');
        return Promise.resolve({});
      }),
      updateMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
    customerLinkGroup: {
      create: jest.fn(() => Promise.resolve({ id: 'new-group' })),
      delete: jest.fn(() => Promise.resolve({})),
    },
    customerLinkEvent: {
      create: jest.fn(() => Promise.resolve({ id: 'e1' })),
      updateMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
    customerPairDecision: {
      deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
  };
  const tenantPrisma = {
    isInTransaction: () => true,
    getClient: () => tx,
  } as unknown as TenantPrismaService;
  return {
    store: new CustomerLinkCopyStore({} as PrismaService, tenantPrisma),
    tx,
    queryRaw,
    calls,
  };
}

describe('CustomerLinkCopyStore.linkExistingInTx — PENDING decisions', () => {
  it('joining a group: ONE statement removes the PENDING decisions among every member of the resulting group (DISTINCT untouched)', async () => {
    const { store, tx, queryRaw, calls } = fakeTx({
      groups: { 'centro:c1': null, 'norte:n1': 'g1' },
      members: [
        { tenantId: 'norte', customerId: 'n1' },
        { tenantId: 'sur', customerId: 's1' },
        { tenantId: 'centro', customerId: 'c1' },
      ],
    });

    const out = await store.linkExistingInTx({
      actorId: 'actor',
      source: { tenantId: 'centro', id: 'c1' },
      targetTenantId: 'norte',
      targetCustomerId: 'n1',
    });

    expect(out).toEqual({ groupId: 'g1', eventId: 'e1' });
    expect(tx.customerLinkMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1' } }),
    );
    // Members are read after the join, then the decisions removed.
    expect(calls.filter((c) => c !== 'lock')).toEqual([
      'addMember',
      'members',
      'removePending',
    ]);
    const removes = queryRaw.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /DELETE FROM "customer_pair_decisions"/.test(sql.sql));
    expect(removes).toHaveLength(1);
    const sql = removes[0];
    expect(sql.sql).toMatch(/"status" = 'PENDING'/);
    expect(sql.sql).not.toMatch(/DISTINCT/);
    expect(sql.sql).toMatch(/\("tenantAId", "customerAId"\) IN/);
    expect(sql.sql).toMatch(/\("tenantBId", "customerBId"\) IN/);
    const set = ['norte', 'n1', 'sur', 's1', 'centro', 'c1'];
    expect(sql.values).toEqual([...set, ...set]);
    expect(tx.customerPairDecision.deleteMany).not.toHaveBeenCalled();
  });

  it('merging two groups: the statement covers the members of both (read from the surviving group)', async () => {
    const { store, tx, queryRaw } = fakeTx({
      groups: { 'centro:c1': 'mine', 'norte:n1': 'theirs' },
      members: [
        { tenantId: 'centro', customerId: 'c1' },
        { tenantId: 'sur', customerId: 's1' },
        { tenantId: 'norte', customerId: 'n1' },
        { tenantId: 'oeste', customerId: 'o1' },
      ],
    });
    // Tenants of each group for the conflict check.
    tx.customerLinkMember.findMany
      .mockImplementationOnce(() =>
        Promise.resolve([
          { tenantId: 'centro', customerId: 'c1' },
          { tenantId: 'sur', customerId: 's1' },
        ]),
      )
      .mockImplementationOnce(() =>
        Promise.resolve([
          { tenantId: 'norte', customerId: 'n1' },
          { tenantId: 'oeste', customerId: 'o1' },
        ]),
      );

    const out = await store.linkExistingInTx({
      actorId: 'actor',
      source: { tenantId: 'centro', id: 'c1' },
      targetTenantId: 'norte',
      targetCustomerId: 'n1',
    });

    expect(out.groupId).toBe('mine');
    const removes = queryRaw.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /DELETE FROM "customer_pair_decisions"/.test(sql.sql));
    expect(removes).toHaveLength(1);
    const set = ['centro', 'c1', 'sur', 's1', 'norte', 'n1', 'oeste', 'o1'];
    expect(removes[0].values).toEqual([...set, ...set]);
  });
});
