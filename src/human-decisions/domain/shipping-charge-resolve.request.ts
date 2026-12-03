/**
 * shipping-support-policy / T5 (S6) — exact parser for the staff resolve body
 * of a `SHIPPING_CHARGE` review (same style as the DELIVERY_ZONE resolve).
 *
 * Closed discriminated union, unknown keys rejected:
 *   { expectedVersion, resolutionRequestId, action: 'APPROVE_SHIPPING_CHARGE',
 *     customerChargeCents | supportCents }        (exactly one, integer ≥ 0)
 *   { expectedVersion, resolutionRequestId, action: 'REJECT_SHIPPING_CHARGE' }
 * The amount is checked against the shipping cost re-quoted at resolution
 * time (`SHIPPING_CHARGE_OUT_OF_RANGE`), not here.
 *
 * `hashShippingChargeResolve` (T5 verify): the decision and amount of a
 * request (action, amount kind, amount; not the version nor the request id),
 * so a replay of the same `resolutionRequestId` with another decision or
 * amount is a conflict, never a silent replay.
 */
import { createHash } from 'node:crypto';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import type { ShippingChargeApproval } from '../../chatbot-api/application/shipping-quote.service';

export const APPROVE_SHIPPING_CHARGE = 'APPROVE_SHIPPING_CHARGE';
export const REJECT_SHIPPING_CHARGE = 'REJECT_SHIPPING_CHARGE';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const BASE_KEYS = ['expectedVersion', 'resolutionRequestId', 'action'];
const AMOUNT_KEYS = ['customerChargeCents', 'supportCents'] as const;

interface ResolveRequestBase {
  expectedVersion: number;
  resolutionRequestId: string;
}

export type ShippingChargeResolveRequest =
  | (ResolveRequestBase & {
      action: typeof APPROVE_SHIPPING_CHARGE;
      approval: ShippingChargeApproval;
    })
  | (ResolveRequestBase & { action: typeof REJECT_SHIPPING_CHARGE });

function fail(): never {
  throw new InvalidArgumentError(
    'Invalid shipping charge resolve request',
    'VALIDATION_ERROR',
  );
}

function fields(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail();
  }
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor =
      typeof key === 'string'
        ? Object.getOwnPropertyDescriptor(value, key)
        : undefined;
    if (
      typeof key !== 'string' ||
      descriptor === undefined ||
      !('value' in descriptor) ||
      descriptor.enumerable !== true
    ) {
      fail();
    }
    out[key] = descriptor.value;
  }
  return out;
}

function cents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail();
  }
  return value;
}

export function parseShippingChargeResolveRequest(
  raw: unknown,
): ShippingChargeResolveRequest {
  const body = fields(raw);
  const allowed =
    body.action === APPROVE_SHIPPING_CHARGE
      ? [...BASE_KEYS, ...AMOUNT_KEYS]
      : body.action === REJECT_SHIPPING_CHARGE
        ? BASE_KEYS
        : fail();
  if (Object.keys(body).some((key) => !allowed.includes(key))) fail();
  const expectedVersion = body.expectedVersion;
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    fail();
  }
  const resolutionRequestId = body.resolutionRequestId;
  if (
    typeof resolutionRequestId !== 'string' ||
    !UUID_PATTERN.test(resolutionRequestId)
  ) {
    fail();
  }
  if (body.action === REJECT_SHIPPING_CHARGE) {
    return {
      expectedVersion,
      resolutionRequestId,
      action: REJECT_SHIPPING_CHARGE,
    };
  }
  const given = AMOUNT_KEYS.filter((key) => body[key] !== undefined);
  if (given.length !== 1) fail();
  const approval: ShippingChargeApproval =
    given[0] === 'customerChargeCents'
      ? { customerChargeCents: cents(body.customerChargeCents) }
      : { supportCents: cents(body.supportCents) };
  return {
    expectedVersion,
    resolutionRequestId,
    action: APPROVE_SHIPPING_CHARGE,
    approval,
  };
}

export function hashShippingChargeResolve(
  request: ShippingChargeResolveRequest,
): string {
  const canonical =
    request.action === REJECT_SHIPPING_CHARGE
      ? [REJECT_SHIPPING_CHARGE, null, null]
      : 'customerChargeCents' in request.approval
        ? [
            APPROVE_SHIPPING_CHARGE,
            'customerChargeCents',
            request.approval.customerChargeCents,
          ]
        : [
            APPROVE_SHIPPING_CHARGE,
            'supportCents',
            request.approval.supportCents,
          ];
  return createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}
