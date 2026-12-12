/**
 * linked-products / T5 (doc 75 §5.2, §5.3) — the request-level reads shared
 * by preview and apply, in the session branch only:
 *
 *   1. the product must be in the session branch, else the same 404 as
 *      GET /products/:id;
 *   2. its group — a REAL group (2+ members) or none (a group of one is not a
 *      link, same rule as /linked and linkedBranchCount);
 *   3. the saved source snapshot, and every key must be one the source can
 *      supply (its price list, its linked variant) → 400
 *      LINKED_CHANGE_KEY_INVALID.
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
  }
  return {
    groupId: real ? anyGroupId : null,
    members: real ? members : [],
    snapshot,
  };
}
