/**
 * linked-products / T10 (S13, doc 75 §6.2) — the pure decision of one group
 * of `POST /product-links`. The real run and the dryRun call exactly these
 * functions on the same state, so the dryRun answer is the real one.
 *
 *   1. checkLinkShape (request only): the same product twice counts once;
 *      two products of one branch → BRANCH_TWICE; fewer than two branches →
 *      TOO_FEW_MEMBERS.
 *   2. planLink (state read in the group's transaction):
 *      - a product missing in its branch, or archived → NOT_FOUND;
 *      - every product already in the same group → ALREADY_LINKED (groupId);
 *      - the resulting group would hold two products of one branch →
 *        GROUP_CONFLICT (two groups sharing a branch, or a group that
 *        already has another product of a requested branch);
 *      - else the plan. No group → a new one. One group → the others join
 *        it. Several → merge: the group with most members survives (then the
 *        oldest, then the smallest id); the others' members, variant links
 *        and audit rows move to it. A variant key of a merged group that the
 *        survivor (or an earlier merged group) already uses is renamed first
 *        to a deterministic new key, so existing variant links are kept and
 *        never fused by accident. Then automatic variant matching
 *        (variant-matching.ts) for the variants that are not linked yet.
 *
 * Involved branches (authorized with update:Product, and audited): the
 * requested ones plus every branch of a merged group (their rows move).
 * The survivor's other members are not touched, so they are not involved.
 */
import type {
  LinkGroupState,
  LinkMemberRef,
  LinkSkipReason,
  LinkState,
  PlanDecision,
  VariantLinkRow,
} from './link.types';
import { freshKey, matchVariants } from './variant-matching';

export type ShapeCheck =
  | { ok: true; members: LinkMemberRef[] }
  | {
      ok: false;
      reason: Extract<LinkSkipReason, 'BRANCH_TWICE' | 'TOO_FEW_MEMBERS'>;
    };

export function checkLinkShape(members: readonly LinkMemberRef[]): ShapeCheck {
  const unique: LinkMemberRef[] = [];
  for (const m of members) {
    if (
      !unique.some(
        (u) => u.tenantId === m.tenantId && u.productId === m.productId,
      )
    ) {
      unique.push({ tenantId: m.tenantId, productId: m.productId });
    }
  }
  const tenants = new Set(unique.map((m) => m.tenantId));
  if (tenants.size !== unique.length)
    return { ok: false, reason: 'BRANCH_TWICE' };
  if (tenants.size < 2) return { ok: false, reason: 'TOO_FEW_MEMBERS' };
  return { ok: true, members: unique };
}

const refKey = (tenantId: string, productId: string) =>
  `${tenantId}\u0000${productId}`;

/** Most members, then oldest, then smallest id. */
function survivorOrder(a: LinkGroupState, b: LinkGroupState): number {
  return (
    b.members.length - a.members.length ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function planLink(
  members: readonly LinkMemberRef[],
  state: LinkState,
): PlanDecision {
  const products = new Map(
    state.products.map((p) => [refKey(p.tenantId, p.id), p]),
  );
  for (const m of members) {
    const p = products.get(refKey(m.tenantId, m.productId));
    if (!p || p.archived) return { kind: 'SKIP', reason: 'NOT_FOUND' };
  }

  const groupOf = new Map(
    state.memberships.map((r) => [refKey(r.tenantId, r.productId), r.groupId]),
  );
  const groupIds = members.map(
    (m) => groupOf.get(refKey(m.tenantId, m.productId)) ?? null,
  );
  if (groupIds[0] && groupIds.every((g) => g === groupIds[0])) {
    return { kind: 'SKIP', reason: 'ALREADY_LINKED', groupId: groupIds[0] };
  }

  const byId = new Map(state.groups.map((g) => [g.id, g]));
  const groups = [...new Set(groupIds.filter((g): g is string => !!g))]
    .map((id) => byId.get(id))
    .filter((g): g is LinkGroupState => !!g)
    .sort(survivorOrder);

  const productIn = new Map<string, string>();
  const place = (m: LinkMemberRef) => {
    const held = productIn.get(m.tenantId);
    if (held !== undefined && held !== m.productId) return false;
    productIn.set(m.tenantId, m.productId);
    return true;
  };
  for (const g of groups) {
    for (const m of g.members) {
      if (!place(m)) return { kind: 'SKIP', reason: 'GROUP_CONFLICT' };
    }
  }
  for (const m of members) {
    if (!place(m)) return { kind: 'SKIP', reason: 'GROUP_CONFLICT' };
  }

  const [survivor, ...mergedAway] = groups;
  const usedKeys = new Set(survivor?.links.map((l) => l.variantLinkKey));
  const rekeys: Array<{ groupId: string; from: string; to: string }> = [];
  const links: VariantLinkRow[] = [...(survivor?.links ?? [])];
  for (const g of mergedAway) {
    const renamed = new Map<string, string>();
    const keys = [...new Set(g.links.map((l) => l.variantLinkKey))].sort();
    for (const key of keys) {
      if (usedKeys.has(key)) {
        const to = freshKey(`rekey:${g.id}:${key}`, usedKeys);
        renamed.set(key, to);
        rekeys.push({ groupId: g.id, from: key, to });
      } else {
        usedKeys.add(key);
      }
    }
    for (const l of g.links) {
      links.push({
        ...l,
        variantLinkKey: renamed.get(l.variantLinkKey) ?? l.variantLinkKey,
      });
    }
  }

  const tenantIds = members.map((m) => m.tenantId);
  const requested = new Set(tenantIds);
  const extra = [
    ...new Set(mergedAway.flatMap((g) => g.members.map((m) => m.tenantId))),
  ]
    .filter((t) => !requested.has(t))
    .sort();

  const { matches, newLinks } = matchVariants({
    tenantIds,
    variants: state.variants,
    links,
    usedKeys,
  });

  return {
    kind: 'PLAN',
    plan: {
      survivorGroupId: survivor?.id ?? null,
      mergedGroupIds: mergedAway.map((g) => g.id),
      merged: mergedAway.length > 0,
      newMembers: members.filter(
        (m) => !groupOf.has(refKey(m.tenantId, m.productId)),
      ),
      rekeys,
      newLinks,
      involvedTenantIds: [...tenantIds, ...extra],
      variantMatches: matches,
    },
  };
}
