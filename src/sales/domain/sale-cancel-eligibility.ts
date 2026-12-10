/**
 * bot-sale-cancel / T1 (S3; bot contract §2, §4.4) — may the customer cancel
 * this sale through the bot right now? Pure: one rule set shared by the order
 * history (`cancellable` / `cancelBlockReason`) and `POST
 * /chatbot-api/sales/:saleId/cancel`, so the pre-check and the cancel cannot
 * drift.
 *
 * Same rules as `Sale.cancel` plus the active carrier label guard
 * (`SaleCancelShipmentGuard`), with one deliberate difference (owner L1): the
 * bot never cancels anything DELIVERED, counter sales included (the POS still
 * may cancel a delivered counter sale).
 *
 * The first reason that applies wins, in this order: CANCELED, NOT_CONFIRMED,
 * DELIVERED, SHIPPED, SHIPMENT_ACTIVE. `CANCEL_PENDING_APPROVAL` is T2.
 */
export type SaleCancelBlockReason =
  | 'CANCELED'
  | 'NOT_CONFIRMED'
  | 'DELIVERED'
  | 'SHIPPED'
  | 'SHIPMENT_ACTIVE';

export interface SaleCancelFacts {
  status: string;
  deliveryStatus: string;
  /** Any shipment of the sale whose status is not CANCELLED / FAILED. */
  hasActiveShipment: boolean;
}

export function botCancelBlockReason(
  facts: SaleCancelFacts,
): SaleCancelBlockReason | null {
  if (facts.status === 'CANCELED') return 'CANCELED';
  if (facts.status !== 'CONFIRMED') return 'NOT_CONFIRMED';
  if (facts.deliveryStatus === 'DELIVERED') return 'DELIVERED';
  if (facts.deliveryStatus === 'SHIPPED') return 'SHIPPED';
  if (facts.hasActiveShipment) return 'SHIPMENT_ACTIVE';
  return null;
}

/** Shipment statuses that no longer hold a live label (the guard's rule). */
export const INACTIVE_SHIPMENT_STATUSES = ['CANCELLED', 'FAILED'] as const;
