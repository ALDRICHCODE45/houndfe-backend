/**
 * linked-customers / T5 (S4, S5, doc 76 §5.2, §5.5; doc 75 §6.2) — the
 * shared customer linking core and `POST /customer-links` (link existing
 * customers of several branches, in bulk, with dryRun).
 *
 * Permission rule (doc 76 §5.2, §8): `update:Customer` in the SESSION
 * branch, and being a member of every other involved branch (active), with
 * no permission needed there: linking writes only link rows and audit rows,
 * never the other customer's data (S5 «puede vincular»).
 *
 * Every group must include a customer of the SESSION branch (L11): a person
 * may not link two customers of other branches with membership only.
 *
 * Up to 200 groups (else 400 INVALID_ARGUMENT before anything is read).
 * Each group is decided on its own, in order, results in request order:
 *   1. the shape (checkCustomerLinkShape): BRANCH_TWICE, TOO_FEW_MEMBERS,
 *      then SESSION_BRANCH_REQUIRED (answered, not audited, nothing read,
 *      also in a dryRun). A group merged away may still bring branches
 *      without the session branch; they need membership (step 3);
 *   2. the session branch (member, active, update:Customer) then each
 *      requested branch (member, active), memoized for the whole call:
 *      NOT_A_MEMBER, TENANT_INACTIVE, NO_PERMISSION;
 *   3. in ONE transaction per group (`linkInTx`): the customer advisory
 *      locks, the group row locks and the state (CustomerLinkStore), then
 *      planCustomerLink: NOT_FOUND, ALREADY_LINKED, GROUP_CONFLICT; the
 *      branches of a group merged away are authorized like step 2 (their
 *      rows move); then the writes, the removal (one statement) of the
 *      PENDING decisions between ANY two members of the resulting group,
 *      also those joined by a join / merge (doc 76 §5.5; DISTINCT ones stay)
 *      and one LINK audit row per involved branch plus one DECISION /
 *      RESOLVED_SAME row per removed PENDING pair (doc 76 §7), committed
 *      together.
 *
 * dryRun runs the same steps and the same planner on the same reads,
 * without the locks and without writing: `WOULD_LINK` (groupId null when a
 * group would be created; the survivor on a join / merge).
 *
 * A unique / foreign-key violation, a serialization failure or a deadlock
 * aborts the group's transaction; it is retried (3 attempts) and the new
 * state decides (typically ALREADY_LINKED). Anything else fails only its
 * group (FAILED UNEXPECTED, logged and audited). SKIPPED / FAILED groups are
 * audited best effort in the branches where the person is a member.
 *
 * `CustomerDecisions` (decisions/) answers `SAME` through `newCall`,
 * `firstDenied`, `runTx` and `linkInTx`, so both paths share the locks,
 * the planner and the merge / GROUP_CONFLICT rules.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  BranchAccess,
  BranchAuthority,
} from '../../product-links/branch-authority';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import {
  checkCustomerLinkShape,
  planCustomerLink,
} from './customer-link-planner';
import {
  CustomerLinkEventRow,
  CustomerLinkStore,
  type RemovedPairDecision,
  type Tx,
} from './customer-link.store';
import type {
  CustomerAccessReason,
  CustomerLinkOrigin,
  CustomerLinkOutcome,
  CustomerLinkResult,
  CustomerRef,
} from './customer-link.types';

export const MAX_CUSTOMER_LINK_GROUPS = 200;
export const MAX_CUSTOMER_LINK_TX_ATTEMPTS = 3;

export interface CustomerLinkRequest {
  dryRun?: boolean;
  groups: Array<{ members: CustomerRef[] }>;
}

/** One call of the core: the person, the session, memoized access. */
export interface CustomerLinkCall {
  actorId: string;
  sessionTenantId: string;
  dryRun: boolean;
  origin: CustomerLinkOrigin;
  access: Map<string, Promise<BranchAccess>>;
}

/**
 * A conflict with a concurrent writer of the link rows: a unique or foreign
 * key violation, a serialization failure or a deadlock.
 */
export function isRetryableCustomerLinkError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (['P2002', 'P2003', 'P2034'].includes(error.code)) return true;
  }
  const text = error instanceof Error ? error.message : '';
  return /40P01|40001|deadlock detected/.test(text);
}

/** Branch → customer; later entries win (the requested ones go last). */
function customersByTenant(refs: readonly CustomerRef[]): Map<string, string> {
  return new Map(refs.map((r) => [r.tenantId, r.customerId]));
}

