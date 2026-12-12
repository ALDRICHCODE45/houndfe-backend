/**
 * linked-customers / T6 (doc 76 §5.5) — data access of the customer unlink:
 * the copies' advisory key `customer-link-source:<tenant>:<customer>`, then
 * `FOR UPDATE` on the group row (re-read until stable), the UNLINK audit
 * row, the member row removal and the dissolve of a group left with ≤ 1
 * member. Every query names its tenant explicitly.
 */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { CustomerUnlinkStore } from './customer-unlink.store';

type Sql = { sql: string; values: unknown[] };

function fakeTx(opts: { groups: Array<string | null>; members?: number }) {
  const log: string[] = [];
  let reads = 0;
  const tx = {
    log,
    $queryRaw: jest.fn((first: Sql | TemplateStringsArray, ...rest) => {
      // Prisma.sql object, or a tagged template (dissolveIfSingleton).
      const q: Sql = Array.isArray(first)
        ? { sql: first.join('?'), values: rest as unknown[] }
        : (first as Sql);
      if (q.sql.includes('pg_advisory_xact_lock')) {
        log.push(`advisory:${String(q.values[0])}`);
        return Promise.resolve([{ pg_advisory_xact_lock: '' }]);
      }
      if (q.sql.includes('customer_link_groups')) {
        log.push(`lockGroup:${String(q.values[0])}`);
        return Promise.resolve([{ id: q.values[0] }]);
      }
      throw new Error(`unexpected SQL ${q.sql}`);
    }),
    customerLinkMember: {
      findUnique: jest.fn(() => {
        const groupId =
          opts.groups[Math.min(reads, opts.groups.length - 1)] ?? null;
        reads += 1;
        log.push('readMember');
        return Promise.resolve(
          groupId
            ? {
                groupId,
                group: {
                  members: [
                    { tenantId: 't-1', customerId: 'c-1' },
                    { tenantId: 't-2', customerId: 'c-2' },
                  ],
                },
              }
            : null,
        );
      }),
      deleteMany: jest.fn<Promise<unknown>, [unknown]>(() => {
        log.push('deleteMember');
        return Promise.resolve({ count: 1 });
      }),
      count: jest.fn(() => Promise.resolve(opts.members ?? 1)),
    },
    customerLinkGroup: {
      delete: jest.fn<Promise<unknown>, [unknown]>(() => {
        log.push('deleteGroup');
        return Promise.resolve({});
      }),
    },
    customerLinkEvent: {
      create: jest.fn<Promise<unknown>, [unknown]>(() => {
        log.push('event');
        return Promise.resolve({ id: 'e-1' });
      }),
    },
  };
  return tx;
}

const store = () =>
  new CustomerUnlinkStore({
    customer: { findFirst: jest.fn() },
  } as unknown as PrismaService);

const asTx = (tx: ReturnType<typeof fakeTx>) =>
  tx as unknown as Prisma.TransactionClient;

describe('CustomerUnlinkStore (linked-customers T6)', () => {
  it('locks with the copies key format', async () => {
    const tx = fakeTx({ groups: ['g-1'] });

    await store().lockCustomer(asTx(tx), {
      tenantId: 't-1',
      customerId: 'c-1',
    });

    expect(tx.log).toEqual(['advisory:customer-link-source:t-1:c-1']);
  });

  it('locks the group row and re-reads until the membership is stable', async () => {
    // A concurrent merge moved the member from g-1 to g-2 meanwhile.
    const tx = fakeTx({ groups: ['g-1', 'g-2', 'g-2'] });

    const m = await store().lockedMembership(asTx(tx), {
      tenantId: 't-1',
      customerId: 'c-1',
    });

    expect(m).toEqual({
      groupId: 'g-2',
      members: [
        { tenantId: 't-1', customerId: 'c-1' },
        { tenantId: 't-2', customerId: 'c-2' },
      ],
    });
    expect(tx.log).toEqual([
      'readMember',
      'lockGroup:g-1',
      'readMember',
      'lockGroup:g-2',
      'readMember',
    ]);
  });

  it('null without a group (nothing locked)', async () => {
    const tx = fakeTx({ groups: [null] });

    await expect(
      store().lockedMembership(asTx(tx), {
        tenantId: 't-1',
        customerId: 'c-1',
      }),
    ).resolves.toBeNull();
    expect(tx.log).toEqual(['readMember']);
  });

  it('records UNLINK with source = target = this customer', async () => {
    const tx = fakeTx({ groups: ['g-1'] });

    await store().recordUnlink(asTx(tx), {
      groupId: 'g-1',
      actorId: 'u1',
      tenantId: 't-1',
      customerId: 'c-1',
    });

    expect(tx.customerLinkEvent.create).toHaveBeenCalledWith({
      data: {
        op: 'UNLINK',
        groupId: 'g-1',
        actorId: 'u1',
        sourceTenantId: 't-1',
        targetTenantId: 't-1',
        sourceCustomerId: 'c-1',
        targetCustomerId: 'c-1',
        fields: [],
        excludedKeys: [],
        warnings: [],
        status: 'UNLINKED',
        reason: null,
        code: null,
      },
    });
  });

  it('removes the member and dissolves a group left with one member', async () => {
    const tx = fakeTx({ groups: ['g-1'], members: 1 });

    await expect(
      store().removeMember(asTx(tx), 'g-1', {
        tenantId: 't-1',
        customerId: 'c-1',
      }),
    ).resolves.toBe(true);
    expect(tx.customerLinkMember.deleteMany).toHaveBeenCalledWith({
      where: { groupId: 'g-1', tenantId: 't-1', customerId: 'c-1' },
    });
    expect(tx.log).toEqual(['deleteMember', 'lockGroup:g-1', 'deleteGroup']);
  });

  it('keeps a group that still has two members', async () => {
    const tx = fakeTx({ groups: ['g-1'], members: 2 });

    await expect(
      store().removeMember(asTx(tx), 'g-1', {
        tenantId: 't-1',
        customerId: 'c-1',
      }),
    ).resolves.toBe(false);
    expect(tx.customerLinkGroup.delete).not.toHaveBeenCalled();
  });
});
