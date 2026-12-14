import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type {
  BranchAccess,
  BranchAuthority,
} from '../../product-links/branch-authority';
import { MatchTokenSealer } from '../duplicates/match-token';
import { CustomerLinker } from '../link/customer-linker';
import type { CustomerLinkStore, Tx } from '../link/customer-link.store';
import type { CustomerLinkState } from '../link/customer-link.types';
import { CustomerDecisions } from './customer-decisions.service';
import type {
  CustomerDecisionStore,
  DecisionRow,
  InboxRow,
  PairState,
} from './customer-decisions.store';

const ability = (...grants: Array<[string, string]>): AppAbility => {
  const b = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [a, s] of grants) b.can(a as never, s as never);
  return b.build();
};

const TX = { tx: true } as unknown as Tx;
const NOW = Date.UTC(2026, 11, 12, 10);
const contact = (over: Record<string, unknown> = {}) => ({
  phoneCountryCode: '52',
  phone: '5512345678',
  email: 'roberto@mail.mx',
  ...over,
});

interface Opts {
  access?: Record<string, BranchAccess>;
  pair?: Partial<PairState>;
  linkState?: Partial<CustomerLinkState>;
  found?: DecisionRow | null;
  failures?: Error[];
  inbox?: InboxRow[];
}

function setup(opts: Opts = {}) {
  const access: Record<string, BranchAccess> = {
    centro: {
      kind: 'OK',
      ability: ability(['update', 'Customer'], ['read', 'Customer']),
    },
    norte: { kind: 'OK', ability: ability(['read', 'Customer']) },
    sur: { kind: 'OK', ability: ability() },
    ...opts.access,
  };
  const failures = [...(opts.failures ?? [])];
  const linkStore = {
    transaction: jest.fn(async (fn: (tx: Tx) => Promise<unknown>) => {
      const f = failures.shift();
      if (f) throw f;
      return fn(TX);
    }),
    lockCustomers: jest.fn(() => Promise.resolve()),
    loadState: jest.fn(
      (_tx: Tx, refs: Array<{ tenantId: string; customerId: string }>) =>
        Promise.resolve({
          customers: refs.map((r) => ({
            tenantId: r.tenantId,
            id: r.customerId,
            archived: false,
          })),
          memberships: [],
          groups: [],
          ...opts.linkState,
        }),
    ),
    writePlan: jest.fn(
      (_tx: Tx, _a: string, plan: { survivorGroupId: string | null }) =>
        Promise.resolve(plan.survivorGroupId ?? 'g-new'),
    ),
    removeDecisions: jest.fn(() => Promise.resolve([])),
    removePendingAmong: jest.fn(() => Promise.resolve([])),
    lockGroupsOf: jest.fn(() => Promise.resolve()),
    recordEvents: jest.fn(() => Promise.resolve()),
  };
  const authority = {
    accessIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(access[t] ?? { kind: 'NOT_A_MEMBER' }),
    ),
    abilityIn: jest.fn((_u: string, t: string) => {
      const a = access[t];
      return Promise.resolve(a && a.kind === 'OK' ? a.ability : ability());
    }),
  };
  const linker = new CustomerLinker(
    linkStore as unknown as CustomerLinkStore,
    authority as unknown as BranchAuthority,
  );
  const pair: PairState = {
    mine: contact(),
    other: contact({ phoneCountryCode: '521' }),
    sameGroupId: null,
    decision: null,
    ...opts.pair,
  };
  const store = {
    pairState: jest.fn(() => Promise.resolve(pair)),
    createDecision: jest.fn(() => Promise.resolve('d-new')),
    markDistinct: jest.fn(() => Promise.resolve()),
    deleteDecision: jest.fn(() => Promise.resolve(true)),
    findForBranch: jest.fn(() => Promise.resolve(opts.found ?? null)),
    list: jest.fn(() => Promise.resolve(opts.inbox ?? [])),
  };
  const tokens = new MatchTokenSealer(
    'a-test-secret-of-enough-length',
    () => NOW,
  );
  const service = new CustomerDecisions(
    store as unknown as CustomerDecisionStore,
    linker,
    linkStore as unknown as CustomerLinkStore,
    authority as unknown as BranchAuthority,
    tokens,
  );
  const answer = (
    answer: 'SAME' | 'DISTINCT' | 'LATER',
    other: { tenantId: string; customerId?: string; matchToken?: string } = {
      tenantId: 'norte',
      customerId: 'n1',
    },
  ) => service.answer('ana', 'centro', { customerId: 'c1', other, answer });
  return { service, store, linkStore, authority, tokens, answer };
}

