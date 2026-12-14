/**
 * linked-products / T10 (S13, doc 75 §6.3) — manual variant pairing,
 * computed in memory on the group's variant link rows and returned as the
 * rows to delete and to insert (applied in one transaction).
 *
 * Per entry, in body order:
 *   - `targetVariantId: null`: the session variant's key loses its row in
 *     that branch (that pair is unlinked);
 *   - else: the target leaves the key it had (a move: its old partner is
 *     left without it); the session variant's key loses the row it had in
 *     that branch (one variant per branch per key); the target joins the
 *     session variant's key, or both get a new key.
 * Then every key left with a single row is dropped (it pairs nothing).
 * Errors (400 INVALID_ARGUMENT, nothing applied): a branch that is not
 * another member of the group, a variant that is not of the session
 * product, a target that is not of the member product of that branch, the
 * same (variant, branch) twice, or the same target twice.
 */
import type { VariantLinkRow, VariantPairInput } from './link.types';

export interface PairingInput {
  sessionTenantId: string;
  sessionVariantIds: string[];
  /** Other member branches → the variant ids of their product. */
  memberVariants: Map<string, string[]>;
  rows: VariantLinkRow[];
  links: VariantPairInput[];
  newKey: () => string;
}

export type PairingPlan =
  | { ok: true; deletes: VariantLinkRow[]; inserts: VariantLinkRow[] }
  | { ok: false; message: string };

export function planPairing(input: PairingInput): PairingPlan {
  const session = new Set(input.sessionVariantIds);
  const seenPairs = new Set<string>();
  const seenTargets = new Set<string>();
  for (const [i, link] of input.links.entries()) {
    const at = `links[${i}]`;
    const there =
      link.tenantId === input.sessionTenantId
        ? undefined
        : input.memberVariants.get(link.tenantId);
    if (!there) {
      return {
        ok: false,
        message: `${at}.tenantId: ${link.tenantId} is not another linked branch of the product`,
      };
    }
    if (!session.has(link.variantId)) {
      return {
        ok: false,
        message: `${at}.variantId: ${link.variantId} is not a variant of the product`,
      };
    }
    if (
      link.targetVariantId !== null &&
      !there.includes(link.targetVariantId)
    ) {
      return {
        ok: false,
        message: `${at}.targetVariantId: ${link.targetVariantId} is not a variant of the linked product in that branch`,
      };
    }
    const pair = `${link.variantId}\u0000${link.tenantId}`;
    if (seenPairs.has(pair)) {
      return {
        ok: false,
        message: `${at}: the variant and branch are listed twice`,
      };
    }
    seenPairs.add(pair);
    if (link.targetVariantId !== null) {
      if (seenTargets.has(link.targetVariantId)) {
        return {
          ok: false,
          message: `${at}.targetVariantId: the variant is listed twice`,
        };
      }
      seenTargets.add(link.targetVariantId);
    }
  }

  // variantId → row (insertion order = output order).
  const rows = new Map<string, VariantLinkRow>(
    input.rows.map((r) => [r.variantId, { ...r }]),
  );
  const rowIn = (key: string, tenantId: string) =>
    [...rows.values()].find(
      (r) => r.variantLinkKey === key && r.tenantId === tenantId,
    );

  for (const link of input.links) {
    const own = rows.get(link.variantId)?.variantLinkKey ?? null;
    if (link.targetVariantId === null) {
      const partner = own ? rowIn(own, link.tenantId) : undefined;
      if (partner) rows.delete(partner.variantId);
      continue;
    }
    const target = link.targetVariantId;
    if (own && rows.get(target)?.variantLinkKey === own) continue;
    rows.delete(target);
    let key = own;
    if (key) {
      const previous = rowIn(key, link.tenantId);
      if (previous) rows.delete(previous.variantId);
    } else {
      key = input.newKey();
      rows.set(link.variantId, {
        variantLinkKey: key,
        tenantId: input.sessionTenantId,
        variantId: link.variantId,
      });
    }
    rows.set(target, {
      variantLinkKey: key,
      tenantId: link.tenantId,
      variantId: target,
    });
  }

  const count = new Map<string, number>();
  for (const r of rows.values()) {
    count.set(r.variantLinkKey, (count.get(r.variantLinkKey) ?? 0) + 1);
  }
  for (const [variantId, r] of rows) {
    if (count.get(r.variantLinkKey) === 1) rows.delete(variantId);
  }

  const same = (a: VariantLinkRow | undefined, b: VariantLinkRow) =>
    !!a && a.variantLinkKey === b.variantLinkKey && a.tenantId === b.tenantId;
  const before = new Map(input.rows.map((r) => [r.variantId, r]));
  return {
    ok: true,
    deletes: input.rows.filter((r) => !same(rows.get(r.variantId), r)),
    inserts: [...rows.values()].filter(
      (r) => !same(before.get(r.variantId), r),
    ),
  };
}
