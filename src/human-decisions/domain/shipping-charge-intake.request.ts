/**
 * shipping-support-policy / T5 (S6; contract §10.2) — bot `SHIPPING_CHARGE`
 * intake body parser and canonical identity, in the exact-parser style of
 * the DELIVERY_ZONE intake (`delivery-zone-intake.request.ts`).
 *
 * Body = EXACTLY these own keys (extra keys are rejected, never stripped):
 *   sourceRequestId        UUID v1-v8, must equal `X-Idempotency-Key` (raw bytes)
 *   type                   'SHIPPING_CHARGE'
 *   phoneCountryCode       1..10 digits (no '+')
 *   phone                  1..20 digits
 *   conversationRef        1..200 chars, bot-owned conversation reference
 *   lastCustomerMessageAt  ISO-8601 UTC instant, ≤ 5 min ahead of the server
 *   items                  1..100 × {productId, variantId?|null, quantity
 *                          1..10000}, one line per product/variant — the
 *                          quote request lines
 *   destination            {shippingAddressId} XOR {zipCode, state,
 *                          municipality, neighborhood} — the quote request
 *                          destination (no loose fields at the top level)
 *   expectedTotalCents     integer ≥ 0, the merchandise total the bot saw
 * Every failure is one fixed, value-free InvalidArgumentError
 * `VALIDATION_ERROR` (400 in the shipping envelope).
 */
import { createHash } from 'node:crypto';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import {
  normalizeLines,
  type QuoteLine,
} from '../../shipping/quotes/domain/shipping-quote-binding';
import {
  SHIPPING_CHARGE_TYPE,
  type ShippingChargeDestination,
} from '../../shipping/support/domain/shipping-charge-review';

export { SHIPPING_CHARGE_TYPE };

/** Source of every bot requester row (same value as DELIVERY_ZONE / RESTOCK). */
export const SHIPPING_CHARGE_SOURCE = 'houndfe-chatbot';

export const INVALID_SHIPPING_CHARGE_REQUEST_CODE = 'VALIDATION_ERROR';

const KEYS = [
  'sourceRequestId',
  'type',
  'phoneCountryCode',
  'phone',
  'conversationRef',
  'lastCustomerMessageAt',
  'items',
  'destination',
  'expectedTotalCents',
] as const;
const PLACE_KEYS = ['zipCode', 'state', 'municipality', 'neighborhood'];

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const COUNTRY_CODE_PATTERN = /^[0-9]{1,10}$/;
const PHONE_PATTERN = /^[0-9]{1,20}$/;
const ZIP_PATTERN = /^\d{5}$/;
const WHITESPACE_RUN = /\s+/gu;
const PLACE_MAX_LENGTH = 120;
const CONVERSATION_REF_MAX_LENGTH = 200;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_ITEMS = 100;
const MAX_QUANTITY = 10000;

export interface ShippingChargeIntakeRequest {
  sourceRequestId: string;
  originalSourceRequestId: string;
  type: typeof SHIPPING_CHARGE_TYPE;
  phoneCountryCode: string;
  phone: string;
  conversationRef: string;
  lastCustomerMessageAt: Date;
  items: QuoteLine[];
  destination: ShippingChargeDestination;
  expectedTotalCents: number;
}

function fail(): never {
  throw new InvalidArgumentError(
    'Invalid shipping charge intake request',
    INVALID_SHIPPING_CHARGE_REQUEST_CODE,
  );
}

/**
 * Own ENUMERABLE DATA fields of a plain object, without invoking a getter or
 * Proxy `get` trap; `allowed` is the exact key set (all required unless
 * listed in `optional`).
 */
function fields(
  value: unknown,
  allowed: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail();
  }
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) fail();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      descriptor.enumerable !== true
    ) {
      fail();
    }
    out[key] = descriptor.value;
  }
  for (const key of allowed) {
    if (!(key in out) && !optional.includes(key)) fail();
  }
  return out;
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function text(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || hasControlCharacter(value)) {
    fail();
  }
  const normalized = value.normalize('NFC').replace(WHITESPACE_RUN, ' ').trim();
  if (normalized.length === 0 || normalized.length > maxLength) {
    fail();
  }
  return normalized;
}

function matching(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    fail();
  }
  return value;
}

