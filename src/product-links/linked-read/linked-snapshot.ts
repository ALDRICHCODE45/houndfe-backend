/**
 * linked-products / T2 (doc 75 §3.3, §5.1) — the comparable picture of one
 * product in one branch: the §5.1 product field values, its prices per
 * global price list and its variants (with the `variantLinkKey` of its group,
 * when linked). Built by `LinkedProductsRepository`; read by the pure
 * `differingFields` and `linkedStock`, and meant to be reused by the phase-2
 * preview.
 */

/** The §5.1 product keys compared by `differingFields` (UpdateProductDto). */
export const LINKED_PRODUCT_FIELDS = [
  'name',
  'description',
  'location',
  'type',
  'sku',
  'barcode',
  'unit',
  'satKey',
  'categoryId',
  'brandId',
  'sellInPos',
  'includeInOnlineCatalog',
  'hidePriceInOnlineCatalog',
  'supportedCatalogPriceListIds',
  'onlineStockPresentation',
  'onlineStockPresentationCustomQty',
  'requiresPrescription',
  'chargeProductTaxes',
  'ivaRate',
  'iepsRate',
  'purchaseCost',
  'useStock',
  'useLotsAndExpirations',
  'minQuantity',
  'hasVariants',
  'priceCents',
  'serviceDetail',
] as const;

export type LinkedProductField = (typeof LINKED_PRODUCT_FIELDS)[number];

/**
 * The §5.1 variant fields (`variant:<variantLinkKey>:<field>`); prices per
 * list are `variant:<key>:price:<globalPriceListId>`.
 */
export const LINKED_VARIANT_FIELDS = [
  'name',
  'sku',
  'barcode',
  'priceCents',
  'purchaseCost',
  'minQuantity',
] as const;

export type LinkedVariantField = (typeof LINKED_VARIANT_FIELDS)[number];

/** Keys only compared when the person reads cost in BOTH branches. */
export const LINKED_COST_FIELDS: ReadonlySet<string> = new Set([
  'purchaseCost',
]);

/** One price list entry: the price and its quantity tiers (ascending). */
export interface LinkedPrice {
  priceCents: number;
  tiers: Array<{ minQuantity: number; priceCents: number }>;
}

export interface LinkedVariantSnapshot {
  variantId: string;
  /** null when the variant is not linked inside the group. */
  variantLinkKey: string | null;
  /** Sellable units (`availableToSell`), base units for bulk products. */
  quantity: number;
  fields: Record<LinkedVariantField, unknown>;
  /** By globalPriceListId. */
  prices: Record<string, LinkedPrice>;
}

/**
 * T6 — one product or variant image as stored in a branch, in display order
 * (sortOrder, createdAt, id). `file` is the stored file behind it (null = an
 * image by external URL only); its storage key is internal (copying), never
 * shown or compared.
 */
export interface LinkedImageSnapshot {
  /** The variant it belongs to; null = product image. */
  variantId: string | null;
  /** That variant's key in the group; null when product image or unlinked. */
  variantLinkKey: string | null;
  url: string;
  isMain: boolean;
  file: { storageKey: string; mimeType: string; sizeBytes: number } | null;
}

export interface LinkedProductSnapshot {
  tenantId: string;
  productId: string;
  name: string;
  archived: boolean;
  hasVariants: boolean;
  /** Product-level sellable units (`availableToSell`). */
  quantity: number;
  unit: string;
  soldInBulk: boolean;
  quantityScale: number;
  fields: Record<LinkedProductField, unknown>;
  /** By globalPriceListId. */
  priceLists: Record<string, LinkedPrice>;
  /**
   * T5 — the product's own PriceList row id by globalPriceListId (what the
   * price-list and variant-price edit routes take). Filled by the repository.
   */
  priceListRowIds?: Record<string, string>;
  /** T5 — the globalPriceListId of the default list (variant `priceCents`). */
  defaultPriceListId?: string | null;
  variants: LinkedVariantSnapshot[];
  /** T6 — product and variant images in display order. */
  images?: LinkedImageSnapshot[];
  /**
   * T6 — every variantLinkKey that still has a variant in the group (any
   * branch). Tells «not linked in this branch» (the key lives elsewhere)
   * from «already gone everywhere» for `removeVariant:<key>`.
   */
  groupVariantLinkKeys?: string[];
}
