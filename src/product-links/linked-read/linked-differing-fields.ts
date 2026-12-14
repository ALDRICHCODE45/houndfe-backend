/**
 * linked-products / T2 (S7, doc 75 §3.3, §5.1) — the change keys whose value
 * in a linked branch differs from the session product («Varía por
 * sucursal»). Pure, so the phase-2 preview can reuse it.
 *
 * Keys, in this order:
 *   - product fields of `LINKED_PRODUCT_FIELDS` (constant order);
 *   - `priceList:<globalPriceListId>` (price + tiers; a list priced on one
 *     side only differs), sorted by id;
 *   - `variant:<variantLinkKey>:<field>` and
 *     `variant:<variantLinkKey>:price:<globalPriceListId>` for variants
 *     linked on BOTH sides, sorted by key.
 * Never `images`, stock, quantity or lots. Cost keys (`purchaseCost`,
 * `variant:*:purchaseCost`) only with `compareCost` (the person reads cost
 * in both branches); otherwise omitted.
 */
import {
  LINKED_COST_FIELDS,
  LINKED_PRODUCT_FIELDS,
  LINKED_VARIANT_FIELDS,
  type LinkedPrice,
  type LinkedProductSnapshot,
  type LinkedVariantSnapshot,
} from './linked-snapshot';

export interface DifferingFieldsOptions {
  /** `read:ProductCost` in the session branch AND in the target branch. */
  compareCost: boolean;
}

/** Fields whose array value is a set (order does not matter). */
const SET_FIELDS: ReadonlySet<string> = new Set([
  'supportedCatalogPriceListIds',
]);

/**
 * Order-independent for object keys; arrays keep their order. Exported for
 * the phase-2 preview token (T5).
 */
export function canonical(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Equality of two values of a §5.1 key (`field` = the product / variant
 * field, or `price` for a price-list entry). Shared with T5 preview / apply,
 * so «Varía por sucursal» and `sameAsSource` always agree.
 */
export function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (SET_FIELDS.has(field) && Array.isArray(a) && Array.isArray(b)) {
    const sorted = (list: unknown[]) => list.map(canonical).sort();
    return (
      canonical(sorted(a as unknown[])) === canonical(sorted(b as unknown[]))
    );
  }
  return canonical(a) === canonical(b);
}

const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function differingPrices(
  source: Record<string, LinkedPrice>,
  target: Record<string, LinkedPrice>,
): string[] {
  const ids = [...new Set([...Object.keys(source), ...Object.keys(target)])];
  return ids
    .filter((id) => !sameValue('price', source[id], target[id]))
    .sort(byKey);
}

function linkedByKey(variants: LinkedVariantSnapshot[]) {
  const map = new Map<string, LinkedVariantSnapshot>();
  for (const v of variants) {
    if (v.variantLinkKey !== null) map.set(v.variantLinkKey, v);
  }
  return map;
}

export function differingFields(
  source: LinkedProductSnapshot,
  target: LinkedProductSnapshot,
  options: DifferingFieldsOptions,
): string[] {
  const allowed = (field: string) =>
    options.compareCost || !LINKED_COST_FIELDS.has(field);
  const keys: string[] = [];

  for (const field of LINKED_PRODUCT_FIELDS) {
    if (!allowed(field)) continue;
    if (!sameValue(field, source.fields[field], target.fields[field]))
      keys.push(field);
  }

  for (const id of differingPrices(source.priceLists, target.priceLists)) {
    keys.push(`priceList:${id}`);
  }

  const targetVariants = linkedByKey(target.variants);
  const sourceVariants = [...linkedByKey(source.variants)].sort(([a], [b]) =>
    byKey(a, b),
  );
  for (const [linkKey, sv] of sourceVariants) {
    const tv = targetVariants.get(linkKey);
    if (!tv) continue;
    for (const field of LINKED_VARIANT_FIELDS) {
      if (!allowed(field)) continue;
      if (!sameValue(field, sv.fields[field], tv.fields[field]))
        keys.push(`variant:${linkKey}:${field}`);
    }
    for (const id of differingPrices(sv.prices, tv.prices)) {
      keys.push(`variant:${linkKey}:price:${id}`);
    }
  }

  return keys;
}
