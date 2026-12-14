import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type { BranchAuthority } from '../../product-links/branch-authority';
import {
  DuplicateCheck,
  MAX_DUPLICATE_MATCHES,
} from './duplicate-check.service';
import type {
  DuplicateCheckStore,
  DuplicateRow,
  DuplicateSearch,
  LinkGroupRow,
} from './duplicate-check.store';
import { MatchTokenSealer } from './match-token';

const ability = (...grants: Array<[string, string]>): AppAbility => {
  const b = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [a, s] of grants) b.can(a as never, s as never);
  return b.build();
};

const row = (over: Partial<DuplicateRow>): DuplicateRow => ({
  tenantId: 'norte',
  id: 'n1',
  firstName: 'Roberto',
  lastName: 'Pérez',
  phoneCountryCode: '521',
  phone: '5512345678',
  email: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  decision: null,
  ...over,
});

function setup(
  rows: DuplicateRow[] = [],
  linked: string[] = [],
  groups: LinkGroupRow[] = [],
) {
  const abilities: Record<string, AppAbility> = {
    norte: ability(['update', 'Customer'], ['read', 'Customer']),
    sur: ability(['read', 'Customer']),
    oeste: ability(['create', 'Customer']),
  };
  const store = {
    find: jest.fn<Promise<DuplicateRow[]>, [DuplicateSearch]>(() =>
      Promise.resolve(rows),
    ),
    linkedCustomerIds: jest.fn(() => Promise.resolve(linked)),
    linkGroupsOf: jest.fn<
      Promise<LinkGroupRow[]>,
      [Array<{ tenantId: string; customerId: string }>]
    >(() => Promise.resolve(groups)),
  };
  const authority = {
    memberBranches: jest.fn(() =>
      Promise.resolve([
        { tenantId: 'centro', name: 'Centro' },
        { tenantId: 'norte', name: 'Norte' },
        { tenantId: 'oeste', name: 'Oeste' },
        { tenantId: 'sur', name: 'Sur' },
      ]),
    ),
    abilityIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(abilities[t] ?? ability()),
    ),
  };
  const tokens = new MatchTokenSealer('a-test-secret-of-enough-length', () =>
    Date.UTC(2026, 11, 12, 10),
  );
  const service = new DuplicateCheck(
    store as unknown as DuplicateCheckStore,
    authority as unknown as BranchAuthority,
    tokens,
  );
  return { service, store, authority, tokens };
}

/** Every member row of one link group (what linkGroupsOf returns). */
const group = (
  groupId: string,
  members: Array<[string, string]>,
): LinkGroupRow[] =>
  members.map(([tenantId, customerId]) => ({
    groupId,
    groupCreatedAt: new Date('2026-02-01T00:00:00Z'),
    tenantId,
    customerId,
  }));

const PHONE = { phoneCountryCode: '52', phone: '5512345678' };

