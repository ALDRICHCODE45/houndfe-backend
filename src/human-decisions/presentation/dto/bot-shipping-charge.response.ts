/**
 * shipping-support-policy / T5 (S6; contract §10.1) — bot projection of one
 * `SHIPPING_CHARGE` requester, served by the intake (`POST
 * /chatbot-api/human-decisions`, 201 created / 200 replay or existing) and
 * the poll (`GET /chatbot-api/human-decisions/:id`). Envelope identical to
 * `toBotDeliveryZoneResponse`; `decisionId` is the requester itself (the
 * review has no shared validation). `snapshot` has exactly the contract
 * keys; REJECTED omits money and quote keys (never null);
 * `applyBefore = resolvedAt + 24 h`. Phone, conversation reference,
 * reviewer, tenant, hash and credential never leave.
 */
import { SHIPPING_CHARGE_APPROVAL_WINDOW_MS } from '../../../shipping/support/domain/shipping-charge-review';
import type {
  ShippingChargeDestination,
  ShippingChargeReasonCode,
} from '../../../shipping/support/domain/shipping-charge-review';
import type { SignedShippingChargeQuote } from '../../../chatbot-api/application/shipping-quote.service';
import { SHIPPING_CHARGE_TYPE } from '../../domain/shipping-charge-intake.request';
import type { ShippingChargeRequestRecord } from '../../domain/shipping-charge.repository';

export type BotShippingChargeResolution =
  | ({
      source: 'REVIEW';
      outcome: 'APPROVED';
      resolvedAt: string;
    } & Omit<SignedShippingChargeQuote, never>)
  | { source: 'REVIEW'; outcome: 'REJECTED'; resolvedAt: string };

export interface BotShippingChargeResponse {
  id: string;
  sourceRequestId: string;
  type: typeof SHIPPING_CHARGE_TYPE;
  status: 'PENDING' | 'RESOLVED';
  version: 1 | 2;
  createdAt: string;
  decisionId: string;
  snapshot: {
    branchName: string | null;
    reasonCode: ShippingChargeReasonCode;
    expectedTotalCents: number;
    items: Array<{
      productId: string;
      variantId: string | null;
      quantity: number;
    }>;
    destination: ShippingChargeDestination;
  };
  resolution: BotShippingChargeResolution | null;
  applyBefore: string | null;
}

function failClosed(): never {
  throw new Error('Malformed persisted shipping-charge requester state');
}

function destinationOf(
  destination: ShippingChargeDestination,
): ShippingChargeDestination {
  return 'shippingAddressId' in destination
    ? { shippingAddressId: destination.shippingAddressId }
    : {
        zipCode: destination.zipCode,
        state: destination.state,
        municipality: destination.municipality,
        neighborhood: destination.neighborhood,
      };
}

export function toBotShippingChargeResponse(
  record: ShippingChargeRequestRecord,
): BotShippingChargeResponse {
  const common = {
    id: record.id,
    sourceRequestId: record.sourceRequestId,
    type: SHIPPING_CHARGE_TYPE,
    createdAt: record.createdAt.toISOString(),
    decisionId: record.id,
    snapshot: {
      branchName: record.branchName,
      reasonCode: record.reasonCode,
      expectedTotalCents: record.expectedTotalCents,
      items: record.items.map((line) => ({
        productId: line.productId,
        variantId: line.variantId,
        quantity: line.quantity,
      })),
      destination: destinationOf(record.destination),
    },
  } as const;

  if (record.status === 'PENDING') {
    if (record.version !== 1 || record.resolvedAt !== null) failClosed();
    return {
      ...common,
      status: 'PENDING',
      version: 1,
      resolution: null,
      applyBefore: null,
    };
  }

  const { resolvedAt } = record;
  if (record.version !== 2 || resolvedAt === null) failClosed();
  const base = {
    source: 'REVIEW' as const,
    resolvedAt: resolvedAt.toISOString(),
  };
  let resolution: BotShippingChargeResolution;
  if (record.outcome === 'REJECTED') {
    resolution = { ...base, outcome: 'REJECTED' };
  } else if (record.outcome === 'APPROVED' && record.approvedQuote !== null) {
    const quote = record.approvedQuote;
    resolution = {
      source: base.source,
      outcome: 'APPROVED',
      resolvedAt: base.resolvedAt,
      zoneStatus: quote.zoneStatus,
      quoteId: quote.quoteId,
      expiresAt: quote.expiresAt,
      costCents: quote.costCents,
      creditCents: quote.creditCents,
      customerChargeCents: quote.customerChargeCents,
      currency: 'MXN',
      option: quote.option && {
        carrier: quote.option.carrier,
        service: quote.option.service,
        etaDays: quote.option.etaDays,
      },
      eta: { days: quote.eta.days, reason: quote.eta.reason },
      support: quote.support && {
        policy: quote.support.policy,
        label: quote.support.label,
      },
    };
  } else {
    failClosed();
  }
  return {
    ...common,
    status: 'RESOLVED',
    version: 2,
    resolution,
    applyBefore: new Date(
      resolvedAt.getTime() + SHIPPING_CHARGE_APPROVAL_WINDOW_MS,
    ).toISOString(),
  };
}
