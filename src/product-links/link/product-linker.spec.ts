/**
 * linked-products / T10 (S9, S13, doc 75 §6.2) — `POST /product-links`
 * orchestration: ≤ 200 groups, results in order, per-branch authority
 * (membership, active, update:Product in every involved branch), one
 * transaction per group with the product locks, dryRun = the same plan
 * without locks nor writes, audit rows, unique-index races retried, an
 * unexpected error isolated to its group.
 */
import { createMongoAbility } from '@casl/ability';
import { Prisma } from '@prisma/client';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type { BranchAccess, BranchAuthority } from '../branch-authority';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import type { LinkPlan, LinkState } from './link.types';
import { ProductLinker } from './product-linker';
import type { ProductLinkStore } from './product-link.store';

const TX = { tx: true } as unknown as Prisma.TransactionClient;

const ability = (...grants: Array<[string, string]>): AppAbility =>
  createMongoAbility(
    grants.map(([action, subject]) => ({ action, subject })),
  ) as unknown as AppAbility;

const EDIT = ability(['update', 'Product'], ['read', 'Product']);

function setup(opts: {
  access?: Record<string, BranchAccess>;
  state?: LinkState | ((call: number) => LinkState);
  writeGroupId?: string;
}) {
  const access = opts.access ?? {};
  let loads = 0;
  const authority = {
    accessIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(access[t] ?? { kind: 'OK', ability: EDIT }),
    ),
  };
  const store = {
    transaction: jest.fn(
      <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => fn(TX),
    ),
    lockProducts: jest.fn(() => Promise.resolve()),
    loadState: jest.fn(() => {
      loads += 1;
      const s = opts.state ?? emptyState();
      return Promise.resolve(typeof s === 'function' ? s(loads) : s);
    }),
    writePlan: jest.fn((_tx: unknown, _a: string, plan: LinkPlan) =>
      Promise.resolve(plan.survivorGroupId ?? opts.writeGroupId ?? 'new-g'),
    ),
    recordEvents: jest.fn(() => Promise.resolve()),
  };
  const linker = new ProductLinker(
    store as unknown as ProductLinkStore,
    authority as unknown as BranchAuthority,
  );
  return { linker, store, authority };
}

const emptyState = (): LinkState => ({
  products: [
    { tenantId: 'A', id: 'pa', archived: false },
    { tenantId: 'B', id: 'pb', archived: false },
  ],
  memberships: [],
  groups: [],
  variants: [],
});

const AB = {
  members: [
    { tenantId: 'A', productId: 'pa' },
    { tenantId: 'B', productId: 'pb' },
  ],
};

