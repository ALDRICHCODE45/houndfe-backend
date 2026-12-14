/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- Jest asymmetric matchers are typed `any`. */
/**
 * linked-customers / T12 (S6, doc 76 §9.6) — shared credit in the POS charge
 * check and the bot notice:
 *
 *  - switch off (or no real group): the SAME statements and locks as before
 *    (bit-for-bit SQL + values, compared with a service built without the
 *    shared collaborator); the only addition is the request-cached settings
 *    read;
 *  - switch on + real group: advisory locks of every member (sorted, the
 *    customer link key) BEFORE the customer row FOR NO KEY UPDATE, then the
 *    debt of the whole group; limit / days / policy of THIS sucursal;
 *  - a limit exceeded only by the combined debt → the over-limit policy; an
 *    overdue sale in another sucursal → the overdue policy;
 *  - the bot notice uses the group debt.
 */
import { Prisma } from '@prisma/client';
import { enqueueCreditBotOverLimitNotice as enqueueNotice } from '../../notifications/infrastructure/credit-notice.writer';
import { ConcurrentLockConflictError } from '../../customers/domain/concurrent-lock-conflict.error';
import { SharedMoneySettings } from '../../business-settings/shared-money-settings';
import type { BranchCreditSettings } from '../../customers/credit/customer-credit';
import { customerLockKey } from '../../customer-links/link/customer-link.store';
import { SharedCredit } from '../../customer-links/shared-money/shared-credit';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { evaluateCreditCharge } from './sale-credit-check';
import { SaleCreditService } from './sale-credit.service';

jest.mock('../../notifications/infrastructure/credit-notice.writer', () => ({
  enqueueCreditBotOverLimitNotice: jest.fn(() => Promise.resolve()),
}));
const enqueueCreditBotOverLimitNotice = enqueueNotice as unknown as jest.Mock;

const NORTE = 't-norte';
const CENTRO = 't-centro';
const CUTOFF = new Date('2026-12-12T06:00:00.000Z');
const SALE_ID = 'sale-1';

interface World {
  sharedCredit: boolean;
  members: Array<{ tenantId: string; customerId: string }>;
  saleStatus?: string;
  /** the draft's customer at the UNLOCKED read (default 'c-n') */
  draftCustomerId?: string | null;
  /** the draft's CURRENT customer (what a re-read under the lock sees) */
  currentCustomerId?: string | null;
  /** a lock statement that fails */
  failOn?: { match: string; error: Error };
  /** debt per `${tenant}:${customer}` */
  debts: Record<string, { open: number; overdue: number }>;
  branch?: Partial<BranchCreditSettings>;
}

