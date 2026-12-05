-- global-search T2 (S3): lookup indexes of `GET /search`.
--
-- The exact branch of the search (`exact`: SKU / barcode, sale folio,
-- tracking number) and every per-tenant scan start from "tenantId"; these
-- composite b-trees let the exact lookups (`= ANY(...)`) be index probes.
-- `quotations ("tenantId", "folio")` already exists as the UNIQUE index of
-- 20261207000000_quotation_folio, so it is not repeated here.
--
-- Additive only (no data change). Idempotent (IF NOT EXISTS). Names follow
-- the Prisma convention so `prisma migrate diff` reports no drift.
--
-- Rollback (manual):
--   DROP INDEX IF EXISTS "products_tenantId_sku_idx";
--   DROP INDEX IF EXISTS "products_tenantId_barcode_idx";
--   DROP INDEX IF EXISTS "variants_tenantId_sku_idx";
--   DROP INDEX IF EXISTS "variants_tenantId_barcode_idx";
--   DROP INDEX IF EXISTS "sales_tenantId_folio_idx";
--   DROP INDEX IF EXISTS "shipments_tenantId_trackingNumber_idx";

-- CreateIndex
CREATE INDEX IF NOT EXISTS "products_tenantId_sku_idx" ON "products"("tenantId", "sku");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "products_tenantId_barcode_idx" ON "products"("tenantId", "barcode");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "variants_tenantId_sku_idx" ON "variants"("tenantId", "sku");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "variants_tenantId_barcode_idx" ON "variants"("tenantId", "barcode");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sales_tenantId_folio_idx" ON "sales"("tenantId", "folio");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "shipments_tenantId_trackingNumber_idx" ON "shipments"("tenantId", "trackingNumber");