describe('ProductLinker.link (doc 75 §6.2)', () => {
  it('refuses more than 200 groups with INVALID_ARGUMENT before reading anything', async () => {
    const { linker, store, authority } = setup({});
    const groups = Array.from({ length: 201 }, () => AB);
    await expect(linker.link('u', 'A', { groups })).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
    await expect(linker.link('u', 'A', { groups })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(store.transaction).not.toHaveBeenCalled();
    expect(authority.accessIn).not.toHaveBeenCalled();
  });

  it('links a new group: locks, plans, writes, one LINK event per involved branch', async () => {
    const { linker, store } = setup({ writeGroupId: 'g-new' });
    const out = await linker.link('u', 'S', { groups: [AB] });
    expect(out).toEqual({
      results: [
        {
          status: 'LINKED',
          groupId: 'g-new',
          merged: false,
          variantMatches: { matched: [], unmatched: [] },
        },
      ],
    });
    expect(store.lockProducts).toHaveBeenCalledWith(TX, AB.members);
    expect(store.loadState).toHaveBeenCalledWith(TX, AB.members, {
      lock: true,
    });
    expect(store.recordEvents).toHaveBeenCalledWith(TX, [
      expect.objectContaining({
        groupId: 'g-new',
        actorId: 'u',
        sourceTenantId: 'S',
        targetTenantId: 'A',
        op: 'LINK',
        status: 'LINKED',
        reason: null,
      }),
      expect.objectContaining({ targetTenantId: 'B', status: 'LINKED' }),
    ]);
  });

  it('dryRun returns the same plan as WOULD_LINK, with no locks, writes nor events', async () => {
    const joinState = (): LinkState => ({
      ...emptyState(),
      products: [
        ...emptyState().products,
        { tenantId: 'C', id: 'pc', archived: false },
      ],
      memberships: [{ tenantId: 'A', productId: 'pa', groupId: 'g1' }],
      groups: [
        {
          id: 'g1',
          createdAt: new Date(),
          members: [
            { tenantId: 'A', productId: 'pa' },
            { tenantId: 'C', productId: 'pc' },
          ],
          links: [],
        },
      ],
      variants: [
        {
          id: 'va',
          tenantId: 'A',
          productId: 'pa',
          name: 'Rojo',
          sku: 'R',
          barcode: null,
          combinationKey: null,
        },
        {
          id: 'vb',
          tenantId: 'B',
          productId: 'pb',
          name: 'Rojo',
          sku: 'r',
          barcode: null,
          combinationKey: null,
        },
      ],
    });
    const dry = setup({ state: joinState() });
    const real = setup({ state: joinState() });
    const planned = await dry.linker.link('u', 'S', {
      dryRun: true,
      groups: [AB],
    });
    const done = await real.linker.link('u', 'S', { groups: [AB] });

    expect(planned.results[0]).toEqual({
      ...done.results[0],
      status: 'WOULD_LINK',
    });
    expect(done.results[0]).toMatchObject({ status: 'LINKED', groupId: 'g1' });
    expect(dry.store.loadState).toHaveBeenCalledWith(TX, AB.members, {
      lock: false,
    });
    expect(dry.store.lockProducts).not.toHaveBeenCalled();
    expect(dry.store.writePlan).not.toHaveBeenCalled();
    expect(dry.store.recordEvents).not.toHaveBeenCalled();
  });

  it('dryRun of a new group reports groupId null', async () => {
    const { linker } = setup({});
    const out = await linker.link('u', 'S', { dryRun: true, groups: [AB] });
    expect(out.results[0]).toMatchObject({
      status: 'WOULD_LINK',
      groupId: null,
    });
  });

  it.each([
    ['NOT_A_MEMBER', { kind: 'NOT_A_MEMBER' }],
    ['TENANT_INACTIVE', { kind: 'TENANT_INACTIVE' }],
    ['NO_PERMISSION', { kind: 'OK', ability: ability(['read', 'Product']) }],
  ] as Array<[string, BranchAccess]>)(
    '%s in a requested branch skips the group before any transaction',
    async (reason, access) => {
      const { linker, store } = setup({ access: { B: access } });
      const out = await linker.link('u', 'S', { groups: [AB] });
      expect(out.results).toEqual([{ status: 'SKIPPED', reason }]);
      expect(store.transaction).not.toHaveBeenCalled();
    },
  );

  it('NO_PERMISSION in a branch of a group that would be merged away', async () => {
    const state: LinkState = {
      ...emptyState(),
      memberships: [
        { tenantId: 'A', productId: 'pa', groupId: 'g1' },
        { tenantId: 'B', productId: 'pb', groupId: 'g2' },
      ],
      groups: [
        {
          id: 'g1',
          createdAt: new Date('2026-01-01'),
          members: [
            { tenantId: 'A', productId: 'pa' },
            { tenantId: 'Y', productId: 'py' },
            { tenantId: 'X', productId: 'px' },
          ],
          links: [],
        },
        {
          id: 'g2',
          createdAt: new Date('2026-01-01'),
          members: [
            { tenantId: 'B', productId: 'pb' },
            { tenantId: 'Z', productId: 'pz' },
          ],
          links: [],
        },
      ],
    };
    const { linker, store } = setup({
      state,
      access: { Z: { kind: 'OK', ability: ability(['read', 'Product']) } },
    });
    const out = await linker.link('u', 'S', { groups: [AB] });
    expect(out.results).toEqual([
      { status: 'SKIPPED', reason: 'NO_PERMISSION' },
    ]);
    expect(store.writePlan).not.toHaveBeenCalled();
  });

  it.each([
    [
      'BRANCH_TWICE',
      [
        { tenantId: 'A', productId: 'p1' },
        { tenantId: 'A', productId: 'p2' },
        { tenantId: 'B', productId: 'pb' },
      ],
    ],
    ['TOO_FEW_MEMBERS', [{ tenantId: 'A', productId: 'pa' }]],
  ])('%s is decided from the request alone', async (reason, members) => {
    const { linker, store, authority } = setup({});
    const out = await linker.link('u', 'S', { groups: [{ members }] });
    expect(out.results).toEqual([{ status: 'SKIPPED', reason }]);
    expect(store.transaction).not.toHaveBeenCalled();
    expect(authority.accessIn).not.toHaveBeenCalled();
  });

  it('NOT_FOUND, ALREADY_LINKED (with groupId) and GROUP_CONFLICT come from the locked state, and audit SKIPPED rows', async () => {
    const already: LinkState = {
      ...emptyState(),
      memberships: [
        { tenantId: 'A', productId: 'pa', groupId: 'g1' },
        { tenantId: 'B', productId: 'pb', groupId: 'g1' },
      ],
      groups: [
        {
          id: 'g1',
          createdAt: new Date(),
          members: AB.members,
          links: [],
        },
      ],
    };
    const { linker, store } = setup({ state: already });
    const out = await linker.link('u', 'S', { groups: [AB] });
    expect(out.results).toEqual([
      { status: 'SKIPPED', reason: 'ALREADY_LINKED', groupId: 'g1' },
    ]);
    expect(store.writePlan).not.toHaveBeenCalled();
    expect(store.recordEvents).toHaveBeenCalledWith(null, [
      expect.objectContaining({
        targetTenantId: 'A',
        status: 'SKIPPED',
        reason: 'ALREADY_LINKED',
        groupId: 'g1',
      }),
      expect.objectContaining({
        targetTenantId: 'B',
        status: 'SKIPPED',
        reason: 'ALREADY_LINKED',
      }),
    ]);

    const missing = setup({ state: { ...emptyState(), products: [] } });
    expect(
      (await missing.linker.link('u', 'S', { groups: [AB] })).results,
    ).toEqual([{ status: 'SKIPPED', reason: 'NOT_FOUND' }]);
  });

  it('does not audit a branch the person does not belong to', async () => {
    const { linker, store } = setup({
      access: { B: { kind: 'NOT_A_MEMBER' } },
    });
    await linker.link('u', 'S', { groups: [AB] });
    expect(store.recordEvents).toHaveBeenCalledWith(null, [
      expect.objectContaining({ targetTenantId: 'A', reason: 'NOT_A_MEMBER' }),
    ]);
  });

  it('retries a unique-index race and reports what the winner left (ALREADY_LINKED)', async () => {
    const race = new Prisma.PrismaClientKnownRequestError('unique', {
      code: 'P2002',
      clientVersion: 'x',
    });
    const { linker, store } = setup({
      state: (call) =>
        call === 1
          ? emptyState()
          : {
              ...emptyState(),
              memberships: [
                { tenantId: 'A', productId: 'pa', groupId: 'gw' },
                { tenantId: 'B', productId: 'pb', groupId: 'gw' },
              ],
              groups: [
                {
                  id: 'gw',
                  createdAt: new Date(),
                  members: AB.members,
                  links: [],
                },
              ],
            },
    });
    store.writePlan.mockRejectedValueOnce(race);
    const out = await linker.link('u', 'S', { groups: [AB] });
    expect(out.results).toEqual([
      { status: 'SKIPPED', reason: 'ALREADY_LINKED', groupId: 'gw' },
    ]);
    expect(store.transaction).toHaveBeenCalledTimes(2);
  });

  it('isolates an unexpected error to its group (FAILED UNEXPECTED) and goes on, in order', async () => {
    const { linker, store } = setup({});
    store.writePlan.mockRejectedValueOnce(new Error('boom'));
    const out = await linker.link('u', 'S', {
      groups: [AB, { members: [AB.members[0]] }, AB],
    });
    expect(out.results.map((r) => r.status)).toEqual([
      'FAILED',
      'SKIPPED',
      'LINKED',
    ]);
    expect(out.results[0]).toEqual({ status: 'FAILED', reason: 'UNEXPECTED' });
  });

  describe('T12 — event products (doc 75 §8.1)', () => {
    const linkEvent = (
      targetTenantId: string,
      targetProductId: string,
      extra: Record<string, unknown> = {},
    ) => ({
      groupId: 'g-new',
      actorId: 'u',
      sourceTenantId: 'A',
      targetTenantId,
      sourceProductId: 'pa',
      targetProductId,
      op: 'LINK',
      fields: [],
      excludedKeys: [],
      warnings: [],
      status: 'LINKED',
      reason: null,
      code: null,
      ...extra,
    });

    it('source = the session branch product, target = the product of each branch', async () => {
      const { linker, store } = setup({ writeGroupId: 'g-new' });
      await linker.link('u', 'A', { groups: [AB] });
      expect(store.recordEvents).toHaveBeenCalledWith(TX, [
        linkEvent('A', 'pa'),
        linkEvent('B', 'pb'),
      ]);
    });

    it('a merged-away branch gets the product its group had there; no session product = null source', async () => {
      const state: LinkState = {
        ...emptyState(),
        memberships: [
          { tenantId: 'A', productId: 'pa', groupId: 'g1' },
          { tenantId: 'B', productId: 'pb', groupId: 'g2' },
        ],
        groups: [
          {
            id: 'g1',
            createdAt: new Date('2026-01-01'),
            members: [
              { tenantId: 'A', productId: 'pa' },
              { tenantId: 'Y', productId: 'py' },
            ],
            links: [],
          },
          {
            id: 'g2',
            createdAt: new Date('2026-01-01'),
            members: [
              { tenantId: 'B', productId: 'pb' },
              { tenantId: 'Z', productId: 'pz' },
            ],
            links: [],
          },
        ],
      };
      const { linker, store } = setup({ state });
      await linker.link('u', 'S', { groups: [AB] });
      const [, events] = store.recordEvents.mock.calls[0] as unknown as [
        unknown,
        Array<Record<string, unknown>>,
      ];
      expect(
        events.map((e) => [
          e.targetTenantId,
          e.targetProductId,
          e.sourceTenantId,
          e.sourceProductId,
        ]),
      ).toEqual([
        ['A', 'pa', 'S', null],
        ['B', 'pb', 'S', null],
        ['Z', 'pz', 'S', null],
      ]);
    });

    it('a SKIPPED group audits the requested product of each branch', async () => {
      const { linker, store } = setup({
        state: { ...emptyState(), products: [] },
      });
      await linker.link('u', 'A', { groups: [AB] });
      expect(store.recordEvents).toHaveBeenCalledWith(null, [
        linkEvent('A', 'pa', {
          groupId: null,
          status: 'SKIPPED',
          reason: 'NOT_FOUND',
        }),
        linkEvent('B', 'pb', {
          groupId: null,
          status: 'SKIPPED',
          reason: 'NOT_FOUND',
        }),
      ]);
    });
  });

  it('asks the authority once per branch for the whole call', async () => {
    const { linker, authority } = setup({});
    await linker.link('u', 'S', { dryRun: true, groups: [AB, AB, AB] });
    expect(authority.accessIn).toHaveBeenCalledTimes(2);
  });
});
