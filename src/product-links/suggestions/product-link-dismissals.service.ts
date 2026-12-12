/**
 * linked-products / T9 (S9, S13, doc 75 §6.5) — «No son el mismo».
 *
 * A dismissal only hides a pair from the suggestions, so it needs
 * read:Product in BOTH branches of the pair (membership + permission IN that
 * branch, BranchAuthority), plus read:Product in the session branch (route
 * guard). Per pair, in order:
 *   1. SAME_BRANCH — both sides in one branch;
 *   1b. T11 NOT_SESSION_BRANCH — neither side is the session branch: a
 *      decision taken from one branch is about ITS products (the
 *      suggestions only pair a product of the session branch), so the
 *      session branch must be in the pair; nothing is read or written;
 *   2. NOT_A_MEMBER / NO_PERMISSION — side a, then side b (an inactive
 *      branch counts as NOT_A_MEMBER: it is not one of the person's
 *      branches anywhere in the product-links UI);
 *   3. NOT_FOUND — a product is not in the branch it was given for (checked
 *      only after the branch is readable, so nothing leaks);
 *   4. DISMISSED (new row + ProductLinkEvent DISMISS) or ALREADY_DISMISSED,
 *      both with the id. The pair is unordered: A–B and B–A are one row.
 * One pair never stops the others.
 *
 * GET lists the dismissals of a product of the session branch; the other
 * side shows its product only with read:Product there. DELETE is scoped to
 * dismissals that involve the session branch (else 404, nothing revealed)
 * and needs read:Product in the other branch too (else 403 NO_PERMISSION).
 */
import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { BranchAuthority } from '../branch-authority';
import { canonicalPair, type PairSide } from './dismissal-pair';
import { DismissalsStore } from './dismissals.store';

export type DismissSkipReason =
  | 'NOT_A_MEMBER'
  | 'NO_PERMISSION'
  | 'NOT_FOUND'
  | 'SAME_BRANCH'
  | 'NOT_SESSION_BRANCH';

export type DismissResult =
  | { status: 'DISMISSED' | 'ALREADY_DISMISSED'; id: string }
  | { status: 'SKIPPED'; reason: DismissSkipReason };

export interface DismissPairInput {
  a: PairSide;
  b: PairSide;
}

export interface DismissalView {
  id: string;
  other:
    | { tenantId: string; name: string; productId: string; productName: string }
    | { tenantId: string; name: string };
  by: { userId: string; name: string } | null;
  at: Date;
}

type Denied = 'NOT_A_MEMBER' | 'NO_PERMISSION' | null;

@Injectable()
export class ProductLinkDismissals {
  constructor(
    private readonly authority: BranchAuthority,
    private readonly store: DismissalsStore,
  ) {}

  async dismiss(
    userId: string,
    sessionTenantId: string,
    pairs: DismissPairInput[],
  ): Promise<{ results: DismissResult[] }> {
    const denied = this.deniedCache(userId);
    const results: DismissResult[] = [];
    // In order: a pair listed twice reports ALREADY_DISMISSED the second time.
    for (const { a, b } of pairs) {
      results.push(
        await this.dismissOne(sessionTenantId, userId, a, b, denied),
      );
    }
    return { results };
  }

  async list(
    userId: string,
    sessionTenantId: string,
    productId: string,
  ): Promise<{ items: DismissalView[] }> {
    if (!(await this.store.productExists(sessionTenantId, productId)))
      throw new EntityNotFoundError('Product', productId);
    const rows = await this.store.listForProduct(sessionTenantId, productId);
    const denied = this.deniedCache(userId);
    const items: DismissalView[] = [];
    for (const row of rows) {
      const readable = (await denied(row.otherTenantId)) === null;
      items.push({
        id: row.id,
        other: readable
          ? {
              tenantId: row.otherTenantId,
              name: row.otherTenantName,
              productId: row.otherProductId,
              productName: row.otherProductName,
            }
          : { tenantId: row.otherTenantId, name: row.otherTenantName },
        by: row.by,
        at: row.at,
      });
    }
    return { items };
  }

  async undo(
    userId: string,
    sessionTenantId: string,
    id: string,
  ): Promise<void> {
    const found = await this.store.findInvolving(id, sessionTenantId);
    if (!found) throw new EntityNotFoundError('ProductLinkDismissal', id);
    const other =
      found.tenantAId === sessionTenantId ? found.tenantBId : found.tenantAId;
    if ((await this.deniedCache(userId)(other)) !== null) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        error: 'NO_PERMISSION',
        code: 'NO_PERMISSION',
        message: 'Undoing a dismissal needs read:Product in both branches',
      });
    }
    const removed = await this.store.undo(found, {
      actorId: userId,
      sessionTenantId,
    });
    if (!removed) throw new EntityNotFoundError('ProductLinkDismissal', id);
  }

  private async dismissOne(
    sessionTenantId: string,
    userId: string,
    a: PairSide,
    b: PairSide,
    denied: (tenantId: string) => Promise<Denied>,
  ): Promise<DismissResult> {
    if (a.tenantId === b.tenantId)
      return { status: 'SKIPPED', reason: 'SAME_BRANCH' };
    if (a.tenantId !== sessionTenantId && b.tenantId !== sessionTenantId)
      return { status: 'SKIPPED', reason: 'NOT_SESSION_BRANCH' };
    const refusal = (await denied(a.tenantId)) ?? (await denied(b.tenantId));
    if (refusal) return { status: 'SKIPPED', reason: refusal };
    const [aExists, bExists] = await Promise.all([
      this.store.productExists(a.tenantId, a.productId),
      this.store.productExists(b.tenantId, b.productId),
    ]);
    if (!aExists || !bExists) return { status: 'SKIPPED', reason: 'NOT_FOUND' };
    const stored = await this.store.dismiss(canonicalPair(a, b), {
      actorId: userId,
      sessionTenantId,
    });
    if (!stored) return { status: 'SKIPPED', reason: 'NOT_FOUND' };
    return {
      status: stored.created ? 'DISMISSED' : 'ALREADY_DISMISSED',
      id: stored.id,
    };
  }

  /** Per request: why the person may not read products in a branch. */
  private deniedCache(userId: string) {
    const cache = new Map<string, Promise<Denied>>();
    return (tenantId: string): Promise<Denied> => {
      let hit = cache.get(tenantId);
      if (!hit) {
        hit = this.authority.accessIn(userId, tenantId).then((access) => {
          if (access.kind !== 'OK') return 'NOT_A_MEMBER';
          return access.ability.can('read', 'Product') ? null : 'NO_PERMISSION';
        });
        cache.set(tenantId, hit);
      }
      return hit;
    };
  }
}
