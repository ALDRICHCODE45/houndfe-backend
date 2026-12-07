/**
 * audit-decisions-r2 / T7 (S9) — driver cash error envelope.
 *
 * Same flat shape as the rest of the API (`statusCode`, `error` = `code`,
 * `message`, optional `details`), built as a Nest `HttpException` so each code
 * carries its own status without touching the global domain filter.
 */
import { HttpException, HttpStatus } from '@nestjs/common';

export const DRIVER_CASH_CODES = {
  // R3-003 — the cash command convention (cash-register ParseIdempotencyKeyPipe).
  IDEMPOTENCY_KEY_REQUIRED: 'INVALID_IDEMPOTENCY_KEY',
  IDEMPOTENCY_KEY_CONFLICT: 'IDEMPOTENCY_KEY_CONFLICT',
  NOTHING_TO_HAND_OVER: 'DRIVER_CASH_NOTHING_TO_HAND_OVER',
  HANDOVER_NOT_FOUND: 'DRIVER_CASH_HANDOVER_NOT_FOUND',
  HANDOVER_ALREADY_RECEIVED: 'DRIVER_CASH_HANDOVER_ALREADY_RECEIVED',
  SELF_RECEIPT: 'DRIVER_CASH_SELF_RECEIPT',
  RECEIPT_NOTES_REQUIRED: 'DRIVER_CASH_RECEIPT_NOTES_REQUIRED',
  INVALID_AMOUNT: 'DRIVER_CASH_INVALID_AMOUNT',
} as const;

export type DriverCashCode =
  (typeof DRIVER_CASH_CODES)[keyof typeof DRIVER_CASH_CODES];

const STATUS: Record<DriverCashCode, HttpStatus> = {
  INVALID_IDEMPOTENCY_KEY: HttpStatus.BAD_REQUEST,
  IDEMPOTENCY_KEY_CONFLICT: HttpStatus.CONFLICT,
  DRIVER_CASH_NOTHING_TO_HAND_OVER: HttpStatus.UNPROCESSABLE_ENTITY,
  DRIVER_CASH_HANDOVER_NOT_FOUND: HttpStatus.NOT_FOUND,
  DRIVER_CASH_HANDOVER_ALREADY_RECEIVED: HttpStatus.CONFLICT,
  DRIVER_CASH_SELF_RECEIPT: HttpStatus.UNPROCESSABLE_ENTITY,
  DRIVER_CASH_RECEIPT_NOTES_REQUIRED: HttpStatus.UNPROCESSABLE_ENTITY,
  DRIVER_CASH_INVALID_AMOUNT: HttpStatus.BAD_REQUEST,
};

export function driverCashError(
  code: DriverCashCode,
  message: string,
  details?: Record<string, unknown>,
): HttpException {
  const status = STATUS[code];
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
