import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import {
  CustomerLinkStore,
  customerLockKey,
  type Tx,
} from './customer-link.store';

function fakeTx(rows: unknown[] = []) {
  const queryRaw = jest.fn<Promise<unknown[]>, [Prisma.Sql]>(() =>
    Promise.resolve(rows),
  );
  return { tx: { $queryRaw: queryRaw } as unknown as Tx, queryRaw };
}

const store = new CustomerLinkStore({} as PrismaService);
const ref = (tenantId: string, customerId: string) => ({
  tenantId,
  customerId,
});

describe('CustomerLinkStore', () => {
  it('lockCustomers takes one advisory lock per customer, keys deduplicated and sorted', async () => {
    const { tx, queryRaw } = fakeTx();
    await store.lockCustomers(tx, [
      ref('norte', 'n1'),
      ref('centro', 'c1'),
      ref('norte', 'n1'),
    ]);
    expect(queryRaw.mock.calls.map(([sql]) => sql.values)).toEqual([
      [customerLockKey('centro', 'c1')],
      [customerLockKey('norte', 'n1')],
    ]);
    expect(customerLockKey('centro', 'c1')).toBe(
      'customer-link-source:centro:c1',
    );
  });

  it('removePendingAmong: ONE statement over the member set, only PENDING, both sides in the set (either order)', async () => {
    const { tx, queryRaw } = fakeTx([{ id: 'd1', status: 'PENDING' }]);
    const removed = await store.removePendingAmong(tx, [
      ref('centro', 'c1'),
      ref('norte', 'n1'),
      ref('sur', 's1'),
      ref('sur', 's1'),
    ]);
    expect(removed).toEqual([{ id: 'd1', status: 'PENDING' }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = queryRaw.mock.calls[0][0];
    expect(sql.sql).toMatch(/DELETE FROM "customer_pair_decisions"/);
    expect(sql.sql).toMatch(/"status" = 'PENDING'/);
    expect(sql.sql).toMatch(/\("tenantAId", "customerAId"\) IN/);
    expect(sql.sql).toMatch(/\("tenantBId", "customerBId"\) IN/);
    // The pair of each removed row, for its DECISION audit row (doc 76 §7).
    expect(sql.sql).toMatch(
      /RETURNING "id", "status"::text AS "status", "tenantAId", "customerAId", "tenantBId", "customerBId"/,
    );
    // The member set, deduplicated, once per side.
    expect(sql.values).toEqual([
      'centro',
      'c1',
      'norte',
      'n1',
      'sur',
      's1',
      'centro',
      'c1',
      'norte',
      'n1',
      'sur',
      's1',
    ]);
  });

  it('removePendingAmong with fewer than two customers runs nothing', async () => {
    const { tx, queryRaw } = fakeTx();
    expect(await store.removePendingAmong(tx, [ref('centro', 'c1')])).toEqual(
      [],
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