@Injectable()
export class CustomerLinker {
  private readonly logger = new Logger(CustomerLinker.name);

  constructor(
    private readonly store: CustomerLinkStore,
    private readonly authority: BranchAuthority,
  ) {}

  async link(
    actorId: string,
    sessionTenantId: string,
    request: CustomerLinkRequest,
  ): Promise<CustomerLinkOutcome> {
    if (request.groups.length > MAX_CUSTOMER_LINK_GROUPS) {
      throw new InvalidArgumentError(
        `groups: at most ${MAX_CUSTOMER_LINK_GROUPS} groups per call`,
      );
    }
    const call = this.newCall(actorId, sessionTenantId, {
      dryRun: request.dryRun === true,
      origin: 'LINK',
    });
    const results: CustomerLinkResult[] = [];
    for (const group of request.groups) {
      results.push(await this.linkOne(call, group.members));
    }
    return { results };
  }

  newCall(
    actorId: string,
    sessionTenantId: string,
    opts: { dryRun: boolean; origin: CustomerLinkOrigin },
  ): CustomerLinkCall {
    return {
      actorId,
      sessionTenantId,
      dryRun: opts.dryRun,
      origin: opts.origin,
      access: new Map(),
    };
  }

  /**
   * The first reason the person may not change link rows of these branches:
   * the session branch always needs update:Customer (checked first); the
   * others only an active membership.
   */
  async firstDenied(
    call: CustomerLinkCall,
    tenantIds: readonly string[],
  ): Promise<CustomerAccessReason | null> {
    const session = await this.accessIn(call, call.sessionTenantId);
    if (session.kind !== 'OK') return session.kind;
    if (!session.ability.can('update', 'Customer')) return 'NO_PERMISSION';
    for (const tenantId of tenantIds) {
      const access = await this.accessIn(call, tenantId);
      if (access.kind !== 'OK') return access.kind;
    }
    return null;
  }

  accessIn(call: CustomerLinkCall, tenantId: string): Promise<BranchAccess> {
    let access = call.access.get(tenantId);
    if (!access) {
      access = this.authority.accessIn(call.actorId, tenantId);
      call.access.set(tenantId, access);
    }
    return access;
  }

