/**
 * linked-products / T9 (doc 75 §6.5) — a dismissal is an UNORDERED pair
 * (A–B = B–A). It is stored once in canonical order: side A is the side with
 * the smaller tenant id in byte order, matching the migration's
 * CHECK ("tenantAId" COLLATE "C" < "tenantBId" COLLATE "C"). Both sides are
 * always in different branches (SAME_BRANCH is refused before this).
 */
export interface PairSide {
  tenantId: string;
  productId: string;
}

export interface CanonicalPair {
  tenantAId: string;
  productAId: string;
  tenantBId: string;
  productBId: string;
}

/** Byte (UTF-16 code unit) order, like COLLATE "C" for these ids. */
export function canonicalPair(x: PairSide, y: PairSide): CanonicalPair {
  const [a, b] = x.tenantId < y.tenantId ? [x, y] : [y, x];
  return {
    tenantAId: a.tenantId,
    productAId: a.productId,
    tenantBId: b.tenantId,
    productBId: b.productId,
  };
}
