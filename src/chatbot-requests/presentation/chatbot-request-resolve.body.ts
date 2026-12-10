/**
 * Body of `POST /chatbot-requests/:id/resolve` (contract §3.8, §12.6): the
 * flat union the existing parsers accept, with `expectedVersion` of the common
 * request and without `resolutionRequestId`, which the backend derives from
 * the Idempotency-Key. Each family reuses its existing exact parser, so every
 * unknown or missing key is rejected exactly as today (`400`).
 *
 * `customerReason` is required on `REJECT_RECEIPT` here: it is the text the
 * bot sends the customer (the old route only defaults it for compatibility).
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { parseDeliveryZoneResolveRequest } from '../../delivery-zones/domain/delivery-zone-resolve.request';
import {
  APPROVE_DELIVERY_ZONE,
  REJECT_DELIVERY_ZONE,
} from '../../delivery-zones/domain/delivery-zone-validation.repository';
import {
  parseExpirationResolveHumanDecisionRequest,
  parseResolveHumanDecisionRequest,
  RESOLVE_PROVIDE_EXPIRATION_TEXT,
  RESOLVE_PROVIDE_RESTOCK_ESTIMATE,
  RESOLVE_REPORT_EXPIRATION_UNAVAILABLE,
  RESOLVE_REPORT_RESTOCK_ESTIMATE_UNAVAILABLE,
} from '../../human-decisions/presentation/dto/resolve-human-decision.request';
import {
  APPROVE_SHIPPING_CHARGE,
  parseShippingChargeResolveRequest,
  REJECT_SHIPPING_CHARGE,
} from '../../human-decisions/domain/shipping-charge-resolve.request';
import type { ResolveAction } from '../application/chatbot-request-commands.service';
import {
  DEDUCTION_NOTE_MAX,
  DEDUCTION_REASON_MAX,
  MAX_REFUND_DEDUCTIONS,
  REFUND_DEDUCTION_KINDS,
  type RefundDeductionKind,
  type RemovedDeduction,
  type RequestedDeduction,
} from '../../sales/domain/refund-deductions';

export interface ParsedResolveBody {
  expectedVersion: number;
  action: ResolveAction;
}

const CUSTOMER_REASON_MAX = 300;
const REASON_MAX = 1000;

const invalid = (): never => {
  throw new InvalidArgumentError('Invalid resolve request', 'VALIDATION_ERROR');
};

/** Own enumerable data properties only: no getters, symbols or prototypes. */
function ownData(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalid();
  }
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(raw)) {
    const descriptor =
      typeof key === 'string'
        ? Object.getOwnPropertyDescriptor(raw, key)
        : undefined;
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
      return invalid();
    }
    out[key as string] = descriptor.value;
  }
  return out;
}

const positiveInt = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? value
    : invalid();

function exactKeys(body: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(body).some((key) => !allowed.includes(key))) invalid();
}

const isKind = (value: unknown): value is RefundDeductionKind =>
  typeof value === 'string' &&
  (REFUND_DEDUCTION_KINDS as readonly string[]).includes(value);

const optionalText = (value: unknown, max: number): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) return invalid();
  return value;
};

/**
 * bot-sale-cancel / T2 — `deductions[]` / `removedDeductions[]` of an
 * APPROVE_CANCELLATION (doc 74 §3.2 shape; the domain checks the rest).
 */
function deductionList(value: unknown): RequestedDeduction[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_REFUND_DEDUCTIONS) {
    return invalid();
  }
  return value.map((raw): RequestedDeduction => {
    const item = ownData(raw);
    exactKeys(item, ['kind', 'amountCents', 'percent', 'reason', 'note']);
    if (!isKind(item.kind)) return invalid();
    if (
      item.amountCents !== undefined &&
      !(
        typeof item.amountCents === 'number' &&
        Number.isSafeInteger(item.amountCents)
      )
    ) {
      return invalid();
    }
    if (
      item.percent !== undefined &&
      !(typeof item.percent === 'number' && Number.isFinite(item.percent))
    ) {
      return invalid();
    }
    const reason = optionalText(item.reason, DEDUCTION_REASON_MAX);
    const note = optionalText(item.note, DEDUCTION_NOTE_MAX);
    return {
      kind: item.kind,
      ...(item.amountCents !== undefined
        ? { amountCents: item.amountCents }
        : {}),
      ...(item.percent !== undefined ? { percent: item.percent } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  });
}

function removedList(value: unknown): RemovedDeduction[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_REFUND_DEDUCTIONS) {
    return invalid();
  }
  return value.map((raw): RemovedDeduction => {
    const item = ownData(raw);
    exactKeys(item, ['kind', 'reason']);
    if (!isKind(item.kind)) return invalid();
    const reason = optionalText(item.reason, DEDUCTION_REASON_MAX);
    return { kind: item.kind, ...(reason !== undefined ? { reason } : {}) };
  });
}

