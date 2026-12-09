/**
 * global-search T2 (S7) — wire shapes of `GET /search` (final contract,
 * frontend direction A, 2026-12-05).
 */
import type { AppSubjects } from '../../auth/authorization/domain/permission';

export const SEARCH_SCOPES = [
  'products',
  'customers',
  'sales',
  'orders',
  'quotations',
  'shipments',
] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

/** `read:<Subject>` that unlocks each scope (S1, S6). */
export const SCOPE_SUBJECT: Record<SearchScope, AppSubjects> = {
  products: 'Product',
  customers: 'Customer',
  sales: 'Sale',
  orders: 'Sale',
  quotations: 'Quotation',
  shipments: 'Shipment',
};

export const SEARCH_LIMIT_DEFAULT = 3;
export const SEARCH_LIMIT_MAX = 10;

export interface SearchMatch {
  field: string;
  value: string;
}

export interface SearchItem<M = SearchMeta> {
  id: string;
  title: string;
  subtitle?: string;
  match?: SearchMatch;
  meta: M;
}

export interface SearchGroup {
  scope: SearchScope;
  total: number;
  totalCapped: boolean;
  hasMore: boolean;
  items: SearchItem[];
}

export interface SearchResponse {
  groups: SearchGroup[];
  exact: { scope: SearchScope; item: SearchItem } | null;
}

/** bulk-read-gaps — the presentation behind a PRESENTATION row. */
export interface ProductMetaPresentation {
  id: string;
  name: string;
  /** Integer base units (grams / millilitres) per pack. */
  baseQuantity: number;
  baseQuantityDisplay: string;
  displayUnit: 'kg' | 'l' | null;
  /** Price per pack (fixed, or PUBLICO per kg / l × baseQuantity). */
  priceCents: number;
  priceSource: 'FIXED' | 'COMPUTED';
}

export interface ProductMeta {
  /**
   * bulk-read-gaps (additive) — PRODUCT (incl. a variant parent row),
   * VARIANT or PRESENTATION (a pack of a bulk product).
   */
  kind: 'PRODUCT' | 'VARIANT' | 'PRESENTATION';
  productId: string;
  variantId: string | null;
  /** bulk-read-gaps — set on PRESENTATION rows only. */
  presentationId: string | null;
  sellInPos: boolean;
  /**
   * null for services and products that do not track stock. Base units
   * (grams / millilitres) for a bulk product; on a PRESENTATION row, the
   * parent bucket's stock.
   */
  stock: number | null;
  /** bulk-read-gaps — `stock` as text ("2.500" at scale 1000, "7" at 1). */
  stockDisplay: string | null;
  addable: boolean;
  priceCents: number | null;
  sku: string | null;
  barcode: string | null;
  brand: string | null;
  isService: boolean;
  /** Additive: a variant parent row (pick a variant before adding). */
  hasVariants: boolean;
  /** bulk-read-gaps — the product's bulk flags (S6). */
  soldInBulk: boolean;
  quantityScale: number;
  displayUnit: 'kg' | 'l' | null;
  /** bulk-read-gaps — set on PRESENTATION rows only. */
  presentation: ProductMetaPresentation | null;
}

export interface CustomerMeta {
  customerId: string;
  phone: string | null;
  petNames: string[];
  purchasesCount: number;
  lastPurchaseAt: string | null;
}

export interface SaleMeta {
  saleId: string;
  folio: string | null;
  status: string;
  totalCents: number;
  createdAt: string;
  customerName: string;
}

export interface OrderMeta extends SaleMeta {
  deliveryMethod: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  shipmentStatus: string | null;
}

export interface QuotationMeta {
  quotationId: string;
  folio: string | null;
  status: string;
  totalCents: number;
  createdAt: string;
  expiresAt: string | null;
  customerName: string;
}

export interface ShipmentMeta {
  saleId: string;
  shipmentId: string;
  carrier: string;
  trackingNumber: string | null;
  status: string;
}

export type SearchMeta =
  | ProductMeta
  | CustomerMeta
  | SaleMeta
  | OrderMeta
  | QuotationMeta
  | ShipmentMeta;

/** One ranked hit of a scope's id query (before the meta load). */
export interface RankedHit {
  id: string;
  /** Secondary id (variant id of a variant row). */
  subId?: string | null;
  /** Which searchable field produced the best hit. */
  hitField?: string | null;
  /** Value behind the hit when it is not in the title (pet, tracking). */
  matchValue?: string | null;
}

/** Result of a scope id query: the page of hits + the capped total. */
export interface ScopeHits {
  hits: RankedHit[];
  total: number;
}

export interface ScopeResult {
  total: number;
  items: SearchItem[];
}

/** «Público en General» — the name shown when a sale/quotation has none. */
export const NO_CUSTOMER_NAME = 'Público en General';

export function customerDisplayName(
  c: { firstName: string; lastName: string | null } | null | undefined,
): string {
  if (!c) return NO_CUSTOMER_NAME;
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim();
}

export function toGroup(scope: SearchScope, result: ScopeResult): SearchGroup {
  const total = Math.min(result.total, 100);
  return {
    scope,
    total,
    totalCapped: result.total > 100,
    hasMore: total > result.items.length,
    items: result.items,
  };
}
