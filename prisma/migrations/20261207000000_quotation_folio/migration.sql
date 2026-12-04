-- global-search T1 (S5): quotation folio `C-YYYYMM-NNNNNN`.
--
-- Owner decision (2026-12-04): «Sí, folio propio (p. ej. C-202612-000045).
-- Numeración por sucursal y mes, como las ventas. Se ve en el PDF y en la
-- lista, y sirve para buscar. Las cotizaciones existentes reciben folio por
-- orden de creación.»
--
-- Additive only:
--   1. "quotations"."folio" TEXT NULL (nullable so legacy rows can be
--      backfilled; the application sets it on every create).
--   2. "quotation_folio_counters" (tenantId, period YYYYMM, lastNumber) —
--      same shape as "sale_folio_counters", separate sequence.
--   3. BACKFILL: every quotation with a NULL folio gets one, numbered per
--      tenant and month in ("createdAt", "id") order. The month is
--      to_char("createdAt", 'YYYYMM') on the UTC-stored timestamp, i.e. the
--      UTC month — the same clock the sale folio uses (getUTCMonth). The
--      numbering continues after the highest folio that already exists for
--      that tenant/month, so a re-run (or rows created by the new code before
--      the backfill) never collide.
--   4. Counters seeded to the highest number per tenant/month
--      (GREATEST with any existing counter), so new folios continue after the
--      backfill.
--   5. UNIQUE ("tenantId", "folio") — also the lookup index for exact /
--      prefix folio search (NULLs never collide).
--
-- Idempotent: every DDL statement is guarded (IF NOT EXISTS / catalog
-- check), the backfill only touches NULL folios and the counter seed uses
-- GREATEST, so re-running it is a no-op.
--
-- Rollback (manual; drops the folios — the PDF/list fall back to the short
-- COT- id only if the application is rolled back too):
--   DROP INDEX IF EXISTS "quotations_tenantId_folio_key";
--   ALTER TABLE "quotations" DROP COLUMN IF EXISTS "folio";
--   DROP TABLE IF EXISTS "quotation_folio_counters";

-- AlterTable
ALTER TABLE "quotations" ADD COLUMN IF NOT EXISTS "folio" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "quotation_folio_counters" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quotation_folio_counters_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "quotation_folio_counters_tenantId_period_key" ON "quotation_folio_counters"("tenantId", "period");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "quotation_folio_counters_tenantId_idx" ON "quotation_folio_counters"("tenantId");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'quotation_folio_counters_tenantId_fkey'
  ) THEN
    ALTER TABLE "quotation_folio_counters" ADD CONSTRAINT "quotation_folio_counters_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill: number NULL-folio quotations per tenant + UTC month by creation
-- order, continuing after the highest existing folio of that tenant/month.
WITH existing AS (
    SELECT "tenantId",
           substring("folio" FROM 3 FOR 6) AS period,
           MAX(substring("folio" FROM 10)::INTEGER) AS max_number
    FROM "quotations"
    WHERE "folio" ~ '^C-[0-9]{6}-[0-9]{6,}$'
    GROUP BY "tenantId", substring("folio" FROM 3 FOR 6)
),
numbered AS (
    SELECT q."id",
           q."tenantId",
           to_char(q."createdAt", 'YYYYMM') AS period,
           ROW_NUMBER() OVER (
               PARTITION BY q."tenantId", to_char(q."createdAt", 'YYYYMM')
               ORDER BY q."createdAt" ASC, q."id" ASC
           ) AS rn
    FROM "quotations" q
    WHERE q."folio" IS NULL
)
UPDATE "quotations" AS target
SET "folio" = 'C-' || n.period || '-' ||
              lpad((COALESCE(e.max_number, 0) + n.rn)::TEXT, 6, '0')
FROM numbered n
LEFT JOIN existing e
       ON e."tenantId" = n."tenantId" AND e.period = n.period
WHERE target."id" = n."id"
  AND target."folio" IS NULL;

-- Seed the counters so new folios continue after the backfill.
INSERT INTO "quotation_folio_counters" ("id", "tenantId", "period", "lastNumber", "updatedAt")
SELECT gen_random_uuid()::TEXT,
       "tenantId",
       substring("folio" FROM 3 FOR 6),
       MAX(substring("folio" FROM 10)::INTEGER),
       CURRENT_TIMESTAMP
FROM "quotations"
WHERE "folio" ~ '^C-[0-9]{6}-[0-9]{6,}$'
GROUP BY "tenantId", substring("folio" FROM 3 FOR 6)
ON CONFLICT ("tenantId", "period") DO UPDATE
SET "lastNumber" = GREATEST("quotation_folio_counters"."lastNumber", EXCLUDED."lastNumber"),
    "updatedAt" = CURRENT_TIMESTAMP;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "quotations_tenantId_folio_key" ON "quotations"("tenantId", "folio");
