/**
 * linked-customers / T1 (S4, doc 76 §1, §2) — write rules of customer link
 * groups and pair decisions.
 *
 * `customer_link_*` / `customer_pair_decisions` rows name several tenants,
 * so the models are NOT in TENANT_SCOPED_MODELS (same reasoning as
 * src/product-links/product-link-groups.repository.ts): the tenant-scoped
 * client injects nothing for them, and every query of the feature must name
 * its tenants explicitly. Functions here take the caller's transaction so a
 * link change and its dissolve commit together.
 */
import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/**
 * Dissolve rule (doc 76 §1): a group left with one member, or none, is
 * deleted; the cascade removes the remaining member row, and audit rows keep
 * their history with `groupId` = null. The group row is locked first, so two
 * concurrent unlinks serialize and the second sees the first one's result.
 * Returns whether the group was deleted (false when it still has ≥ 2 members
 * or no longer exists).
 */
export async function dissolveIfSingleton(
  tx: Tx,
  groupId: string,
): Promise<boolean> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "customer_link_groups" WHERE "id" = ${groupId} FOR UPDATE`;
  if (locked.length === 0) return false;
  const members = await tx.customerLinkMember.count({ where: { groupId } });
  if (members > 1) return false;
  await tx.customerLinkGroup.delete({ where: { id: groupId } });
  return true;
}

export interface CustomerRef {
  tenantId: string;
  customerId: string;
}

/**
 * The stored order of a `customer_pair_decisions` row (doc 76 §2): side A is
 * the customer of the smaller tenant id in byte order, which is what the
 * migration's CHECK "tenantAId" COLLATE "C" < "tenantBId" COLLATE "C"
 * enforces (JS string comparison matches it for the ASCII ids used). A pair
 * inside one branch is not a decision of this feature: it throws.
 */
export function canonicalCustomerPair(x: CustomerRef, y: CustomerRef) {
  if (x.tenantId === y.tenantId) {
    throw new Error('A customer pair decision needs two different branches');
  }
  const [a, b] = x.tenantId < y.tenantId ? [x, y] : [y, x];
  return {
    tenantAId: a.tenantId,
    customerAId: a.customerId,
    tenantBId: b.tenantId,
    customerBId: b.customerId,
  };
}
