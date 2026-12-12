/**
 * linked-products / T1 (S4, doc 75 §1, §2) — write rules of link groups.
 *
 * `product_link_*` rows name several tenants, so the models are NOT in
 * TENANT_SCOPED_MODELS (same reasoning as src/transfers/transfer-scope.ts):
 * the tenant-scoped client injects nothing for them, and every query of the
 * feature must name its tenants explicitly. Functions here take the caller's
 * transaction so a link change and its dissolve commit together.
 */
import { Prisma } from '@prisma/client';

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

/**
 * T10 (doc 75 §6.2-§6.4) — the per-product lock of every membership change.
 * Same key as the copy's source lock (copies/product-link-copy.store.ts), so
 * a copy and a link of the same product serialize too.
 */
export function productLinkLockKey(tenantId: string, productId: string) {
  return `product-link-source:${tenantId}:${productId}`;
}

/**
 * Transaction advisory locks on the products whose link changes, sorted and
 * deduped: two links of the same (or an overlapping) set of products take
 * them in the same order, so the second waits and then sees the first one's
 * group instead of creating another one. Taken BEFORE any group row lock.
 */
export async function lockProductLinks(
  tx: Tx,
  refs: ReadonlyArray<{ tenantId: string; productId: string }>,
): Promise<void> {
  const keys = [
    ...new Set(refs.map((r) => productLinkLockKey(r.tenantId, r.productId))),
  ].sort();
  for (const key of keys) {
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
    );
  }
}

/**
 * `FOR UPDATE` on the group rows, in id order (one statement: the rows are
 * locked in the ORDER BY order). Returns the ids that still exist.
 */
export async function lockLinkGroups(
  tx: Tx,
  groupIds: readonly string[],
): Promise<string[]> {
  const ids = [...new Set(groupIds)].sort();
  if (!ids.length) return [];
  const rows = await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`SELECT "id" FROM "product_link_groups" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`,
  );
  return rows.map((r) => r.id);
}

/**
 * A variant key of the group left with a single row pairs nothing: its row
 * is deleted (the variant reads as not linked). Run after an unpair, a move
 * or a member leaving, under the group lock.
 */
export function dropSingleRowVariantKeys(
  tx: Tx,
  groupId: string,
): Promise<number> {
  return tx.$executeRaw(
    Prisma.sql`DELETE FROM "product_variant_links" l WHERE l."groupId" = ${groupId} AND (SELECT count(*) FROM "product_variant_links" o WHERE o."groupId" = l."groupId" AND o."variantLinkKey" = l."variantLinkKey") = 1`,
  );
}
