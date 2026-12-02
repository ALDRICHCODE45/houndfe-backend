/**
 * pos-orders-shipping — the shipping error envelope of contract §10.5:
 * `{ statusCode, error, code, message, details? }` (`error` and `code` carry
 * the same stable code), as the slice-1 provider routes answer.
 */
import { HttpException, type HttpStatus } from '@nestjs/common';

export function shippingHttpError(
  status: HttpStatus,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): HttpException {
  return new HttpException(
    {
      statusCode: status,
      error: code,
      code,
      message,
      ...(details ? { details } : {}),
    },
    status,
  );
}
