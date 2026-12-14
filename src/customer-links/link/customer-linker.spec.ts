import { Prisma } from '@prisma/client';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type {
  BranchAccess,
  BranchAuthority,
} from '../../product-links/branch-authority';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { CustomerLinker, MAX_CUSTOMER_LINK_GROUPS } from './customer-linker';
import type { CustomerLinkStore, Tx } from './customer-link.store';
import type {
  CustomerLinkGroupState,
  CustomerLinkState,
  CustomerRef,
} from './customer-link.types';

const ability = (...grants: Array<[string, string]>): AppAbility => {
  const b = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [a, s] of grants) b.can(a as never, s as never);
  return b.build();
};

const ref = (tenantId: string, customerId: string): CustomerRef => ({
  tenantId,
  customerId,
});

const TX = { tx: true } as unknown as Tx;

function setup(
  opts: {
    access?: Record<string, BranchAccess>;
    groups?: CustomerLinkGroupState[];
    missing?: string[];
    failures?: Error[];
  } = {},
) {
  const access: Record<string, BranchAccess> = {
    centro: { kind: 'OK', ability: ability(['update', 'Customer']) },
    norte: { kind: 'OK', ability: ability() },
    sur: { kind: 'OK', ability: ability() },
    ...opts.access,
  };
  const groups = opts.groups ?? [];
  const failures = [...(opts.failures ?? [])];
  const loadState = jest.fn(
    (_tx: Tx, refs: readonly CustomerRef[]): Promise<CustomerLinkState> =>
      Promise.resolve({
        customers: refs
          .filter((r) => !opts.missing?.includes(r.customerId))
          .map((r) => ({
            tenantId: r.tenantId,
            id: r.customerId,
            archived: false,
          })),
        memberships: groups.flatMap((g) =>
          g.members
            .filter((m) =>
              refs.some(
                (r) =>
                  r.tenantId === m.tenantId && r.customerId === m.customerId,
              ),
            )
            .map((m) => ({ ...m, groupId: g.id })),
        ),
        groups,
      }),
  );
  const store = {
    transaction: jest.fn(async (fn: (tx: Tx) => Promise<unknown>) => {
      const failure = failures.shift();
      if (failure) throw failure;
      return fn(TX);
    }),
    lockCustomers: jest.fn(() => Promise.resolve()),
    loadState,
    writePlan: jest.fn(
      (_tx: Tx, _actor: string, plan: { survivorGroupId: string | null }) =>
        Promise.resolve(plan.survivorGroupId ?? 'g-new'),
    ),
    removeDecisions: jest.fn(() => Promise.resolve([])),
    removePendingAmong: jest.fn(() => Promise.resolve([])),
    recordEvents: jest.fn(() => Promise.resolve()),
  };
  const authority = {
    accessIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(access[t] ?? { kind: 'NOT_A_MEMBER' }),
    ),
  };
  const linker = new CustomerLinker(
    store as unknown as CustomerLinkStore,
    authority as unknown as BranchAuthority,
  );
  const link = (members: CustomerRef[][], dryRun = false) =>
    linker.link('ana', 'centro', {
      dryRun,
      groups: members.map((m) => ({ members: m })),
    });
  return { linker, store, authority, link };
}

const pair = [ref('centro', 'c1'), ref('norte', 'n1')];