function fakeTenantPrisma(world: World) {
  const log: Array<{ kind: string; sql: Prisma.Sql }> = [];
  const client = {
    $queryRaw: jest.fn((sql: Prisma.Sql) => {
      const text = sql.sql;
      const push = (kind: string) => log.push({ kind, sql });
      if (world.failOn && text.includes(world.failOn.match)) {
        push('failed');
        return Promise.reject(world.failOn.error);
      }
      if (text.includes('"business_settings"')) {
        push('settings');
        return Promise.resolve([
          { sharedCredit: world.sharedCredit, sharedStoreCredit: false },
        ]);
      }
      if (text.includes('pg_advisory_xact_lock')) {
        push(`advisory:${String(sql.values[0])}`);
        return Promise.resolve([]);
      }
      if (text.includes('"customer_link_members"')) {
        push('members');
        return Promise.resolve(world.members);
      }
      if (text.includes('FOR NO KEY UPDATE OF c')) {
        push('lock:draft-customer');
        // legacy statement: re-reads the CURRENT customer of the sale;
        // shared path: names the id it computed the group locks for.
        const id = text.includes('"sales"')
          ? world.currentCustomerId === undefined
            ? (world.draftCustomerId ?? 'c-n')
            : world.currentCustomerId
          : (sql.values[1] as string);
        return Promise.resolve(id ? [{ id }] : []);
      }
      if (text.includes('SELECT s."customerId", s."status"')) {
        push('read:draft');
        return Promise.resolve([
          {
            customerId:
              world.draftCustomerId === undefined
                ? 'c-n'
                : world.draftCustomerId,
            status: world.saleStatus ?? 'DRAFT',
          },
        ]);
      }
      if (text.includes('FOR NO KEY UPDATE')) {
        push('lock:customer');
        return Promise.resolve([
          {
            creditEnabled: null,
            creditLimitCents: null,
            creditDays: null,
            creditNote: null,
          },
        ]);
      }
      if (text.includes('UNION ALL') || text.includes('::text AS "tenantId"')) {
        push('debt:group');
        return Promise.resolve(
          world.members.map((m) => ({
            ...m,
            openDebtCents: BigInt(
              world.debts[`${m.tenantId}:${m.customerId}`]?.open ?? 0,
            ),
            overdueDebtCents: BigInt(
              world.debts[`${m.tenantId}:${m.customerId}`]?.overdue ?? 0,
            ),
          })),
        );
      }
      push('debt:branch');
      const own = world.debts[`${NORTE}:c-n`] ?? { open: 0, overdue: 0 };
      return Promise.resolve([
        {
          openDebtCents: BigInt(own.open),
          overdueDebtCents: BigInt(own.overdue),
        },
      ]);
    }),
    tenantPosSettings: {
      findUnique: jest.fn(() => {
        log.push({ kind: 'branch-settings', sql: Prisma.sql`` });
        return Promise.resolve({
          defaultCreditDays: 15,
          defaultCreditLimitCents: 1000,
          creditOverLimitPolicy: 'BLOCK',
          creditOverduePolicy: 'OFF',
          ...world.branch,
        });
      }),
    },
  };
  const tenantPrisma = {
    getTenantId: () => NORTE,
    getClient: () => client,
  } as unknown as TenantPrismaService;
  return { tenantPrisma, log, kinds: () => log.map((e) => e.kind) };
}

function services(world: World) {
  const shared = fakeTenantPrisma(world);
  const legacy = fakeTenantPrisma(world);
  const settings = new SharedMoneySettings({} as PrismaService);
  return {
    shared,
    legacy,
    withShared: new SaleCreditService(
      shared.tenantPrisma,
      new SharedCredit(settings),
    ),
    without: new SaleCreditService(legacy.tenantPrisma),
  };
}

/** The statements that are not the settings read, as comparable text. */
const nonSettings = (log: Array<{ kind: string; sql: Prisma.Sql }>) =>
  log
    .filter((e) => e.kind !== 'settings')
    .map((e) => ({ kind: e.kind, sql: e.sql.sql, values: e.sql.values }));

const LINKED = [
  { tenantId: CENTRO, customerId: 'c-c' },
  { tenantId: NORTE, customerId: 'c-n' },
];
const sortedLocks = [
  customerLockKey(NORTE, 'c-n'),
  customerLockKey(CENTRO, 'c-c'),
]
  .sort()
  .map((k) => `advisory:${k}`);

