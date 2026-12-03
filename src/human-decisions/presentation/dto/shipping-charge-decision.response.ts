/**
 * shipping-support-policy / T5 (S6) — staff projection of a `SHIPPING_CHARGE`
 * review (docs/frontend-handoff/42-shipping-charge-decisions.md).
 *
 * Shows the intake pricing (zone, cost, computed support and charge, policy
 * version), the cart and destination as the bot sent them, the 24 h WhatsApp
 * urgency and the resolution with its reviewer. Never the customer phone,
 * the conversation reference nor the signed quote id (a bearer the bot alone
 * uses at checkout).
 */
import { SHIPPING_CHARGE_APPROVAL_WINDOW_MS } from '../../../shipping/support/domain/shipping-charge-review';
import type {
  ShippingChargeDestination,
  ShippingChargeReasonCode,
} from '../../../shipping/support/domain/shipping-charge-review';
import type {
  ShippingChargeOutcome,
  ShippingChargeRequestRecord,
} from '../../domain/shipping-charge.repository';

export interface ShippingChargeDecisionResponse {
  id: string;
  type: 'SHIPPING_CHARGE';
  status: 'PENDING' | 'RESOLVED';
  version: number;
  createdAt: string;
  branchName: string | null;
  reasonCode: ShippingChargeReasonCode;
  expectedTotalCents: number;
  items: Array<{
    productId: string;
    variantId: string | null;
    quantity: number;
    productName: string | null;
  }>;
  destination: ShippingChargeDestination;
  zoneType: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY';
  costCents: number;
  computedSupportCents: number;
  computedChargeCents: number;
  supportPolicyVersion: number | null;
  lastCustomerMessageAt: string;
  /** PENDING only: the WhatsApp window of the customer's last message. */
  urgency: { deadlineAt: string; hoursLeft: number } | null;
  resolution: {
    outcome: ShippingChargeOutcome;
    resolvedAt: string;
    resolvedBy: { id: string | null; name: string | null };
    /** APPROVED only. */
    quote?: {
      zoneStatus: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY';
      costCents: number;
      creditCents: number;
      customerChargeCents: number;
      option: {
        carrier: string;
        service: string;
        etaDays: number | null;
      } | null;
      expiresAt: string;
    };
    applyBefore: string;
    botApplication: string | null;
  } | null;
}

export function toShippingChargeDecisionResponse(
  record: ShippingChargeRequestRecord,
  productNames: ReadonlyMap<string, string>,
  now: Date,
): ShippingChargeDecisionResponse {
  const deadline =
    record.lastCustomerMessageAt.getTime() + SHIPPING_CHARGE_APPROVAL_WINDOW_MS;
  const quote = record.approvedQuote;
  return {
    id: record.id,
    type: 'SHIPPING_CHARGE',
    status: record.status,
    version: record.version,
    createdAt: record.createdAt.toISOString(),
    branchName: record.branchName,
    reasonCode: record.reasonCode,
    expectedTotalCents: record.expectedTotalCents,
    items: record.items.map((line) => ({
      productId: line.productId,
      variantId: line.variantId,
      quantity: line.quantity,
      productName: productNames.get(line.productId) ?? null,
    })),
    destination: record.destination,
    zoneType: record.zoneType,
    costCents: record.costCents,
    computedSupportCents: record.computedSupportCents,
    computedChargeCents: record.costCents - record.computedSupportCents,
    supportPolicyVersion: record.supportPolicyVersion,
    lastCustomerMessageAt: record.lastCustomerMessageAt.toISOString(),
    urgency:
      record.status === 'PENDING'
        ? {
            deadlineAt: new Date(deadline).toISOString(),
            hoursLeft: Math.max(
              0,
              Math.floor((deadline - now.getTime()) / 3_600_000),
            ),
          }
        : null,
    resolution:
      record.status === 'RESOLVED' &&
      record.outcome !== null &&
      record.resolvedAt !== null
        ? {
            outcome: record.outcome,
            resolvedAt: record.resolvedAt.toISOString(),
            resolvedBy: {
              id: record.resolvedByActorId,
              name: record.resolvedByDisplayName,
            },
            ...(record.outcome === 'APPROVED' && quote !== null
              ? {
                  quote: {
                    zoneStatus: quote.zoneStatus,
                    costCents: quote.costCents,
                    creditCents: quote.creditCents,
                    customerChargeCents: quote.customerChargeCents,
                    option: quote.option,
                    expiresAt: quote.expiresAt,
                  },
                }
              : {}),
            applyBefore: new Date(
              record.resolvedAt.getTime() + SHIPPING_CHARGE_APPROVAL_WINDOW_MS,
            ).toISOString(),
            botApplication: record.applicationOutcome,
          }
        : null,
  };
}
