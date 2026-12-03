/**
 * shipping-support-policy / T5 (S6; contract §10.2) — `SHIPPING_CHARGE`
 * errors leave in the SHIPPING envelope of `POST /chatbot-api/shipping/quotes`
 * (`{statusCode, error, message, ...details}`), not the sanitized
 * human-decision one: the bot reads the same codes with the same meaning
 * (`PRODUCT_NOT_FOUND`, `EXPECTED_TOTAL_MISMATCH {currentTotalCents}`, …).
 *
 * `ShippingEnvelopeHttpException` marks the body as final so the
 * controller-scoped `HumanDecisionHttpFilter` passes it through unchanged.
 * Unknown failures keep the quote route's fixed 500 (a raw driver message
 * could echo a phone or an address).
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import { toShippingQuoteHttpError } from '../../chatbot-api/presentation/shipping-quotes.controller';
import { BotApplicationOutcomeError } from '../domain/bot-application-outcome.repository';
import {
  ShippingChargeError,
  type ShippingChargeErrorCode,
} from '../domain/shipping-charge.repository';

export class ShippingEnvelopeHttpException extends HttpException {}

const STATUS_BY_CHARGE_CODE: Record<ShippingChargeErrorCode, number> = {
  NOT_FOUND: HttpStatus.NOT_FOUND,
  IDEMPOTENCY_CONFLICT: HttpStatus.CONFLICT,
  VERSION_CONFLICT: HttpStatus.CONFLICT,
  ALREADY_RESOLVED: HttpStatus.CONFLICT,
};

export function toShippingChargeHttpError(
  error: unknown,
): ShippingEnvelopeHttpException {
  if (error instanceof ShippingEnvelopeHttpException) return error;
  if (error instanceof ShippingChargeError) {
    const status =
      (STATUS_BY_CHARGE_CODE as Record<string, number | undefined>)[
        error.code
      ] ?? HttpStatus.UNPROCESSABLE_ENTITY;
    return new ShippingEnvelopeHttpException(
      { statusCode: status, error: error.code, message: error.message },
      status,
    );
  }
  if (error instanceof BotApplicationOutcomeError) {
    // Never on the intake path; kept explicit so nothing is guessed.
    return new ShippingEnvelopeHttpException(
      { statusCode: 409, error: error.code, message: error.message },
      409,
    );
  }
  const mapped = toShippingQuoteHttpError(error);
  const status = mapped.getStatus();
  const body = mapped.getResponse();
  if (typeof body === 'object' && body !== null && 'error' in body) {
    return new ShippingEnvelopeHttpException(body, status);
  }
  // A framework HttpException (e.g. a pipe 400): reduce to the envelope.
  const code =
    status === 400
      ? 'VALIDATION_ERROR'
      : status >= 500
        ? 'SHIPPING_QUOTE_FAILED'
        : 'REQUEST_ERROR';
  return new ShippingEnvelopeHttpException(
    { statusCode: status, error: code, message: code },
    status,
  );
}
