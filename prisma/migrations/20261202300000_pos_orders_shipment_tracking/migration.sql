-- pos-orders-shipping / T5 (S6; contract §4.4, §5) — carrier tracking
-- (polling, manual refresh, Skydropx webhook).
--
-- Additive only, hand-written: one nullable column and three indexes; no
-- existing row changes.
--   * "lastTrackedAt": last provider tracking pull, claimed compare-and-set
--     before the call. The poller only takes shipments whose last pull is
--     older than the cadence (restarts / replicas never hammer the provider)
--     and the manual refresh is limited to one per minute per shipment.
--   * Webhook resolution: the Skydropx payload names the provider shipment id
--     and the tracking number, never our tenant → indexes per provider.
--   * Poll candidates: partial index on the trackable (bought, non-terminal)
--     statuses, oldest pull first. Prisma cannot express it.

-- AlterTable
ALTER TABLE "shipments" ADD COLUMN "lastTrackedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "shipments_provider_providerShipmentId_idx" ON "shipments"("provider", "providerShipmentId");
CREATE INDEX "shipments_provider_trackingNumber_idx" ON "shipments"("provider", "trackingNumber");
CREATE INDEX "shipments_tracking_due_idx" ON "shipments"("lastTrackedAt" ASC NULLS FIRST, "id")
  WHERE "status" IN ('PURCHASED', 'PICKUP_REQUESTED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'EXCEPTION')
    AND "trackingNumber" IS NOT NULL;