describe('unchanged path (switch off, or no real group)', () => {
  it('switch off, linked customer: lockDraftCustomer runs the same lock statement', async () => {
    const world: World = { sharedCredit: false, members: LINKED, debts: {} };
    const s = services(world);
    await s.withShared.lockDraftCustomer(SALE_ID);
    await s.without.lockDraftCustomer(SALE_ID);
    const expected = nonSettings(s.legacy.log);
    expect(expected.map((e) => e.kind)).toEqual(['lock:draft-customer']);
    expect(nonSettings(s.shared.log)).toEqual(expected);
    expect(s.shared.kinds()).toEqual(['settings', 'lock:draft-customer']);
  });

  it('switch on, customer in no group: no advisory lock; the row lock names the customer read from the draft', async () => {
    const s = services({ sharedCredit: true, members: [], debts: {} });
    await expect(s.withShared.lockDraftCustomer(SALE_ID)).resolves.toBe('c-n');
    expect(s.shared.kinds()).toEqual([
      'settings',
      'read:draft',
      'members',
      'lock:draft-customer',
    ]);
    const lock = s.shared.log.find((e) => e.kind === 'lock:draft-customer')!;
    expect(lock.sql.values).toEqual([NORTE, 'c-n']);
    expect(lock.sql.sql).not.toContain('"sales"');
  });

  it.each([
    ['switch off, linked customer', { sharedCredit: false, members: LINKED }],
    ['switch on, customer in no group', { sharedCredit: true, members: [] }],
    [
      'switch on, a group of one (dissolved)',
      { sharedCredit: true, members: [{ tenantId: NORTE, customerId: 'c-n' }] },
    ],
  ])(
    '%s: lockForCharge = same customer lock + same per-branch debt read + same numbers',
    async (_l, w) => {
      const world: World = {
        ...w,
        debts: {
          [`${NORTE}:c-n`]: { open: 300, overdue: 0 },
          [`${CENTRO}:c-c`]: { open: 900, overdue: 50 },
        },
      };
      const s = services(world);
      const a = await s.withShared.lockForCharge('c-n', CUTOFF);
      const b = await s.without.lockForCharge('c-n', CUTOFF);
      expect(a).toEqual(b);
      expect(a).toMatchObject({ openDebtCents: 300, overdueDebtCents: 0 });
      expect(
        nonSettings(s.shared.log).filter((e) => e.kind !== 'members'),
      ).toEqual(nonSettings(s.legacy.log));
      expect(s.shared.kinds().some((k) => k.startsWith('advisory:'))).toBe(
        false,
      );
      if (!world.sharedCredit) {
        expect(s.shared.kinds()).toEqual([
          'settings',
          'lock:customer',
          'debt:branch',
          'branch-settings',
        ]);
      }
    },
  );

  it('switch off: the bot notice reads the per-branch debt as before', async () => {
    enqueueCreditBotOverLimitNotice.mockClear();
    const world: World = {
      sharedCredit: false,
      members: LINKED,
      debts: {
        [`${NORTE}:c-n`]: { open: 300, overdue: 0 },
        [`${CENTRO}:c-c`]: { open: 900, overdue: 0 },
      },
    };
    const s = services(world);
    const reasons = await s.withShared.noticeBotSale(botInput(500));
    expect(reasons).toEqual([]);
    expect(s.shared.kinds()).toEqual([
      'settings',
      'debt:branch',
      'branch-settings',
    ]);
  });
});

