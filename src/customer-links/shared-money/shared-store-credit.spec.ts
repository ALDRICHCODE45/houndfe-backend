/**
 * linked-customers / T13a (S6, doc 76 §9.7) — the locks and refusals of a
 * cross-branch store credit use: switch, group membership of the source
 * sucursal, then ONE lock order for every money path — the advisory keys of
 * the whole group (sorted, like the 5a credit check) BEFORE the customer
 * rows (session + sources, sorted by tenant, customer), and those before the
 * sale (the caller's next lock). Cancellation locks the parts it restores
 * the same way, whatever the switch or the group says today.
 */
import { Prisma } from '@prisma/client';
import type {
  RawSqlClient,
  SharedMoneySettings,
} from '../../business-settings/shared-money-settings';
import { ConcurrentLockConflictError } from '../../customers/domain/concurrent-lock-conflict.error';
import { customerLockKey } from '../link/customer-link.store';
import { SharedCredit } from './shared-credit';
import { SharedStoreCredit } from './shared-store-credit';

type Ref = { tenantId: string; customerId: string };

const NORTE: Ref = { tenantId: 't-norte', customerId: 'c-n' };
const CENTRO: Ref = { tenantId: 't-centro', customerId: 'c-c' };
const SUR: Ref = { tenantId: 't-sur', customerId: 'c-s' };
const ALTO: Ref = { tenantId: 't-alto', customerId: 'c-a' };

function fakeClient(
  groups: Ref[][],
  balances: Record<string, number> = {},
  fail?: Error,
) {
  const log: string[] = [];
  let groupReads = 0;
  const client = {
    $queryRaw: jest.fn((sql: Prisma.Sql) => {
      const text = sql.sql;
      if (text.includes('pg_advisory_xact_lock')) {
        log.push(`advisory:${String(sql.values[0])}`);
        if (fail) return Promise.reject(fail);
        return Promise.resolve([]);
      }
      if (text.includes('"customer_link_members"')) {
        log.push('members');
        const rows = groups[Math.min(groupReads, groups.length - 1)];
        groupReads += 1;
        return Promise.resolve(rows);
      }
      if (text.includes('FOR NO KEY UPDATE')) {
        const [customerId, tenantId] = sql.values as string[];
        log.push(`row:${tenantId}:${customerId}`);
        const balance = balances[`${tenantId}:${customerId}`];
        return Promise.resolve(balance === undefined ? [] : [{ balance }]);
      }
      log.push(`other:${text}`);
      return Promise.resolve([]);
    }),
  };
  return { client: client as unknown as RawSqlClient, log };
}

function service(sharedStoreCredit: boolean) {
  const settings = {
    read: jest.fn(() =>
      Promise.resolve({ sharedStoreCredit, sharedCredit: false }),
    ),
  } as unknown as SharedMoneySettings;
  return new SharedStoreCredit(settings, new SharedCredit(settings));
}

const key = (r: Ref) => customerLockKey(r.tenantId, r.customerId);
const all = { [`${NORTE.tenantId}:c-n`]: 100, 't-centro:c-c': 5000 };

