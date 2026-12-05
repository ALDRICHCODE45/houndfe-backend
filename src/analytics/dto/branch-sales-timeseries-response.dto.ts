/**
 * Branch sales daily timeseries — stable response contract (OI-2 / S1).
 *
 * One ordered, zero-filled point per local calendar day in the half-open range
 * `[from, to)`. Every monetary value is an integer number of cents and the
 * contract reports the same accounting lines as the summary; it never derives
 * an ambiguous cash-net total and never exposes a payment-method mix, currency,
 * or prior-period comparison.
 *
 * D22 (AUTH-RRHH-10): per day, gross = products before discounts (sales
 * confirmed that day, incl. later-canceled), net = gross − discounts − returns,
 * shipping on its own line — same semantics as the summary.
 */
import {
  ANALYTICS_TIME_ZONE,
  BRANCH_SALES_TIMESERIES_INTERVAL,
} from './branch-sales-timeseries-query.dto';

/** Canonical ordered point field list — runtime shape and static type share one source. */
export const BRANCH_SALES_TIMESERIES_POINT_KEYS = [
  'date',
  'grossSalesCents',
  'discountsCents',
  'returnsCents',
  'netSalesCents',
  'shippingCents',
  'collectedCents',
  'outstandingDebtCents',
  'saleCount',
  'averageTicketCents',
] as const;

/** Canonical ordered top-level field list — runtime shape and static type share one source. */
export const BRANCH_SALES_TIMESERIES_RESPONSE_KEYS = [
  'timeZone',
  'from',
  'to',
  'interval',
  'points',
] as const;

export interface BranchSalesTimeseriesPointDto {
  /** Local calendar day (YYYY-MM-DD) this point aggregates. */
  date: string;
  /** Products before discounts of sales confirmed this day (incl. later-canceled), in cents. */
  grossSalesCents: number;
  /** All discounts of the same cohort, in cents. */
  discountsCents: number;
  /** Products − discounts of this day's sales canceled after confirmation, in cents. */
  returnsCents: number;
  /** gross − discounts − returns, in cents (excludes shipping). */
  netSalesCents: number;
  /** Shipping charged on still-confirmed sales, in cents (separate line). */
  shippingCents: number;
  /** Confirmed-sale paid amount, in cents. */
  collectedCents: number;
  /** Confirmed-sale outstanding balance, in cents. */
  outstandingDebtCents: number;
  /** Number of confirmed sales on this local day. */
  saleCount: number;
  /** Derived net-sale average ticket, in cents (0 when there are no sales). */
  averageTicketCents: number;
}

export interface BranchSalesTimeseriesResponseDto {
  timeZone: typeof ANALYTICS_TIME_ZONE;
  /** Inclusive local start date (YYYY-MM-DD). */
  from: string;
  /** Exclusive local end date (YYYY-MM-DD). */
  to: string;
  interval: typeof BRANCH_SALES_TIMESERIES_INTERVAL;
  /** Ascending, zero-filled point per local calendar day in [from, to). */
  points: BranchSalesTimeseriesPointDto[];
}
