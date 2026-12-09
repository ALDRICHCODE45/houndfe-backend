import type {
  ChatbotProductCategory,
  ChatbotStockState,
} from './catalog-item.response';

export interface StockCheckResponse {
  productId: string;
  name: string;
  category: ChatbotProductCategory | null;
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
  variants: Array<{
    variantId: string;
    name: string;
    /** Compatibility: the first axis (null for a name-only variant). */
    option: string | null;
    value: string | null;
    /** multi-axis-variants (S8) — every axis value in axis order; `[]` without axes. */
    options: Array<{ axis: string; value: string }>;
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
