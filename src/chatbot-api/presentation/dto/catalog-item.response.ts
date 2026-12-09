export type ChatbotStockState =
  | 'available'
  | 'low_stock'
  | 'out_of_stock'
  | 'not_managed';

/**
 * The product's POS category (Admin -> Categoría). Categories are flat, so
 * there is no parent path. Additive; null when the product has none.
 */
export interface ChatbotProductCategory {
  id: string;
  name: string;
}

export interface CatalogItemResponse {
  /**
   * Additive and optional. Present only for word-based searches: `all` = the
   * item matched every effective word of `q`, `partial` = only some. Omitted
   * when `q` has no searchable words (blank or punctuation only).
   */
  match?: 'all' | 'partial';
  productId: string;
  name: string;
  brand: string | null;
  category: ChatbotProductCategory | null;
  imageUrl: string | null;
  description: string | null;
  price: {
    priceCents: number | null;
    fromPriceCents: number | null;
    promoPriceCents: number | null;
    promotionEvaluationStatus: 'needs_human_review';
  };
  /** bulk-selling / T3 (S8) — bulk products only (absent otherwise). */
  soldInBulk?: true;
  quantityScale?: number;
  displayUnit?: 'kg' | 'l' | null;
  stock: {
    status: ChatbotStockState;
    quantity: number | null;
    quantityScale?: number;
    displayUnit?: 'kg' | 'l' | null;
    quantityDisplay?: string | null;
  };
  packageInfo: {
    weightGrams: null;
    dimensions: null;
  };
  variants: Array<{
    variantId: string;
    name: string;
    /** Compatibility: the first axis (null for a name-only variant). */
    option: string | null;
    value: string | null;
    /** multi-axis-variants (S8) — every axis value in axis order; `[]` without axes. */
    options: Array<{ axis: string; value: string }>;
    priceCents: number | null;
    stock: {
      status: ChatbotStockState;
      quantity: number | null;
      /** bulk-selling / T3 (S8) — bulk products only: grams shown in kg / l. */
      quantityScale?: number;
      displayUnit?: 'kg' | 'l' | null;
      quantityDisplay?: string | null;
    };
  }>;
}
