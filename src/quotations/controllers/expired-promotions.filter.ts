import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';

import { QuotationExpiredPromotionsError } from '../domain/quotation.errors';

/**
 * audit-decisions-r2 / T2 (S5) — answers EXPIRED_PROMOTIONS as a 409 with the
 * agreed contract `{ code: 'EXPIRED_PROMOTIONS', promotions }` at the root,
 * plus the shared `DomainExceptionFilter` envelope (`statusCode`, `error`,
 * `message`, `timestamp`). Bound to the convert-to-sale route only (a
 * route-level filter wins over the global one), same pattern as
 * `StockReservedForBackorderFilter`: the shared filter maps by code and lives
 * outside this module.
 */
@Catch(QuotationExpiredPromotionsError)
export class ExpiredPromotionsExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ExpiredPromotionsExceptionFilter.name);

  catch(exception: QuotationExpiredPromotionsError, host: ArgumentsHost) {
    this.logger.warn(`[${exception.code}] ${exception.message}`);
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(HttpStatus.CONFLICT)
      .json({
        statusCode: HttpStatus.CONFLICT,
        code: exception.code,
        error: exception.code,
        message: exception.message,
        timestamp: exception.timestamp.toISOString(),
        promotions: exception.promotions,
      });
  }
}
