/**
 * shipping-support-policy / T5b — the SHIPPING_CHARGE failures of the shipping
 * quote engine (`EXPECTED_TOTAL_MISMATCH {currentTotalCents}`,
 * `SHIPPING_CHARGE_OUT_OF_RANGE {costCents}`, `PRODUCT_NOT_FOUND`,
 * `DELIVERY_ZONE_DENIED`, …) in the chatbot-request envelope
 * (`{statusCode, code, message, ...details}`), with the same HTTP status and
 * details as `POST /chatbot-api/shipping/quotes` and the direct
 * `POST /chatbot-api/human-decisions` (one status table:
 * `toShippingQuoteHttpError`). Used by the bot create route (wrapped intake)
 * and the staff inbox resolve. `ShippingChargeError` (idempotency, version,
 * already resolved) keeps the generic mapping of each caller; anything that
 * is not a domain error, or maps to a 5xx, is left alone (rethrown as is).
 */
import { toShippingQuoteHttpError } from '../../chatbot-api/presentation/shipping-quotes.controller';
import { ShippingChargeError } from '../../human-decisions/domain/shipping-charge.repository';
import { DomainError } from '../../shared/domain/domain-error';
import {
  ChatbotRequestCommandError,
  type ChatbotRequestCommandErrorCode,
} from '../application/chatbot-request-commands.service';

type CommandStatus = ChatbotRequestCommandError['httpStatus'];

const STATUSES: ReadonlySet<number> = new Set([400, 404, 409, 422, 503]);

export function shippingChargeCommandError(
  error: unknown,
): ChatbotRequestCommandError | null {
  if (!(error instanceof DomainError) || error instanceof ShippingChargeError) {
    return null;
  }
  const mapped = toShippingQuoteHttpError(error);
  const status = mapped.getStatus();
  const body = mapped.getResponse();
  if (!STATUSES.has(status) || typeof body !== 'object' || body === null) {
    return null;
  }
  const fields = body as Record<string, unknown>;
  const code = fields.error;
  const details = Object.fromEntries(
    Object.entries(fields).filter(
      ([key]) => key !== 'statusCode' && key !== 'error' && key !== 'message',
    ),
  );
  if (typeof code !== 'string') return null;
  return new ChatbotRequestCommandError(
    code as ChatbotRequestCommandErrorCode,
    status as CommandStatus,
    undefined,
    Object.keys(details).length > 0 ? details : undefined,
  );
}
