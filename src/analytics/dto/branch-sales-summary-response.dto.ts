/**
 * Branch analytics summary — stable response contract (branch-analytics-summary / bas-1).
 *
 * Every monetary value is an integer number of cents in the sale currency.
 * The contract reports separate accounting lines on purpose: it never derives
 * an ambiguous cash-net total and never exposes a payment-method mix.
 * D22 (AUTH-RRHH-10, owner decision): «Brutas = productos; netas = brutas −
 * descuentos − devoluciones; el envío en una línea aparte.» The cohort is every
 * sale confirmed in range, including those canceled afterwards (returns):
 * `grossSalesCents` = products before discounts, `discountsCents`,
 * `returnsCents` (products − discounts of the canceled ones), `netSalesCents`
 * = gross − discounts − returns (always ≤ gross), `shippingCents` apart (never
 * inside net). Collected/debt/count/average cover still-confirmed sales;
 * settled refunds and pending refund obligations stay distinct lines.
 */
import { ANALYTICS_TIME_ZONE } from './branch-sales-summary-query.dto';

/** Canonical ordered field list — runtime shape and static type share one source. */
export const BRANCH_SALES_SUMMARY_RESPONSE_KEYS = [
  'timeZone',
  'from',
  'to',
  'grossSalesCents',
  'discountsCents',
  'returnsCents',
  'netSalesCents',
  'shippingCents',
  'collectedCents',
  'outstandingDebtCents',
  'saleCount',
  'averageTicketCents',
  'settledRefundsCents',
  'pendingRefundObligationsCents',
] as const;

export interface BranchSalesSummaryResponseDto {
  timeZone: typeof ANALYTICS_TIME_ZONE;
  /** Inclusive local start date (YYYY-MM-DD). */
  from: string;
  /** Exclusive local end date (YYYY-MM-DD). */
  to: string;
  /** Products before discounts (Σ subtotal) of sales confirmed in range, incl. later-canceled, in cents. */
  grossSalesCents: number;
  /** All discounts (per-line + order) of the same cohort, in cents. */
  discountsCents: number;
  /** Returns: products − discounts of the cohort's sales canceled after confirmation, in cents. */
  returnsCents: number;
  /** gross − discounts − returns: products actually sold after discounts, in cents (excludes shipping). */
  netSalesCents: number;
  /** Shipping charged on still-confirmed sales, in cents (separate line, not in net). */
  shippingCents: number;
  /** Confirmed-sale paid amount (includes shipping paid), in cents. */
  collectedCents: number;
  /** Confirmed-sale outstanding balance, in cents. */
  outstandingDebtCents: number;
  /** Number of confirmed sales in range. */
  saleCount: number;
  /** netSalesCents / saleCount rounded, in cents (0 when there are no sales). */
  averageTicketCents: number;
  /** Settled refund ledger outflow, in cents. */
  settledRefundsCents: number;
  /** Positive refund balances still owed, in cents. */
  pendingRefundObligationsCents: number;
}
