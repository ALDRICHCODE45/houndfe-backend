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
 * T6 (S11, S12, doc 75 §5.1) adds the structural keys, each mirroring its
 * route's permission in the target:
 *
 *   - `images` → replaces the image set (`update:Product`, like the image
 *     routes); the files are copied BEFORE the transaction
 *     (LinkedApplyImages);
 *   - `addVariant:<source variantId>` → POST /products/:id/variants
 *     (`update:Product`), stock 0, + the variant link;
 *   - `removeVariant:<variantLinkKey>` → DELETE /products/:id/variants/:id
 *     (`delete:Product`);
 *   - `archiveProduct` / `restoreProduct` → POST /products/:id/archive |
 *     restore (`update:Product`).
 */
import type { AppAbility } from '../../auth/authorization/domain/permission';
import {
  BusinessRuleViolationError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { LINKED_STOCK_NOT_PROPAGATED } from '../copies/linked-copy-payload';
import { canonical, sameValue } from '../linked-read/linked-differing-fields';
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

/** T7 — `removeVariant` of a variant with stock there (SKIPPED VALIDATION). */
export const LINKED_VARIANT_HAS_STOCK = 'LINKED_VARIANT_HAS_STOCK';

/**
 * T7 — the ONE per-key permission check of a target branch, shared by
 * preview (`skipReason`) and apply (NO_PERMISSION): every permission of
 * every key's equivalent route there.
 */
export const permittedIn = (
  changes: readonly LinkedChange[],
  ability: AppAbility,
): boolean =>
  changes.every((c) =>
    c.handler
      .permissions(c)
      .every(([action, subject]) => ability.can(action, subject)),
  );

const UPDATE_PRODUCT: readonly LinkedPermission[] = [['update', 'Product']];
/** T6 — DELETE /products/:id/variants/:variantId («permanently deletes»). */
const DELETE_PRODUCT: readonly LinkedPermission[] = [['delete', 'Product']];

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

// ==================== T6 — structural keys ====================

/** What a branch shows of one of its variants (addVariant / removeVariant). */
const variantView = (v: LinkedVariantSnapshot) => ({
  variantId: v.variantId,
  name: v.fields.name,
  sku: v.fields.sku,
  barcode: v.fields.barcode,
});

/** Presence keys (a variant there or not): equal when both or neither. */
const samePresence = (_c: LinkedChange, a: unknown, b: unknown) =>
  (a === null || a === undefined) === (b === null || b === undefined);

/**
 * `images` (doc 75 §5.1): the product and variant images, in display order.
 * The value is a fingerprint comparable across branches: a copy is a NEW
 * file with another storage key and URL, so per image only the scope
 * (product / variant by variantLinkKey), the main flag, the file's MIME type
 * and size (no checksum or original name is stored) — or the URL of an
 * image that has no stored file. Same order + same fingerprints = same.
 * Writes the copies prepared before the transaction (LinkedApplyImages),
 * like the image routes: `update:Product`.
 */
const images: LinkedChangeHandler = {
  kind: 'images',
  parse: (key) => (key === 'images' ? { key, kind: 'images' } : null),
  isCost: () => false,
  read: (s) => ({
    found: true,
    value: (s.images ?? []).map((i) => ({
      variant: i.variantId !== null,
      variantLinkKey: i.variantId !== null ? i.variantLinkKey : null,
      isMain: i.isMain,
      file: i.file
        ? { mimeType: i.file.mimeType, sizeBytes: i.file.sizeBytes }
        : null,
      url: i.file ? null : i.url,
    })),
  }),
  sourceProblem: () => null,
  same: (_c, a, b) => canonical(a ?? []) === canonical(b ?? []),
  permissions: () => UPDATE_PRODUCT,
  write: (c, _value, _target, context) => {
    if (!context?.prepared) {
      throw new Error(`${c.key}: the image copies were not prepared`);
    }
    return [
      {
        op: 'replaceImages',
        groupId: context.groupId,
        rows: context.prepared.rows,
      },
    ];
  },
};

const ADD_VARIANT_KEY = new RegExp(`^addVariant:${SEGMENT}$`);
const REMOVE_VARIANT_KEY = new RegExp(`^removeVariant:${SEGMENT}$`);

/**
 * `addVariant:<source variantId>`: the source variant created in the target
 * with stock 0 (POST /products/:id/variants, `update:Product`) and linked
 * to it. Value per branch: that branch's variant linked to the source one,
 * or null; the source shows its own. Already linked there = same
 * (UNCHANGED). A target without variants is refused: adding the first one
 * zeroes its own stock (like `hasVariants`, never propagated).
 */
const addVariant: LinkedChangeHandler = {
  kind: 'addVariant',
  parse: (key) => {
    const m = ADD_VARIANT_KEY.exec(key);
    return m ? { key, kind: 'addVariant', variantId: m[1] } : null;
  },
  isCost: () => false,
  bind: (s, c) => {
    const key = s.variants.find(
      (v) => v.variantId === c.variantId,
    )?.variantLinkKey;
    return key ? { linkKey: key } : {};
  },
  readSource: (s, c) => {
    const v = s.variants.find((x) => x.variantId === c.variantId);
    return { found: true, value: v ? variantView(v) : null };
  },
  read: (s, c) => {
    const v = c.linkKey ? linkedVariant(s, c.linkKey) : undefined;
    return { found: true, value: v ? variantView(v) : null };
  },
  sourceProblem: (s, c) =>
    s.variants.some((v) => v.variantId === c.variantId)
      ? null
      : `${c.key}: the product has no variant ${c.variantId}`,
  same: samePresence,
  permissions: () => UPDATE_PRODUCT,
  write: (c, _value, target, context) => {
    if (!context) throw new Error(`${c.key}: no write context`);
    if (!target.hasVariants) {
      throw new InvalidArgumentError(
        `${c.key}: the product has no variants in that branch; adding the first one would zero its own stock there (stock never propagates)`,
        LINKED_STOCK_NOT_PROPAGATED,
      );
    }
    return [
      {
        op: 'addVariant',
        groupId: context.groupId,
        sourceTenantId: context.source.tenantId,
        sourceProductId: context.source.productId,
        sourceVariantId: c.variantId!,
        copyCost: context.copyCost,
      },
    ];
  },
};

/**
 * `removeVariant:<variantLinkKey>`: deletes the linked variant there
 * (DELETE /products/:id/variants/:variantId, `delete:Product`, with every
 * guard of that route). The value to copy is «gone» (null) — the source
 * variant is usually already deleted. Per branch: its linked variant; none
 * while the key still lives in another branch → missing (VARIANT_NOT_LINKED);
 * none anywhere → null (already gone: UNCHANGED).
 */
const removeVariant: LinkedChangeHandler = {
  kind: 'removeVariant',
  parse: (key) => {
    const m = REMOVE_VARIANT_KEY.exec(key);
    return m ? { key, kind: 'removeVariant', linkKey: m[1] } : null;
  },
  isCost: () => false,
  readSource: () => ({ found: true, value: null }),
  read: (s, c): KeyRead => {
    const v = linkedVariant(s, c.linkKey);
    if (v) return { found: true, value: variantView(v) };
    return (s.groupVariantLinkKeys ?? []).includes(c.linkKey!)
      ? { found: false }
      : { found: true, value: null };
  },
  sourceProblem: () => null,
  same: samePresence,
  permissions: () => DELETE_PRODUCT,
  write: (c, _value, target) => {
    const v = variantIn(target, c);
    // T7 — stock never moves through links: deleting a variant with stock
    // would write a REMOVAL there. `target` is re-read inside the target
    // transaction after the product row lock, which every stock write takes
    // first, so the quantity cannot change before the delete. Variants hold
    // no lots (lots are for products without variants).
    if (v.quantity !== 0) {
      throw new BusinessRuleViolationError(
        `${c.key}: the variant has stock in that branch (${v.quantity}); stock never moves through links — move or adjust it there first`,
        LINKED_VARIANT_HAS_STOCK,
      );
    }
    return [{ op: 'removeVariant', variantId: v.variantId }];
  },
};

/** `archiveProduct` / `restoreProduct`: the wanted state vs the branch's. */
function archiveHandler(archive: boolean): LinkedChangeHandler {
  const name = archive ? 'archiveProduct' : 'restoreProduct';
  return {
    kind: name,
    parse: (key) => (key === name ? { key, kind: name } : null),
    isCost: () => false,
    readSource: () => ({ found: true, value: archive }),
    read: (s) => ({ found: true, value: s.archived }),
    sourceProblem: () => null,
    same: (_c, a, b) => a === b,
    // POST /products/:id/archive|restore: `update:Product`.
    permissions: () => UPDATE_PRODUCT,
    write: (c, _value, _target, context): LinkedWriteOp[] => {
      if (!archive) return [{ op: 'restoreProduct' }];
      if (!context) throw new Error(`${c.key}: no write context`);
      return [{ op: 'archiveProduct', actorId: context.actorId }];
    },
  };
}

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
  images,
  addVariant,
  removeVariant,
  archiveHandler(true),
  archiveHandler(false),
];
