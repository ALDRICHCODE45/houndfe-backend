import type { SaleCancelBlockReason } from '../../../sales/domain/sale-cancel-eligibility';
import type { SalePaymentState } from '../../../sales/domain/sale-payment-state';

/**
 * Pet of an order line (contract §4.1). `id`, `name` and `species` are the
 * line's own snapshot; `status` is the pet's CURRENT status, `null` when the
 * pet row is gone but the snapshot remains.
 */
export interface OrderHistoryPet {
  id: string | null;
  name: string;
  species: 'DOG' | 'CAT' | 'OTHER';
  status: 'ACTIVE' | 'ARCHIVED' | null;
}

export interface OrderHistoryItem {
  productId: string;
  variantId: string | null;
  productName: string;
  variantName: string | null;
  quantity: number;
  unitPriceCents: number;
  /**
   * bulk-selling / T3 (S8) — bulk lines only (absent otherwise): a
   * by-weight line has `quantity` in grams and `unitPriceCents` per kg / l;
   * a presentation line has `quantity` in packs and `presentation`.
   */
  quantityScale?: number;
  displayUnit?: 'kg' | 'l' | null;
  quantityDisplay?: string;
  presentation?: { name: string; baseQuantityDisplay: string } | null;
  /** `null` for lines without a pet snapshot (never an object of nulls). */
  pet: OrderHistoryPet | null;
}

export interface OrderHistoryPayment {
  method: string;
  amountCents: number;
  reference: string | null;
}

export interface OrderHistoryResponse {
  saleId: string;
  folio: string | null;
  confirmedAt: string | null;
  channel: string;
  deliveryStatus: string;
  /**
   * Pickup vs delivery: `Sale.fulfillmentMode` (bot sales) when set, else
   * derived from the POS `Sale.deliveryMethod` (STORE_PICKUP → PICKUP;
   * CARRIER / OWN_ROUTE → DELIVERY), else `null` (old sales with neither).
   */
  fulfillmentMode: 'DELIVERY' | 'PICKUP' | null;
  paymentStatus: string | null;
  totalCents: number;
  paidCents: number;
  debtCents: number;
  items: OrderHistoryItem[];
  payments: OrderHistoryPayment[];
  shippingAddress: {
    street: string | null;
    zipCode: string | null;
  } | null;
  /**
   * payment-reminders / T1 (S5) — `Sale.paymentDueAt` (ISO), null for sales
   * confirmed before the release or pay-in-store sales.
   */
  paymentDueAt: string | null;
  /** payment-reminders / T1 (S5) — live payment state (see `salePaymentState`). */
  paymentState: SalePaymentState;
  /**
   * bot-sale-cancel / T1 (S3; bot contract §2) — `POST
   * /chatbot-api/sales/:saleId/cancel` would pass the state and delivery
   * rules now.
   */
  cancellable: boolean;
  /** `null` when `cancellable`; otherwise the first reason that applies. */
  cancelBlockReason: SaleCancelBlockReason | null;
  /** T2 (open CANCELLATION request); always `null` before T2. */
  pendingCancellation: {
    requestId: string;
    folio: string;
    requestedAt: string;
  } | null;
}
