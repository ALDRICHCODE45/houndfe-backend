/**
 * linked-products / T5 (doc 75 §5.2, §5.3) — the request-level reads shared
 * by preview and apply, in the session branch only:
 *
 *   1. the product must be in the session branch, else the same 404 as
 *      GET /products/:id;
 *   2. its group — a REAL group (2+ members) or none (a group of one is not a
 *      link, same rule as /linked and linkedBranchCount);
 *   3. the saved source snapshot, and every key must be one the source can
 *      supply (its price list, its linked variant, the variant of
 *      `addVariant`) → 400 LINKED_CHANGE_KEY_INVALID; then each key is bound
 *      to the source (T6, `LinkedChangeHandler.bind`, in place).
 */
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type {
  LinkedMember,
  LinkedProductsRepository,
} from '../linked-read/linked-products.repository';
import type { LinkedProductSnapshot } from '../linked-read/linked-snapshot';
import { LINKED_CHANGE_KEY_INVALID } from './linked-change-keys';
import type { LinkedChange } from './linked-change.types';

export interface LinkedSource {
  /** The real group, or null (unlinked / alone). */
  groupId: string | null;
  members: LinkedMember[];
  snapshot: LinkedProductSnapshot;
}

export async function loadLinkedSource(
  repo: LinkedProductsRepository,
  sessionTenantId: string,
  productId: string,
  changes: readonly LinkedChange[],
): Promise<LinkedSource> {
  if (!(await repo.productExists(sessionTenantId, productId)))
    throw new EntityNotFoundError('Product', productId);

  const anyGroupId = await repo.groupOf(sessionTenantId, productId);
  const members = anyGroupId ? await repo.members(anyGroupId) : [];
  const real =
    members.length > 1 && members.some((m) => m.tenantId !== sessionTenantId);
  const snapshot = await repo.snapshot(
    sessionTenantId,
    productId,
    anyGroupId ?? '',
  );
  if (!snapshot) throw new EntityNotFoundError('Product', productId);

  for (const change of changes) {
    const problem = change.handler.sourceProblem(snapshot, change);
    if (problem)
      throw new InvalidArgumentError(problem, LINKED_CHANGE_KEY_INVALID);
    // T6 — what the key takes from the source (e.g. the variantLinkKey of
    // the source variant of `addVariant`), merged into the change itself.
    if (change.handler.bind)
      Object.assign(change, change.handler.bind(snapshot, change));
  }
  return {
    groupId: real ? anyGroupId : null,
    members: real ? members : [],
    snapshot,
  };
}
