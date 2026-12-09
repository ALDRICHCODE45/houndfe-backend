import {
  ArgumentsHost,
  Catch,
  HttpException,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { InsufficientPermissionsError } from '../../shared/domain/domain-error';
import { PurchaseOrderContractError } from '../purchase-orders/po-contract';
import {
  ReceivingContractError,
  receivingErrorEnvelope,
} from './receiving-contract';

/** Doc 69 §7 envelope `{ statusCode, error }` for every receiving route. */
@Catch()
export class ReceivingHttpFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    let error = exception;
    if (exception instanceof InsufficientPermissionsError)
      error = new ReceivingContractError('FORBIDDEN');
    else if (exception instanceof PurchaseOrderContractError)
      error = new ReceivingContractError(
        exception.code === 'MALFORMED' ? 'MALFORMED' : 'INTERNAL_ERROR',
      );
    else if (exception instanceof HttpException) {
      const codes = {
        400: 'MALFORMED',
        401: 'UNAUTHORIZED',
        403: 'FORBIDDEN',
        404: 'NOT_FOUND',
      } as const;
      const status = exception.getStatus();
      error = new ReceivingContractError(
        Object.hasOwn(codes, status)
          ? codes[status as keyof typeof codes]
          : 'INTERNAL_ERROR',
      );
    }
    const body = receivingErrorEnvelope(error);
    const response = host.switchToHttp().getResponse<Response>();
    response.setHeader('Cache-Control', 'no-store');
    response.status(body.statusCode).json(body);
  }
}