function uuid(value: unknown): string {
  return matching(value, UUID_PATTERN).toLowerCase();
}

function items(value: unknown): QuoteLine[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ITEMS) {
    fail();
  }
  const lines = value.map((raw) => {
    const item = fields(
      raw,
      ['productId', 'variantId', 'quantity'],
      ['variantId'],
    );
    const quantity = item.quantity;
    if (
      typeof quantity !== 'number' ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_QUANTITY
    ) {
      fail();
    }
    return {
      productId: uuid(item.productId),
      variantId:
        item.variantId === undefined || item.variantId === null
          ? null
          : uuid(item.variantId),
      quantity,
    };
  });
  const keys = new Set(lines.map((l) => `${l.productId}:${l.variantId ?? ''}`));
  if (keys.size !== lines.length) fail();
  return normalizeLines(lines);
}

function destination(value: unknown): ShippingChargeDestination {
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, 'shippingAddressId')
  ) {
    const out = fields(value, ['shippingAddressId']);
    return { shippingAddressId: uuid(out.shippingAddressId) };
  }
  const place = fields(value, PLACE_KEYS);
  return {
    zipCode: matching(place.zipCode, ZIP_PATTERN),
    state: text(place.state, PLACE_MAX_LENGTH),
    municipality: text(place.municipality, PLACE_MAX_LENGTH),
    neighborhood: text(place.neighborhood, PLACE_MAX_LENGTH),
  };
}

function parse(value: unknown, now: Date): ShippingChargeIntakeRequest {
  const body = fields(value, KEYS);
  const originalSourceRequestId = body.sourceRequestId;
  if (typeof originalSourceRequestId !== 'string') fail();
  const sourceRequestId = originalSourceRequestId.trim().toLowerCase();
  if (!UUID_PATTERN.test(sourceRequestId)) fail();
  if (body.type !== SHIPPING_CHARGE_TYPE) fail();
  const lastCustomerMessageAt = new Date(
    matching(body.lastCustomerMessageAt, ISO_INSTANT_PATTERN),
  );
  if (
    Number.isNaN(lastCustomerMessageAt.getTime()) ||
    lastCustomerMessageAt.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS
  ) {
    fail();
  }
  const expectedTotalCents = body.expectedTotalCents;
  if (
    typeof expectedTotalCents !== 'number' ||
    !Number.isSafeInteger(expectedTotalCents) ||
    expectedTotalCents < 0
  ) {
    fail();
  }
  return {
    sourceRequestId,
    originalSourceRequestId,
    type: SHIPPING_CHARGE_TYPE,
    phoneCountryCode: matching(body.phoneCountryCode, COUNTRY_CODE_PATTERN),
    phone: matching(body.phone, PHONE_PATTERN),
    conversationRef: text(body.conversationRef, CONVERSATION_REF_MAX_LENGTH),
    lastCustomerMessageAt,
    items: items(body.items),
    destination: destination(body.destination),
    expectedTotalCents,
  };
}

/** Parse an untrusted body; any thrown value becomes one fixed error. */
export function parseShippingChargeIntakeRequest(
  value: unknown,
  now: Date,
): ShippingChargeIntakeRequest {
  try {
    return parse(value, now);
  } catch {
    return fail();
  }
}

/**
 * SHA-256 over the canonical normalized body (lexicographic keys, lines
 * normalized). The raw `originalSourceRequestId` and the credential are
 * excluded, so an exact replay after credential rotation keeps its identity.
 */
export function hashShippingChargeIntake(
  request: ShippingChargeIntakeRequest,
): string {
  const canonical = {
    conversationRef: request.conversationRef,
    destination:
      'shippingAddressId' in request.destination
        ? { shippingAddressId: request.destination.shippingAddressId }
        : {
            municipality: request.destination.municipality,
            neighborhood: request.destination.neighborhood,
            state: request.destination.state,
            zipCode: request.destination.zipCode,
          },
    expectedTotalCents: request.expectedTotalCents,
    items: request.items.map((line) => [
      line.productId,
      line.variantId,
      line.quantity,
    ]),
    lastCustomerMessageAt: request.lastCustomerMessageAt.toISOString(),
    phone: request.phone,
    phoneCountryCode: request.phoneCountryCode,
    sourceRequestId: request.sourceRequestId,
    type: request.type,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}
