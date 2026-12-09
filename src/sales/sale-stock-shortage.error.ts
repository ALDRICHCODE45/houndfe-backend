import { ConflictException } from '@nestjs/common';

export const SALE_STOCK_SHORTAGE = 'SALE_STOCK_SHORTAGE';

/** One line a deferred sale is missing and what could cover it now. */
export interface SaleStockShortageDetail {
  productId: string;
  variantId: string | null;
  /** Units the sale lost to a manager-approved sale and still misses. */
  missing: number;
  /** Units the counter could sell now (`availableToSell` of the line). */
  available: number;
}

/**
 * reserved-stock / T2 (S7) — a deferred sale with a stock shortage cannot be
 * delivered (handover, route check-in, bot dispatch) or re-reserved because
 * the available stock does not cover what it is missing. Nothing was written.
 *
 * An HTTP exception (409) rather than a domain error: it is raised from the
 * shared stock facade and must answer the same way on every delivery route
 * (sales, delivery routes, chatbot API) without per-route filters.
 * Body: `{ statusCode: 409, error, code, message, details: [...] }`.
 */
export class SaleStockShortageError extends ConflictException {
  constructor(readonly details: SaleStockShortageDetail[]) {
    super({
      statusCode: 409,
      error: SALE_STOCK_SHORTAGE,
      code: SALE_STOCK_SHORTAGE,
      message: SALE_STOCK_SHORTAGE,
      details,
    });
  }
}
