-- bulk-selling / T1 (S1, S2, S5): bulk («granel») products. Option (b): no
-- column type changes. A bulk product keeps every quantity as an INTEGER in
-- base units (grams / millilitres) with quantityScale = 1000; every other
-- product keeps scale 1 (the default), so existing rows are unchanged.
-- Additive only.
--
-- Rollback (manual): DROP TABLE "bulk_presentations"; then drop the
-- constraints and the columns added below. The enum value of
-- 20261227000000_bulk_selling_enums cannot be removed (harmless if unused).

ALTER TABLE "products"
  ADD COLUMN "soldInBulk" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "products"
  ADD CONSTRAINT "products_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000));

ALTER TABLE "products"
  ADD CONSTRAINT "products_sold_in_bulk_scale_check" CHECK (("soldInBulk" AND "quantityScale" = 1000)
    OR (NOT "soldInBulk" AND "quantityScale" = 1));

-- Snapshot of the product scale when the movement was written (S2).
ALTER TABLE "stock_movements"
  ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "stock_movements"
  ADD CONSTRAINT "stock_movements_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000));

-- S5: presentations of a bulk product («Bolsa 400 g»).
CREATE TABLE "bulk_presentations" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT,
    "name" TEXT NOT NULL,
    "baseQuantity" INTEGER NOT NULL,
    "fixedPriceCents" INTEGER,
    "sku" TEXT,
    "barcode" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bulk_presentations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bp_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 60),
    CONSTRAINT "bp_base_quantity_check" CHECK ("baseQuantity" > 0),
    CONSTRAINT "bp_fixed_price_check" CHECK ("fixedPriceCents" IS NULL OR "fixedPriceCents" > 0),
    CONSTRAINT "bp_position_check" CHECK ("position" >= 0)
);

-- Barcode unique per tenant inside the table (backstop); across products and
-- variants (UPC/EAN twins) it is the shared claimBarcode advisory lock.
CREATE UNIQUE INDEX "bulk_presentations_tenantId_barcode_key" ON "bulk_presentations"("tenantId", "barcode");

CREATE INDEX "bulk_presentations_tenantId_productId_position_idx" ON "bulk_presentations"("tenantId", "productId", "position");

ALTER TABLE "bulk_presentations" ADD CONSTRAINT "bulk_presentations_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "bulk_presentations" ADD CONSTRAINT "bulk_presentations_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "bulk_presentations" ADD CONSTRAINT "bulk_presentations_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