describe('CustomerLinker — POST /customer-links (doc 76 §5.5)', () => {
  it(`rejects more than ${MAX_CUSTOMER_LINK_GROUPS} groups before reading anything`, async () => {
    const { link, authority } = setup();
    const many = Array.from(
      { length: MAX_CUSTOMER_LINK_GROUPS + 1 },
      () => pair,
    );
    await expect(link(many)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(authority.accessIn).not.toHaveBeenCalled();
  });

  it('BRANCH_TWICE / TOO_FEW_MEMBERS answered without audit', async () => {
    const { link, store } = setup();
    const out = await link([
      [ref('centro', 'c1'), ref('centro', 'c2')],
      [ref('centro', 'c1')],
    ]);
    expect(out.results).toEqual([
      { status: 'SKIPPED', reason: 'BRANCH_TWICE' },
      { status: 'SKIPPED', reason: 'TOO_FEW_MEMBERS' },
    ]);
    expect(store.recordEvents).not.toHaveBeenCalled();
  });

  it('permission rule: update:Customer in the session branch + only membership in the others', async () => {
    const { link, store } = setup();
    const out = await link([pair]);
    expect(out.results).toEqual([
      { status: 'LINKED', groupId: 'g-new', merged: false },
    ]);
    expect(store.writePlan).toHaveBeenCalledWith(
      TX,
      'ana',
      expect.objectContaining({ newMembers: pair }),
      'LINK',
    );
  });

  it('session branch without update:Customer → NO_PERMISSION', async () => {
    const { link, store } = setup({
      access: {
        centro: { kind: 'OK', ability: ability(['read', 'Customer']) },
      },
    });
    expect((await link([pair])).results).toEqual([
      { status: 'SKIPPED', reason: 'NO_PERMISSION' },
    ]);
    expect(store.writePlan).not.toHaveBeenCalled();
  });

  it('not a member / inactive branch → NOT_A_MEMBER / TENANT_INACTIVE (audited where a member)', async () => {
    const { link, store } = setup({
      access: { sur: { kind: 'TENANT_INACTIVE' } },
    });
    const out = await link([
      [ref('centro', 'c1'), ref('oeste', 'o1')],
      [ref('centro', 'c1'), ref('sur', 's1')],
    ]);
    expect(out.results).toEqual([
      { status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
      { status: 'SKIPPED', reason: 'TENANT_INACTIVE' },
    ]);
    const audited = store.recordEvents.mock.calls.flatMap(
      (c) => (c as unknown[])[1] as Array<{ targetTenantId: string }>,
    );
    // oeste: not a member → never an audit target.
    expect(audited.map((e) => e.targetTenantId)).toEqual([
      'centro',
      'centro',
      'sur',
    ]);
  });

  it.each([false, true])(
    'a group without a customer of the session branch → SESSION_BRANCH_REQUIRED, nothing read nor written (dryRun %s)',
    async (dryRun) => {
      const { link, store, authority } = setup();
      const out = await link(
        [[ref('norte', 'n1'), ref('sur', 's1')], pair],
        dryRun,
      );
      expect(out.results).toEqual([
        { status: 'SKIPPED', reason: 'SESSION_BRANCH_REQUIRED' },
        dryRun
          ? { status: 'WOULD_LINK', groupId: null, merged: false }
          : { status: 'LINKED', groupId: 'g-new', merged: false },
      ]);
      // Only the second group reached the store and the authority.
      expect(store.transaction).toHaveBeenCalledTimes(1);
      expect(store.loadState).toHaveBeenCalledTimes(1);
      expect(store.loadState.mock.calls[0][1]).toEqual(pair);
      expect(authority.accessIn.mock.calls.map((c) => c[1])).not.toContain(
        'sur',
      );
      expect(store.writePlan).toHaveBeenCalledTimes(dryRun ? 0 : 1);
      // Answered like a malformed group: not audited.
      const audited = store.recordEvents.mock.calls.flatMap(
        (c) => (c as unknown[])[1] as Array<{ status: string }>,
      );
      expect(audited.every((e) => e.status === 'LINKED')).toBe(true);
    },
  );

  it('the session customer may join a group made only of other branches (membership there is enough)', async () => {
    const { link, store } = setup({
      groups: [
        {
          id: 'g1',
          createdAt: new Date(0),
          members: [ref('norte', 'n1'), ref('sur', 's1')],
        },
      ],
    });
    expect((await link([pair])).results).toEqual([
      { status: 'LINKED', groupId: 'g1', merged: false },
    ]);
    expect(store.writePlan).toHaveBeenCalled();
  });

  it('a join removes the PENDING decisions among ALL members of the resulting group (one set-based call), not only the requested pair', async () => {
    const { link, store } = setup({
      groups: [
        {
          id: 'g1',
          createdAt: new Date(0),
          members: [ref('norte', 'n1'), ref('sur', 's1')],
        },
      ],
    });
    await link([pair]);
    expect(store.removePendingAmong).toHaveBeenCalledTimes(1);
    const [tx, refs] = store.removePendingAmong.mock.calls[0] as unknown as [
      Tx,
      CustomerRef[],
    ];
    expect(tx).toBe(TX);
    expect(refs).toHaveLength(3);
    expect(refs).toEqual(
      expect.arrayContaining([
        ref('centro', 'c1'),
        ref('norte', 'n1'),
        ref('sur', 's1'),
      ]),
    );
    // DISTINCT decisions are kept as a record.
    expect(store.removeDecisions).not.toHaveBeenCalled();
  });

  it('NOT_FOUND, ALREADY_LINKED (with groupId), GROUP_CONFLICT', async () => {
    const { link } = setup({
      missing: ['gone'],
      groups: [
        { id: 'g1', createdAt: new Date(), members: pair },
        {
          id: 'g2',
          createdAt: new Date(),
          members: [ref('centro', 'c9'), ref('sur', 's2')],
        },
      ],
    });
    const out = await link([
      [ref('centro', 'gone'), ref('norte', 'n1')],
      pair,
      [ref('centro', 'c1'), ref('sur', 's2')],
    ]);
    expect(out.results).toEqual([
      { status: 'SKIPPED', reason: 'NOT_FOUND' },
      { status: 'SKIPPED', reason: 'ALREADY_LINKED', groupId: 'g1' },
      { status: 'SKIPPED', reason: 'GROUP_CONFLICT' },
    ]);
  });

  it('merge: merged:true, the survivor id, LINK events for every involved branch incl. the merged-away one', async () => {
    const { link, store } = setup({
      groups: [
        {
          id: 'g1',
          createdAt: new Date(0),
          members: [ref('centro', 'c1'), ref('sur', 's1'), ref('oeste', 'o1')],
        },
        {
          id: 'g2',
          createdAt: new Date(),
          members: [ref('norte', 'n1'), ref('este', 'e1')],
        },
      ],
      access: { este: { kind: 'OK', ability: ability() } },
    });
    const out = await link([pair]);
    expect(out.results).toEqual([
      { status: 'LINKED', groupId: 'g1', merged: true },
    ]);
    const events = store.recordEvents.mock.calls[0][1] as unknown as Array<
      Record<string, unknown>
    >;
    expect(events.map((e) => e.targetTenantId)).toEqual([
      'centro',
      'norte',
      'este',
    ]);
    expect(events[2]).toMatchObject({
      op: 'LINK',
      status: 'LINKED',
      groupId: 'g1',
      sourceTenantId: 'centro',
      sourceCustomerId: 'c1',
      targetCustomerId: 'e1',
    });
    // Only link rows, events and PENDING decisions are written: the PENDING
    // ones among every member of the merged group.
    const refs = store.removePendingAmong.mock.calls[0] as unknown as [
      Tx,
      CustomerRef[],
    ];
    expect(refs[0]).toBe(TX);
    expect(refs[1]).toHaveLength(5);
    expect(refs[1]).toEqual(
      expect.arrayContaining([
        ref('centro', 'c1'),
        ref('sur', 's1'),
        ref('oeste', 'o1'),
        ref('norte', 'n1'),
        ref('este', 'e1'),
      ]),
    );
    expect(store.removeDecisions).not.toHaveBeenCalled();
  });

  it('merge that would move rows of a branch where the person is not a member → NOT_A_MEMBER, nothing written', async () => {
    const { link, store } = setup({
      groups: [
        {
          id: 'g2',
          createdAt: new Date(),
          members: [ref('norte', 'n1'), ref('oeste', 'o1')],
        },
        {
          id: 'g1',
          createdAt: new Date(0),
          members: [ref('centro', 'c1'), ref('sur', 's1')],
        },
      ],
    });
    expect((await link([pair])).results).toEqual([
      { status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
    ]);
    expect(store.writePlan).not.toHaveBeenCalled();
  });

  it('dryRun equals the real run (WOULD_LINK, groupId null for a new group, survivor on a merge) and writes nothing nor locks', async () => {
    const groups: CustomerLinkGroupState[] = [
      {
        id: 'g1',
        createdAt: new Date(0),
        members: [ref('centro', 'c1'), ref('sur', 's1')],
      },
      { id: 'g2', createdAt: new Date(), members: [ref('norte', 'n1')] },
    ];
    const req = [
      pair,
      [ref('centro', 'c7'), ref('norte', 'n7')],
      [ref('centro', 'c7'), ref('centro', 'c8')],
    ];
    const dry = setup({ groups });
    const real = setup({ groups });
    const d = await dry.link(req, true);
    const r = await real.link(req, false);
    expect(d.results).toEqual([
      { status: 'WOULD_LINK', groupId: 'g1', merged: true },
      { status: 'WOULD_LINK', groupId: null, merged: false },
      { status: 'SKIPPED', reason: 'BRANCH_TWICE' },
    ]);
    expect(
      r.results.map((x) =>
        x.status === 'LINKED' ? { ...x, status: 'WOULD_LINK' } : x,
      ),
    ).toEqual([
      { status: 'WOULD_LINK', groupId: 'g1', merged: true },
      { status: 'WOULD_LINK', groupId: 'g-new', merged: false },
      { status: 'SKIPPED', reason: 'BRANCH_TWICE' },
    ]);
    expect(dry.store.lockCustomers).not.toHaveBeenCalled();
    expect(dry.store.writePlan).not.toHaveBeenCalled();
    expect(dry.store.removeDecisions).not.toHaveBeenCalled();
    expect(dry.store.removePendingAmong).not.toHaveBeenCalled();
    expect(dry.store.recordEvents).not.toHaveBeenCalled();
    expect(real.store.lockCustomers).toHaveBeenCalled();
  });

  it('retries a unique violation / deadlock and then decides on the new state', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('unique', {
      code: 'P2002',
      clientVersion: 'x',
    });
    const { link, store } = setup({
      failures: [p2002, new Error('deadlock detected')],
    });
    expect((await link([pair])).results).toEqual([
      { status: 'LINKED', groupId: 'g-new', merged: false },
    ]);
    expect(store.transaction).toHaveBeenCalledTimes(3);
  });

  it('exhausted retries or an unexpected error fail only that group (FAILED UNEXPECTED)', async () => {
    const p2034 = new Prisma.PrismaClientKnownRequestError('serialize', {
      code: 'P2034',
      clientVersion: 'x',
    });
    const { link } = setup({
      failures: [p2034, p2034, p2034, new Error('boom')],
    });
    const out = await link([pair, pair, pair]);
    expect(out.results).toEqual([
      { status: 'FAILED', reason: 'UNEXPECTED' },
      { status: 'FAILED', reason: 'UNEXPECTED' },
      { status: 'LINKED', groupId: 'g-new', merged: false },
    ]);
  });
});

describe('CustomerLinker — DECISION audit of PENDING pairs a link removes (doc 76 §7)', () => {
  it('each removed PENDING pair → DECISION RESOLVED_SAME in the link tx, the session side as source (else side A)', async () => {
    const { link, store } = setup({
      groups: [
        {
          id: 'g1',
          createdAt: new Date(0),
          members: [ref('norte', 'n1'), ref('sur', 's1')],
        },
      ],
    });
    store.removePendingAmong.mockImplementation(() =>
      Promise.resolve([
        {
          id: 'd1',
          status: 'PENDING',
          tenantAId: 'norte',
          customerAId: 'n1',
          tenantBId: 'centro',
          customerBId: 'c1',
        },
        {
          id: 'd2',
          status: 'PENDING',
          tenantAId: 'norte',
          customerAId: 'n1',
          tenantBId: 'sur',
          customerBId: 's1',
        },
      ] as never),
    );
    await link([pair]);
    const rows = store.recordEvents.mock.calls.flatMap(
      (c) => (c as unknown[])[1] as Array<Record<string, unknown>>,
    );
    const decisions = rows.filter((e) => e.op === 'DECISION');
    expect(decisions).toEqual([
      {
        groupId: 'g1',
        actorId: 'ana',
        op: 'DECISION',
        status: 'RESOLVED_SAME',
        reason: null,
        code: null,
        sourceTenantId: 'centro',
        sourceCustomerId: 'c1',
        targetTenantId: 'norte',
        targetCustomerId: 'n1',
      },
      {
        groupId: 'g1',
        actorId: 'ana',
        op: 'DECISION',
        status: 'RESOLVED_SAME',
        reason: null,
        code: null,
        sourceTenantId: 'norte',
        sourceCustomerId: 'n1',
        targetTenantId: 'sur',
        targetCustomerId: 's1',
      },
    ]);
    // Written in the same transaction as the link.
    for (const c of store.recordEvents.mock.calls) {
      expect((c as unknown[])[0]).toBe(TX);
    }
  });

  it('no PENDING removed → only LINK rows', async () => {
    const { link, store } = setup();
    await link([pair]);
    const rows = store.recordEvents.mock.calls.flatMap(
      (c) => (c as unknown[])[1] as Array<Record<string, unknown>>,
    );
    expect(rows.every((e) => e.op === 'LINK')).toBe(true);
  });
});
