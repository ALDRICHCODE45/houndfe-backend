/**
 * linked-products / T1 (S4, doc 75 §1) — dissolve rule: a group left with
 * one member (or none) is deleted. The group row is locked first so two
 * concurrent unlinks cannot both see "2 members" and leave a singleton.
 */
import type { Prisma } from '@prisma/client';
import { dissolveIfSingleton } from './product-link-groups.repository';

function fakeTx(members: number, groupExists = true) {
  const calls: string[] = [];
  const tx = {
    $queryRaw: jest.fn(() => {
      calls.push('lock');
      return Promise.resolve(groupExists ? [{ id: 'g1' }] : []);
    }),
    productLinkMember: {
      count: jest.fn((args: unknown) => {
        calls.push(`count:${JSON.stringify(args)}`);
        return Promise.resolve(members);
      }),
    },
    productLinkGroup: {
      delete: jest.fn((args: unknown) => {
        calls.push(`delete:${JSON.stringify(args)}`);
        return Promise.resolve({ id: 'g1' });
      }),
    },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, raw: tx, calls };
}

describe('dissolveIfSingleton (doc 75 §1)', () => {
  it.each([0, 1])(
    'deletes a group left with %i member(s), after locking it',
    async (members) => {
      const { tx, calls } = fakeTx(members);
      await expect(dissolveIfSingleton(tx, 'g1')).resolves.toBe(true);
      expect(calls).toEqual([
        'lock',
        `count:${JSON.stringify({ where: { groupId: 'g1' } })}`,
        `delete:${JSON.stringify({ where: { id: 'g1' } })}`,
      ]);
    },
  );

  it.each([2, 5])('keeps a group with %i members', async (members) => {
    const { tx, raw } = fakeTx(members);
    await expect(dissolveIfSingleton(tx, 'g1')).resolves.toBe(false);
    expect(raw.productLinkGroup.delete).not.toHaveBeenCalled();
  });

  it('is a no-op for a group that no longer exists', async () => {
    const { tx, raw } = fakeTx(0, false);
    await expect(dissolveIfSingleton(tx, 'g1')).resolves.toBe(false);
    expect(raw.productLinkMember.count).not.toHaveBeenCalled();
    expect(raw.productLinkGroup.delete).not.toHaveBeenCalled();
  });
});
