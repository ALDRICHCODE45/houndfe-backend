/**
 * linked-customers / T8 (doc 76 §6) — the request-level reads shared by
 * preview and apply, in the session branch only:
 *
 *   1. the customer must be in the session branch (archived included), else
 *      the same 404 as GET /customers/:id; archived BY A MOVE → 409
 *      CUSTOMER_MOVED (move-user-customer / T8);
 *   2. its group — a REAL group (2+ members with another branch) or none (a
 *      group of one is not a link, doc 76 §1);
 *   3. every key must be one the source can supply (its address of
 *      `addAddress`, its ACTIVE pet of `addPet`) → 400
 *      LINKED_CHANGE_KEY_INVALID; then each key is bound to the source (in
 *      place): the address / pet it copies.
 */
import { customerMovedError } from '../../customers/domain/customer-moved.error';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type {
  LinkedCustomerMember,
  LinkedCustomersRepository,
} from '../linked-read/linked-customers.repository';
import type { CustomerApplyStore } from './customer-apply.store';
import { bindSource, needsOf, sourceProblem } from './customer-change-handlers';
import { LINKED_CHANGE_KEY_INVALID } from './customer-change-keys';
import type {
  CustomerApplySnapshot,
  CustomerChange,
} from './customer-change.types';

export interface LinkedCustomerSource {
  /** The real group, or null (unlinked / alone). */
  groupId: string | null;
  members: LinkedCustomerMember[];
  snapshot: CustomerApplySnapshot;
}

export async function loadCustomerSource(
  repo: Pick<LinkedCustomersRepository, 'groupOf' | 'members'>,
  store: Pick<CustomerApplyStore, 'snapshot' | 'movedTo'>,
  sessionTenantId: string,
  customerId: string,
  changes: readonly CustomerChange[],
): Promise<LinkedCustomerSource> {
  const snapshot = await store.snapshot(
    sessionTenantId,
    customerId,
    needsOf(changes),
  );
  if (!snapshot) throw new EntityNotFoundError('Customer', customerId);
  // move-user-customer / T8 (doc 80 §4.4) — a customer archived by a move is
  // not edited, here or through its links: 409 CUSTOMER_MOVED.
  const movedTo = await store.movedTo(sessionTenantId, customerId);
  if (movedTo) throw customerMovedError(movedTo);

  for (const change of changes) {
    const problem = sourceProblem(change, snapshot);
    if (problem)
      throw new InvalidArgumentError(problem, LINKED_CHANGE_KEY_INVALID);
    bindSource(change, snapshot);
  }

  const anyGroupId = await repo.groupOf(sessionTenantId, customerId);
  const members = anyGroupId ? await repo.members(anyGroupId) : [];
  const real =
    members.length > 1 && members.some((m) => m.tenantId !== sessionTenantId);
  return {
    groupId: real ? anyGroupId : null,
    members: real ? members : [],
    snapshot,
  };
}
