-- global-search T2 follow-up (L7, S3): the exact SKU lookup of `GET /search`
-- compares `lower(btrim("sku")) = $q` (src/search/infrastructure/
-- product-search.reader.ts), which the plain ("tenantId", "sku") b-trees of
-- 20261208000000_global_search_indexes cannot serve. Replace them with
-- expression indexes on ("tenantId", lower(btrim("sku"))).
--
-- The expression indexes live in SQL ONLY: Prisma's DSL cannot express an
-- expression index, so prisma/schema.prisma no longer declares
-- `@@index([tenantId, sku])` and documents these indexes with a
-- "Migration-only" comment on `Product` and `Variant` (the repository's
-- convention for partial / INCLUDE / expression indexes, e.g.
-- 20261126110000_customers_listing_sales_index). Never "fix" a drift report by
-- dropping them; the predicate must stay textually `lower(btrim("sku"))`.
--
-- Additive in effect (index swap, no data change). Idempotent (IF EXISTS /
-- IF NOT EXISTS). A plain CREATE INDEX takes a SHARE lock: reads continue,
-- writes to "products"/"variants" wait while each index builds; the tables
-- are small per tenant. `SET LOCAL lock_timeout` bounds the wait for the lock
-- and Prisma runs this file as one transaction, so on a timeout nothing is
-- applied.
-- Deploy note: if it fails on lock timeout, run
--   prisma migrate resolve --rolled-back 20261209000000_search_sku_expression_index
-- and redeploy.
--
-- Rollback (manual):
--   DROP INDEX IF EXISTS "products_tenantId_sku_lower_idx";
--   DROP INDEX IF EXISTS "variants_tenantId_sku_lower_idx";
--   CREATE INDEX IF NOT EXISTS "products_tenantId_sku_idx" ON "products"("tenantId", "sku");
--   CREATE INDEX IF NOT EXISTS "variants_tenantId_sku_idx" ON "variants"("tenantId", "sku");

SET LOCAL lock_timeout = '5s';

-- DropIndex
DROP INDEX IF EXISTS "products_tenantId_sku_idx";

-- DropIndex
DROP INDEX IF EXISTS "variants_tenantId_sku_idx";

-- CreateIndex (migration-only expression index)
CREATE INDEX IF NOT EXISTS "products_tenantId_sku_lower_idx" ON "products"("tenantId", lower(btrim("sku")));

-- CreateIndex (migration-only expression index)
CREATE INDEX IF NOT EXISTS "variants_tenantId_sku_lower_idx" ON "variants"("tenantId", lower(btrim("sku")));
