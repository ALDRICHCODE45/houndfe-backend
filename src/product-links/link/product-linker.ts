/**
 * linked-products / T10 (S9, S13, doc 75 §6.2) — `POST /product-links`:
 * link existing products of several branches, in bulk, with dryRun.
 *
 * Up to 200 groups (else 400 INVALID_ARGUMENT before anything is read).
 * Each group is decided on its own, in order, and the results keep the
 * request order:
 *   1. the request shape (link-planner.checkLinkShape): BRANCH_TWICE,
 *      TOO_FEW_MEMBERS;
 *   2. per requested branch, in member order (BranchAuthority, memoized for
 *      the whole call): NOT_A_MEMBER, TENANT_INACTIVE, then update:Product
 *      there → NO_PERMISSION;
 *   3. in ONE transaction per group: the product locks, the group locks and
 *      the state (ProductLinkStore), then link-planner.planLink: NOT_FOUND,
 *      ALREADY_LINKED, GROUP_CONFLICT; the branches of a group that would be
 *      merged away are authorized like step 2 (their rows move); then the
 *      writes and one LINK audit row per involved branch, committed together.
 *
 * dryRun runs the very same steps and the same planner on the same reads,
 * without the locks and without writing (no audit row either): its answer
 * is the real one with `WOULD_LINK` (and `groupId: null` when the real run
 * would create the group; the variant keys are deterministic, so the
 * planned ones are the ones the real run writes on the same state).
 *
 * A unique-index violation (a concurrent writer outside these locks, e.g. a
 * copy) or a deadlock aborts the group's transaction; it is retried and the
 * new state decides (typically ALREADY_LINKED). Any other error fails only
 * its group (FAILED UNEXPECTED, logged and audited); the others go on.
 * SKIPPED / FAILED groups are audited best effort, only in branches where
 * the person is a member (an unknown branch id cannot be an audit target);
 * a malformed group (BRANCH_TWICE, TOO_FEW_MEMBERS) is not audited.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { BranchAccess, BranchAuthority } from '../branch-authority';
import { checkLinkShape, planLink } from './link-planner';
import type {
  LinkMemberRef,
  LinkOutcome,
  LinkResult,
  LinkSkipReason,
} from './link.types';
import { LinkEvent, ProductLinkStore } from './product-link.store';

export const MAX_LINK_GROUPS = 200;
/** Attempts of one link-rows transaction (T11: also manual pairing). */
export const MAX_LINK_TX_ATTEMPTS = 3;
const MAX_ATTEMPTS = MAX_LINK_TX_ATTEMPTS;

export interface LinkRequest {
  dryRun?: boolean;
  groups: Array<{ members: LinkMemberRef[] }>;
}

type AccessReason = Extract<
  LinkSkipReason,
  'NOT_A_MEMBER' | 'TENANT_INACTIVE' | 'NO_PERMISSION'
>;

interface Call {
  actorId: string;
  sessionTenantId: string;
  dryRun: boolean;
  access: Map<string, Promise<BranchAccess>>;
}

/** The group's transaction rolled back on purpose to report a skip. */
class Skip extends Error {
  constructor(readonly result: LinkResult) {
    super('link skipped');
    this.name = 'Skip';
  }
}

/**
 * A conflict with a concurrent writer of the link rows: a unique or foreign
 * key violation, a serialization failure or a deadlock. Retrying the whole
 * transaction re-reads the state and decides again.
 */
export function isRetryableLinkError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (['P2002', 'P2003', 'P2034'].includes(error.code)) return true;
  }
  const text = error instanceof Error ? error.message : '';
  return /40P01|40001|deadlock detected/.test(text);
}

/** Branch → product; later entries win (the requested ones go last). */
function productsByTenant(refs: readonly LinkMemberRef[]): Map<string, string> {
  return new Map(refs.map((r) => [r.tenantId, r.productId]));
}

@Injectable()
export class ProductLinker {
  private readonly logger = new Logger(ProductLinker.name);

  constructor(
    private readonly store: ProductLinkStore,
    private readonly authority: BranchAuthority,
  ) {}

  async link(
    actorId: string,
    sessionTenantId: string,
    request: LinkRequest,
  ): Promise<LinkOutcome> {
    if (request.groups.length > MAX_LINK_GROUPS) {
      throw new InvalidArgumentError(
        `groups: at most ${MAX_LINK_GROUPS} groups per call`,
      );
    }
    const call: Call = {
      actorId,
      sessionTenantId,
      dryRun: request.dryRun === true,
      access: new Map(),
    };
    const results: LinkResult[] = [];
    for (const group of request.groups) {
      results.push(await this.linkOne(call, group.members));
    }
    return { results };
  }