describe('shared credit on + real group', () => {
  it('lockDraftCustomer (charge of a DRAFT): advisory locks of every member, sorted, BEFORE the customer row lock', async () => {
    const s = services({ sharedCredit: true, members: LINKED, debts: {} });
    await s.withShared.lockDraftCustomer(SALE_ID);
    expect(s.shared.kinds()).toEqual([
      'settings',
      'read:draft',
      'members',
      ...sortedLocks,
      'members',
      'lock:draft-customer',
    ]);
    // the row lock names the SAME customer the group locks were computed
    // for (never a re-read of the sale's customer)
    const lock = s.shared.log.find((e) => e.kind === 'lock:draft-customer')!;
    expect(lock.sql.sql).toContain('FOR NO KEY UPDATE OF c');
    expect(lock.sql.sql).not.toContain('"sales"');
    expect(lock.sql.values).toEqual([NORTE, 'c-n']);
  });

  it('the draft customer changed after the group locks: the row lock still names the first customer, so the charge mismatch check (retryable 409) fires before any other group lock', async () => {
    const s = services({
      sharedCredit: true,
      members: LINKED,
      currentCustomerId: 'c-y',
      debts: {},
    });
    // c-n is returned (not c-y): SalesService compares it with the sale's
    // customer under the sale lock and aborts (see
    // charge-customer-lock-order.spec.ts) — c-y's row and group are never
    // locked under c-n's group locks.
    await expect(s.withShared.lockDraftCustomer(SALE_ID)).resolves.toBe('c-n');
    const lock = s.shared.log.find((e) => e.kind === 'lock:draft-customer')!;
    expect(lock.sql.values).toEqual([NORTE, 'c-n']);
    expect(s.shared.log.some((e) => e.sql.values.includes('c-y'))).toBe(false);
  });

  it('the draft had no customer at the unlocked read: no row lock, null (a customer assigned meanwhile is the mismatch 409)', async () => {
    const s = services({
      sharedCredit: true,
      members: LINKED,
      draftCustomerId: null,
      currentCustomerId: 'c-y',
      debts: {},
    });
    await expect(s.withShared.lockDraftCustomer(SALE_ID)).resolves.toBeNull();
    expect(s.shared.kinds()).toEqual(['settings', 'read:draft']);
  });

  it.each([
    [
      'deadlock (P2010 40P01) on the customer row lock',
      'FOR NO KEY UPDATE OF c',
      new Prisma.PrismaClientKnownRequestError('deadlock detected', {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code: '40P01' },
      }),
    ],
    [
      'serialization failure (40001) on the customer row lock',
      'FOR NO KEY UPDATE OF c',
      new Prisma.PrismaClientKnownRequestError(
        'could not serialize access due to concurrent update',
        { code: 'P2010', clientVersion: 'test', meta: { code: '40001' } },
      ),
    ],
    [
      'deadlock on a group advisory lock',
      'pg_advisory_xact_lock',
      new Prisma.PrismaClientUnknownRequestError(
        'ERROR: deadlock detected (SQLSTATE 40P01)',
        { clientVersion: 'test' },
      ),
    ],
  ])(
    'lockDraftCustomer: a %s is the retryable 409',
    async (_l, match, error) => {
      const s = services({
        sharedCredit: true,
        members: LINKED,
        debts: {},
        failOn: { match, error },
      });
      await expect(
        s.withShared.lockDraftCustomer(SALE_ID),
      ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
    },
  );

  it('lockForCharge: a serialization failure (40001) on the customer row lock is the retryable 409', async () => {
    const s = services({
      sharedCredit: true,
      members: LINKED,
      debts: {},
      failOn: {
        match: 'SELECT "creditEnabled"',
        error: new Prisma.PrismaClientKnownRequestError(
          'could not serialize access',
          { code: 'P2010', clientVersion: 'test', meta: { code: '40001' } },
        ),
      },
    });
    await expect(
      s.withShared.lockForCharge('c-n', CUTOFF),
    ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
  });

  it('lockDraftCustomer of a CONFIRMED sale (cancel paths): no group lock', async () => {
    const s = services({
      sharedCredit: true,
      members: LINKED,
      saleStatus: 'CONFIRMED',
      debts: {},
    });
    await s.withShared.lockDraftCustomer(SALE_ID);
    expect(s.shared.kinds()).toEqual([
      'settings',
      'read:draft',
      'lock:draft-customer',
    ]);
  });

  it('lockForCharge: group locks (sorted) → customer FOR NO KEY UPDATE → group debt; totals in the snapshot', async () => {
    const s = services({
      sharedCredit: true,
      members: LINKED,
      debts: {
        [`${NORTE}:c-n`]: { open: 300, overdue: 0 },
        [`${CENTRO}:c-c`]: { open: 600, overdue: 0 },
      },
    });
    const snapshot = await s.withShared.lockForCharge('c-n', CUTOFF);
    expect(s.shared.kinds()).toEqual([
      'settings',
      'members',
      ...sortedLocks,
      'members',
      'lock:customer',
      'debt:group',
      'branch-settings',
    ]);
    expect(snapshot).toMatchObject({
      openDebtCents: 900,
      overdueDebtCents: 0,
      credit: { limitCents: 1000, source: 'BRANCH' },
    });
  });

  it('a limit exceeded only by the combined debt applies THIS sucursal over-limit policy (BLOCK)', async () => {
    const debts = {
      [`${NORTE}:c-n`]: { open: 0, overdue: 0 },
      [`${CENTRO}:c-c`]: { open: 800, overdue: 0 },
    };
    const on = services({ sharedCredit: true, members: LINKED, debts });
    const snapshot = await on.withShared.lockForCharge('c-n', CUTOFF);
    expect(() =>
      evaluateCreditCharge({ ...snapshot, requestedCents: 500 }),
    ).toThrow(
      expect.objectContaining({
        code: 'CREDIT_LIMIT_EXCEEDED',
        details: expect.objectContaining({
          openDebtCents: 800,
          limitCents: 1000,
          availableCents: 200,
          pinOverrideAllowed: false,
        }),
      }),
    );

    const off = services({ sharedCredit: false, members: LINKED, debts });
    const own = await off.withShared.lockForCharge('c-n', CUTOFF);
    expect(evaluateCreditCharge({ ...own, requestedCents: 500 })).toEqual({
      warning: null,
      pinReasons: [],
    });
  });

  it('ALLOW_WITH_PIN: the combined debt asks for the PIN', async () => {
    const s = services({
      sharedCredit: true,
      members: LINKED,
      branch: { creditOverLimitPolicy: 'ALLOW_WITH_PIN' },
      debts: { [`${CENTRO}:c-c`]: { open: 800, overdue: 0 } },
    });
    const snapshot = await s.withShared.lockForCharge('c-n', CUTOFF);
    expect(evaluateCreditCharge({ ...snapshot, requestedCents: 500 })).toEqual({
      warning: null,
      pinReasons: ['OVER_LIMIT'],
    });
  });

  it('an overdue sale in another sucursal applies THIS sucursal overdue policy', async () => {
    const s = services({
      sharedCredit: true,
      members: LINKED,
      branch: { creditOverduePolicy: 'BLOCK', defaultCreditLimitCents: null },
      debts: { [`${CENTRO}:c-c`]: { open: 200, overdue: 200 } },
    });
    const snapshot = await s.withShared.lockForCharge('c-n', CUTOFF);
    expect(snapshot.overdueDebtCents).toBe(200);
    expect(() =>
      evaluateCreditCharge({ ...snapshot, requestedCents: 100 }),
    ).toThrow(expect.objectContaining({ code: 'CREDIT_OVERDUE' }));
  });

  it('the bot notice uses the group debt (never refuses)', async () => {
    enqueueCreditBotOverLimitNotice.mockClear();
    const s = services({
      sharedCredit: true,
      members: LINKED,
      debts: {
        [`${NORTE}:c-n`]: { open: 300, overdue: 0 },
        [`${CENTRO}:c-c`]: { open: 600, overdue: 0 },
      },
    });
    const reasons = await s.withShared.noticeBotSale(botInput(500));
    expect(reasons).toEqual(['OVER_LIMIT']);
    expect(s.shared.kinds()).toEqual([
      'settings',
      'members',
      'debt:group',
      'branch-settings',
    ]);
    expect(enqueueCreditBotOverLimitNotice).toHaveBeenCalledWith(
      expect.anything(),
      NORTE,
      expect.objectContaining({
        openDebtCents: 1400,
        requestedCents: 500,
        limitCents: 1000,
      }),
    );
  });
});

function botInput(requestedCents: number) {
  return {
    customer: {
      id: 'c-n',
      firstName: 'Ana',
      lastName: null,
      creditEnabled: null,
      creditLimitCents: null,
      creditDays: null,
      creditNote: null,
    },
    saleId: 'bot-sale',
    folio: 'F-1',
    requestedCents,
    overdueBefore: CUTOFF,
  };
}
