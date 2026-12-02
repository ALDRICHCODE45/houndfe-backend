-- pos-orders-shipping / T4 (S5; contract §4.3, §4.4, §11.3) — carrier labels
-- bought for POS orders and their tracking events.
--
-- Additive only, hand-written: four new enums and two new tables; no
-- existing table or row changes.
--   * shipments → sales through the tenant-consistent composite FK
--     ("tenantId", "saleId") → sales("tenantId", "id"): a shipment can only
--     point at a sale of its own tenant. ON DELETE NO ACTION: a sale with a
--     bought label is never deleted silently.
--   * Never buy twice (§4.3): partial unique index — at most ONE shipment
--     per sale whose status is not CANCELLED / FAILED (PURCHASING and
--     PURCHASE_UNKNOWN included, so a new purchase is blocked until the
--     uncertain one is reconciled). Prisma cannot express it.
--   * shipment_tracking_events → shipments through ("tenantId",
--     "shipmentId") and deduplicated per shipment by "dedupeHash".

-- CreateEnum
CREATE TYPE "ShippingProviderCode" AS ENUM ('SKYDROPX', 'ENVIOS_PERROS');
CREATE TYPE "ShipmentStatus" AS ENUM (
  'PURCHASING',
  'PURCHASED',
  'PURCHASE_UNKNOWN',
  'FAILED',
  'PICKUP_REQUESTED',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'EXCEPTION',
  'RETURNED',
  'CANCEL_REQUESTED',
  'CANCELLED'
);
CREATE TYPE "ShipmentRefundStatus" AS ENUM ('NONE', 'PENDING', 'REFUNDED', 'REJECTED');
CREATE TYPE "ShipmentEventSource" AS ENUM ('WEBHOOK', 'POLL', 'SYSTEM');

-- CreateTable
CREATE TABLE "shipments" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "provider" "ShippingProviderCode" NOT NULL,
    "providerShipmentId" TEXT,
    "carrier" TEXT NOT NULL,
    "service" TEXT NOT NULL,
    "trackingNumber" TEXT,
    "trackingUrl" TEXT,
    "status" "ShipmentStatus" NOT NULL,
    "quotedCostCents" INTEGER NOT NULL,
    "costCents" INTEGER,
    "insuranceCostCents" INTEGER,
    "declaredValueCents" INTEGER,
    "policyNumber" TEXT,
    "labelFormat" TEXT NOT NULL,
    "labelStorageKey" TEXT,
    "policyStorageKey" TEXT,
    "cartaPorte" JSONB NOT NULL,
    "package" JSONB NOT NULL,
    "insurance" JSONB,
    "providerRef" JSONB NOT NULL,
    "pickupStatus" TEXT,
    "pickupDate" DATE,
    "pickupRef" TEXT,
    "refundStatus" "ShipmentRefundStatus" NOT NULL DEFAULT 'NONE',
    "refundedCents" INTEGER,
    "failureCode" TEXT,
    "failureMessage" TEXT,
    "purchasedAt" TIMESTAMP(3),
    "reconcileResolution" TEXT,
    "reconcileReason" TEXT,
    "reconciledByUserId" TEXT,
    "reconciledAt" TIMESTAMP(3),
    "createdByUserId" TEXT NOT NULL,
    "cancelledByUserId" TEXT,
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shipments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shipments_label_format_chk" CHECK ("labelFormat" IN ('thermal_4x6', 'letter')),
    CONSTRAINT "shipments_cents_chk" CHECK (
      "quotedCostCents" >= 0
      AND ("costCents" IS NULL OR "costCents" >= 0)
      AND ("insuranceCostCents" IS NULL OR "insuranceCostCents" >= 0)
      AND ("declaredValueCents" IS NULL OR "declaredValueCents" >= 0)
      AND ("refundedCents" IS NULL OR "refundedCents" >= 0)
    ),
    -- A bought label always has its tracking number.
    CONSTRAINT "shipments_tracking_chk" CHECK (
      "status" IN ('PURCHASING', 'PURCHASE_UNKNOWN', 'FAILED') OR "trackingNumber" IS NOT NULL
    ),
    CONSTRAINT "shipments_reconcile_resolution_chk" CHECK (
      "reconcileResolution" IS NULL OR "reconcileResolution" IN ('purchased', 'not_purchased', 'provider_found', 'provider_absent')
    )
);

-- CreateTable
CREATE TABLE "shipment_tracking_events" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "rawStatus" TEXT,
    "description" TEXT,
    "location" TEXT,
    "source" "ShipmentEventSource" NOT NULL,
    "dedupeHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shipment_tracking_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shipments_tenantId_id_key" ON "shipments"("tenantId", "id");
CREATE INDEX "shipments_tenantId_saleId_createdAt_idx" ON "shipments"("tenantId", "saleId", "createdAt");
CREATE INDEX "shipments_tenantId_status_idx" ON "shipments"("tenantId", "status");
-- Never buy twice (§4.3): one ACTIVE shipment per sale.
CREATE UNIQUE INDEX "shipments_one_active_per_sale" ON "shipments"("tenantId", "saleId")
  WHERE "status" NOT IN ('CANCELLED', 'FAILED');

CREATE UNIQUE INDEX "shipment_tracking_events_shipmentId_dedupeHash_key" ON "shipment_tracking_events"("shipmentId", "dedupeHash");
CREATE INDEX "shipment_tracking_events_tenantId_shipmentId_occurredAt_idx" ON "shipment_tracking_events"("tenantId", "shipmentId", "occurredAt");

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_tenantId_saleId_fkey" FOREIGN KEY ("tenantId", "saleId") REFERENCES "sales"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "shipment_tracking_events" ADD CONSTRAINT "shipment_tracking_events_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shipment_tracking_events" ADD CONSTRAINT "shipment_tracking_events_tenantId_shipmentId_fkey" FOREIGN KEY ("tenantId", "shipmentId") REFERENCES "shipments"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
