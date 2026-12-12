import {
  checkCustomerLinkShape,
  planCustomerLink,
} from './customer-link-planner';
import type {
  CustomerLinkGroupState,
  CustomerLinkState,
  CustomerRef,
} from './customer-link.types';

const ref = (tenantId: string, customerId: string): CustomerRef => ({
  tenantId,
  customerId,
});

function state(
  refs: CustomerRef[],
  groups: CustomerLinkGroupState[] = [],
  opts: { missing?: string[]; archived?: string[] } = {},
): CustomerLinkState {
  const memberships = groups.flatMap((g) =>
    g.members
      .filter((m) =>
        refs.some(
          (r) => r.tenantId === m.tenantId && r.customerId === m.customerId,
        ),
      )
      .map((m) => ({ ...m, groupId: g.id })),
  );
  return {
    customers: refs
      .filter((r) => !opts.missing?.includes(r.customerId))
      .map((r) => ({
        tenantId: r.tenantId,
        id: r.customerId,
        archived: !!opts.archived?.includes(r.customerId),
      })),
    memberships,
    groups,
  };
}

const group = (
  id: string,
  members: CustomerRef[],
  createdAt = new Date('2026-01-01T00:00:00Z'),
): CustomerLinkGroupState => ({ id, createdAt, members });

describe('checkCustomerLinkShape', () => {
  it('dedupes the same customer and keeps the order', () => {
    expect(
      checkCustomerLinkShape([ref('a', '1'), ref('b', '2'), ref('a', '1')]),
    ).toEqual({ ok: true, members: [ref('a', '1'), ref('b', '2')] });
  });

  it('two customers of one branch → BRANCH_TWICE', () => {
    expect(checkCustomerLinkShape([ref('a', '1'), ref('a', '2')])).toEqual({
      ok: false,
      reason: 'BRANCH_TWICE',
    });
  });

  it('fewer than two branches → TOO_FEW_MEMBERS', () => {
    expect(checkCustomerLinkShape([ref('a', '1')])).toEqual({
      ok: false,
      reason: 'TOO_FEW_MEMBERS',
    });
    expect(checkCustomerLinkShape([])).toEqual({
      ok: false,
      reason: 'TOO_FEW_MEMBERS',
    });
  });
});

describe('planCustomerLink', () => {
  const members = [ref('a', '1'), ref('b', '2')];

  it('a missing or archived customer → NOT_FOUND', () => {
    expect(
      planCustomerLink(members, state(members, [], { missing: ['2'] })),
    ).toEqual({ kind: 'SKIP', reason: 'NOT_FOUND' });
    expect(
      planCustomerLink(members, state(members, [], { archived: ['1'] })),
    ).toEqual({ kind: 'SKIP', reason: 'NOT_FOUND' });
  });

  it('no group → a new group with every requested customer', () => {
    expect(planCustomerLink(members, state(members))).toEqual({
      kind: 'PLAN',
      plan: {
        survivorGroupId: null,
        mergedGroupIds: [],
        merged: false,
        newMembers: members,
        involvedTenantIds: ['a', 'b'],
      },
    });
  });

  it('one side in a group → the other joins it (not a merge)', () => {
    const g = group('g1', [ref('a', '1'), ref('c', '3')]);
    expect(planCustomerLink(members, state(members, [g]))).toEqual({
      kind: 'PLAN',
      plan: {
        survivorGroupId: 'g1',
        mergedGroupIds: [],
        merged: false,
        newMembers: [ref('b', '2')],
        involvedTenantIds: ['a', 'b'],
      },
    });
  });

  it('every requested customer already in the same group → ALREADY_LINKED', () => {
    const g = group('g1', [ref('a', '1'), ref('b', '2')]);
    expect(planCustomerLink(members, state(members, [g]))).toEqual({
      kind: 'SKIP',
      reason: 'ALREADY_LINKED',
      groupId: 'g1',
    });
  });

  it('joining a group that already has another customer of a requested branch → GROUP_CONFLICT', () => {
    const g = group('g1', [ref('a', '1'), ref('b', '9')]);
    const req = [ref('a', '1'), ref('b', '2')];
    expect(planCustomerLink(req, state(req, [g]))).toEqual({
      kind: 'SKIP',
      reason: 'GROUP_CONFLICT',
    });
  });

  it('two groups sharing a branch → GROUP_CONFLICT', () => {
    const g1 = group('g1', [ref('a', '1'), ref('c', '3')]);
    const g2 = group('g2', [ref('b', '2'), ref('c', '4')]);
    expect(planCustomerLink(members, state(members, [g1, g2]))).toEqual({
      kind: 'SKIP',
      reason: 'GROUP_CONFLICT',
    });
  });

  it('two groups without common branches → merge; the bigger (then older, then smaller id) survives; merged branches are involved', () => {
    const g1 = group('g1', [ref('a', '1'), ref('c', '3')]);
    const g2 = group('g2', [ref('b', '2'), ref('d', '4'), ref('e', '5')]);
    expect(planCustomerLink(members, state(members, [g1, g2]))).toEqual({
      kind: 'PLAN',
      plan: {
        survivorGroupId: 'g2',
        mergedGroupIds: ['g1'],
        merged: true,
        newMembers: [],
        involvedTenantIds: ['a', 'b', 'c'],
      },
    });

    const older = group('gz', [ref('a', '1'), ref('c', '3')], new Date(0));
    const newer = group('ga', [ref('b', '2'), ref('d', '4')]);
    const decision = planCustomerLink(members, state(members, [older, newer]));
    expect(decision).toMatchObject({
      kind: 'PLAN',
      plan: { survivorGroupId: 'gz', mergedGroupIds: ['ga'] },
    });

    const x = group('gx', [ref('a', '1'), ref('c', '3')]);
    const y = group('gy', [ref('b', '2'), ref('d', '4')]);
    expect(planCustomerLink(members, state(members, [y, x]))).toMatchObject({
      kind: 'PLAN',
      plan: { survivorGroupId: 'gx', mergedGroupIds: ['gy'] },
    });
  });

  it('three requested customers: a new one plus two groups merge', () => {
    const req = [ref('a', '1'), ref('b', '2'), ref('f', '6')];
    const g1 = group('g1', [ref('a', '1'), ref('c', '3')]);
    const g2 = group('g2', [ref('b', '2'), ref('d', '4')], new Date(0));
    expect(planCustomerLink(req, state(req, [g1, g2]))).toEqual({
      kind: 'PLAN',
      plan: {
        survivorGroupId: 'g2',
        mergedGroupIds: ['g1'],
        merged: true,
        newMembers: [ref('f', '6')],
        involvedTenantIds: ['a', 'b', 'f', 'c'],
      },
    });
  });
});