  /**
   * Runs `fn` in one transaction, retried on a concurrent-writer conflict
   * (MAX_CUSTOMER_LINK_TX_ATTEMPTS). The last error is rethrown.
   */
  async runTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.store.transaction(fn);
      } catch (error) {
        if (
          isRetryableCustomerLinkError(error) &&
          attempt < MAX_CUSTOMER_LINK_TX_ATTEMPTS
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * The core, inside the caller's transaction, for members that passed
   * checkCustomerLinkShape and firstDenied. A SKIPPED answer wrote nothing.
   */
  async linkInTx(
    tx: Tx,
    call: CustomerLinkCall,
    members: readonly CustomerRef[],
  ): Promise<CustomerLinkResult> {
    const lock = !call.dryRun;
    if (lock) await this.store.lockCustomers(tx, members);
    const state = await this.store.loadState(tx, members, { lock });
    const decision = planCustomerLink(members, state);
    if (decision.kind === 'SKIP') {
      return decision.reason === 'ALREADY_LINKED'
        ? {
            status: 'SKIPPED',
            reason: 'ALREADY_LINKED',
            groupId: decision.groupId,
          }
        : { status: 'SKIPPED', reason: decision.reason };
    }
    const { plan } = decision;
    const denied = await this.firstDenied(call, plan.involvedTenantIds);
    if (denied) return { status: 'SKIPPED', reason: denied };
    if (call.dryRun) {
      return {
        status: 'WOULD_LINK',
        groupId: plan.survivorGroupId,
        merged: plan.merged,
      };
    }
    const groupId = await this.store.writePlan(
      tx,
      call.actorId,
      plan,
      call.origin,
    );
    // Each involved branch's customer: the requested one, or the one its
    // merged-away group had there (read under the same locks). This is the
    // resulting group's member set.
    const customers = customersByTenant([
      ...state.groups.flatMap((g) => g.members),
      ...members,
    ]);
    // PENDING decisions between ANY two members of the resulting group go,
    // also those joined indirectly (join / merge); DISTINCT ones stay.
    const resolved = await this.store.removePendingAmong(
      tx,
      [...customers].map(([tenantId, customerId]) => ({
        tenantId,
        customerId,
      })),
    );
    await this.store.recordEvents(tx, [
      ...plan.involvedTenantIds.map((targetTenantId) =>
        this.event(call, customers, groupId, targetTenantId, 'LINKED', null),
      ),
      // Each PENDING pair the link answered: «es el mismo» (doc 76 §7).
      ...resolved.map((d) => this.resolvedSame(call, groupId, d)),
    ]);
    return { status: 'LINKED', groupId, merged: plan.merged };
  }

  /**
   * LINK audit row: source = the session branch and its customer in the
   * group (null when the session branch is not part of it); target = the
   * branch and its customer.
   */
  event(
    call: CustomerLinkCall,
    customers: ReadonlyMap<string, string>,
    groupId: string | null,
    targetTenantId: string,
    status: string,
    reason: string | null,
  ): CustomerLinkEventRow {
    return {
      groupId,
      actorId: call.actorId,
      sourceTenantId: call.sessionTenantId,
      targetTenantId,
      sourceCustomerId: customers.get(call.sessionTenantId) ?? null,
      targetCustomerId: customers.get(targetTenantId) ?? null,
      op: 'LINK',
      status,
      reason,
      code: null,
    };
  }

  /**
   * DECISION / RESOLVED_SAME row of a PENDING pair removed by a link: the
   * session branch's customer as source when it is in the pair, else side A.
   */
  private resolvedSame(
    call: CustomerLinkCall,
    groupId: string,
    d: RemovedPairDecision,
  ): CustomerLinkEventRow {
    const aIsSource = d.tenantBId !== call.sessionTenantId;
    return {
      groupId,
      actorId: call.actorId,
      sourceTenantId: aIsSource ? d.tenantAId : d.tenantBId,
      sourceCustomerId: aIsSource ? d.customerAId : d.customerBId,
      targetTenantId: aIsSource ? d.tenantBId : d.tenantAId,
      targetCustomerId: aIsSource ? d.customerBId : d.customerAId,
      op: 'DECISION',
      status: 'RESOLVED_SAME',
      reason: null,
      code: null,
    };
  }

  private async linkOne(
    call: CustomerLinkCall,
    requested: CustomerRef[],
  ): Promise<CustomerLinkResult> {
    const shape = checkCustomerLinkShape(requested);
    // A malformed group touches no branch: answered, not audited.
    if (!shape.ok) return { status: 'SKIPPED', reason: shape.reason };
    const members = shape.members;
    // Only POST /customer-links: a SAME decision always names the session
    // customer. Like a malformed group: answered, not audited.
    if (!members.some((m) => m.tenantId === call.sessionTenantId)) {
      return { status: 'SKIPPED', reason: 'SESSION_BRANCH_REQUIRED' };
    }
    const denied = await this.firstDenied(
      call,
      members.map((m) => m.tenantId),
    );
    let result: CustomerLinkResult;
    if (denied) {
      result = { status: 'SKIPPED', reason: denied };
    } else {
      try {
        result = await this.runTx((tx) => this.linkInTx(tx, call, members));
      } catch (error) {
        this.logger.error(
          `Customer link of ${JSON.stringify(members)} failed`,
          error instanceof Error ? error.stack : String(error),
        );
        result = { status: 'FAILED', reason: 'UNEXPECTED' };
      }
    }
    if (result.status === 'SKIPPED' || result.status === 'FAILED') {
      await this.auditSkip(call, members, result);
    }
    return result;
  }

  /** Best effort: never changes the result. Never in a dryRun. */
  private async auditSkip(
    call: CustomerLinkCall,
    members: readonly CustomerRef[],
    result: CustomerLinkResult,
  ): Promise<void> {
    if (call.dryRun) return;
    if (result.status !== 'SKIPPED' && result.status !== 'FAILED') return;
    const groupId =
      result.status === 'SKIPPED' && result.reason === 'ALREADY_LINKED'
        ? result.groupId
        : null;
    try {
      const customers = customersByTenant(members);
      const events: CustomerLinkEventRow[] = [];
      for (const tenantId of [...new Set(members.map((m) => m.tenantId))]) {
        const access = await this.accessIn(call, tenantId);
        if (access.kind === 'NOT_A_MEMBER') continue;
        events.push(
          this.event(
            call,
            customers,
            groupId,
            tenantId,
            result.status,
            result.reason,
          ),
        );
      }
      await this.store.recordEvents(null, events);
    } catch (error) {
      this.logger.error(
        'Could not audit a skipped customer link',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
