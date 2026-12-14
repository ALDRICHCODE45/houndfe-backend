/**
 * linked-products / T1 (S4, doc 75 §1) — dissolve rule: a group left with
 * one member (or none) is deleted. The group row is locked first so two
 * concurrent unlinks cannot both see "2 members" and leave a singleton.
 */
import type { Prisma } from '@prisma/client';
import {
  dissolveIfSingleton,
  dropSingleRowVariantKeys,
  lockLinkGroups,
  lockProductLinks,
  productLinkLockKey,
} from './product-link-groups.repository';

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

/**
 * linked-products / T10 (S13, doc 75 §6.2-§6.4) — locks of link / pair /
 * unlink. Products first (transaction advisory locks, sorted), then group
 * rows (`FOR UPDATE`, sorted by id): two concurrent links of the same pair,
 * or of overlapping groups, take the same locks in the same order.
 */
describe('link locks (doc 75 §6.2)', () => {
  const sqlOf = (call: unknown[]) => {
    const [first, ...values] = call as [
      { sql?: string; values?: unknown[] } | TemplateStringsArray,
      ...unknown[],
    ];
    if (Array.isArray(first)) {
      return { text: (first as readonly string[]).join('?'), values };
    }
    const sql = first as { sql: string; values: unknown[] };
    return { text: sql.sql, values: sql.values };
  };

  it('productLinkLockKey is the key copies already lock a source with', () => {
    expect(productLinkLockKey('t1', 'p1')).toBe('product-link-source:t1:p1');
  });

  it('lockProductLinks takes one advisory lock per product, sorted and deduped', async () => {
    const queryRaw = jest.fn(() => Promise.resolve([]));
    const tx = { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;
    await lockProductLinks(tx, [
      { tenantId: 't2', productId: 'p2' },
      { tenantId: 't1', productId: 'p9' },
      { tenantId: 't2', productId: 'p2' },
    ]);
    const calls = queryRaw.mock.calls as unknown[][];
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => sqlOf(c).values)).toEqual([
      ['product-link-source:t1:p9'],
      ['product-link-source:t2:p2'],
    ]);
    expect(sqlOf(calls[0]).text).toContain('pg_advisory_xact_lock');
  });

  it('lockLinkGroups locks the rows FOR UPDATE ordered by id, and skips an empty list', async () => {
    const queryRaw = jest.fn(() => Promise.resolve([{ id: 'g1' }]));
    const tx = { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;
    await expect(lockLinkGroups(tx, [])).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
    await expect(lockLinkGroups(tx, ['g2', 'g1', 'g2'])).resolves.toEqual([
      'g1',
    ]);
    const { text, values } = sqlOf((queryRaw.mock.calls as unknown[][])[0]);
    expect(text).toMatch(/ORDER BY "id" FOR UPDATE/);
    expect(values).toEqual(['g1', 'g2']);
  });

  it('dropSingleRowVariantKeys deletes the keys of the group left with one row', async () => {
    const executeRaw = jest.fn(() => Promise.resolve(2));
    const tx = {
      $executeRaw: executeRaw,
    } as unknown as Prisma.TransactionClient;
    await expect(dropSingleRowVariantKeys(tx, 'g1')).resolves.toBe(2);
    const { text, values } = sqlOf((executeRaw.mock.calls as unknown[][])[0]);
    expect(text).toContain('DELETE FROM "product_variant_links"');
    expect(text).toContain('= 1');
    expect(values).toEqual(['g1']);
  });
});