async function httpError(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HttpException);
    const h = e as HttpException;
    return {
      status: h.getStatus(),
      code: (h.getResponse() as { code: string }).code,
    };
  }
  throw new Error('expected an HttpException');
}

const events = (linkStore: { recordEvents: jest.Mock }) =>
  linkStore.recordEvents.mock.calls.flatMap(
    (c) => (c as unknown[])[1] as Array<Record<string, unknown>>,
  );

describe('CustomerDecisions.answer — POST /customer-links/decisions (doc 76 §5.2)', () => {
  it('SAME links the pair through the shared core (origin DUPLICATE_CHECK), LINK events with both customer ids', async () => {
    const { answer, linkStore } = setup();
    expect(await answer('SAME')).toEqual({
      status: 'LINKED',
      groupId: 'g-new',
    });
    expect(linkStore.writePlan).toHaveBeenCalledWith(
      TX,
      'ana',
      expect.objectContaining({
        newMembers: [
          { tenantId: 'centro', customerId: 'c1' },
          { tenantId: 'norte', customerId: 'n1' },
        ],
      }),
      'DUPLICATE_CHECK',
    );
    expect(events(linkStore)).toEqual([
      expect.objectContaining({
        op: 'LINK',
        status: 'LINKED',
        targetTenantId: 'centro',
        sourceCustomerId: 'c1',
        targetCustomerId: 'c1',
      }),
      expect.objectContaining({
        op: 'LINK',
        status: 'LINKED',
        targetTenantId: 'norte',
        sourceCustomerId: 'c1',
        targetCustomerId: 'n1',
      }),
    ]);
  });

  it('SAME on a PENDING pair: the link core removes it and audits RESOLVED_SAME exactly once (T10)', async () => {
    const { answer, linkStore } = setup({
      pair: { decision: { id: 'd1', status: 'PENDING', matchedBy: ['PHONE'] } },
    });
    // The core's set-based removal takes the pair's PENDING decision.
    linkStore.removePendingAmong.mockImplementation(() =>
      Promise.resolve([
        {
          id: 'd1',
          status: 'PENDING',
          tenantAId: 'norte',
          customerAId: 'n1',
          tenantBId: 'centro',
          customerBId: 'c1',
        },
      ] as never),
    );
    await answer('SAME');
    expect(linkStore.removeDecisions).toHaveBeenCalledWith(
      TX,
      [
        { tenantId: 'centro', customerId: 'c1' },
        { tenantId: 'norte', customerId: 'n1' },
      ],
      ['PENDING', 'DISTINCT'],
    );
    const resolved = events(linkStore).filter(
      (e) => e.status === 'RESOLVED_SAME',
    );
    expect(resolved).toEqual([
      expect.objectContaining({
        op: 'DECISION',
        status: 'RESOLVED_SAME',
        groupId: 'g-new',
        sourceTenantId: 'centro',
        sourceCustomerId: 'c1',
        targetTenantId: 'norte',
        targetCustomerId: 'n1',
      }),
    ]);
  });

  it('SAME on a DISTINCT pair: removed by the answer itself and audited RESOLVED_SAME once', async () => {
    const { answer, linkStore } = setup({
      pair: {
        decision: { id: 'd1', status: 'DISTINCT', matchedBy: ['PHONE'] },
      },
    });
    linkStore.removeDecisions.mockImplementation(() =>
      Promise.resolve([{ id: 'd1', status: 'DISTINCT' }] as never),
    );
    await answer('SAME');
    expect(
      events(linkStore).filter((e) => e.status === 'RESOLVED_SAME'),
    ).toEqual([
      expect.objectContaining({
        op: 'DECISION',
        sourceCustomerId: 'c1',
        targetTenantId: 'norte',
        targetCustomerId: 'n1',
      }),
    ]);
  });

  it('SAME without any decision of the pair: no DECISION row', async () => {
    const { answer, linkStore } = setup();
    await answer('SAME');
    expect(events(linkStore).some((e) => e.op === 'DECISION')).toBe(false);
  });

  it('SAME on an already linked pair answers LINKED with the group (idempotent)', async () => {
    const members = [
      { tenantId: 'centro', customerId: 'c1' },
      { tenantId: 'norte', customerId: 'n1' },
    ];
    const { answer, linkStore } = setup({
      linkState: {
        memberships: members.map((m) => ({ ...m, groupId: 'g1' })),
        groups: [{ id: 'g1', createdAt: new Date(), members }],
      },
    });
    expect(await answer('SAME')).toEqual({ status: 'LINKED', groupId: 'g1' });
    expect(linkStore.writePlan).not.toHaveBeenCalled();
  });

  it('SAME that would leave two customers of one branch → 409 GROUP_CONFLICT, nothing written', async () => {
    const { answer, linkStore } = setup({
      linkState: {
        memberships: [{ tenantId: 'norte', customerId: 'n1', groupId: 'g1' }],
        groups: [
          {
            id: 'g1',
            createdAt: new Date(),
            members: [
              { tenantId: 'norte', customerId: 'n1' },
              { tenantId: 'centro', customerId: 'c9' },
            ],
          },
        ],
      },
    });
    expect(await httpError(answer('SAME'))).toEqual({
      status: 409,
      code: 'GROUP_CONFLICT',
    });
    expect(linkStore.writePlan).not.toHaveBeenCalled();
    expect(linkStore.removeDecisions).not.toHaveBeenCalled();
  });

  it('SAME merging a group with rows in a branch where the person is not a member → 403 NOT_A_MEMBER', async () => {
    const g1Members = [
      { tenantId: 'norte', customerId: 'n1' },
      { tenantId: 'oeste', customerId: 'o1' },
    ];
    const g0Members = [
      { tenantId: 'centro', customerId: 'c1' },
      { tenantId: 'sur', customerId: 's1' },
    ];
    // Joining g1 alone does not touch oeste's row: allowed.
    const join = setup({
      linkState: {
        memberships: [{ tenantId: 'norte', customerId: 'n1', groupId: 'g1' }],
        groups: [{ id: 'g1', createdAt: new Date(), members: g1Members }],
      },
    });
    expect(await join.answer('SAME')).toEqual({
      status: 'LINKED',
      groupId: 'g1',
    });
    // Merging g1 into the older g0 moves oeste's row: refused.
    const merge = setup({
      linkState: {
        memberships: [
          { tenantId: 'centro', customerId: 'c1', groupId: 'g0' },
          { tenantId: 'norte', customerId: 'n1', groupId: 'g1' },
        ],
        groups: [
          { id: 'g0', createdAt: new Date(0), members: g0Members },
          { id: 'g1', createdAt: new Date(), members: g1Members },
        ],
      },
    });
    expect(await httpError(merge.answer('SAME'))).toEqual({
      status: 403,
      code: 'NOT_A_MEMBER',
    });
    expect(merge.linkStore.writePlan).not.toHaveBeenCalled();
  });

  it('SAME with a missing / archived customer → 404 CUSTOMER_NOT_FOUND', async () => {
    const { answer } = setup({ linkState: { customers: [] } });
    expect(await httpError(answer('SAME'))).toEqual({
      status: 404,
      code: 'CUSTOMER_NOT_FOUND',
    });
  });

  it('DISTINCT stores the canonical pair with what matched, audited', async () => {
    const { answer, store, linkStore } = setup();
    expect(await answer('DISTINCT')).toEqual({
      status: 'DISTINCT',
      decisionId: 'd-new',
    });
    expect(store.createDecision).toHaveBeenCalledWith(
      TX,
      {
        tenantAId: 'centro',
        customerAId: 'c1',
        tenantBId: 'norte',
        customerBId: 'n1',
      },
      'DISTINCT',
      ['PHONE', 'EMAIL'],
      'ana',
    );
    expect(events(linkStore)).toEqual([
      expect.objectContaining({
        op: 'DECISION',
        status: 'DISTINCT',
        sourceTenantId: 'centro',
        sourceCustomerId: 'c1',
        targetTenantId: 'norte',
        targetCustomerId: 'n1',
      }),
    ]);
  });

  it('DISTINCT converts a PENDING decision', async () => {
    const { answer, store } = setup({
      pair: { decision: { id: 'd1', status: 'PENDING', matchedBy: ['EMAIL'] } },
    });
    expect(await answer('DISTINCT')).toEqual({
      status: 'DISTINCT',
      decisionId: 'd1',
    });
    expect(store.markDistinct).toHaveBeenCalledWith(TX, 'd1', 'ana');
    expect(store.createDecision).not.toHaveBeenCalled();
  });

  it('LATER stores PENDING; an existing PENDING stays; never downgrades a DISTINCT', async () => {
    const fresh = setup();
    expect(await fresh.answer('LATER')).toEqual({
      status: 'PENDING',
      decisionId: 'd-new',
    });
    expect(fresh.store.createDecision).toHaveBeenCalledWith(
      TX,
      expect.anything(),
      'PENDING',
      ['PHONE', 'EMAIL'],
      'ana',
    );

    const pending = setup({
      pair: { decision: { id: 'd1', status: 'PENDING', matchedBy: ['PHONE'] } },
    });
    expect(await pending.answer('LATER')).toEqual({
      status: 'PENDING',
      decisionId: 'd1',
    });
    expect(pending.store.createDecision).not.toHaveBeenCalled();

    const distinct = setup({
      pair: {
        decision: { id: 'd2', status: 'DISTINCT', matchedBy: ['PHONE'] },
      },
    });
    expect(await distinct.answer('LATER')).toEqual({
      status: 'DISTINCT',
      decisionId: 'd2',
    });
    expect(distinct.store.createDecision).not.toHaveBeenCalled();
    expect(distinct.store.markDistinct).not.toHaveBeenCalled();
    expect(distinct.linkStore.recordEvents).not.toHaveBeenCalled();
  });

  it('DISTINCT / LATER / resolve DISTINCT lock both customers (advisory, then their groups) before reading the pair state; a merge that won the race → 409 ALREADY_LINKED', async () => {
    const mine = { tenantId: 'centro', customerId: 'c1' };
    const other = { tenantId: 'norte', customerId: 'n1' };
    const runs = [
      (s: ReturnType<typeof setup>) => s.answer('DISTINCT'),
      (s: ReturnType<typeof setup>) => s.answer('LATER'),
      (s: ReturnType<typeof setup>) =>
        s.service.resolve('ana', 'centro', 'd1', 'DISTINCT'),
    ];
    for (const run of runs) {
      const s = setup({
        found: {
          id: 'd1',
          status: 'PENDING',
          matchedBy: ['PHONE'],
          mine,
          other,
        },
      });
      await run(s);
      expect(s.linkStore.lockCustomers).toHaveBeenCalledWith(TX, [mine, other]);
      expect(s.linkStore.lockGroupsOf).toHaveBeenCalledWith(TX, [mine, other]);
      const order = (m: jest.Mock) => m.mock.invocationCallOrder[0];
      expect(order(s.linkStore.lockCustomers)).toBeLessThan(
        order(s.linkStore.lockGroupsOf),
      );
      expect(order(s.linkStore.lockGroupsOf)).toBeLessThan(
        order(s.store.pairState),
      );
    }
    // The merge committed first: under the locks the pair is one group.
    const raced = setup({ pair: { sameGroupId: 'g1' } });
    expect(await httpError(raced.answer('DISTINCT'))).toEqual({
      status: 409,
      code: 'ALREADY_LINKED',
    });
    expect(raced.store.createDecision).not.toHaveBeenCalled();
    expect(raced.store.markDistinct).not.toHaveBeenCalled();
  });

  it('SAME joining a group removes the PENDING decisions among every member of the resulting group, keeps DISTINCT ones', async () => {
    const { answer, linkStore } = setup({
      linkState: {
        memberships: [{ tenantId: 'norte', customerId: 'n1', groupId: 'g1' }],
        groups: [
          {
            id: 'g1',
            createdAt: new Date(),
            members: [
              { tenantId: 'norte', customerId: 'n1' },
              { tenantId: 'sur', customerId: 's1' },
            ],
          },
        ],
      },
    });
    expect(await answer('SAME')).toEqual({ status: 'LINKED', groupId: 'g1' });
    const [tx, refs] = linkStore.removePendingAmong.mock
      .calls[0] as unknown as [
      Tx,
      Array<{ tenantId: string; customerId: string }>,
    ];
    expect(tx).toBe(TX);
    expect(refs).toHaveLength(3);
    expect(refs).toEqual(
      expect.arrayContaining([
        { tenantId: 'centro', customerId: 'c1' },
        { tenantId: 'norte', customerId: 'n1' },
        { tenantId: 'sur', customerId: 's1' },
      ]),
    );
    // Only the answered pair's DISTINCT is resolved (explicit SAME wins).
    expect(linkStore.removeDecisions).toHaveBeenCalledWith(
      TX,
      [
        { tenantId: 'centro', customerId: 'c1' },
        { tenantId: 'norte', customerId: 'n1' },
      ],
      ['PENDING', 'DISTINCT'],
    );
  });

  it('DISTINCT / LATER of customers that no longer match → 400 CUSTOMERS_DO_NOT_MATCH; of a linked pair → 409 ALREADY_LINKED', async () => {
    const nomatch = setup({
      pair: { other: contact({ phone: '5599999999', email: 'otro@mail.mx' }) },
    });
    expect(await httpError(nomatch.answer('DISTINCT'))).toEqual({
      status: 400,
      code: 'CUSTOMERS_DO_NOT_MATCH',
    });
    const linked = setup({ pair: { sameGroupId: 'g1' } });
    expect(await httpError(linked.answer('LATER'))).toEqual({
      status: 409,
      code: 'ALREADY_LINKED',
    });
    const missing = setup({ pair: { other: null } });
    expect(await httpError(missing.answer('DISTINCT'))).toEqual({
      status: 404,
      code: 'CUSTOMER_NOT_FOUND',
    });
  });

  it('permission rule: update:Customer in the session + membership in the other branch (no permission needed there)', async () => {
    const ok = setup();
    await expect(
      ok.answer('DISTINCT', { tenantId: 'sur', customerId: 's1' }),
    ).resolves.toEqual({ status: 'DISTINCT', decisionId: 'd-new' });

    const noUpdate = setup({
      access: {
        centro: { kind: 'OK', ability: ability(['read', 'Customer']) },
      },
    });
    expect(await httpError(noUpdate.answer('LATER'))).toEqual({
      status: 403,
      code: 'NO_PERMISSION',
    });
    const notMember = setup();
    expect(
      await httpError(
        notMember.answer('SAME', { tenantId: 'oeste', customerId: 'o1' }),
      ),
    ).toEqual({ status: 403, code: 'NOT_A_MEMBER' });
    const inactive = setup({ access: { norte: { kind: 'TENANT_INACTIVE' } } });
    expect(await httpError(inactive.answer('DISTINCT'))).toEqual({
      status: 403,
      code: 'TENANT_INACTIVE',
    });
    expect(notMember.store.pairState).not.toHaveBeenCalled();
  });

  it('the other branch cannot be the session branch → 400 LINKED_TARGET_IS_SOURCE', async () => {
    const { answer } = setup();
    expect(
      await httpError(answer('SAME', { tenantId: 'centro', customerId: 'c2' })),
    ).toEqual({ status: 400, code: 'LINKED_TARGET_IS_SOURCE' });
  });

  it('matchToken stands for the hidden customer id (NONE access)', async () => {
    const { answer, tokens, store } = setup();
    const matchToken = tokens.seal(
      { userId: 'ana', sessionTenantId: 'centro', otherTenantId: 'sur' },
      's1',
    );
    await answer('LATER', { tenantId: 'sur', matchToken });
    expect(store.pairState).toHaveBeenCalledWith(
      TX,
      { tenantId: 'centro', customerId: 'c1' },
      { tenantId: 'sur', customerId: 's1' },
    );
  });

  it('expired, tampered or foreign matchToken → 410 MATCH_TOKEN_EXPIRED; neither id nor token → 400', async () => {
    const { answer } = setup();
    const old = new MatchTokenSealer(
      'a-test-secret-of-enough-length',
      () => NOW - 3 * 60 * 60 * 1000,
    ).seal(
      { userId: 'ana', sessionTenantId: 'centro', otherTenantId: 'sur' },
      's1',
    );
    expect(
      await httpError(answer('SAME', { tenantId: 'sur', matchToken: old })),
    ).toEqual({ status: 410, code: 'MATCH_TOKEN_EXPIRED' });
    const fresh = new MatchTokenSealer(
      'a-test-secret-of-enough-length',
      () => NOW,
    ).seal(
      { userId: 'ana', sessionTenantId: 'centro', otherTenantId: 'sur' },
      's1',
    );
    // Bound to `sur`: useless for `norte`.
    expect(
      await httpError(answer('SAME', { tenantId: 'norte', matchToken: fresh })),
    ).toEqual({ status: 410, code: 'MATCH_TOKEN_EXPIRED' });
    expect(
      await httpError(
        answer('SAME', { tenantId: 'sur', matchToken: `${fresh}x` }),
      ),
    ).toEqual({ status: 410, code: 'MATCH_TOKEN_EXPIRED' });
    expect(await httpError(answer('SAME', { tenantId: 'sur' }))).toEqual({
      status: 400,
      code: 'INVALID_ARGUMENT',
    });
  });

  it('a concurrent writer is retried; still colliding → 409 LINKED_CONCURRENT_UPDATE', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('unique', {
      code: 'P2002',
      clientVersion: 'x',
    });
    const once = setup({ failures: [p2002] });
    expect(await once.answer('DISTINCT')).toEqual({
      status: 'DISTINCT',
      decisionId: 'd-new',
    });
    const always = setup({ failures: [p2002, p2002, p2002] });
    expect(await httpError(always.answer('SAME'))).toEqual({
      status: 409,
      code: 'LINKED_CONCURRENT_UPDATE',
    });
  });
});

