/**
 * linked-customers / T12 (S6, doc 76 §9.6) — the group side of shared
 * credit: which customers count, the ordered advisory locks of a charge and
 * the group debt (same definition as customerSalesMetricsSql, explicit
 * tenant / customer pairs).
 */
import { Prisma } from '@prisma/client';
import { customerSalesMetricsSql } from '../../customers/listing/customer-sales-metrics.sql';
import { ConcurrentLockConflictError } from '../../customers/domain/concurrent-lock-conflict.error';
import type {
  RawSqlClient,
  SharedMoneySettings,
} from '../../business-settings/shared-money-settings';
import { customerLockKey } from '../link/customer-link.store';
import { SharedCredit } from './shared-credit';

const CUTOFF = new Date('2026-12-12T06:00:00.000Z');
type Ref = { tenantId: string; customerId: string };

/** Fake client: records every statement; group reads answer `groups[i]`. */
function fakeClient(groups: Ref[][], debts: unknown[] = []) {
  const log: Array<{ kind: string; sql: Prisma.Sql }> = [];
  let groupReads = 0;
  const client = {
    $queryRaw: jest.fn((sql: Prisma.Sql) => {
      const text = sql.sql;
      if (text.includes('pg_advisory_xact_lock')) {
        log.push({ kind: `lock:${String(sql.values[0])}`, sql });
        return Promise.resolve([]);
      }
      if (text.includes('"customer_link_members"')) {
        log.push({ kind: 'members', sql });
        const rows = groups[Math.min(groupReads, groups.length - 1)];
        groupReads += 1;
        return Promise.resolve(rows);
      }
      log.push({ kind: 'debt', sql });
      return Promise.resolve(debts);
    }),
  };
  return {
    client: client as unknown as RawSqlClient & { $queryRaw: jest.Mock },
    log,
    kinds: () => log.map((e) => e.kind),
  };
}

const settings = (sharedCredit: boolean) =>
  ({
    read: jest.fn(() =>
      Promise.resolve({ sharedCredit, sharedStoreCredit: false }),
    ),
  }) as unknown as SharedMoneySettings & { read: jest.Mock };

const NORTE: Ref = { tenantId: 't-norte', customerId: 'c-n' };
const CENTRO: Ref = { tenantId: 't-centro', customerId: 'c-c' };
const SUR: Ref = { tenantId: 't-sur', customerId: 'c-s' };
const sorted = (refs: Ref[]) =>
  refs.map((r) => customerLockKey(r.tenantId, r.customerId)).sort();

