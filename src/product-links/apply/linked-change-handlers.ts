/**
 * linked-products / T5 (S9, S12, doc 75 §5.1, §5.3, §9) — the handlers of the
 * T5 keys:
 *
 *   - product field  `<field>` of LINKED_PRODUCT_FIELDS (but `hasVariants`,
 *     a stock key, see linked-change-keys.ts) → PATCH /products/:id;
 *   - `priceList:<globalPriceListId>` (price + tiers)
 *     → PATCH /products/:id/price-lists/:priceListId;
 *   - `variant:<variantLinkKey>:<field>` (name, sku, barcode, minQuantity,
 *     purchaseCost → PATCH /products/:id/variants/:variantId; priceCents →
 *     PUT / DELETE the variant price of the default list);
 *   - `variant:<variantLinkKey>:price:<globalPriceListId>` (price + tiers)
 *     → PUT / DELETE /products/:id/variants/:variantId/prices/:priceListId.
 *
 * Permissions in the target mirror those routes (products.controller.ts):
 * every one of them needs exactly `update:Product`. PATCH /products/:id writes
 * the barcode and the purchase cost with `update:Product` alone (the cost is
 * only HIDDEN in responses without `read:ProductCost`), so a barcode or cost
 * key needs nothing more in the target. Reading the source cost is a session
 * rule (see LinkedChangesApply).
 *
 * T6 adds its handlers to LINKED_CHANGE_HANDLERS.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { sameValue } from '../linked-read/linked-differing-fields';
import {
  LINKED_COST_FIELDS,
  LINKED_PRODUCT_FIELDS,
  LINKED_VARIANT_FIELDS,
  type LinkedPrice,
  type LinkedProductSnapshot,
  type LinkedVariantSnapshot,
} from '../linked-read/linked-snapshot';
import type {
  KeyRead,
  LinkedChange,
  LinkedChangeHandler,
  LinkedPermission,
  LinkedWriteOp,
} from './linked-change.types';

const UPDATE_PRODUCT: readonly LinkedPermission[] = [['update', 'Product']];

/** Product fields whose change would move stock there (never propagated). */
export const STOCK_PRODUCT_FIELDS: ReadonlySet<string> = new Set([
  'hasVariants',
]);

const PRODUCT_FIELDS: ReadonlySet<string> = new Set(
  LINKED_PRODUCT_FIELDS.filter((f) => !STOCK_PRODUCT_FIELDS.has(f)),
);
const VARIANT_FIELDS: ReadonlySet<string> = new Set(LINKED_VARIANT_FIELDS);

/** One `:`-free, non-empty segment. */
const SEGMENT = '([^:]+)';
const PRICE_LIST_KEY = new RegExp(`^priceList:${SEGMENT}$`);
const VARIANT_FIELD_KEY = new RegExp(`^variant:${SEGMENT}:${SEGMENT}$`);
const VARIANT_PRICE_KEY = new RegExp(`^variant:${SEGMENT}:price:${SEGMENT}$`);

const linkedVariant = (
  snapshot: LinkedProductSnapshot,
  linkKey: string | undefined,
): LinkedVariantSnapshot | undefined =>
  snapshot.variants.find((v) => v.variantLinkKey === linkKey);

const priceDto = (value: LinkedPrice) => ({
  priceCents: value.priceCents,
  tierPrices: value.tiers.map(({ minQuantity, priceCents }) => ({
    minQuantity,
    priceCents,
  })),
});

/** The target product's own PriceList row of a global list, or a 400-like error. */
function priceListRow(
  target: LinkedProductSnapshot,
  globalPriceListId: string | null | undefined,
  key: string,
): string {
  const row = globalPriceListId
    ? target.priceListRowIds?.[globalPriceListId]
    : undefined;
  if (!row) {
    throw new InvalidArgumentError(
      `${key}: the product has no such price list in that branch`,
    );
  }
  return row;
}

function variantIn(
  target: LinkedProductSnapshot,
  change: LinkedChange,
): LinkedVariantSnapshot {
  const v = linkedVariant(target, change.linkKey);
  // Checked before writing (VARIANT_NOT_LINKED); defensive.
  if (!v) {
    throw new InvalidArgumentError(
      `${change.key}: the variant is not linked in that branch`,
    );
  }
  return v;
}

/** The PATCH /products/:id body of a product field's value. */
function productDto(field: string, value: unknown): Record<string, unknown> {
  switch (field) {
    case 'purchaseCost': {
      const cost = value as {
        mode: 'NET' | 'GROSS';
        netCents: number;
        grossCents: number;
      };
      return {
        purchaseCost: {
          mode: cost.mode,
          valueCents: cost.mode === 'GROSS' ? cost.grossCents : cost.netCents,
        },
      };
    }
    // PATCH skips a null SKU / barcode; an empty string clears it.
    case 'sku':
    case 'barcode':
      return { [field]: value ?? '' };
    default:
      return { [field]: value };
  }
}

