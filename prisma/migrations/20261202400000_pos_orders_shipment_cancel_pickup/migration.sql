-- pos-orders-shipping / T6 (S7; contract §4.5, §4.6) — label cancel with
-- provider refund and carrier pickup request.
--
-- Additive only, hand-written: five nullable columns; the tracking poll
-- index is recreated to include CANCEL_REQUESTED. No existing row changes.
--   * "cancelFromStatus": the status a shipment had when its cancel was
--     requested; a definite provider refusal restores it.
--   * "cancelRequestedAt" / "cancelledAt": cancel timestamps (audit).
--   * "pickupWindowFrom" / "pickupWindowTo": the pickup window (HH:MM,
--     Mexico City) asked / confirmed by the provider.
--   * A CANCEL_REQUESTED shipment (cancel not confirmed by the provider) is
--     polled like a bought one, so a provider «cancelled» event confirms it
--     (contract §4.3 discipline: never retried automatically).

-- AlterTable
ALTER TABLE "shipments" ADD COLUMN "cancelFromStatus" "ShipmentStatus",
ADD COLUMN "cancelRequestedAt" TIMESTAMP(3),
ADD COLUMN "cancelledAt" TIMESTAMP(3),
ADD COLUMN "pickupWindowFrom" TEXT,
ADD COLUMN "pickupWindowTo" TEXT;

-- Recreate the poll-candidates partial index with CANCEL_REQUESTED.
DROP INDEX "shipments_tracking_due_idx";
CREATE INDEX "shipments_tracking_due_idx" ON "shipments"("lastTrackedAt" ASC NULLS FIRST, "id")
  WHERE "status" IN ('PURCHASED', 'PICKUP_REQUESTED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'EXCEPTION', 'CANCEL_REQUESTED')
    AND "trackingNumber" IS NOT NULL;
