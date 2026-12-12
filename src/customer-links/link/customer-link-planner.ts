/**
 * linked-customers / T5 (S4, doc 76 §5.2, §5.5; doc 75 §6.2) — the pure
 * decision of one group of `POST /customer-links` and of a `SAME` answer.
 * The real run and the dryRun call exactly these functions on the same
 * state, so the dryRun answer is the real one.
 *
 *   1. checkCustomerLinkShape (request only): the same customer twice counts
 *      once; two customers of one branch → BRANCH_TWICE; fewer than two
 *      branches → TOO_FEW_MEMBERS.
 *   2. planCustomerLink (state read in the group's transaction):
 *      - a customer missing in its branch, or archived → NOT_FOUND;
 *      - every customer already in the same group → ALREADY_LINKED;
 *      - the resulting group would hold two customers of one branch →
 *        GROUP_CONFLICT;
 *      - else the plan. No group → a new one. One group → the others join
 *        it. Several → merge: the group with most members survives (then the
 *        oldest, then the smallest id); the others' members and audit rows
 *        move to it.
 *
 * Involved branches (authorized and audited): the requested ones plus every
 * branch of a merged group (their rows move). The survivor's other members
 * are not touched. No variant matching (customers have none).
 */
import type {
  CustomerLinkGroupState,
  CustomerLinkSkipReason,
  CustomerLinkState,
  CustomerPlanDecision,
  CustomerRef,
} from './customer-link.types';

export type CustomerShapeCheck =
  | { ok: true; members: CustomerRef[] }
  | {
      ok: false;
      reason: Extract<
        CustomerLinkSkipReason,
        'BRANCH_TWICE' | 'TOO_FEW_MEMBERS'
      >;
    };

export function checkCustomerLinkShape(
  members: readonly CustomerRef[],
): CustomerShapeCheck {
  const unique: CustomerRef[] = [];
  for (const m of members) {
    if (
      !unique.some(
        (u) => u.tenantId === m.tenantId && u.customerId === m.customerId,
      )
    ) {
      unique.push({ tenantId: m.tenantId, customerId: m.customerId });
    }
  }
  const tenants = new Set(unique.map((m) => m.tenantId));
  if (tenants.size !== unique.length) {
    return { ok: false, reason: 'BRANCH_TWICE' };
  }
  if (tenants.size < 2) return { ok: false, reason: 'TOO_FEW_MEMBERS' };
  return { ok: true, members: unique };
}

const refKey = (tenantId: string, customerId: string) =>
  `${tenantId}\u0000${customerId}`;

/** Most members, then oldest, then smallest id. */
function survivorOrder(
  a: CustomerLinkGroupState,
  b: CustomerLinkGroupState,
): number {
  return (
    b.members.length - a.members.length ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function planCustomerLink(
  members: readonly CustomerRef[],
  state: CustomerLinkState,
): CustomerPlanDecision {
  const customers = new Map(
    state.customers.map((c) => [refKey(c.tenantId, c.id), c]),
  );
  for (const m of members) {
    const c = customers.get(refKey(m.tenantId, m.customerId));
    if (!c || c.archived) return { kind: 'SKIP', reason: 'NOT_FOUND' };
  }

  const groupOf = new Map(
    state.memberships.map((r) => [refKey(r.tenantId, r.customerId), r.groupId]),
  );
  const groupIds = members.map(
    (m) => groupOf.get(refKey(m.tenantId, m.customerId)) ?? null,
  );
  if (groupIds[0] && groupIds.every((g) => g === groupIds[0])) {
    return { kind: 'SKIP', reason: 'ALREADY_LINKED', groupId: groupIds[0] };
  }

  const byId = new Map(state.groups.map((g) => [g.id, g]));
  const groups = [...new Set(groupIds.filter((g): g is string => !!g))]
    .map((id) => byId.get(id))
    .filter((g): g is CustomerLinkGroupState => !!g)
    .sort(survivorOrder);

  const customerIn = new Map<string, string>();
  const place = (m: CustomerRef) => {
    const held = customerIn.get(m.tenantId);
    if (held !== undefined && held !== m.customerId) return false;
    customerIn.set(m.tenantId, m.customerId);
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
  const tenantIds = members.map((m) => m.tenantId);
  const requested = new Set(tenantIds);
  const extra = [
    ...new Set(mergedAway.flatMap((g) => g.members.map((m) => m.tenantId))),
  ]
    .filter((t) => !requested.has(t))
    .sort();

  return {
    kind: 'PLAN',
    plan: {
      survivorGroupId: survivor?.id ?? null,
      mergedGroupIds: mergedAway.map((g) => g.id),
      merged: mergedAway.length > 0,
      newMembers: members.filter(
        (m) => !groupOf.has(refKey(m.tenantId, m.customerId)),
      ),
      involvedTenantIds: [...tenantIds, ...extra],
    },
  };
}
