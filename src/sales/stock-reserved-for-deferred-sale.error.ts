import { BusinessRuleViolationError } from '../shared/domain/domain-error';

export const STOCK_RESERVED_FOR_DEFERRED_SALE =
  'STOCK_RESERVED_FOR_DEFERRED_SALE';

/**
 * reserved-stock / T2 (S6) — a counter sale cannot be charged because the
 * missing units are held by deferred (AT_DELIVERY) sales:
 * `available + reservedForDeferredSales ≥ requested` for the failing line.
 *
 * Same envelope as `STOCK_RESERVED_FOR_BACKORDER` (409 through
 * `StockReservedForBackorderFilter` on the counter charge route): `available`
 * (what the counter can sell now), `reservedForDeferredSales` (what deferred
 * sales hold for that line) and `pinOverrideAllowed` (the branch policy is
 * ALLOW_WITH_PIN: the charge may be re-sent with `reservedStockApproval`).
 */
export class StockReservedForDeferredSaleError extends BusinessRuleViolationError {
  constructor(
    readonly available: number,
    readonly reservedForDeferredSales: number,
    readonly pinOverrideAllowed: boolean,
  ) {
    super(STOCK_RESERVED_FOR_DEFERRED_SALE, STOCK_RESERVED_FOR_DEFERRED_SALE, {
      available,
      reservedForDeferredSales,
      pinOverrideAllowed,
    });
  }
}
