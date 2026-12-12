/**
 * linked-products / T12 (S9, S14, doc 75 §8.1) — GET /products/:id/link-history
 * mapping: 404 like GET /products/:id; limit 1–50 and the cursor validated
 * (400 INVALID_ARGUMENT); newest first by (createdAt, id) with an opaque
 * cursor (equal timestamps included); keys only for APPLY / PAIR_VARIANTS;
 * product ids and names only with read:Product in that branch (membership
 * required, the session branch always); legacy rows (no product ids) only
 * from the product's current real group, with the other side's product null.
 */
import { createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type { BranchAccess, BranchAuthority } from '../branch-authority';
import { decodeHistoryCursor } from './link-history-cursor';
import { LinkHistory } from './link-history.service';
import type {
  HistoryPageQuery,
  HistoryRow,
  LinkHistoryStore,
} from './link-history.store';

const ability = (...grants: Array<[string, string]>): AppAbility =>
  createMongoAbility(
    grants.map(([action, subject]) => ({ action, subject })),
  ) as unknown as AppAbility;
const READ: BranchAccess = {
  kind: 'OK',
  ability: ability(['read', 'Product']),
};

const NAMES: Record<string, string> = {
  centro: 'Centro',
  norte: 'Norte',
  sur: 'Sur',
};

let seq = 0;
function row(over: Partial<HistoryRow> = {}): HistoryRow {
  seq += 1;
  const sourceTenantId = over.sourceTenantId ?? 'centro';
  const targetTenantId =
    over.targetTenantId === undefined ? 'norte' : over.targetTenantId;
  return {
    id: over.id ?? `e-${String(seq).padStart(3, '0')}`,
    createdAt: over.createdAt ?? new Date(Date.UTC(2026, 11, 12, 10, 0, seq)),
    groupId: 'g1',
    op: 'APPLY',
    status: 'APPLIED',
    reason: null,
    code: null,
    fields: [],
    excludedKeys: [],
    warnings: [],
    sourceProductId: 'p-centro',
    targetProductId: 'p-norte',
    actor: { id: 'u1', name: 'Ana' },
    ...over,
    sourceTenantId,
    sourceTenantName: NAMES[sourceTenantId],
    targetTenantId,
    targetTenantName: targetTenantId ? NAMES[targetTenantId] : null,
  };
}

/**
 * In-memory store with the SQL contract: rows of the product (source or
 * target side in the session branch), plus legacy rows (both product ids
 * null) of `legacyGroupId` touching the session branch; strictly after the
 * cursor; newest first by (createdAt, id); at most `take`.
 */
function fakeStore(rows: HistoryRow[], opts: { exists?: boolean } = {}) {
  const pages: HistoryPageQuery[] = [];
  const store = {
    productExists: jest.fn(() => Promise.resolve(opts.exists ?? true)),
    realGroupId: jest.fn(() => Promise.resolve<string | null>('g1')),
    page: jest.fn((q: HistoryPageQuery) => {
      pages.push(q);
      const mine = (r: HistoryRow) =>
        (r.sourceTenantId === q.tenantId &&
          r.sourceProductId === q.productId) ||
        (r.targetTenantId === q.tenantId && r.targetProductId === q.productId);
      const legacy = (r: HistoryRow) =>
        q.legacyGroupId !== null &&
        r.sourceProductId === null &&
        r.targetProductId === null &&
        r.groupId === q.legacyGroupId &&
        (r.sourceTenantId === q.tenantId || r.targetTenantId === q.tenantId);
      const desc = (a: HistoryRow, b: HistoryRow) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
      const after = (r: HistoryRow) =>
        !q.after ||
        r.createdAt.getTime() < q.after.at.getTime() ||
        (r.createdAt.getTime() === q.after.at.getTime() && r.id < q.after.id);
      return Promise.resolve(
        rows
          .filter((r) => (mine(r) || legacy(r)) && after(r))
          .sort(desc)
          .slice(0, q.take),
      );
    }),
    productNames: jest.fn(
      (refs: Array<{ tenantId: string; productId: string }>) =>
        Promise.resolve(
          new Map(
            refs.map((r) => [
              `${r.tenantId}\u0000${r.productId}`,
              `Name of ${r.productId}`,
            ]),
          ),
        ),
    ),
  };
  return { store, pages };
}

function setup(
  rows: HistoryRow[],
  opts: { exists?: boolean; access?: Record<string, BranchAccess> } = {},
) {
  const { store, pages } = fakeStore(rows, opts);
  const authority = {
    accessIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(opts.access?.[t] ?? READ),
    ),
  };
  const history = new LinkHistory(
    store as unknown as LinkHistoryStore,
    authority as unknown as BranchAuthority,
  );
  return { history, store, authority, pages };
}

