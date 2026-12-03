/**
 * shipping-support-policy / T5 (S6; contract §10.1, §10.3, §11.1 Q4) — the
 * `SHIPPING_CHARGE` review of a bot quote. Pure.
 *
 * - `botEscalationReason`: the active policy's `botEscalation` limits.
 *   `orderTotalAboveCents` is compared with the merchandise net total and
 *   `supportAboveCents` with the computed support, both strictly «above»;
 *   the order limit is checked first. A null limit never escalates (owner
 *   Q4: both empty at start). The preview's `wouldEscalateBot` uses it too.
 * - `shippingChargePinsHash`: what an approval is bound to — the customer
 *   phone, the cart lines (order ignored), the destination (saved address
 *   id, or the place compared like the checkout binding) and the
 *   merchandise total the bot expects. Same pins ⇒ same hash.
 * - `approvedShippingCharge`: the approved customer charge on a (possibly
 *   re-quoted) cost; the support is the rest. Never above the cost.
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
): ShippingChargeReasonCode | null {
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

export interface ShippingChargePins {
  phoneCountryCode: string;
  phone: string;
  items: readonly QuoteLineInput[];
  destination: ShippingChargeDestination;
  expectedTotalCents: number;
}

export function shippingChargePinsHash(pins: ShippingChargePins): string {
  const destination =
    'shippingAddressId' in pins.destination
      ? ['ADDRESS', pins.destination.shippingAddressId]
      : ['PLACE', destinationKey(pins.destination)];
  const canonical = [
    normalizePhoneDigits(pins.phoneCountryCode),
    normalizePhoneDigits(pins.phone),
    normalizeLines(pins.items).map((line) => [
      line.productId,
      line.variantId,
      line.quantity,
    ]),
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

export function isApprovalLive(resolvedAt: Date, now: Date): boolean {
  const start = resolvedAt.getTime();
  return (
    now.getTime() >= start &&
    now.getTime() < start + SHIPPING_CHARGE_APPROVAL_WINDOW_MS
  );
}
