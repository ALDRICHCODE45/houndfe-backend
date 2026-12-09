import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { StockReservedForBackorderError } from './stock-reserved-for-backorder.error';
import { StockReservedForDeferredSaleError } from './stock-reserved-for-deferred-sale.error';

/**
 * restock-backorder / T5b — answers `STOCK_RESERVED_FOR_BACKORDER` as a 409 with
 * the envelope of the shared `DomainExceptionFilter` (`statusCode`, `error`,
 * `message`, `timestamp`) plus `available` and `reserved` at the root, exactly
 * like the other domain 409s that carry details. Bound to the counter charge
 * route only (a route-level filter wins over the global one): the shared filter
 * maps by error code and this error is born in `src/sales`.
 *
 * reserved-stock / T2 (S6) — also `STOCK_RESERVED_FOR_DEFERRED_SALE`
 * (`available`, `reservedForDeferredSales`, `pinOverrideAllowed` at the root).
 */
@Catch(StockReservedForBackorderError, StockReservedForDeferredSaleError)
export class StockReservedForBackorderFilter implements ExceptionFilter {
  private readonly logger = new Logger(StockReservedForBackorderFilter.name);

  catch(
    exception:
      | StockReservedForBackorderError
      | StockReservedForDeferredSaleError,
    host: ArgumentsHost,
  ) {
    this.logger.warn(`[${exception.code}] ${exception.message}`);
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(HttpStatus.CONFLICT)
      .json({
        statusCode: HttpStatus.CONFLICT,
        error: exception.code,
        message: exception.message,
        timestamp: exception.timestamp.toISOString(),
        ...(exception instanceof StockReservedForDeferredSaleError
          ? {
              available: exception.available,
              reservedForDeferredSales: exception.reservedForDeferredSales,
              pinOverrideAllowed: exception.pinOverrideAllowed,
            }
          : {
              available: exception.available,
              reserved: exception.reserved,
            }),
      });
  }
}