describe('SharedStoreCredit.lockSources (charge, abono, collection)', () => {
  it('switch off → 422 SHARED_STORE_CREDIT_DISABLED before any lock', async () => {
    const { client, log } = fakeClient([[NORTE, CENTRO]], all);
    await expect(
      service(false).lockSources(client, NORTE, ['t-centro']),
    ).rejects.toMatchObject({ code: 'SHARED_STORE_CREDIT_DISABLED' });
    expect(log).toEqual([]);
  });

  it('customer in no real group → 422 STORE_CREDIT_SOURCE_NOT_LINKED {tenantId}', async () => {
    const { client } = fakeClient([[NORTE]], all);
    await expect(
      service(true).lockSources(client, NORTE, ['t-centro']),
    ).rejects.toMatchObject({
      code: 'STORE_CREDIT_SOURCE_NOT_LINKED',
      details: { tenantId: 't-centro', details: { tenantId: 't-centro' } },
    });
  });

  it('a source sucursal without a linked customer → 422 STORE_CREDIT_SOURCE_NOT_LINKED; no customer row locked', async () => {
    const { client, log } = fakeClient([[NORTE, CENTRO]], all);
    await expect(
      service(true).lockSources(client, NORTE, ['t-centro', 't-sur']),
    ).rejects.toMatchObject({
      code: 'STORE_CREDIT_SOURCE_NOT_LINKED',
      details: { tenantId: 't-sur' },
    });
    expect(log.filter((l) => l.startsWith('row:'))).toEqual([]);
  });

  it('group advisory keys (every member, sorted) → customer rows (session + sources, sorted) and the source balances', async () => {
    const group = [ALTO, CENTRO, NORTE, SUR];
    const { client, log } = fakeClient([group], {
      't-norte:c-n': 0,
      't-centro:c-c': 5000,
      't-alto:c-a': 700,
    });
    const sources = await service(true).lockSources(client, NORTE, [
      't-centro',
      't-alto',
    ]);
    expect(sources).toEqual([
      { tenantId: 't-alto', customerId: 'c-a', balanceCents: 700 },
      { tenantId: 't-centro', customerId: 'c-c', balanceCents: 5000 },
    ]);
    const advisory = log.filter((l) => l.startsWith('advisory:'));
    expect(advisory).toEqual(
      group
        .map(key)
        .sort()
        .map((k) => `advisory:${k}`),
    );
    const rows = log.filter((l) => l.startsWith('row:'));
    expect(rows).toEqual([
      'row:t-alto:c-a',
      'row:t-centro:c-c',
      'row:t-norte:c-n',
    ]);
    // every advisory lock before the first row lock
    expect(log.lastIndexOf(advisory.at(-1)!)).toBeLessThan(
      log.indexOf(rows[0]),
    );
  });

  it('a member that joined between the read and the locks → retryable 409; a deadlock while locking → retryable 409', async () => {
    const grown = fakeClient(
      [
        [CENTRO, NORTE],
        [CENTRO, NORTE, SUR],
      ],
      all,
    );
    await expect(
      service(true).lockSources(grown.client, NORTE, ['t-centro']),
    ).rejects.toBeInstanceOf(ConcurrentLockConflictError);

    const deadlock = fakeClient(
      [[CENTRO, NORTE]],
      all,
      new Prisma.PrismaClientKnownRequestError('deadlock detected', {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code: '40P01' },
      }),
    );
    await expect(
      service(true).lockSources(deadlock.client, NORTE, ['t-centro']),
    ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
  });

  it('a source customer row that no longer exists → 422 STORE_CREDIT_SOURCE_NOT_LINKED', async () => {
    const { client } = fakeClient([[CENTRO, NORTE]], { 't-norte:c-n': 0 });
    await expect(
      service(true).lockSources(client, NORTE, ['t-centro']),
    ).rejects.toMatchObject({
      code: 'STORE_CREDIT_SOURCE_NOT_LINKED',
      details: { tenantId: 't-centro' },
    });
  });
});

describe('SharedStoreCredit.lockForRestore (cancellation)', () => {
  it('ignores the switch and the group: advisory keys of the sale customer + every source (sorted), then the rows (sorted)', async () => {
    const { client, log } = fakeClient([[]], {
      't-norte:c-n': 0,
      't-centro:c-c': 0,
    });
    await service(false).lockForRestore(client, NORTE, [CENTRO, CENTRO]);
    expect(log.filter((l) => l.startsWith('advisory:'))).toEqual(
      [key(CENTRO), key(NORTE)].sort().map((k) => `advisory:${k}`),
    );
    expect(log.filter((l) => l.startsWith('row:'))).toEqual([
      'row:t-centro:c-c',
      'row:t-norte:c-n',
    ]);
    expect(log).not.toContain('members');
  });

  it('nothing to restore → no lock at all; a sale without customer locks only the sources', async () => {
    const none = fakeClient([[]]);
    await service(true).lockForRestore(none.client, NORTE, []);
    expect(none.log).toEqual([]);

    const noCustomer = fakeClient([[]], { 't-centro:c-c': 0 });
    await service(true).lockForRestore(noCustomer.client, null, [CENTRO]);
    expect(noCustomer.log).toEqual([
      `advisory:${key(CENTRO)}`,
      'row:t-centro:c-c',
    ]);
  });
});