describe('CustomerDecisions inbox (doc 76 §5.4)', () => {
  const found: DecisionRow = {
    id: 'd1',
    status: 'PENDING',
    matchedBy: ['PHONE'],
    mine: { tenantId: 'centro', customerId: 'c1' },
    other: { tenantId: 'norte', customerId: 'n1' },
  };

  it('resolve SAME links and removes the decision; DISTINCT converts it', async () => {
    const same = setup({ found });
    expect(await same.service.resolve('ana', 'centro', 'd1', 'SAME')).toEqual({
      status: 'LINKED',
      groupId: 'g-new',
    });
    expect(same.store.findForBranch).toHaveBeenCalledWith('d1', 'centro');
    const distinct = setup({
      found,
      pair: { decision: { id: 'd1', status: 'PENDING', matchedBy: ['PHONE'] } },
    });
    expect(
      await distinct.service.resolve('ana', 'centro', 'd1', 'DISTINCT'),
    ).toEqual({ status: 'DISTINCT', decisionId: 'd1' });
    expect(distinct.store.markDistinct).toHaveBeenCalledWith(TX, 'd1', 'ana');
  });

  it('resolve / delete of a decision not involving the session branch → 404 DECISION_NOT_FOUND', async () => {
    const { service } = setup({ found: null });
    expect(
      await httpError(service.resolve('ana', 'centro', 'dx', 'DISTINCT')),
    ).toEqual({ status: 404, code: 'DECISION_NOT_FOUND' });
    expect(await httpError(service.remove('ana', 'centro', 'dx'))).toEqual({
      status: 404,
      code: 'DECISION_NOT_FOUND',
    });
  });

  it('delete undoes a DISTINCT / drops a PENDING (UNDONE audit); needs membership in the other branch', async () => {
    const ok = setup({ found: { ...found, status: 'DISTINCT' } });
    await ok.service.remove('ana', 'centro', 'd1');
    expect(ok.store.deleteDecision).toHaveBeenCalledWith(TX, 'd1');
    expect(events(ok.linkStore)).toEqual([
      expect.objectContaining({
        op: 'DECISION',
        status: 'UNDONE',
        targetTenantId: 'norte',
        targetCustomerId: 'n1',
        sourceCustomerId: 'c1',
      }),
    ]);
    const notMember = setup({
      found: { ...found, other: { tenantId: 'oeste', customerId: 'o1' } },
    });
    expect(
      await httpError(notMember.service.remove('ana', 'centro', 'd1')),
    ).toEqual({
      status: 403,
      code: 'NOT_A_MEMBER',
    });
    expect(notMember.store.deleteDecision).not.toHaveBeenCalled();
  });

  it('list: newest first page with nextCursor; other customerId only with read:Customer there, the name always', async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, s));
    const inbox: InboxRow[] = [
      {
        id: 'd3',
        status: 'PENDING',
        matchedBy: ['PHONE'],
        createdAt: at(3),
        resolvedAt: null,
        mine: { tenantId: 'centro', customerId: 'c1', customerName: 'Ana' },
        other: {
          tenantId: 'norte',
          branchName: 'Norte',
          customerId: 'n1',
          customerName: 'Ana N',
        },
        by: { userId: 'ana', name: 'Ana' },
      },
      {
        id: 'd2',
        status: 'PENDING',
        matchedBy: ['EMAIL'],
        createdAt: at(2),
        resolvedAt: null,
        mine: { tenantId: 'centro', customerId: 'c2', customerName: 'Bea' },
        other: {
          tenantId: 'sur',
          branchName: 'Sur',
          customerId: 's2',
          customerName: 'Bea S',
        },
        by: null,
      },
      {
        id: 'd1',
        status: 'PENDING',
        matchedBy: ['EMAIL'],
        createdAt: at(1),
        resolvedAt: null,
        mine: { tenantId: 'centro', customerId: 'c3', customerName: 'Cid' },
        other: {
          tenantId: 'sur',
          branchName: 'Sur',
          customerId: 's3',
          customerName: 'Cid S',
        },
        by: null,
      },
    ];
    const { service, store } = setup({ inbox });
    const page = await service.list('ana', 'centro', {
      status: 'PENDING',
      limit: 2,
    });
    expect(store.list).toHaveBeenCalledWith('centro', 'PENDING', null, 3);
    expect(page.items).toEqual([
      {
        id: 'd3',
        status: 'PENDING',
        matchedBy: ['PHONE'],
        customer: { customerId: 'c1', customerName: 'Ana' },
        other: {
          tenantId: 'norte',
          name: 'Norte',
          customerId: 'n1',
          customerName: 'Ana N',
        },
        by: { userId: 'ana', name: 'Ana' },
        at: at(3).toISOString(),
      },
      {
        id: 'd2',
        status: 'PENDING',
        matchedBy: ['EMAIL'],
        customer: { customerId: 'c2', customerName: 'Bea' },
        other: {
          tenantId: 'sur',
          name: 'Sur',
          customerId: null,
          customerName: 'Bea S',
        },
        by: null,
        at: at(2).toISOString(),
      },
    ]);
    expect(page.nextCursor).toEqual(expect.any(String));
    await service.list('ana', 'centro', {
      status: 'PENDING',
      limit: 2,
      cursor: page.nextCursor!,
    });
    expect(store.list).toHaveBeenLastCalledWith(
      'centro',
      'PENDING',
      { createdAt: at(2), id: 'd2' },
      3,
    );
  });

  it('list: an invalid cursor → 400 INVALID_ARGUMENT; last page → nextCursor null', async () => {
    const { service } = setup();
    expect(
      await httpError(
        service.list('ana', 'centro', { status: 'DISTINCT', cursor: 'junk' }),
      ),
    ).toEqual({ status: 400, code: 'INVALID_ARGUMENT' });
    expect(await service.list('ana', 'centro', { status: 'DISTINCT' })).toEqual(
      { items: [], nextCursor: null },
    );
  });
});