describe('LinkHistory.read (doc 75 §8.1)', () => {
  it('404 like GET /products/:id for a product that is not of the session branch', async () => {
    const { history, store } = setup([], { exists: false });
    await expect(
      history.read('u1', 'centro', 'p-centro', {}),
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(store.page).not.toHaveBeenCalled();
  });

  it.each(['0', '51', '-1', '2.5', 'abc', ''])(
    'limit %p → 400 INVALID_ARGUMENT, nothing read',
    async (limit) => {
      const { history, store } = setup([]);
      const error = await history
        .read('u1', 'centro', 'p-centro', { limit })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(store.page).not.toHaveBeenCalled();
    },
  );

  it.each([
    '%%%',
    'eyJ4IjoxfQ',
    Buffer.from(JSON.stringify({ t: 'nope', i: 'x' })).toString('base64url'),
    Buffer.from(
      JSON.stringify({ t: '2026-12-12T10:00:00.000Z', i: '' }),
    ).toString('base64url'),
  ])('cursor %p invalid → 400 INVALID_ARGUMENT', async (cursor) => {
    const { history } = setup([]);
    await expect(
      history.read('u1', 'centro', 'p-centro', { cursor }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('maps an APPLY event: who, when, branches, products, keys, warnings', async () => {
    const at = new Date('2026-12-12T14:20:22.000Z');
    const { history } = setup([
      row({
        id: 'e1',
        createdAt: at,
        fields: ['name', 'priceList:l1'],
        excludedKeys: ['location'],
        warnings: ['COST_NOT_COPIED'],
      }),
    ]);
    const out = await history.read('u1', 'centro', 'p-centro', {});
    expect(out).toEqual({
      items: [
        {
          id: 'e1',
          at: '2026-12-12T14:20:22.000Z',
          op: 'APPLY',
          status: 'APPLIED',
          reason: null,
          code: null,
          by: { userId: 'u1', name: 'Ana' },
          source: {
            tenantId: 'centro',
            name: 'Centro',
            productId: 'p-centro',
            productName: 'Name of p-centro',
          },
          target: {
            tenantId: 'norte',
            name: 'Norte',
            productId: 'p-norte',
            productName: 'Name of p-norte',
          },
          keys: { applied: ['name', 'priceList:l1'], excluded: ['location'] },
          warnings: ['COST_NOT_COPIED'],
        },
      ],
      nextCursor: null,
    });
  });

  it('keys only for APPLY and PAIR_VARIANTS; by null for a deleted person; target null without a target branch', async () => {
    const { history } = setup([
      row({ op: 'PAIR_VARIANTS', status: 'PAIRED', fields: ['k1'] }),
      row({ op: 'COPY', status: 'CREATED', fields: ['priceCents'] }),
      row({
        op: 'DISMISS',
        status: 'DISMISSED',
        fields: ['p-centro', 'p-norte'],
        actor: null,
      }),
      row({
        op: 'LINK',
        status: 'SKIPPED',
        reason: 'NOT_A_MEMBER',
        targetTenantId: null,
        targetProductId: null,
      }),
    ]);
    const { items } = await history.read('u1', 'centro', 'p-centro', {});
    const byOp = new Map(items.map((i) => [i.op, i]));
    expect(byOp.get('PAIR_VARIANTS')!.keys).toEqual({
      applied: ['k1'],
      excluded: [],
    });
    expect(byOp.get('COPY')!.keys).toEqual({ applied: [], excluded: [] });
    expect(byOp.get('DISMISS')!.keys).toEqual({ applied: [], excluded: [] });
    expect(byOp.get('DISMISS')!.by).toBeNull();
    expect(byOp.get('LINK')!.target).toBeNull();
    expect(byOp.get('LINK')!.reason).toBe('NOT_A_MEMBER');
  });

  it('SKIPPED VALIDATION shows its reason and code', async () => {
    const { history } = setup([
      row({ status: 'SKIPPED', reason: 'VALIDATION', code: 'SKU_TAKEN' }),
    ]);
    const { items } = await history.read('u1', 'centro', 'p-centro', {});
    expect(items[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'VALIDATION',
      code: 'SKU_TAKEN',
    });
  });

  describe('read:Product gating (S9)', () => {
    it.each([
      ['not a member', { kind: 'NOT_A_MEMBER' }],
      ['inactive', { kind: 'TENANT_INACTIVE' }],
      [
        'member without read:Product',
        { kind: 'OK', ability: ability(['update', 'Product']) },
      ],
    ] as Array<[string, BranchAccess]>)(
      'the other branch %s: name only, never its product',
      async (_label, access) => {
        const { history, store, authority } = setup(
          [
            row({
              sourceTenantId: 'norte',
              sourceProductId: 'p-norte',
              targetTenantId: 'centro',
              targetProductId: 'p-centro',
            }),
          ],
          { access: { norte: access } },
        );
        const { items } = await history.read('u1', 'centro', 'p-centro', {});
        expect(items[0].source).toEqual({
          tenantId: 'norte',
          name: 'Norte',
          productId: null,
          productName: null,
        });
        expect(items[0].target).toEqual({
          tenantId: 'centro',
          name: 'Centro',
          productId: 'p-centro',
          productName: 'Name of p-centro',
        });
        // The name of a product that cannot be shown is never read.
        expect(store.productNames).toHaveBeenCalledWith([
          { tenantId: 'centro', productId: 'p-centro' },
        ]);
        // The session branch is never asked (the route's guard).
        expect(authority.accessIn).not.toHaveBeenCalledWith('u1', 'centro');
      },
    );

    it('asks the authority once per branch per page', async () => {
      const { history, authority } = setup([row(), row(), row()]);
      await history.read('u1', 'centro', 'p-centro', {});
      expect(authority.accessIn).toHaveBeenCalledTimes(1);
      expect(authority.accessIn).toHaveBeenCalledWith('u1', 'norte');
    });

    it('a deleted product keeps its id with productName null', async () => {
      const { history, store } = setup([row()]);
      store.productNames.mockResolvedValueOnce(
        new Map([['centro\u0000p-centro', 'Croquetas']]),
      );
      const { items } = await history.read('u1', 'centro', 'p-centro', {});
      expect(items[0].target).toEqual({
        tenantId: 'norte',
        name: 'Norte',
        productId: 'p-norte',
        productName: null,
      });
    });
  });

  describe('legacy rows (no product ids, before phase 4)', () => {
    const legacy = (over: Partial<HistoryRow>) =>
      row({ sourceProductId: null, targetProductId: null, ...over });

    it('only from the current real group and touching the session branch; this side = the product, the other null', async () => {
      const { history, pages } = setup([
        legacy({ id: 'l-in', groupId: 'g1' }),
        legacy({ id: 'l-other-group', groupId: 'g-old' }),
        legacy({
          id: 'l-not-mine',
          groupId: 'g1',
          sourceTenantId: 'norte',
          targetTenantId: 'sur',
        }),
      ]);
      const { items } = await history.read('u1', 'centro', 'p-centro', {});
      expect(pages[0]).toMatchObject({ legacyGroupId: 'g1' });
      expect(items.map((i) => i.id)).toEqual(['l-in']);
      expect(items[0].source).toMatchObject({
        tenantId: 'centro',
        productId: 'p-centro',
      });
      expect(items[0].target).toMatchObject({
        tenantId: 'norte',
        productId: null,
        productName: null,
      });
    });

    it('no real group (unlinked, or alone in it): no legacy rows asked', async () => {
      const { history, store, pages } = setup([legacy({ id: 'l-in' })]);
      store.realGroupId.mockResolvedValueOnce(null);
      const { items } = await history.read('u1', 'centro', 'p-centro', {});
      expect(pages[0].legacyGroupId).toBeNull();
      expect(items).toEqual([]);
    });
  });

  describe('paging', () => {
    it('newest first by (createdAt, id); equal timestamps keep a stable order across pages', async () => {
      const same = new Date('2026-12-12T10:00:00.000Z');
      const rows = [
        row({ id: 'e-a', createdAt: same }),
        row({ id: 'e-c', createdAt: same }),
        row({ id: 'e-b', createdAt: same }),
        row({ id: 'e-z', createdAt: new Date('2026-12-12T09:00:00.000Z') }),
        row({ id: 'e-new', createdAt: new Date('2026-12-12T11:00:00.000Z') }),
      ];
      const { history, pages } = setup(rows);
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 5; i += 1) {
        const page = await history.read('u1', 'centro', 'p-centro', {
          limit: '2',
          cursor,
        });
        seen.push(...page.items.map((x) => x.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(['e-new', 'e-c', 'e-b', 'e-a', 'e-z']);
      // limit + 1 rows are read to know whether there is a next page.
      expect(pages.every((p) => p.take === 3)).toBe(true);
    });

    it('nextCursor null on the last page; the cursor is opaque base64url', async () => {
      const { history } = setup([row({ id: 'e1' }), row({ id: 'e2' })]);
      const first = await history.read('u1', 'centro', 'p-centro', {
        limit: '1',
      });
      expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeHistoryCursor(first.nextCursor!)).toEqual({
        at: expect.any(Date) as unknown as Date,
        id: first.items[0].id,
      });
      const last = await history.read('u1', 'centro', 'p-centro', {
        limit: '1',
        cursor: first.nextCursor!,
      });
      expect(last.nextCursor).toBeNull();
    });

    it('defaults to 50', async () => {
      const { history, pages } = setup([]);
      await history.read('u1', 'centro', 'p-centro', {});
      expect(pages[0].take).toBe(51);
    });
  });
});