const productField: LinkedChangeHandler = {
  kind: 'product',
  parse: (key) =>
    PRODUCT_FIELDS.has(key) ? { key, kind: 'product', field: key } : null,
  isCost: (c) => LINKED_COST_FIELDS.has(c.field!),
  read: (s, c) => ({
    found: true,
    value: s.fields[c.field as keyof LinkedProductSnapshot['fields']],
  }),
  sourceProblem: () => null,
  same: (c, a, b) => sameValue(c.field!, a, b),
  permissions: () => UPDATE_PRODUCT,
  write: (c, value) => [
    { op: 'updateProduct', dto: productDto(c.field!, value) },
  ],
};

const priceList: LinkedChangeHandler = {
  kind: 'priceList',
  parse: (key) => {
    const m = PRICE_LIST_KEY.exec(key);
    return m ? { key, kind: 'priceList', globalPriceListId: m[1] } : null;
  },
  isCost: () => false,
  read: (s, c) => ({
    found: true,
    value: s.priceLists[c.globalPriceListId!] ?? null,
  }),
  sourceProblem: (s, c) =>
    s.priceLists[c.globalPriceListId!]
      ? null
      : `${c.key}: the product has no price list ${c.globalPriceListId}`,
  same: (_c, a, b) => sameValue('price', a, b),
  permissions: () => UPDATE_PRODUCT,
  write: (c, value, target) => [
    {
      op: 'updatePriceList',
      priceListRowId: priceListRow(target, c.globalPriceListId, c.key),
      dto: priceDto(value as LinkedPrice),
    },
  ],
};

const noVariant = (s: LinkedProductSnapshot, c: LinkedChange) =>
  linkedVariant(s, c.linkKey)
    ? null
    : `${c.key}: the product has no variant linked as ${c.linkKey}`;

const variantField: LinkedChangeHandler = {
  kind: 'variant',
  parse: (key) => {
    const m = VARIANT_FIELD_KEY.exec(key);
    return m && VARIANT_FIELDS.has(m[2])
      ? { key, kind: 'variant', linkKey: m[1], field: m[2] }
      : null;
  },
  isCost: (c) => LINKED_COST_FIELDS.has(c.field!),
  read: (s, c): KeyRead => {
    const v = linkedVariant(s, c.linkKey);
    return v
      ? {
          found: true,
          value: v.fields[c.field as keyof LinkedVariantSnapshot['fields']],
        }
      : { found: false };
  },
  sourceProblem: noVariant,
  same: (c, a, b) => sameValue(c.field!, a, b),
  permissions: () => UPDATE_PRODUCT,
  write: (c, value, target): LinkedWriteOp[] => {
    const { variantId } = variantIn(target, c);
    if (c.field === 'priceCents') {
      const priceListRowId = priceListRow(
        target,
        target.defaultPriceListId,
        c.key,
      );
      return value === null || value === undefined
        ? [{ op: 'removeVariantPrice', variantId, priceListRowId }]
        : [
            {
              op: 'upsertVariantPrice',
              variantId,
              priceListRowId,
              dto: { priceCents: value as number },
            },
          ];
    }
    const field =
      c.field === 'purchaseCost' ? 'purchaseNetCostCents' : c.field!;
    return [{ op: 'updateVariant', variantId, dto: { [field]: value } }];
  },
};

const variantPrice: LinkedChangeHandler = {
  kind: 'variantPrice',
  parse: (key) => {
    const m = VARIANT_PRICE_KEY.exec(key);
    return m
      ? { key, kind: 'variantPrice', linkKey: m[1], globalPriceListId: m[2] }
      : null;
  },
  isCost: () => false,
  read: (s, c): KeyRead => {
    const v = linkedVariant(s, c.linkKey);
    return v
      ? { found: true, value: v.prices[c.globalPriceListId!] ?? null }
      : { found: false };
  },
  sourceProblem: noVariant,
  same: (_c, a, b) => sameValue('price', a, b),
  permissions: () => UPDATE_PRODUCT,
  write: (c, value, target): LinkedWriteOp[] => {
    const { variantId } = variantIn(target, c);
    const priceListRowId = priceListRow(target, c.globalPriceListId, c.key);
    return value === null || value === undefined
      ? [{ op: 'removeVariantPrice', variantId, priceListRowId }]
      : [
          {
            op: 'upsertVariantPrice',
            variantId,
            priceListRowId,
            dto: priceDto(value as LinkedPrice),
          },
        ];
  },
};

/**
 * Every handler, tried in order (the first that parses a key owns it).
 * `variantPrice` comes before `variantField`: `variant:<k>:price:<id>` has
 * more segments and never matches the field pattern anyway.
 */
export const LINKED_CHANGE_HANDLERS: readonly LinkedChangeHandler[] = [
  productField,
  priceList,
  variantPrice,
  variantField,
];
