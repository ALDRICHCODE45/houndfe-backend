/**
 * pos-orders-shipping / T4 — the Prisma selects behind `ShipmentRecord` and
 * `ShipmentEventRecord` (shared by the shipment store and the order reads).
 */
import type { Prisma } from '@prisma/client';

export const SHIPMENT_RECORD_SELECT = {
  id: true,
  saleId: true,
  provider: true,
  providerShipmentId: true,
  carrier: true,
  service: true,
  trackingNumber: true,
  trackingUrl: true,
  status: true,
  quotedCostCents: true,
  costCents: true,
  insuranceCostCents: true,
  declaredValueCents: true,
  policyNumber: true,
  labelFormat: true,
  labelStorageKey: true,
  policyStorageKey: true,
  insurance: true,
  pickupStatus: true,
  pickupDate: true,
  pickupRef: true,
  pickupWindowFrom: true,
  pickupWindowTo: true,
  refundStatus: true,
  refundedCents: true,
  failureCode: true,
  failureMessage: true,
  purchasedAt: true,
  reconcileResolution: true,
  reconcileReason: true,
  reconciledByUserId: true,
  reconciledAt: true,
  cancelReason: true,
  cancelledByUserId: true,
  cancelFromStatus: true,
  cancelRequestedAt: true,
  cancelledAt: true,
  lastTrackedAt: true,
  /** EP audit — carries `refundDaysRemaining` after a cancel. */
  providerRef: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.ShipmentSelect;

export const SHIPMENT_EVENT_SELECT = {
  status: true,
  description: true,
  location: true,
  occurredAt: true,
  source: true,
} as const satisfies Prisma.ShipmentTrackingEventSelect;
