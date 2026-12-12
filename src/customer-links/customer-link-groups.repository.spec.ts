/**
 * linked-customers / T1 (S4, doc 76 §1, §2) — dissolve rule (a group left
 * with one member, or none, is deleted, after locking its row) and the
 * canonical order of a pair decision (side A = the smaller tenant id, byte
 * order, matching the migration's COLLATE "C" CHECK).
 */
import type { Prisma } from '@prisma/client';
import {
  canonicalCustomerPair,
  dissolveIfSingleton,
} from './customer-link-groups.repository';

function fakeTx(members: number, groupExists = true) {
  const calls: string[] = [];
  const tx = {
    $queryRaw: jest.fn(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join('?').replace(/\s+/g, ' ').trim();
        calls.push(`lock:${text}:${String(values)}`);
        return Promise.resolve(groupExists ? [{ id: 'g1' }] : []);
      },
    ),
    customerLinkMember: {
      count: jest.fn((args: unknown) => {
        calls.push(`count:${JSON.stringify(args)}`);
        return Promise.resolve(members);
      }),
    },
    customerLinkGroup: {
      delete: jest.fn((args: unknown) => {
        calls.push(`delete:${JSON.stringify(args)}`);
        return Promise.resolve({ id: 'g1' });
      }),
    },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, raw: tx, calls };
}

describe('dissolveIfSingleton (doc 76 §1)', () => {
  it.each([0, 1])(
    'deletes a group left with %i member(s), after locking it',
    async (members) => {
      const { tx, calls } = fakeTx(members);
      await expect(dissolveIfSingleton(tx, 'g1')).resolves.toBe(true);
      expect(calls).toEqual([
        'lock:SELECT "id" FROM "customer_link_groups" WHERE "id" = ? FOR UPDATE:g1',
        `count:${JSON.stringify({ where: { groupId: 'g1' } })}`,
        `delete:${JSON.stringify({ where: { id: 'g1' } })}`,
      ]);
    },
  );

  it.each([2, 5])('keeps a group with %i members', async (members) => {
    const { tx, raw } = fakeTx(members);
    await expect(dissolveIfSingleton(tx, 'g1')).resolves.toBe(false);
    expect(raw.customerLinkGroup.delete).not.toHaveBeenCalled();
  });

  it('is a no-op for a group that no longer exists', async () => {
    const { tx, raw } = fakeTx(0, false);
    await expect(dissolveIfSingleton(tx, 'g1')).resolves.toBe(false);
    expect(raw.customerLinkMember.count).not.toHaveBeenCalled();
    expect(raw.customerLinkGroup.delete).not.toHaveBeenCalled();
  });
});

describe('canonicalCustomerPair (doc 76 §2)', () => {
  const a = { tenantId: 't-a', customerId: 'c-9' };
  const b = { tenantId: 't-b', customerId: 'c-1' };
  const sides = {
    tenantAId: 't-a',
    customerAId: 'c-9',
    tenantBId: 't-b',
    customerBId: 'c-1',
  };

  it('orders by tenant id whatever the call order', () => {
    expect(canonicalCustomerPair(a, b)).toEqual(sides);
    expect(canonicalCustomerPair(b, a)).toEqual(sides);
  });

  it('uses byte order like COLLATE "C" (uppercase before lowercase)', () => {
    expect(
      canonicalCustomerPair(
        { tenantId: 'b', customerId: 'x' },
        { tenantId: 'B', customerId: 'y' },
      ),
    ).toMatchObject({ tenantAId: 'B', tenantBId: 'b' });
  });

  it('refuses a pair inside one branch', () => {
    expect(() =>
      canonicalCustomerPair(a, { tenantId: 't-a', customerId: 'c-2' }),
    ).toThrow('different branches');
  });
});