  private async linkOne(
    call: Call,
    requested: LinkMemberRef[],
  ): Promise<LinkResult> {
    const shape = checkLinkShape(requested);
    // A malformed group touches no branch: answered, not audited.
    if (!shape.ok) return { status: 'SKIPPED', reason: shape.reason };
    const members = shape.members;
    const denied = await this.firstDenied(
      call,
      members.map((m) => m.tenantId),
    );
    if (denied) {
      const result: LinkResult = { status: 'SKIPPED', reason: denied };
      await this.auditSkip(call, members, result);
      return result;
    }

    let result: LinkResult | null = null;
    for (let attempt = 1; !result; attempt += 1) {
      try {
        result = await this.store.transaction((tx) =>
          this.decideAndWrite(call, members, tx),
        );
      } catch (error) {
        if (error instanceof Skip) {
          result = error.result;
        } else if (isRetryableLinkError(error) && attempt < MAX_ATTEMPTS) {
          continue;
        } else {
          this.logger.error(
            `Link of ${JSON.stringify(members)} failed`,
            error instanceof Error ? error.stack : String(error),
          );
          result = { status: 'FAILED', reason: 'UNEXPECTED' };
        }
      }
    }
    if (result.status === 'SKIPPED' || result.status === 'FAILED') {
      await this.auditSkip(call, members, result);
    }
    return result;
  }

  private async decideAndWrite(
    call: Call,
    members: LinkMemberRef[],
    tx: Prisma.TransactionClient,
  ): Promise<LinkResult> {
    const lock = !call.dryRun;
    if (lock) await this.store.lockProducts(tx, members);
    const state = await this.store.loadState(tx, members, { lock });
    const decision = planLink(members, state);
    if (decision.kind === 'SKIP') {
      // Nothing was written: throwing only ends the transaction.
      throw new Skip(
        decision.reason === 'ALREADY_LINKED'
          ? {
              status: 'SKIPPED',
              reason: 'ALREADY_LINKED',
              groupId: decision.groupId,
            }
          : { status: 'SKIPPED', reason: decision.reason },
      );
    }
    const { plan } = decision;
    const denied = await this.firstDenied(call, plan.involvedTenantIds);
    if (denied) throw new Skip({ status: 'SKIPPED', reason: denied });

    const answer = {
      merged: plan.merged,
      variantMatches: plan.variantMatches,
    };
    if (call.dryRun) {
      return { status: 'WOULD_LINK', groupId: plan.survivorGroupId, ...answer };
    }
    const groupId = await this.store.writePlan(tx, call.actorId, plan);
    // T12 — each involved branch's product: the requested one, or the one
    // its merged-away group had there (read under the same locks).
    const products = productsByTenant([
      ...state.groups.flatMap((g) => g.members),
      ...members,
    ]);
    await this.store.recordEvents(
      tx,
      plan.involvedTenantIds.map((targetTenantId) =>
        this.event(call, products, groupId, targetTenantId, 'LINKED', null),
      ),
    );
    return { status: 'LINKED', groupId, ...answer };
  }

  private async firstDenied(
    call: Call,
    tenantIds: readonly string[],
  ): Promise<AccessReason | null> {
    for (const tenantId of tenantIds) {
      const access = await this.accessIn(call, tenantId);
      if (access.kind !== 'OK') return access.kind;
      if (!access.ability.can('update', 'Product')) return 'NO_PERMISSION';
    }
    return null;
  }

  private accessIn(call: Call, tenantId: string): Promise<BranchAccess> {
    let access = call.access.get(tenantId);
    if (!access) {
      access = this.authority.accessIn(call.actorId, tenantId);
      call.access.set(tenantId, access);
    }
    return access;
  }

  /**
   * T12 — source = the session branch and its product in the group (null
   * when the session branch is not part of it); target = the branch and its
   * product.
   */
  private event(
    call: Call,
    products: ReadonlyMap<string, string>,
    groupId: string | null,
    targetTenantId: string,
    status: string,
    reason: string | null,
  ): LinkEvent {
    return {
      groupId,
      actorId: call.actorId,
      sourceTenantId: call.sessionTenantId,
      targetTenantId,
      sourceProductId: products.get(call.sessionTenantId) ?? null,
      targetProductId: products.get(targetTenantId) ?? null,
      op: 'LINK',
      fields: [],
      excludedKeys: [],
      warnings: [],
      status,
      reason,
      code: null,
    };
  }

  /** Best effort: never changes the result. Never in a dryRun. */
  private async auditSkip(
    call: Call,
    members: readonly LinkMemberRef[],
    result: LinkResult,
  ): Promise<void> {
    if (call.dryRun) return;
    if (result.status !== 'SKIPPED' && result.status !== 'FAILED') return;
    const groupId =
      result.status === 'SKIPPED' && result.reason === 'ALREADY_LINKED'
        ? result.groupId
        : null;
    try {
      const products = productsByTenant(members);
      const events: LinkEvent[] = [];
      for (const tenantId of [...new Set(members.map((m) => m.tenantId))]) {
        const access = await this.accessIn(call, tenantId);
        if (access.kind === 'NOT_A_MEMBER') continue;
        events.push(
          this.event(
            call,
            products,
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
        'Could not audit a skipped link',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
