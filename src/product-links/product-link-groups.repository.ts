/**
 * linked-products / T1 (S4, doc 75 §1, §2) — write rules of link groups.
 *
 * `product_link_*` rows name several tenants, so the models are NOT in
 * TENANT_SCOPED_MODELS (same reasoning as src/transfers/transfer-scope.ts):
 * the tenant-scoped client injects nothing for them, and every query of the
 * feature must name its tenants explicitly. Functions here take the caller's
 * transaction so a link change and its dissolve commit together.
 */
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/**
 * Dissolve rule (doc 75 §1): a group left with one member, or none, is
 * deleted; the cascade removes the remaining member row and every variant
 * link, and audit rows keep their history with `groupId` = null. The group
 * row is locked first, so two concurrent unlinks serialize and the second
 * sees the first one's result. Returns whether the group was deleted (false
 * when it still has ≥ 2 members or no longer exists).
 */
export async function dissolveIfSingleton(
  tx: Tx,
  groupId: string,
): Promise<boolean> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "product_link_groups" WHERE "id" = ${groupId} FOR UPDATE`;
  if (locked.length === 0) return false;
  const members = await tx.productLinkMember.count({ where: { groupId } });
  if (members > 1) return false;
  await tx.productLinkGroup.delete({ where: { id: groupId } });
  return true;
}
