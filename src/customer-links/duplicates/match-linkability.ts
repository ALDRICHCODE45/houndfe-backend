/**
 * linked-customers / T5 follow-up (S3, S5, doc 76 §5.1) — would «Es el
 * mismo» (`POST /customer-links/decisions` SAME) on this match end in 409
 * `GROUP_CONFLICT`? Answered with the linking planner itself
 * (planCustomerLink), on the link groups of the source and the candidate, so
 * the flag and the real answer never drift apart:
 *   - a new customer (no `customerId`) is a lone customer of the session
 *     branch: GROUP_CONFLICT when the candidate's group already holds a
 *     customer of the session branch;
 *   - with `customerId`, the pair is planned as is: GROUP_CONFLICT when the
 *     candidate's group holds another session-branch customer, or merging
 *     the two groups would repeat any branch.
 * Only the boolean goes out: never who or which group conflicts (S5).
 */
import { planCustomerLink } from '../link/customer-link-planner';
import type {
  CustomerLinkGroupState,
  CustomerRef,
} from '../link/customer-link.types';
import type { LinkGroupRow } from './duplicate-check.store';

/** Stands for the not yet saved customer: never a real customer id. */
const UNSAVED_CUSTOMER_ID = '';

export interface LinkGroups {
  memberships: Array<CustomerRef & { groupId: string }>;
  groups: CustomerLinkGroupState[];
}

/** The rows of DuplicateCheckStore.linkGroupsOf as the planner's state. */
export function linkGroupsFrom(rows: readonly LinkGroupRow[]): LinkGroups {
  const groups = new Map<string, CustomerLinkGroupState>();
  for (const r of rows) {
    let g = groups.get(r.groupId);
    if (!g) {
      g = { id: r.groupId, createdAt: r.groupCreatedAt, members: [] };
      groups.set(r.groupId, g);
    }
    g.members.push({ tenantId: r.tenantId, customerId: r.customerId });
  }
  return {
    memberships: [...groups.values()].flatMap((g) =>
      g.members.map((m) => ({ ...m, groupId: g.id })),
    ),
    groups: [...groups.values()],
  };
}

/**
 * Whether SAME between `source` (null = a new customer of `sessionTenantId`)
 * and `candidate` would not be refused with GROUP_CONFLICT.
 */
export function isLinkable(
  sessionTenantId: string,
  source: string | null,
  candidate: CustomerRef,
  state: LinkGroups,
): boolean {
  const mine: CustomerRef = {
    tenantId: sessionTenantId,
    customerId: source ?? UNSAVED_CUSTOMER_ID,
  };
  const decision = planCustomerLink([mine, candidate], {
    // Both exist and are active: the check never offers archived ones, and
    // NOT_FOUND is not what this flag answers.
    customers: [
      { tenantId: mine.tenantId, id: mine.customerId, archived: false },
      {
        tenantId: candidate.tenantId,
        id: candidate.customerId,
        archived: false,
      },
    ],
    memberships: state.memberships,
    groups: state.groups,
  });
  return !(decision.kind === 'SKIP' && decision.reason === 'GROUP_CONFLICT');
}