describe('SharedCredit.lockGroupFor (charge locks)', () => {
  it('switch off: null and NO statement at all (per-branch path)', async () => {
    const f = fakeClient([[NORTE, CENTRO]]);
    const shared = new SharedCredit(settings(false));
    await expect(
      shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
    ).resolves.toBeNull();
    expect(f.client.$queryRaw).not.toHaveBeenCalled();
  });

  it('switch on, customer in no group (or a group of one): null after one read, no lock', async () => {
    for (const rows of [[], [NORTE]]) {
      const f = fakeClient([rows]);
      const shared = new SharedCredit(settings(true));
      await expect(
        shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
      ).resolves.toBeNull();
      expect(f.kinds()).toEqual(['members']);
    }
  });

  it('switch on, real group: advisory locks of EVERY member in sorted key order (the link key), then a re-read confirms the group', async () => {
    const f = fakeClient([[CENTRO, NORTE, SUR]]);
    const shared = new SharedCredit(settings(true));
    const members = await shared.lockGroupFor(
      f.client,
      NORTE.tenantId,
      NORTE.customerId,
    );
    expect(members).toEqual([CENTRO, NORTE, SUR]);
    expect(f.kinds()).toEqual([
      'members',
      ...sorted([NORTE, CENTRO, SUR]).map((k) => `lock:${k}`),
      'members',
    ]);
    // same key format as linking / copies / unlink (customerLockKey)
    expect(sorted([NORTE])[0]).toBe('customer-link-source:t-norte:c-n');
    // the members read names the customer explicitly
    expect(f.log[0].sql.values).toEqual([NORTE.tenantId, NORTE.customerId]);
  });

  it('a member that joined between the read and the locks aborts with the retryable 409: no lock is ever taken out of sorted order', async () => {
    // SUR's key may sort BEFORE keys already held: locking it now could
    // deadlock with a writer that takes the group keys in order.
    const f = fakeClient([
      [CENTRO, NORTE],
      [CENTRO, NORTE, SUR],
    ]);
    const shared = new SharedCredit(settings(true));
    await expect(
      shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
    ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
    expect(f.kinds()).toEqual([
      'members',
      ...sorted([NORTE, CENTRO]).map((k) => `lock:${k}`),
      'members',
    ]);
  });

  it('a member that left meanwhile: the re-read (subset of the locked keys) is the group, no further lock', async () => {
    const f = fakeClient([
      [CENTRO, NORTE, SUR],
      [CENTRO, NORTE],
    ]);
    const shared = new SharedCredit(settings(true));
    await expect(
      shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
    ).resolves.toEqual([CENTRO, NORTE]);
    expect(f.kinds()).toEqual([
      'members',
      ...sorted([NORTE, CENTRO, SUR]).map((k) => `lock:${k}`),
      'members',
    ]);
  });

  it.each([
    [
      'raw-query deadlock (P2010 40P01)',
      new Prisma.PrismaClientKnownRequestError('deadlock detected', {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code: '40P01' },
      }),
    ],
    [
      'serialization failure (P2010 40001)',
      new Prisma.PrismaClientKnownRequestError(
        'could not serialize access due to concurrent update',
        { code: 'P2010', clientVersion: 'test', meta: { code: '40001' } },
      ),
    ],
    [
      'write conflict (P2034)',
      new Prisma.PrismaClientKnownRequestError('write conflict', {
        code: 'P2034',
        clientVersion: 'test',
      }),
    ],
    [
      'unknown request error (deadlock)',
      new Prisma.PrismaClientUnknownRequestError(
        'ERROR: deadlock detected (SQLSTATE 40P01)',
        { clientVersion: 'test' },
      ),
    ],
  ])(
    'a %s while taking the group locks is the retryable 409',
    async (_l, err) => {
      const f = fakeClient([[CENTRO, NORTE]]);
      f.client.$queryRaw.mockImplementation((sql: Prisma.Sql) =>
        sql.sql.includes('pg_advisory_xact_lock')
          ? Promise.reject(err)
          : Promise.resolve([CENTRO, NORTE]),
      );
      const shared = new SharedCredit(settings(true));
      await expect(
        shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
      ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
    },
  );

  it('other errors while taking the group locks pass through unchanged', async () => {
    const other = new Prisma.PrismaClientKnownRequestError('timeout', {
      code: 'P2028',
      clientVersion: 'test',
    });
    const f = fakeClient([[CENTRO, NORTE]]);
    f.client.$queryRaw.mockImplementation((sql: Prisma.Sql) =>
      sql.sql.includes('pg_advisory_xact_lock')
        ? Promise.reject(other)
        : Promise.resolve([CENTRO, NORTE]),
    );
    const shared = new SharedCredit(settings(true));
    await expect(
      shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
    ).rejects.toBe(other);
  });

  it('a group dissolved meanwhile falls back to the per-branch path (null)', async () => {
    const f = fakeClient([[CENTRO, NORTE], [NORTE]]);
    const shared = new SharedCredit(settings(true));
    await expect(
      shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
    ).resolves.toBeNull();
  });

  it('a group that never stabilizes answers the retryable 409', async () => {
    let n = 0;
    const f = fakeClient([]);
    f.client.$queryRaw.mockImplementation((sql: Prisma.Sql) => {
      if (sql.sql.includes('"customer_link_members"')) {
        n += 1;
        return Promise.resolve([
          NORTE,
          { tenantId: `t-${n}`, customerId: `c-${n}` },
        ]);
      }
      return Promise.resolve([]);
    });
    const shared = new SharedCredit(settings(true));
    await expect(
      shared.lockGroupFor(f.client, NORTE.tenantId, NORTE.customerId),
    ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
  });
});

describe('SharedCredit.groupFor (reads, no lock)', () => {
  it('off → null without statements; on + real group → members without locks', async () => {
    const off = fakeClient([[NORTE, CENTRO]]);
    await expect(
      new SharedCredit(settings(false)).groupFor(
        off.client,
        NORTE.tenantId,
        NORTE.customerId,
      ),
    ).resolves.toBeNull();
    expect(off.client.$queryRaw).not.toHaveBeenCalled();

    const on = fakeClient([[CENTRO, NORTE]]);
    await expect(
      new SharedCredit(settings(true)).groupFor(
        on.client,
        NORTE.tenantId,
        NORTE.customerId,
      ),
    ).resolves.toEqual([CENTRO, NORTE]);
    expect(on.kinds()).toEqual(['members']);
  });
});

describe('SharedCredit.debtOf (group debt)', () => {
  it('one statement: customerSalesMetricsSql per explicit (tenant, customer) pair; totals = sums', async () => {
    const f = fakeClient(
      [],
      [
        {
          tenantId: CENTRO.tenantId,
          customerId: CENTRO.customerId,
          openDebtCents: 100000n,
          overdueDebtCents: 20000n,
        },
        {
          tenantId: NORTE.tenantId,
          customerId: NORTE.customerId,
          openDebtCents: 50000n,
          overdueDebtCents: 0n,
        },
      ],
    );
    const shared = new SharedCredit(settings(true));
    const debt = await shared.debtOf(f.client, [CENTRO, NORTE], CUTOFF);
    expect(debt).toEqual({
      openDebtCents: 150000,
      overdueDebtCents: 20000,
      members: [
        { ...CENTRO, openDebtCents: 100000, overdueDebtCents: 20000 },
        { ...NORTE, openDebtCents: 50000, overdueDebtCents: 0 },
      ],
    });
    expect(f.kinds()).toEqual(['debt']);
    const sql = f.log[0].sql;
    // the SAME fragment as the customer reads, once per member, tenant bound
    for (const ref of [CENTRO, NORTE]) {
      const fragment = customerSalesMetricsSql({
        tenantId: ref.tenantId,
        customerId: Prisma.sql`${ref.customerId}`,
        overdueBefore: CUTOFF,
      });
      expect(sql.sql).toContain(fragment.sql.trim().slice(0, 40));
    }
    expect(sql.values).toEqual(
      expect.arrayContaining([
        CENTRO.tenantId,
        CENTRO.customerId,
        NORTE.tenantId,
        NORTE.customerId,
      ]),
    );
    expect(sql.sql.match(/UNION ALL/g)).toHaveLength(1);
  });

  it('a member without sales counts 0', async () => {
    const f = fakeClient([], []);
    const debt = await new SharedCredit(settings(true)).debtOf(
      f.client,
      [CENTRO, NORTE],
      CUTOFF,
    );
    expect(debt).toMatchObject({ openDebtCents: 0, overdueDebtCents: 0 });
    expect(debt.members).toEqual([
      { ...CENTRO, openDebtCents: 0, overdueDebtCents: 0 },
      { ...NORTE, openDebtCents: 0, overdueDebtCents: 0 },
    ]);
  });
});
