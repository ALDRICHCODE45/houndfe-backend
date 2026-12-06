-- audit-decisions-r2 / T6 (S8) — per-sucursal work calendar for vacation /
-- time-off day counting.
--
--   tenant_work_calendars  one optional row per tenant; no row = defaults
--                          (Monday–Friday, no company rest days). LFT art. 74
--                          holidays are computed in code and always apply.
--
-- Additive only, hand-written: one new empty table, no change to an existing
-- table, no backfill.
--
-- Rollback (manual; drops every configured calendar, counting returns to
-- the Monday–Friday default):
--   DROP TABLE "tenant_work_calendars";

-- CreateTable
CREATE TABLE "tenant_work_calendars" (
    "tenantId" TEXT NOT NULL,
    "workingDays" INTEGER[],
    "companyRestDays" JSONB NOT NULL DEFAULT '[]',
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenant_work_calendars_pkey" PRIMARY KEY ("tenantId"),
    -- ISO weekdays 1 (Monday) … 7 (Sunday), at least one.
    CONSTRAINT "tenant_work_calendars_working_days_range" CHECK (
        cardinality("workingDays") BETWEEN 1 AND 7
        AND "workingDays" <@ ARRAY[1, 2, 3, 4, 5, 6, 7]
    ),
    CONSTRAINT "tenant_work_calendars_rest_days_array" CHECK (
        jsonb_typeof("companyRestDays") = 'array'
    )
);

-- AddForeignKey
ALTER TABLE "tenant_work_calendars" ADD CONSTRAINT "tenant_work_calendars_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