export function parseResolveBody(
  raw: unknown,
  resolutionKey: string,
): ParsedResolveBody {
  const body = ownData(raw);
  if ('resolutionRequestId' in body) invalid();
  const withKey: Record<string, unknown> = {
    ...body,
    resolutionRequestId: resolutionKey,
  };

  switch (body.action) {
    case RESOLVE_PROVIDE_RESTOCK_ESTIMATE:
    case RESOLVE_REPORT_RESTOCK_ESTIMATE_UNAVAILABLE: {
      const parsed = parseResolveHumanDecisionRequest(withKey);
      return {
        expectedVersion: parsed.expectedVersion,
        action:
          parsed.action === RESOLVE_PROVIDE_RESTOCK_ESTIMATE
            ? { type: parsed.action, restockDays: parsed.restockDays }
            : { type: parsed.action },
      };
    }
    case RESOLVE_PROVIDE_EXPIRATION_TEXT:
    case RESOLVE_REPORT_EXPIRATION_UNAVAILABLE: {
      const parsed = parseExpirationResolveHumanDecisionRequest(withKey);
      return {
        expectedVersion: parsed.expectedVersion,
        action:
          parsed.action === RESOLVE_PROVIDE_EXPIRATION_TEXT
            ? { type: parsed.action, expirationText: parsed.expirationText }
            : { type: parsed.action },
      };
    }
    case APPROVE_DELIVERY_ZONE:
    case REJECT_DELIVERY_ZONE: {
      const { expectedZoneSetVersion, ...rest } = withKey;
      const parsed = parseDeliveryZoneResolveRequest(rest);
      const zoneSet = positiveInt(expectedZoneSetVersion);
      return {
        expectedVersion: parsed.expectedVersion,
        action:
          parsed.action === APPROVE_DELIVERY_ZONE
            ? {
                type: parsed.action,
                settings: parsed.settings,
                expectedZoneSetVersion: zoneSet,
              }
            : { type: parsed.action, expectedZoneSetVersion: zoneSet },
      };
    }
    // shipping-support-policy / T5b: the exact T5 parser (exactly one of
    // `customerChargeCents` / `supportCents`, integer ≥ 0, on APPROVE).
    case APPROVE_SHIPPING_CHARGE:
    case REJECT_SHIPPING_CHARGE: {
      const parsed = parseShippingChargeResolveRequest(withKey);
      return {
        expectedVersion: parsed.expectedVersion,
        action:
          parsed.action === APPROVE_SHIPPING_CHARGE
            ? { type: parsed.action, approval: parsed.approval }
            : { type: parsed.action },
      };
    }
    case 'CONFIRM_RECEIPT':
      exactKeys(body, ['expectedVersion', 'action', 'amountCents']);
      return {
        expectedVersion: positiveInt(body.expectedVersion),
        action: {
          type: 'CONFIRM_RECEIPT',
          amountCents: positiveInt(body.amountCents),
        },
      };
    case 'REJECT_RECEIPT': {
      exactKeys(body, [
        'expectedVersion',
        'action',
        'reason',
        'customerReason',
      ]);
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const customerReason =
        typeof body.customerReason === 'string'
          ? body.customerReason.trim()
          : '';
      if (
        reason.length === 0 ||
        reason.length > REASON_MAX ||
        customerReason.length === 0 ||
        customerReason.length > CUSTOMER_REASON_MAX
      ) {
        invalid();
      }
      return {
        expectedVersion: positiveInt(body.expectedVersion),
        action: { type: 'REJECT_RECEIPT', reason, customerReason },
      };
    }
    // bot-sale-cancel / T2 (doc 74 §4.2).
    case 'APPROVE_CANCELLATION': {
      exactKeys(body, [
        'expectedVersion',
        'action',
        'reason',
        'deductions',
        'removedDeductions',
      ]);
      const reason =
        body.reason === undefined
          ? undefined
          : typeof body.reason === 'string' &&
              body.reason.trim().length > 0 &&
              body.reason.trim().length <= REASON_MAX
            ? body.reason.trim()
            : invalid();
      const deductions = deductionList(body.deductions);
      const removedDeductions = removedList(body.removedDeductions);
      return {
        expectedVersion: positiveInt(body.expectedVersion),
        action: {
          type: 'APPROVE_CANCELLATION',
          ...(reason !== undefined ? { reason } : {}),
          ...(deductions !== undefined ? { deductions } : {}),
          ...(removedDeductions !== undefined ? { removedDeductions } : {}),
        },
      };
    }
    case 'REJECT_CANCELLATION': {
      exactKeys(body, [
        'expectedVersion',
        'action',
        'reason',
        'customerReason',
      ]);
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const customerReason =
        typeof body.customerReason === 'string'
          ? body.customerReason.trim()
          : '';
      if (
        reason.length === 0 ||
        reason.length > REASON_MAX ||
        customerReason.length === 0 ||
        customerReason.length > CUSTOMER_REASON_MAX
      ) {
        invalid();
      }
      return {
        expectedVersion: positiveInt(body.expectedVersion),
        action: { type: 'REJECT_CANCELLATION', reason, customerReason },
      };
    }
    default:
      return invalid();
  }
}
