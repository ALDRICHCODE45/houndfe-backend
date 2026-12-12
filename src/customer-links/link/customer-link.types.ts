/**
 * linked-customers / T5 (S4, doc 76 §5.2, §5.5) — shapes of the shared
 * customer linking core: `POST /customer-links` (bulk, dryRun) and the
 * `SAME` answer of `POST /customer-links/decisions` use the same planner,
 * store and locks.
 */

/** A customer named by its branch. */
export interface CustomerRef {
  tenantId: string;
  customerId: string;
}

/** Why a group of `POST /customer-links` was not linked (doc 75 §6.2). */
export type CustomerLinkSkipReason =
  | 'NOT_A_MEMBER'
  | 'TENANT_INACTIVE'
  | 'NO_PERMISSION'
  | 'NOT_FOUND'
  | 'BRANCH_TWICE'
  | 'TOO_FEW_MEMBERS'
  /** POST /customer-links: no requested customer of the session branch. */
  | 'SESSION_BRANCH_REQUIRED'
  | 'GROUP_CONFLICT'
  | 'ALREADY_LINKED';

export type CustomerAccessReason = Extract<
  CustomerLinkSkipReason,
  'NOT_A_MEMBER' | 'TENANT_INACTIVE' | 'NO_PERMISSION'
>;

export type CustomerLinkResult =
  | {
      status: 'LINKED' | 'WOULD_LINK';
      /** WOULD_LINK into a group that does not exist yet: null. */
      groupId: string | null;
      merged: boolean;
    }
  | { status: 'SKIPPED'; reason: 'ALREADY_LINKED'; groupId: string }
  | {
      status: 'SKIPPED';
      reason: Exclude<CustomerLinkSkipReason, 'ALREADY_LINKED'>;
    }
  | { status: 'FAILED'; reason: 'UNEXPECTED' };

export interface CustomerLinkOutcome {
  results: CustomerLinkResult[];
}

export interface CustomerLinkGroupState {
  id: string;
  createdAt: Date;
  members: CustomerRef[];
}

/** What a link decision reads, all inside the group's transaction. */
export interface CustomerLinkState {
  /** Requested customers that exist in their branch. */
  customers: Array<{ tenantId: string; id: string; archived: boolean }>;
  /** Membership rows of the requested customers. */
  memberships: Array<CustomerRef & { groupId: string }>;
  /** Every group a requested customer belongs to, with all its members. */
  groups: CustomerLinkGroupState[];
}

/** The writes of one linked group (computed without writing). */
export interface CustomerLinkPlan {
  /** Existing group that receives everything; null = create one. */
  survivorGroupId: string | null;
  /** Other existing groups folded into the survivor (merge). */
  mergedGroupIds: string[];
  merged: boolean;
  /** Requested customers not yet in the survivor nor in a merged group. */
  newMembers: CustomerRef[];
  /** Branches whose link rows change: authorized and audited. */
  involvedTenantIds: string[];
}

export type CustomerPlanDecision =
  | { kind: 'SKIP'; reason: 'ALREADY_LINKED'; groupId: string }
  | { kind: 'SKIP'; reason: 'NOT_FOUND' | 'GROUP_CONFLICT' }
  | { kind: 'PLAN'; plan: CustomerLinkPlan };

/** How a member joined (doc 76 §2 `origin`). */
export type CustomerLinkOrigin = 'LINK' | 'DUPLICATE_CHECK';
