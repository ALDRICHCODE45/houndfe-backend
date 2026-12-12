/**
 * linked-products / T10 (S13, doc 75 §6.2) — the pure decision of one group
 * of `POST /product-links`: request shape (BRANCH_TWICE, TOO_FEW_MEMBERS),
 * then, from the state read in the transaction, NOT_FOUND, ALREADY_LINKED,
 * GROUP_CONFLICT, or the plan (new group, join, merge with re-keyed
 * variant links, auto variant matching).
 */
import type { LinkGroupState, LinkState, PoolVariant } from './link.types';
import { checkLinkShape, planLink } from './link-planner';
import { deterministicUuid } from './variant-matching';

const m = (tenantId: string, productId = `p-${tenantId}`) => ({
  tenantId,
  productId,
});

const state = (data: Partial<LinkState> = {}): LinkState => ({
  products: [],
  memberships: [],
  groups: [],
  variants: [],
  ...data,
});

const found = (...refs: Array<{ tenantId: string; productId: string }>) =>
  refs.map((r) => ({ tenantId: r.tenantId, id: r.productId, archived: false }));

const group = (
  id: string,
  members: Array<{ tenantId: string; productId: string }>,
  links: LinkGroupState['links'] = [],
  createdAt = new Date('2026-01-01'),
): LinkGroupState => ({ id, createdAt, members, links });

const variant = (
  id: string,
  tenantId: string,
  data: Partial<PoolVariant> = {},
): PoolVariant => ({
  id,
  tenantId,
  productId: `p-${tenantId}`,
  name: id,
  sku: null,
  barcode: null,
  combinationKey: null,
  ...data,
});

describe('checkLinkShape (doc 75 §6.2)', () => {
  it('dedupes the same product listed twice', () => {
    expect(checkLinkShape([m('A'), m('A'), m('B')])).toEqual({
      ok: true,
      members: [m('A'), m('B')],
    });
  });

  it('BRANCH_TWICE: two products of one branch', () => {
    expect(checkLinkShape([m('A', 'p1'), m('A', 'p2'), m('B')])).toEqual({
      ok: false,
      reason: 'BRANCH_TWICE',
    });
  });

  it.each([[[]], [[m('A')]], [[m('A'), m('A')]]])(
    'TOO_FEW_MEMBERS: fewer than two branches (%j)',
    (members) => {
      expect(checkLinkShape(members)).toEqual({
        ok: false,
        reason: 'TOO_FEW_MEMBERS',
      });
    },
  );
});

