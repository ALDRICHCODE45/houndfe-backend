/**
 * shipping-support-policy / T5 (S6; contract §10.1, §10.3, §11.1 Q4) — the
 * `SHIPPING_CHARGE` review of a bot quote. Pure.
 *
 * - `botEscalationReason`: the active policy's `botEscalation` limits.
 *   `orderTotalAboveCents` is compared with the merchandise net total and
 *   `supportAboveCents` with the computed support, both strictly «above»;
 *   the order limit is checked first. A null limit never escalates (owner
 *   Q4: both empty at start). A shipment that costs 0 (FREE zone) never
 *   escalates: there is nothing to charge or support. The preview's
 *   `wouldEscalateBot` uses it too.
 * - `shippingChargePinsHash`: what an approval is bound to — the customer
 *   phone, the cart lines (order ignored), the destination and the
 *   merchandise total the bot expects. Same pins ⇒ same hash. A saved
 *   address pins by its id AND its place as read at quote time (editing
 *   the address under the same id voids the pins); a loose place is
 *   compared like the checkout binding. Ids are lower-cased (the intake
 *   lower-cases them, the quote route may not).
 * - `approvedShippingCharge`: the approved customer charge on a (possibly
 *   re-quoted) cost; the support is the rest. Never above the cost.
 * - `reuseApprovedCharge` (T5 verify): an approval is reused only while the
 *   current cost is ≤ the approved cost, so the support never grows beyond
 *   the approved one; a dearer cost → null (normal rules: review again).
 * - `isApprovalLive`: an approval lives `[resolvedAt, resolvedAt + 24 h)`
 *   (`applyBefore`, WhatsApp window).
 */
import { createHash } from 'node:crypto';
import {
  destinationKey,
  normalizeLines,
  normalizePhoneDigits,
  type QuoteLineInput,
} from '../../quotes/domain/shipping-quote-binding';
import type { SupportBotEscalation } from './shipping-support';

export const SHIPPING_CHARGE_TYPE = 'SHIPPING_CHARGE';

export type ShippingChargeReasonCode =
  | 'ORDER_OVER_LIMIT'
  | 'SUPPORT_OVER_LIMIT';

export const SHIPPING_CHARGE_APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;

export function botEscalationReason(
  limits: SupportBotEscalation,
  merchandiseTotalCents: number,
  supportCents: number,
  costCents: number,
): ShippingChargeReasonCode | null {
  if (costCents <= 0) return null;
  if (
    limits.orderTotalAboveCents !== null &&
    merchandiseTotalCents > limits.orderTotalAboveCents
  ) {
    return 'ORDER_OVER_LIMIT';
  }
  if (
    limits.supportAboveCents !== null &&
    supportCents > limits.supportAboveCents
  ) {
    return 'SUPPORT_OVER_LIMIT';
  }
  return null;
}

/** The quote request destination: a saved address XOR the loose place. */
export type ShippingChargeDestination =
  | { shippingAddressId: string }
  | {
      zipCode: string;
      state: string;
      municipality: string;
      neighborhood: string;
    };

/**
 * The resolved destination of the pins: a saved address carries its place
 * as read at quote time (so an edit under the same id changes the pins).
 */
export type ShippingChargePinDestination =
  | {
      shippingAddressId: string;
      zipCode: string;
      state: string | null;
      municipality: string | null;
      neighborhood: string | null;
    }
  | {
      zipCode: string;
      state: string;
      municipality: string;
      neighborhood: string;
    };

export interface ShippingChargePins {
  phoneCountryCode: string;
  phone: string;
  items: readonly QuoteLineInput[];
  destination: ShippingChargePinDestination;
  expectedTotalCents: number;
}

export function shippingChargePinsHash(pins: ShippingChargePins): string {
  const place = destinationKey(pins.destination);
  const destination =
    'shippingAddressId' in pins.destination
      ? ['ADDRESS', pins.destination.shippingAddressId.toLowerCase(), place]
      : ['PLACE', place];
  const lines = normalizeLines(
    pins.items.map((line) => ({
      productId: line.productId.toLowerCase(),
      variantId: line.variantId?.toLowerCase() ?? null,
      quantity: line.quantity,
    })),
  );
  const canonical = [
    normalizePhoneDigits(pins.phoneCountryCode),
    normalizePhoneDigits(pins.phone),
    lines.map((line) => [line.productId, line.variantId, line.quantity]),
    destination,
    pins.expectedTotalCents,
  ];
  return createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}

export interface ApprovedChargeFields {
  costCents: number;
  creditCents: number;
  customerChargeCents: number;
}

export function approvedShippingCharge(
  costCents: number,
  approvedChargeCents: number,
): ApprovedChargeFields {
  const customerChargeCents = Math.min(approvedChargeCents, costCents);
  return {
    costCents,
    creditCents: costCents - customerChargeCents,
    customerChargeCents,
  };
}

/** What an APPROVED review stored (T5 verify: bounds of the reuse). */
export interface StoredShippingChargeApproval {
  approvedChargeCents: number;
  /** Cost when the staff approved; null on a row without it (never reused). */
  approvedCostCents: number | null;
  approvedSupportCents: number | null;
}

/**
 * The approved charge on today's cost, or null when it must not be reused:
 * the cost rose above the approved one (the support would grow beyond what
 * the staff approved) or the approval has no recorded cost. With a cost ≤
 * the approved cost the approved customer charge is kept, capped at the
 * cost, so the support never exceeds the approved support nor the cost.
 */
export function reuseApprovedCharge(
  costCents: number,
  approval: StoredShippingChargeApproval,
): ApprovedChargeFields | null {
  if (
    approval.approvedCostCents === null ||
    costCents > approval.approvedCostCents
  ) {
    return null;
  }
  const fields = approvedShippingCharge(
    costCents,
    approval.approvedChargeCents,
  );
  if (
    approval.approvedSupportCents !== null &&
    fields.creditCents > approval.approvedSupportCents
  ) {
    // Unreachable with consistent rows (cost ≤ approved cost); kept as a
    // money guard: never give more support than approved.
    return null;
  }
  return fields;
}

export function isApprovalLive(resolvedAt: Date, now: Date): boolean {
  const start = resolvedAt.getTime();
  return (
    now.getTime() >= start &&
    now.getTime() < start + SHIPPING_CHARGE_APPROVAL_WINDOW_MS
  );
}
