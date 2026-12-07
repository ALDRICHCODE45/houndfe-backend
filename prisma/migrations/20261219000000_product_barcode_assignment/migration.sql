-- barcode-assignment / T1 (S2): a barcode is unique per tenant.
--
-- Until now uniqueness was enforced only by the application (a pre-check in
-- ProductsService, racy under concurrency). The new barcode endpoints
-- (PATCH /products/:id/barcode and PATCH /products/:id/variants/:variantId/
-- barcode) rely on these UNIQUE indexes as the race-safe backstop and map a
-- violation to 409 BARCODE_IN_USE. A product barcode vs a variant barcode
-- (two tables, no single index can span them) is serialized by a
-- transaction-scoped advisory lock (src/products/barcode/barcode-ownership.ts)
-- that the barcode endpoints AND the product form take.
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
-- Duplicates ACROSS tables (a product and a variant) and UPC-A ↔ EAN-13
-- twins do not abort this migration (no index covers them), but run
-- `node scripts/ops/check-barcode-duplicates.cjs` BEFORE deploying: it lists
-- them as well as the in-table duplicates that WOULD abort it.
--
-- Lock: DROP INDEX takes an ACCESS EXCLUSIVE lock on its table and, inside
-- this single transaction (Prisma runs the file in one; no CONCURRENTLY), it
-- is held until COMMIT — so READS of products / variants wait too, not only
-- writes, for the whole migration (the duplicate pre-flight and both CREATE
-- UNIQUE INDEX builds, which also take SHARE). Deploy at a quiet moment;
-- lock_timeout makes the migration fail fast instead of queueing behind a
-- long transaction (and every later query queueing behind it).
--
-- Failed deploy runbook:
--   npx prisma migrate resolve --rolled-back 20261219000000_product_barcode_assignment
--   (after fixing the cause; nothing is left half-applied: one transaction).
--
-- Rollback (manual) — one transaction, same ACCESS EXCLUSIVE caveat:
--   BEGIN;
--   DROP INDEX IF EXISTS "products_tenantId_barcode_key";
--   DROP INDEX IF EXISTS "variants_tenantId_barcode_key";
--   CREATE INDEX IF NOT EXISTS "products_tenantId_barcode_idx" ON "products"("tenantId", "barcode");
--   CREATE INDEX IF NOT EXISTS "variants_tenantId_barcode_idx" ON "variants"("tenantId", "barcode");
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261219000000_product_barcode_assignment';
--   COMMIT;
--   Without the DELETE, Prisma still records the migration as applied and the
--   next `prisma migrate deploy` would skip it (the indexes would never come
--   back). `prisma migrate resolve --rolled-back` cannot replace the DELETE
--   here: it only accepts a FAILED migration (see the runbook above).
--   Roll the code back too: the release relies on the unique indexes.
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
