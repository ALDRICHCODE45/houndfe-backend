/**
 * linked-products / T3 (S1, S2, S3, S5, doc 75 §4) — shapes of a copy of one
 * source product into other branches and of its per-branch result.
 */

/** Doc 75 §4.3 — why a branch was not copied (never an HTTP error). */
export type CopySkipReason =
  | 'NOT_A_MEMBER'
  | 'NO_PERMISSION'
  | 'TENANT_INACTIVE'
  | 'ALREADY_LINKED'
  | 'SKU_TAKEN'
  | 'BARCODE_TAKEN'
  | 'VALIDATION';

/**
 * Non-blocking notes on a created copy. `IMAGES_NOT_COPIED`: copying the
 * image files in storage failed; the copy was kept without images.
 * `COST_NOT_COPIED` (T7): the person cannot read cost in the session branch,
 * so the source cost (product or variant) was left out of the copy.
 */
export type CopyWarning = 'IMAGES_NOT_COPIED' | 'COST_NOT_COPIED';

export type CopyResult =
  | {
      tenantId: string;
      status: 'CREATED';
      productId: string;
      warnings?: CopyWarning[];
    }
  | {
      tenantId: string;
      status: 'SKIPPED';
      reason: CopySkipReason;
      /**
       * ALREADY_LINKED: the group's product in that branch; null without
       * read:Product there.
       */
      productId?: string | null;
      /**
       * SKU_TAKEN / BARCODE_TAKEN: who holds the code there (when found);
       * null without read:Product there.
       */
      conflictProductId?: string | null;
      /** VALIDATION: what POST /products would answer in that branch. */
      code?: string;
      message?: string;
    }
  | { tenantId: string; status: 'FAILED'; reason: 'UNEXPECTED' };

export interface CopyOutcome {
  /**
   * The source's group after the copies; null when it has none or only the
   * source is in it (not a real group).
   */
  groupId: string | null;
  results: CopyResult[];
}

/** `ref` of a per-variant entry: a body position (alsoCreateIn) or an id. */
export interface CopyVariantRef {
  index?: number;
  sourceVariantId?: string;
}

/** Per-variant fields a branch may change (CUSTOM). */
export interface CopyVariantOverrides {
  sku?: string;
  barcode?: string;
  minQuantity?: number;
  purchaseNetCostCents?: number | null;
  /** The variant's PUBLICO price in that branch. */
  priceCents?: number;
  /** Refused with 400 LINKED_STOCK_NOT_PROPAGATED. */
  quantity?: unknown;
  lots?: unknown;
}

export interface CopyVariantTarget {
  ref: CopyVariantRef;
  initialStock?: number | null;
  overrides?: CopyVariantOverrides;
}

/** One target branch (doc 75 §4.1 `alsoCreateIn[]` / §4.2 `targets[]`). */
export interface CopyTarget {
  tenantId: string;
  mode: 'SAME' | 'CUSTOM';
  overrides?: Record<string, unknown>;
  initialStock?: number | null;
  variants?: CopyVariantTarget[];
  lots?: Array<{
    lotNumber: string;
    quantity?: number;
    manufactureDate?: string;
    expirationDate: string;
  }>;
}

export interface PriceSnapshot {
  globalPriceListId: string;
  priceCents: number;
  tiers: Array<{ minQuantity: number; priceCents: number }>;
}

export interface SourceVariantSnapshot {
  id: string;
  /** From the variant row (ProductVariantLink.tenantId must come from it). */
  tenantId: string;
  name: string;
  option: string | null;
  value: string | null;
  combinationKey: string | null;
  sku: string | null;
  barcode: string | null;
  minQuantity: number;
  purchaseNetCostCents: number | null;
  /** Per-variant catalog fields (create starts them at INHERIT / null). */
  catalogPublishMode: 'INHERIT' | 'ON' | 'OFF';
  onlineStockPresentation: string | null;
  onlineStockPresentationCustomQty: number | null;
  /** Whole-record packaging override of the variant, or null. */
  packaging: PackagingSnapshot | null;
  /** Values in axis position order. */
  optionValues: Array<{ axisId: string; value: string }>;
  prices: PriceSnapshot[];
}

/** Packed-item weight / dimensions (shipping-zones T2); cm as decimal text. */
export interface PackagingSnapshot {
  weightG: number;
  lengthCm: string;
  widthCm: string;
  heightCm: string;
}

/** A product or variant image of the source. */
export interface SourceImageSnapshot {
  /** The source variant it belongs to; null = product image. */
  variantId: string | null;
  url: string;
  isMain: boolean;
  sortOrder: number;
  /** The stored file behind it; null = an image by external URL only. */
  file: { storageKey: string; mimeType: string; sizeBytes: number } | null;
}

/** An active bulk presentation of the source (doc 73 §4). */
export interface SourcePresentationSnapshot {
  variantId: string | null;
  name: string;
  /** Base units (grams / millilitres). */
  baseQuantity: number;
  fixedPriceCents: number | null;
  sku: string | null;
  barcode: string | null;
  position: number;
}

/** The source product as stored, read with explicit tenant filters. */
export interface SourceSnapshot {
  id: string;
  tenantId: string;
  name: string;
  location: string | null;
  description: string | null;
  type: 'PRODUCT' | 'SERVICE';
  sku: string | null;
  barcode: string | null;
  unit: string;
  satKey: string | null;
  categoryId: string | null;
  brandId: string | null;
  sellInPos: boolean;
  includeInOnlineCatalog: boolean;
  hidePriceInOnlineCatalog: boolean;
  onlineStockPresentation: string | null;
  onlineStockPresentationCustomQty: number | null;
  requiresPrescription: boolean;
  chargeProductTaxes: boolean;
  ivaRate: string;
  iepsRate: string;
  purchaseCostMode: 'NET' | 'GROSS';
  purchaseNetCostCents: number;
  purchaseGrossCostCents: number;
  useStock: boolean;
  useLotsAndExpirations: boolean;
  minQuantity: number;
  hasVariants: boolean;
  soldInBulk: boolean;
  /** Axes in position order. */
  axes: Array<{ id: string; name: string }>;
  variants: SourceVariantSnapshot[];
  /** Product price lists; `isDefault` marks the PUBLICO list. */
  priceLists: Array<PriceSnapshot & { isDefault: boolean }>;
  catalogPriceListIds: string[];
  serviceDetail: { capacity: number | null; notes: string | null } | null;
  /** Packed-item packaging of the product, or null. */
  packaging: PackagingSnapshot | null;
  /** Product and variant images, in sortOrder. */
  images: SourceImageSnapshot[];
  /** Active bulk presentations, in position order (bulk products only). */
  presentations: SourcePresentationSnapshot[];
}

/** A source group as seen before a copy. */
export interface SourceGroup {
  groupId: string;
  members: Array<{ tenantId: string; productId: string }>;
}
