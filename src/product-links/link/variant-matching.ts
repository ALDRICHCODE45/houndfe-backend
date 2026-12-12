/**
 * linked-products / T10 (S13, doc 75 §6.2) — automatic variant matching of
 * «vincular existentes». Pure: the same input always gives the same matches
 * and the same keys, so a dryRun shows exactly what the real run writes.
 *
 * Only the variants of the requested products take part. Each existing
 * variant key is a cluster (an already linked variant keeps its key); each
 * unlinked variant is a cluster of its own. Criteria, in order: barcode
 * (trimmed, with its UPC-A ↔ EAN-13 twin — the same twin rule transfers
 * use, products/barcode/barcode-format.ts), SKU (trimmed, case-insensitive),
 * combinationKey (already accent / case folded). An unlinked variant `u`
 * joins the cluster of `w` (another branch) when, for that criterion, `w` is
 * the only variant of its branch sharing a code with `u` AND `u` the only
 * one of its branch sharing a code with `w`; never two existing keys, never
 * two variants of one branch in a key. What stays alone is `unmatched`.
 */
import { createHash } from 'node:crypto';
import { barcodeTwins } from '../../products/barcode/barcode-format';
import type {
  PoolVariant,
  VariantLinkRow,
  VariantMatch,
  VariantMatchedBy,
  VariantMatches,
  VariantRef,
} from './link.types';

/** A uuid (v5 layout) derived from `seed`: stable across calls. */
export function deterministicUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** A deterministic key from `seed` that is not in `used` (then marks it). */
export function freshKey(seed: string, used: Set<string>): string {
  let key = deterministicUuid(seed);
  for (let n = 1; used.has(key); n += 1) {
    key = deterministicUuid(`${seed}#${n}`);
  }
  used.add(key);
  return key;
}

const CRITERIA: VariantMatchedBy[] = ['BARCODE', 'SKU', 'COMBINATION'];

function codesOf(by: VariantMatchedBy, v: PoolVariant): string[] {
  if (by === 'BARCODE') {
    const code = v.barcode?.trim();
    return code ? [...new Set([code, ...barcodeTwins(code)])] : [];
  }
  if (by === 'SKU') {
    const sku = v.sku?.trim().toUpperCase();
    return sku ? [sku] : [];
  }
  return v.combinationKey ? [v.combinationKey] : [];
}

interface Cluster {
  key: string | null;
  /** Every branch with a row in the key (also outside the request). */
  tenants: Set<string>;
  variants: PoolVariant[];
  matchedBy: VariantMatchedBy | null;
  changed: boolean;
}

export interface MatchInput {
  /** Requested branches, in request order. */
  tenantIds: string[];
  /** Variants of the requested products (any order). */
  variants: PoolVariant[];
  /** Variant link rows of the involved groups, after any re-key. */
  links: VariantLinkRow[];
  /** Every key already used in the resulting group. */
  usedKeys: Set<string>;
}

export interface MatchOutput {
  matches: VariantMatches;
  newLinks: VariantLinkRow[];
}

export function matchVariants(input: MatchInput): MatchOutput {
  const order = new Map(input.tenantIds.map((t, i) => [t, i]));
  const rank = (t: string) => order.get(t) ?? Number.MAX_SAFE_INTEGER;
  // Request order of the branches, then the loaded (oldest first) order.
  const pool = input.variants
    .map((v, i) => ({ v, i }))
    .sort((a, b) => rank(a.v.tenantId) - rank(b.v.tenantId) || a.i - b.i)
    .map(({ v }) => v);
  const position = new Map(pool.map((v, i) => [v.id, i]));

  const keyOf = new Map<string, string>();
  const keyTenants = new Map<string, Set<string>>();
  for (const row of input.links) {
    keyOf.set(row.variantId, row.variantLinkKey);
    const set = keyTenants.get(row.variantLinkKey) ?? new Set<string>();
    set.add(row.tenantId);
    keyTenants.set(row.variantLinkKey, set);
  }

  const clusterOf = new Map<string, Cluster>();
  const byKey = new Map<string, Cluster>();
  for (const v of pool) {
    const key = keyOf.get(v.id) ?? null;
    let cluster = key ? byKey.get(key) : undefined;
    if (!cluster) {
      cluster = {
        key,
        tenants: new Set(key ? keyTenants.get(key) : [v.tenantId]),
        variants: [],
        matchedBy: null,
        changed: false,
      };
      if (key) byKey.set(key, cluster);
    }
    cluster.variants.push(v);
    clusterOf.set(v.id, cluster);
  }
  const unlinked = pool.filter((v) => !keyOf.has(v.id));

  for (const by of CRITERIA) {
    const codes = new Map(pool.map((v) => [v.id, codesOf(by, v)]));
    const sharing = (codeList: string[], tenantId: string) =>
      pool.filter(
        (x) =>
          x.tenantId === tenantId &&
          (codes.get(x.id) ?? []).some((c) => codeList.includes(c)),
      );
    for (const u of unlinked) {
      const own = codes.get(u.id) ?? [];
      if (!own.length) continue;
      for (const tenantId of input.tenantIds) {
        if (tenantId === u.tenantId) continue;
        const there = sharing(own, tenantId);
        if (there.length !== 1) continue;
        const w = there[0];
        const back = sharing(codes.get(w.id) ?? [], u.tenantId);
        if (back.length !== 1 || back[0].id !== u.id) continue;
        const a = clusterOf.get(u.id) as Cluster;
        const b = clusterOf.get(w.id) as Cluster;
        if (a === b || (a.key && b.key)) continue;
        if ([...b.tenants].some((t) => a.tenants.has(t))) continue;
        const into = b.key ? b : a;
        const from = into === a ? b : a;
        for (const t of from.tenants) into.tenants.add(t);
        for (const x of from.variants) {
          into.variants.push(x);
          clusterOf.set(x.id, into);
        }
        into.matchedBy = into.matchedBy ?? from.matchedBy ?? by;
        into.changed = true;
      }
    }
  }

  const used = new Set(input.usedKeys);
  const clusters = [...new Set(clusterOf.values())]
    .filter((c) => c.changed)
    .map((c) => ({
      ...c,
      variants: [...c.variants].sort(
        (x, y) =>
          (position.get(x.id) as number) - (position.get(y.id) as number),
      ),
    }))
    .sort(
      (x, y) =>
        (position.get(x.variants[0].id) as number) -
        (position.get(y.variants[0].id) as number),
    );

  const ref = (v: PoolVariant): VariantRef => ({
    tenantId: v.tenantId,
    variantId: v.id,
    name: v.name,
  });
  const matched: VariantMatch[] = [];
  const newLinks: VariantLinkRow[] = [];
  for (const c of clusters) {
    const key =
      c.key ??
      freshKey(
        `variant-link:${c.variants
          .map((v) => v.id)
          .sort()
          .join(',')}`,
        used,
      );
    matched.push({
      variantLinkKey: key,
      matchedBy: c.matchedBy as VariantMatchedBy,
      variants: c.variants.map(ref),
    });
    for (const v of c.variants) {
      if (!keyOf.has(v.id)) {
        newLinks.push({
          variantLinkKey: key,
          tenantId: v.tenantId,
          variantId: v.id,
        });
      }
    }
  }
  const unmatched = unlinked
    .filter((v) => !(clusterOf.get(v.id) as Cluster).changed)
    .map(ref);
  return { matches: { matched, unmatched }, newLinks };
}
