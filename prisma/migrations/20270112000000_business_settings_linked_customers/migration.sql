-- linked-customers / T12 (doc 76 §9.4, S6) — the business-wide settings row
-- (shared credit / shared store credit across linked customers) and its
-- append-only audit.
--
--   1. "business_settings": ONE row for the whole business (every
--      sucursal), id 'default'. CHECK "id" = 'default' makes a second row
--      impossible. "sharedStoreCredit" / "sharedCredit" default false (by
--      default everything stays per sucursal). "updatedById" FK users ON
--      DELETE SET NULL (attribution only). The row is inserted here, with
--      both flags off; readers also treat a missing row as both off.
--   2. "business_settings_events": audit, one row per change (who, when,
--      before, after). "key" names the settings group ('linked-customers'),
--      "before" / "after" its flags as JSON. Actor RESTRICT (audit
--      evidence, same as customer_link_events). Index (key, createdAt DESC).
--
-- Not tenant-scoped (no tenantId): the models are NOT in
-- TENANT_SCOPED_MODELS.
--
-- Additive only: two new tables and one row; no existing row or column is
-- rewritten. Every new FK points from a new table, so "users" only takes a
-- SHARE ROW EXCLUSIVE lock for the validation of an (almost) empty table.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270112000000_business_settings_linked_customers
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; the switches and their audit
-- are lost — export them first if they matter):
--   DROP TABLE "business_settings_events";
--   DROP TABLE "business_settings";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270112000000_business_settings_linked_customers';
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "business_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "sharedStoreCredit" BOOLEAN NOT NULL DEFAULT false,
    "sharedCredit" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedById" TEXT,

    CONSTRAINT "business_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "business_settings_single_row_check" CHECK ("id" = 'default')
);

-- CreateTable
CREATE TABLE "business_settings_events" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "business_settings_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "business_settings_events_key_createdAt_idx" ON "business_settings_events"("key", "createdAt" DESC);

-- AddForeignKey
ALTER TABLE "business_settings" ADD CONSTRAINT "business_settings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_settings_events" ADD CONSTRAINT "business_settings_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The one row, both switches off (doc 76 §9.2: by default per sucursal).
INSERT INTO "business_settings" ("id", "sharedStoreCredit", "sharedCredit")
VALUES ('default', false, false)
ON CONFLICT ("id") DO NOTHING;
