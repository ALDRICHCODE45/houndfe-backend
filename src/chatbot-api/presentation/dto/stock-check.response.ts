import type {
  ChatbotProductCategory,
  ChatbotStockState,
} from './catalog-item.response';

export interface StockCheckResponse {
  productId: string;
  name: string;
  category: ChatbotProductCategory | null;
  stock: {
    status: ChatbotStockState;
    quantity: number | null;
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
    };
  }>;
}
