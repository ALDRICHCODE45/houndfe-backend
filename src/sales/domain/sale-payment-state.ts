/**
 * payment-reminders / T1 (S5) — the live payment state the bot reads on
 * `GET /chatbot-api/checkouts/status` (succeeded) and on each order of the
 * order history, before it sends a payment reminder (it sends only when
 * `PENDING`, else it ACKs `STALE`). Pure.
 *
 * Precedence: CANCELED > PAID > PARTIALLY_PAID > RECEIPT_PENDING > PENDING.
 */
export type SalePaymentState =
  | 'PENDING'
  | 'RECEIPT_PENDING'
  | 'PARTIALLY_PAID'
  | 'PAID'
  | 'CANCELED';

export interface SalePaymentFacts {
  status: string;
  paymentStatus: string | null;
  paidCents: number;
  /** A `receipt_evidences` row of the sale is PENDING. */
  pendingReceipt: boolean;
}

export function salePaymentState(facts: SalePaymentFacts): SalePaymentState {
  if (facts.status === 'CANCELED') return 'CANCELED';
  if (facts.paymentStatus === 'PAID') return 'PAID';
  if (facts.paymentStatus === 'PARTIAL' || facts.paidCents > 0) {
    return 'PARTIALLY_PAID';
  }
  if (facts.pendingReceipt) return 'RECEIPT_PENDING';
  return 'PENDING';
}
