/**
 * move-sale / T4 (FE ask, doc 79 §4, §11) — LINK_EXISTING with an explicit
 * `targetVariantId`: the pairing of the line's origin variant with that
 * target variant, planned exactly like PUT /products/:id/linked/variants
 * (`planPairing` of doc 75 §6.3, the origin branch as the session branch),
 * after the move's own refusals:
 *
 *   NOT_A_VARIANT_OF_TARGET          the variant is not of the target
 *                                    product (in the target branch);
 *   VARIANT_ALREADY_LINKED_ELSEWHERE the target variant is already paired
 *                                    to another variant of the group (the
 *                                    PUT would move it; a move never steals
 *                                    a pair);
 *   INVALID_PAIRING                  anything planPairing refuses.
 *
 * Already paired together → nothing to write. The origin variant paired to
 * another target variant → that pair moves to the chosen one (the PUT rule).
 */
import { planPairing } from '../../product-links/link/variant-pairing.plan';
import type { VariantLinkRow } from '../../product-links/link/link.types';

export type MoveVariantPairRefusal =
  | 'NOT_A_VARIANT_OF_TARGET'
  | 'VARIANT_ALREADY_LINKED_ELSEWHERE'
  | 'INVALID_PAIRING';

export type MoveVariantPairPlan =
  | { ok: true; deletes: VariantLinkRow[]; inserts: VariantLinkRow[] }
  | { ok: false; reason: MoveVariantPairRefusal };

export function planMoveVariantPair(input: {
  originTenantId: string;
  originVariantId: string;
  /** The variants of the origin product. */
  originVariantIds: string[];
  targetTenantId: string;
  targetVariantId: string;
  /** The variants of the target product. */
  targetVariantIds: string[];
  /** The group's variant link rows. */
  rows: VariantLinkRow[];
  newKey: () => string;
}): MoveVariantPairPlan {
  if (!input.targetVariantIds.includes(input.targetVariantId))
    return { ok: false, reason: 'NOT_A_VARIANT_OF_TARGET' };
  const keyOf = (variantId: string) =>
    input.rows.find((r) => r.variantId === variantId)?.variantLinkKey ?? null;
  const own = keyOf(input.originVariantId);
  const theirs = keyOf(input.targetVariantId);
  if (theirs !== null && theirs !== own)
    return { ok: false, reason: 'VARIANT_ALREADY_LINKED_ELSEWHERE' };
  const plan = planPairing({
    sessionTenantId: input.originTenantId,
    sessionVariantIds: input.originVariantIds,
    memberVariants: new Map([[input.targetTenantId, input.targetVariantIds]]),
    rows: input.rows,
    links: [
      {
        variantId: input.originVariantId,
        tenantId: input.targetTenantId,
        targetVariantId: input.targetVariantId,
      },
    ],
    newKey: input.newKey,
  });
  if (!plan.ok) return { ok: false, reason: 'INVALID_PAIRING' };
  return { ok: true, deletes: plan.deletes, inserts: plan.inserts };
}
