/**
 * linked-products / T1 (S9, doc 75 §1, §9) — cross-branch authority: the
 * branches a person may act in and the ability there. The real
 * `CaslAbilityFactory` runs over an in-memory membership table, so these
 * tests check the same grants `PermissionsGuard` would see in that branch.
 */
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { BranchAuthority } from './branch-authority';
import {
  fakeMembershipDb,
  type Fixture,
} from './test-support/fake-membership-db';

const FIXTURE: Fixture = {
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-ajena', name: 'Ajena', isActive: true },
    { id: 't-b-norte', name: 'Norte', isActive: true },
  ],
  memberships: [
    { userId: 'u1', tenantId: 't-centro', grants: [['read', 'Product']] },
    {
      userId: 'u1',
      tenantId: 't-sur',
      grants: [
        ['read', 'Product'],
        ['create', 'Product'],
      ],
    },
    // Two memberships (two roles) in one branch: listed once, grants merge.
    { userId: 'u1', tenantId: 't-sur', grants: [['update', 'Product']] },
    { userId: 'u1', tenantId: 't-norte', grants: [] },
    { userId: 'u1', tenantId: 't-b-norte', grants: [['read', 'Product']] },
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Product']] },
    { userId: 'u2', tenantId: 't-ajena', grants: [['manage', 'all']] },
  ],
};

function authority() {
  const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
  return new BranchAuthority(db, new CaslAbilityFactory(db));
}

describe('BranchAuthority (linked-products T1, S9)', () => {
  it('memberBranches lists ACTIVE member branches once, sorted by name then id', async () => {
    await expect(authority().memberBranches('u1')).resolves.toEqual([
      { tenantId: 't-centro', name: 'Centro' },
      { tenantId: 't-b-norte', name: 'Norte' },
      { tenantId: 't-norte', name: 'Norte' },
      { tenantId: 't-sur', name: 'Sur' },
    ]);
  });

  it('memberBranches never lists a branch without membership, even when active', async () => {
    const ids = (await authority().memberBranches('u1')).map((b) => b.tenantId);
    expect(ids).not.toContain('t-ajena');
    await expect(authority().memberBranches('nobody')).resolves.toEqual([]);
  });

  it('abilityIn evaluates the grants of THAT branch, merged across its memberships', async () => {
    const sur = await authority().abilityIn('u1', 't-sur');
    expect(sur.can('read', 'Product')).toBe(true);
    expect(sur.can('create', 'Product')).toBe(true);
    expect(sur.can('update', 'Product')).toBe(true);

    const centro = await authority().abilityIn('u1', 't-centro');
    expect(centro.can('read', 'Product')).toBe(true);
    expect(centro.can('create', 'Product')).toBe(false);
  });

  it('abilityIn gives a non-member no ability at all (membership is always required)', async () => {
    const ability = await authority().abilityIn('u1', 't-ajena');
    expect(ability.rules).toEqual([]);
    expect(ability.can('read', 'Product')).toBe(false);
    expect(ability.can('manage', 'all')).toBe(false);
  });

  it('abilityIn never grants super-admin power: it always builds a member ability', async () => {
    const factory = { createForUser: jest.fn() };
    const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
    factory.createForUser.mockResolvedValue({ rules: [] });
    await new BranchAuthority(
      db,
      factory as unknown as CaslAbilityFactory,
    ).abilityIn('u1', 't-sur');
    expect(factory.createForUser).toHaveBeenCalledWith('u1', {
      tenantId: 't-sur',
      isSuperAdmin: false,
    });
  });

  it('accessIn reports NOT_A_MEMBER, TENANT_INACTIVE or OK with the ability', async () => {
    const a = authority();
    await expect(a.accessIn('u1', 't-ajena')).resolves.toEqual({
      kind: 'NOT_A_MEMBER',
    });
    await expect(a.accessIn('u1', 'missing-tenant')).resolves.toEqual({
      kind: 'NOT_A_MEMBER',
    });
    await expect(a.accessIn('u1', 't-cerrada')).resolves.toEqual({
      kind: 'TENANT_INACTIVE',
    });
    const ok = await a.accessIn('u1', 't-sur');
    expect(ok.kind).toBe('OK');
    if (ok.kind !== 'OK') throw new Error('unreachable');
    expect(ok.ability.can('create', 'Product')).toBe(true);
  });
});
