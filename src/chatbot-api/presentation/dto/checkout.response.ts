import type { PickupLocation } from '../../../shipping/pickup/application/pickup-location.service';
import type { BotSaleResponse } from './bot-sale.response';
import type { SaleHoldView } from '../../../sales/domain/sale-hold';
import type { SalePaymentState } from '../../../sales/domain/sale-payment-state';

export interface CheckoutResponse {
  status: 'created';
  customer: {
    resolution: 'created' | 'existing';
    customerId: string;
    firstName: string;
    lastName: string | null;
  };
  /** null only for a pickup checkout sent without `deliveryAddress`. */
  address: {
    resolution: 'created' | 'existing' | 'updated';
    id: string;
    version: string;
  } | null;
  sale: BotSaleResponse;
  /** shipping-zones / T7 (S10) — present only for `shipping: { mode: "pickup" }`. */
  pickupLocation?: PickupLocation;
}

export type CheckoutStatusResponse =
  | {
      status: 'succeeded';
      /** The creation receipt, replayed byte-identically. */
      checkout: CheckoutResponse;
      /**
       * pay-in-store-pickup / T1 — the sale's CURRENT hold (live read), null
       * when no payment intent was declared.
       */
      hold?: SaleHoldView | null;
      /**
       * payment-reminders / T1 (S5) — `Sale.paymentDueAt` (ISO), null for
       * sales confirmed before the release or pay-in-store sales.
       */
      paymentDueAt?: string | null;
      /**
       * payment-reminders / T1 (S5) — live read. Precedence: CANCELED > PAID
       * > PARTIALLY_PAID > RECEIPT_PENDING > PENDING. The bot sends a payment
       * reminder only when `PENDING`.
       */
      paymentState?: SalePaymentState;
    }
  | { status: 'not_observed'; checkout: null };