describe('DuplicateCheck — POST /customers/duplicate-check (doc 76 §5.1)', () => {
  it('move-sale T2 (M4): onlyTenantId searches that branch alone, before the cap', async () => {
    const many = Array.from({ length: MAX_DUPLICATE_MATCHES }, (_, i) =>
      row({ tenantId: 'norte', id: `n${i}` }),
    );
    const { service, store } = setup([
      ...many,
      row({ tenantId: 'sur', id: 's1' }),
    ]);
    store.find.mockImplementation((search: DuplicateSearch) =>
      Promise.resolve(
        [...many, row({ tenantId: 'sur', id: 's1' })].filter((r) =>
          search.tenantIds.includes(r.tenantId),
        ),
      ),
    );
    const { matches } = await service.check(
      'ana',
      'centro',
      { ...PHONE },
      { onlyTenantId: 'sur' },
    );
    expect(store.find.mock.calls[0][0].tenantIds).toEqual(['sur']);
    expect(matches.map((m) => m.customerName)).toEqual(['Roberto Pérez']);
    expect(matches[0].tenantId).toBe('sur');
    // A branch the person is not a member of (or the session one) → none.
    expect(
      await service.check('ana', 'centro', { ...PHONE }, { onlyTenantId: 'x' }),
    ).toEqual({ matches: [] });
    expect(
      await service.check(
        'ana',
        'centro',
        { ...PHONE },
        { onlyTenantId: 'centro' },
      ),
    ).toEqual({ matches: [] });
  });

  it('nothing to match (no email, phone without country code) → no query', async () => {
    const { service, store } = setup();
    expect(
      await service.check('ana', 'centro', { phone: '5512345678' }),
    ).toEqual({ matches: [] });
    expect(store.find).not.toHaveBeenCalled();
  });

  it('searches only OTHER active member branches, with the normalized phone and email, in one query', async () => {
    const { service, store } = setup();
    await service.check('ana', 'centro', {
      ...PHONE,
      email: '  Roberto@Mail.MX ',
    });
    expect(store.find).toHaveBeenCalledTimes(1);
    const search = store.find.mock.calls[0][0];
    expect(search.tenantIds).toEqual(['norte', 'oeste', 'sur']);
    expect(search.email).toBe('roberto@mail.mx');
    expect(search.phonePairs).toEqual(
      expect.arrayContaining([
        { phoneCountryCode: '521', phone: '5512345678' },
      ]),
    );
    expect(search.source).toBeNull();
    expect(search.excludeCustomerIds).toEqual([]);
    expect(search.limitPerTenant).toBe(MAX_DUPLICATE_MATCHES);
  });

  it('with customerId: the pair is the source of decisions and its linked customers are excluded', async () => {
    const { service, store } = setup([], ['n7', 's7']);
    await service.check('ana', 'centro', { ...PHONE, customerId: 'c1' });
    expect(store.linkedCustomerIds).toHaveBeenCalledWith('centro', 'c1');
    const search = store.find.mock.calls[0][0];
    expect(search.source).toEqual({ tenantId: 'centro', customerId: 'c1' });
    expect(search.excludeCustomerIds).toEqual(['n7', 's7']);
  });

  it('EDIT / READ / NONE access; NONE shows only the name and the branch (no customerId)', async () => {
    const { service, tokens } = setup([
      row({ tenantId: 'sur', id: 's1', email: 'roberto@mail.mx' }),
      row({ tenantId: 'oeste', id: 'o1', phone: '9999999999' }),
      row({ tenantId: 'norte', id: 'n1', decision: 'PENDING' }),
    ]);
    const out = await service.check('ana', 'centro', {
      ...PHONE,
      email: 'roberto@mail.mx',
    });
    expect(out.matches).toEqual([
      {
        tenantId: 'norte',
        branchName: 'Norte',
        customerId: 'n1',
        customerName: 'Roberto Pérez',
        matchedBy: ['PHONE'],
        access: 'EDIT',
        linked: false,
        linkable: true,
        decision: 'PENDING',
        matchToken: expect.any(String) as unknown,
      },
      {
        tenantId: 'oeste',
        branchName: 'Oeste',
        customerId: null,
        customerName: 'Roberto Pérez',
        matchedBy: [],
        access: 'NONE',
        linked: false,
        linkable: true,
        decision: null,
        matchToken: expect.any(String) as unknown,
      },
      {
        tenantId: 'sur',
        branchName: 'Sur',
        customerId: 's1',
        customerName: 'Roberto Pérez',
        matchedBy: ['PHONE', 'EMAIL'],
        access: 'READ',
        linked: false,
        linkable: true,
        decision: null,
        matchToken: expect.any(String) as unknown,
      },
    ]);
    // NONE: the token opens to the hidden id for this person and branches.
    const none = out.matches[1];
    expect(
      tokens.open(
        { userId: 'ana', sessionTenantId: 'centro', otherTenantId: 'oeste' },
        none.matchToken,
      ),
    ).toBe('o1');
    expect(JSON.stringify(none)).not.toContain('o1');
  });

  it('matchToken is stable for the same input (debounced calls while typing)', async () => {
    const rows = [row({})];
    const a = await setup(rows).service.check('ana', 'centro', PHONE);
    const b = await setup(rows).service.check('ana', 'centro', PHONE);
    expect(a.matches[0].matchToken).toBe(b.matches[0].matchToken);
  });

  it(`at most ${MAX_DUPLICATE_MATCHES} matches, ordered by branch then oldest; abilities only for branches with matches`, async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      row({
        tenantId: i % 2 ? 'sur' : 'norte',
        id: `x${i}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
      }),
    );
    const { service, authority } = setup(many);
    const out = await service.check('ana', 'centro', PHONE);
    expect(out.matches).toHaveLength(MAX_DUPLICATE_MATCHES);
    expect(out.matches.slice(0, 13).every((m) => m.tenantId === 'norte')).toBe(
      true,
    );
    const tenants = authority.abilityIn.mock.calls.map((c) => c[1]);
    expect(tenants.sort()).toEqual(['norte', 'sur']);
  });

  it('no other member branch → no query', async () => {
    const { service, store, authority } = setup();
    authority.memberBranches.mockResolvedValueOnce([
      { tenantId: 'centro', name: 'Centro' },
    ]);
    expect(await service.check('ana', 'centro', PHONE)).toEqual({
      matches: [],
    });
    expect(store.find).not.toHaveBeenCalled();
  });
  describe('linkable (the SAME rule of the linking planner, doc 76 §5.1)', () => {
    it('new customer: the candidate group already holds a session-branch customer → linkable false, GROUP_CONFLICT, nothing else revealed', async () => {
      const { service, store } = setup(
        [row({ tenantId: 'norte', id: 'n1' })],
        [],
        group('g1', [
          ['norte', 'n1'],
          ['centro', 'c9'],
        ]),
      );
      const out = await service.check('ana', 'centro', PHONE);
      expect(store.linkGroupsOf).toHaveBeenCalledTimes(1);
      expect(store.linkGroupsOf).toHaveBeenCalledWith([
        { tenantId: 'norte', customerId: 'n1' },
      ]);
      expect(out.matches[0]).toMatchObject({
        customerId: 'n1',
        linkable: false,
        linkReason: 'GROUP_CONFLICT',
      });
      expect(JSON.stringify(out.matches[0])).not.toContain('c9');
      expect(JSON.stringify(out.matches[0])).not.toContain('g1');
    });

    it('the session-branch member of the candidate group IS customerId → linkable true', async () => {
      const { service, store } = setup(
        [row({ tenantId: 'norte', id: 'n1' })],
        [],
        group('g1', [
          ['norte', 'n1'],
          ['centro', 'c1'],
        ]),
      );
      const out = await service.check('ana', 'centro', {
        ...PHONE,
        customerId: 'c1',
      });
      expect(store.linkGroupsOf).toHaveBeenCalledWith([
        { tenantId: 'centro', customerId: 'c1' },
        { tenantId: 'norte', customerId: 'n1' },
      ]);
      expect(out.matches[0].linkable).toBe(true);
      expect(out.matches[0]).not.toHaveProperty('linkReason');
    });

    it('customerId in a group whose branches overlap the candidate group → linkable false', async () => {
      const { service } = setup(
        [
          row({ tenantId: 'norte', id: 'n1' }),
          row({ tenantId: 'oeste', id: 'o1' }),
        ],
        [],
        [
          // c1's group already has a Sur customer…
          ...group('gA', [
            ['centro', 'c1'],
            ['sur', 's1'],
          ]),
          // …and so does n1's: merging would put two Sur customers together.
          ...group('gB', [
            ['norte', 'n1'],
            ['sur', 's2'],
          ]),
        ],
      );
      const out = await service.check('ana', 'centro', {
        ...PHONE,
        customerId: 'c1',
      });
      expect(out.matches.map((m) => [m.tenantId, m.linkable])).toEqual([
        ['norte', false],
        ['oeste', true],
      ]);
      expect(out.matches[0].linkReason).toBe('GROUP_CONFLICT');
    });

    it('plain candidate (no group) → linkable true, one batched group read for all matches', async () => {
      const { service, store } = setup([
        row({ tenantId: 'norte', id: 'n1' }),
        row({ tenantId: 'sur', id: 's1' }),
      ]);
      const out = await service.check('ana', 'centro', PHONE);
      expect(out.matches.map((m) => m.linkable)).toEqual([true, true]);
      expect(out.matches.some((m) => 'linkReason' in m)).toBe(false);
      expect(store.linkGroupsOf).toHaveBeenCalledTimes(1);
    });

    it('no matches → no group read', async () => {
      const { service, store } = setup();
      await service.check('ana', 'centro', PHONE);
      expect(store.linkGroupsOf).not.toHaveBeenCalled();
    });
  });
});
