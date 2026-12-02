-- pos-orders-shipping / T2 (contract §1, §2, §6, §11.1, §11.3) — POS order
-- fulfillment, POS shipping quotes bound to a draft sale, and the append-only
-- audit of shipping charge / package adjustments.
--
-- Additive only, hand-written:
--   * sales: five nullable columns (existing rows keep NULL; no backfill).
--   * shipping_quotes: `source` defaults to BOT so every existing row is a
--     bot quote; phone and zoneType become nullable but a CHECK keeps them
--     required for BOT rows; the bot shape CHECK is re-created unchanged for
--     BOT rows only (POS rows carry many options and may exist for zones the
--     bot never quotes).
--   * The CHECKs of 20261106060000 / 20261106060100 on `sales` are untouched.

-- CreateEnum
CREATE TYPE "SaleDeliveryMethod" AS ENUM ('CARRIER', 'OWN_ROUTE', 'STORE_PICKUP');
CREATE TYPE "ShippingQuoteSource" AS ENUM ('BOT', 'POS');
CREATE TYPE "SaleShippingAdjustmentKind" AS ENUM ('CHARGE', 'PACKAGE_OVERRIDE');

-- AlterTable sales
ALTER TABLE "sales"
  ADD COLUMN "deliveryMethod" "SaleDeliveryMethod",
  ADD COLUMN "pickupBy" DATE,
  ADD COLUMN "selectedShippingOptionId" TEXT,
  ADD COLUMN "shippingChargeComputedCents" INTEGER,
  ADD COLUMN "shippingInsuranceChargedToCustomer" BOOLEAN;

-- A POS order method matches the bot-shared fulfillment mode; pickupBy only
-- for store pickup; a selection always rides on a quote record.
ALTER TABLE "sales" ADD CONSTRAINT "sales_delivery_method_chk" CHECK (
  ("deliveryMethod" IS NULL OR (
    ("deliveryMethod" = 'STORE_PICKUP') = ("fulfillmentMode" = 'PICKUP')
    AND "fulfillmentMode" IS NOT NULL
  ))
  AND ("pickupBy" IS NULL OR "deliveryMethod" = 'STORE_PICKUP')
  AND ("selectedShippingOptionId" IS NULL OR "shippingQuoteRecordId" IS NOT NULL)
  AND ("shippingChargeComputedCents" IS NULL OR "shippingChargeComputedCents" >= 0)
  AND ("shippingInsuranceChargedToCustomer" IS NULL OR "selectedShippingOptionId" IS NOT NULL)
);

-- AlterTable shipping_quotes
ALTER TABLE "shipping_quotes"
  ADD COLUMN "source" "ShippingQuoteSource" NOT NULL DEFAULT 'BOT',
  ADD COLUMN "saleId" TEXT,
  ADD COLUMN "options" JSONB,
  ADD COLUMN "ownRoute" JSONB,
  ADD COLUMN "declaredValueCents" INTEGER,
  ADD COLUMN "package" JSONB,
  ALTER COLUMN "phoneCountryCode" DROP NOT NULL,
  ALTER COLUMN "phone" DROP NOT NULL,
  ALTER COLUMN "zoneType" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "shipping_quotes_tenantId_saleId_idx" ON "shipping_quotes"("tenantId", "saleId");

-- AddForeignKey: tenant-consistent (a quote can only point at a sale of its
-- own tenant). NULL saleId (every bot row) is not checked (MATCH SIMPLE).
ALTER TABLE "shipping_quotes" ADD CONSTRAINT "shipping_quotes_tenantId_saleId_fkey" FOREIGN KEY ("tenantId", "saleId") REFERENCES "sales"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bot rows keep a phone identity and no sale; POS rows are bound to a sale
-- and always store their options.
ALTER TABLE "shipping_quotes" ADD CONSTRAINT "shipping_quotes_source_binding_chk" CHECK (
  ("source" = 'BOT' AND "phone" IS NOT NULL AND "phoneCountryCode" IS NOT NULL AND "zoneType" IS NOT NULL AND "saleId" IS NULL)
  OR ("source" = 'POS' AND "saleId" IS NOT NULL AND "options" IS NOT NULL)
);
ALTER TABLE "shipping_quotes" ADD CONSTRAINT "shipping_quotes_declared_value_chk" CHECK (
  "declaredValueCents" IS NULL OR "declaredValueCents" >= 0
);

-- The bot shape rule, unchanged, now scoped to BOT rows; the expiry rule
-- keeps applying to every row.
ALTER TABLE "shipping_quotes" DROP CONSTRAINT "shipping_quotes_shape_chk";
ALTER TABLE "shipping_quotes" ADD CONSTRAINT "shipping_quotes_shape_chk" CHECK (
  (
    "source" <> 'BOT' OR (
      "zoneType" IN ('FREE', 'SURCHARGE', 'CARRIER_ONLY')
      AND (("zoneType" = 'CARRIER_ONLY') = ("carrier" IS NOT NULL AND "service" IS NOT NULL AND "box" IS NOT NULL))
      AND ("zoneType" <> 'FREE' OR "costCents" = 0)
      AND ("etaReason" IS NULL OR ("etaReason" = 'STOCK_PENDING' AND "etaDays" IS NULL))
    )
  )
  AND ("etaDays" IS NULL OR "etaDays" >= 0)
  AND "expiresAt" > "createdAt"
);

-- CreateTable
CREATE TABLE "sale_shipping_charge_adjustments" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "kind" "SaleShippingAdjustmentKind" NOT NULL,
    "previousCents" INTEGER,
    "newCents" INTEGER,
    "computedCents" INTEGER,
    "reason" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_shipping_charge_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sale_shipping_charge_adjustments_tenantId_saleId_createdAt_idx" ON "sale_shipping_charge_adjustments"("tenantId", "saleId", "createdAt");

-- AddForeignKey
ALTER TABLE "sale_shipping_charge_adjustments" ADD CONSTRAINT "sale_shipping_charge_adjustments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sale_shipping_charge_adjustments" ADD CONSTRAINT "sale_shipping_charge_adjustments_tenantId_saleId_fkey" FOREIGN KEY ("tenantId", "saleId") REFERENCES "sales"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Money and reason rules (the API validates the same; defense in depth).
ALTER TABLE "sale_shipping_charge_adjustments" ADD CONSTRAINT "sale_shipping_charge_adjustments_chk" CHECK (
  ("previousCents" IS NULL OR "previousCents" >= 0)
  AND ("newCents" IS NULL OR "newCents" >= 0)
  AND ("computedCents" IS NULL OR "computedCents" >= 0)
  AND char_length("reason") BETWEEN 3 AND 200
  AND ("kind" <> 'CHARGE' OR "newCents" IS NOT NULL)
);
