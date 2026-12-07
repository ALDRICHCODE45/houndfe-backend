-- barcode-assignment / T1 (S2): a barcode is unique per tenant.
--
-- Until now uniqueness was enforced only by the application (a pre-check in
-- ProductsService, racy under concurrency). The new barcode endpoints
-- (PATCH /products/:id/barcode and PATCH /products/:id/variants/:variantId/
-- barcode) rely on these UNIQUE indexes as the race-safe backstop and map a
-- violation to 409 BARCODE_IN_USE. A product barcode vs a variant barcode
-- (two tables, no single index can span them) is serialized by a
-- transaction-scoped advisory lock in ProductBarcodeService.
--
-- The unique indexes REPLACE the global-search lookup indexes of
-- 20261208000000_global_search_indexes (same columns): `GET /search` exact
-- keeps its index probe. NULL barcodes stay unlimited (NULLs are distinct).
--
-- Duplicates: the DO block aborts with BARCODE_DUPLICATES (listing up to 20
-- tenant/barcode pairs) before any index is touched. Dev had none on
-- 2026-12-07 (read-only check). Fix the listed rows (PATCH the product or
-- variant with another code, or null), then deploy again.
--
-- Lock: CREATE UNIQUE INDEX (not CONCURRENTLY — Prisma runs the file in one
-- transaction) holds a SHARE lock on each table until COMMIT, so product
-- writes wait meanwhile; lock_timeout is the only protection against a long
-- queue (the migration fails fast instead).
--
-- Failed deploy runbook:
--   npx prisma migrate resolve --rolled-back 20261219000000_product_barcode_assignment
--   (after fixing the cause; nothing is left half-applied: one transaction).
--
-- Rollback (manual):
--   DROP INDEX IF EXISTS "products_tenantId_barcode_key";
--   DROP INDEX IF EXISTS "variants_tenantId_barcode_key";
--   CREATE INDEX IF NOT EXISTS "products_tenantId_barcode_idx" ON "products"("tenantId", "barcode");
--   CREATE INDEX IF NOT EXISTS "variants_tenantId_barcode_idx" ON "variants"("tenantId", "barcode");
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  dupes text;
BEGIN
  SELECT string_agg(d."tenantId" || ' ' || d."barcode" || ' (' || d."source" || ')', ', ')
    INTO dupes
    FROM (
      SELECT "tenantId", "barcode", 'products' AS "source" FROM "products"
        WHERE "barcode" IS NOT NULL
        GROUP BY "tenantId", "barcode" HAVING count(*) > 1
      UNION ALL
      SELECT "tenantId", "barcode", 'variants' AS "source" FROM "variants"
        WHERE "barcode" IS NOT NULL
        GROUP BY "tenantId", "barcode" HAVING count(*) > 1
      LIMIT 20
    ) d;
  IF dupes IS NOT NULL THEN
    RAISE EXCEPTION 'BARCODE_DUPLICATES: fix these tenant/barcode pairs before deploying: %', dupes;
  END IF;
END $$;

-- DropIndex
DROP INDEX IF EXISTS "products_tenantId_barcode_idx";

-- CreateIndex
CREATE UNIQUE INDEX "products_tenantId_barcode_key" ON "products"("tenantId", "barcode");

-- DropIndex
DROP INDEX IF EXISTS "variants_tenantId_barcode_idx";

-- CreateIndex
CREATE UNIQUE INDEX "variants_tenantId_barcode_key" ON "variants"("tenantId", "barcode");