describe('planLink (doc 75 §6.2)', () => {
  const A = m('A');
  const B = m('B');
  const C = m('C');

  it('NOT_FOUND: a product missing in its branch', () => {
    expect(planLink([A, B], state({ products: found(A) }))).toEqual({
      kind: 'SKIP',
      reason: 'NOT_FOUND',
    });
  });

  it('NOT_FOUND: an archived product', () => {
    expect(
      planLink(
        [A, B],
        state({
          products: [...found(A), { tenantId: 'B', id: 'p-B', archived: true }],
        }),
      ),
    ).toEqual({ kind: 'SKIP', reason: 'NOT_FOUND' });
  });

  it('new group: every product unlinked', () => {
    const decision = planLink([A, B], state({ products: found(A, B) }));
    expect(decision).toEqual({
      kind: 'PLAN',
      plan: {
        survivorGroupId: null,
        mergedGroupIds: [],
        merged: false,
        newMembers: [A, B],
        rekeys: [],
        newLinks: [],
        involvedTenantIds: ['A', 'B'],
        variantMatches: { matched: [], unmatched: [] },
      },
    });
  });

  it('ALREADY_LINKED: all in the same group (with its id)', () => {
    expect(
      planLink(
        [A, B],
        state({
          products: found(A, B),
          memberships: [
            { ...A, groupId: 'g1' },
            { ...B, groupId: 'g1' },
          ],
          groups: [group('g1', [A, B, C])],
        }),
      ),
    ).toEqual({ kind: 'SKIP', reason: 'ALREADY_LINKED', groupId: 'g1' });
  });

  it('join: the unlinked product joins the existing group, untouched members are not involved', () => {
    const decision = planLink(
      [C, A],
      state({
        products: found(A, C),
        memberships: [{ ...A, groupId: 'g1' }],
        groups: [group('g1', [A, B])],
      }),
    );
    expect(decision).toMatchObject({
      kind: 'PLAN',
      plan: {
        survivorGroupId: 'g1',
        mergedGroupIds: [],
        merged: false,
        newMembers: [C],
        involvedTenantIds: ['C', 'A'],
      },
    });
  });

  it('GROUP_CONFLICT: joining a group that already has another product of that branch', () => {
    expect(
      planLink(
        [m('B', 'other'), A],
        state({
          products: found(m('B', 'other'), A),
          memberships: [{ ...A, groupId: 'g1' }],
          groups: [group('g1', [A, B])],
        }),
      ),
    ).toEqual({ kind: 'SKIP', reason: 'GROUP_CONFLICT' });
  });

  it('GROUP_CONFLICT: two groups that share a branch', () => {
    const D = m('D');
    expect(
      planLink(
        [A, B],
        state({
          products: found(A, B),
          memberships: [
            { ...A, groupId: 'g1' },
            { ...B, groupId: 'g2' },
          ],
          groups: [
            group('g1', [A, m('Z', 'z1')]),
            group('g2', [B, m('Z', 'z2'), D]),
          ],
        }),
      ),
    ).toEqual({ kind: 'SKIP', reason: 'GROUP_CONFLICT' });
  });

  it('merge: disjoint groups fold into the biggest, keys are kept and colliding ones re-keyed', () => {
    const Z = m('Z', 'z1');
    const Y = m('Y', 'y1');
    const X = m('X', 'x1');
    const g1 = group(
      'g1',
      [A, Z],
      [
        { variantLinkKey: 'k1', tenantId: 'A', variantId: 'a1' },
        { variantLinkKey: 'k1', tenantId: 'Z', variantId: 'z1v' },
      ],
    );
    const g2 = group(
      'g2',
      [B, Y, X],
      [
        { variantLinkKey: 'k1', tenantId: 'B', variantId: 'b1' },
        { variantLinkKey: 'k1', tenantId: 'Y', variantId: 'y1v' },
        { variantLinkKey: 'k9', tenantId: 'B', variantId: 'b2' },
        { variantLinkKey: 'k9', tenantId: 'X', variantId: 'x1v' },
      ],
    );
    const decision = planLink(
      [A, B, C],
      state({
        products: found(A, B, C),
        memberships: [
          { ...A, groupId: 'g1' },
          { ...B, groupId: 'g2' },
        ],
        groups: [g1, g2],
        variants: [
          variant('a1', 'A', { sku: 'S' }),
          variant('b1', 'B', { sku: 'S' }),
          variant('b2', 'B'),
        ],
      }),
    );
    const rekeyed = deterministicUuid('rekey:g1:k1');
    expect(decision).toEqual({
      kind: 'PLAN',
      plan: {
        survivorGroupId: 'g2',
        mergedGroupIds: ['g1'],
        merged: true,
        newMembers: [C],
        rekeys: [{ groupId: 'g1', from: 'k1', to: rekeyed }],
        newLinks: [],
        involvedTenantIds: ['A', 'B', 'C', 'Z'],
        variantMatches: { matched: [], unmatched: [] },
      },
    });
  });

  it('merge tie: same size → the oldest group survives, then the smallest id', () => {
    const plan = (groups: LinkGroupState[]) =>
      planLink(
        [A, B],
        state({
          products: found(A, B),
          memberships: [
            { ...A, groupId: groups[0].id },
            { ...B, groupId: groups[1].id },
          ],
          groups,
        }),
      );
    expect(
      plan([
        group('g9', [A, m('Z')], [], new Date('2026-01-01')),
        group('g1', [B, m('Y')], [], new Date('2026-02-01')),
      ]),
    ).toMatchObject({
      plan: { survivorGroupId: 'g9', mergedGroupIds: ['g1'] },
    });
    expect(
      plan([group('g9', [A, m('Z')]), group('g1', [B, m('Y')])]),
    ).toMatchObject({
      plan: { survivorGroupId: 'g1', mergedGroupIds: ['g9'] },
    });
  });

  it('auto-matches the unlinked variants and lists the rest as unmatched', () => {
    const decision = planLink(
      [A, B],
      state({
        products: found(A, B),
        variants: [
          variant('b1', 'B', { combinationKey: 'rojo|m', name: 'Rojo / M' }),
          variant('a1', 'A', { combinationKey: 'rojo|m', name: 'Rojo / M' }),
          variant('b2', 'B', { combinationKey: 'azul|l', name: 'Azul / L' }),
        ],
      }),
    );
    expect(decision).toMatchObject({
      kind: 'PLAN',
      plan: {
        newLinks: [
          expect.objectContaining({ tenantId: 'A', variantId: 'a1' }),
          expect.objectContaining({ tenantId: 'B', variantId: 'b1' }),
        ],
        variantMatches: {
          matched: [
            {
              matchedBy: 'COMBINATION',
              variants: [
                { tenantId: 'A', variantId: 'a1', name: 'Rojo / M' },
                { tenantId: 'B', variantId: 'b1', name: 'Rojo / M' },
              ],
            },
          ],
          unmatched: [{ tenantId: 'B', variantId: 'b2', name: 'Azul / L' }],
        },
      },
    });
  });
});
