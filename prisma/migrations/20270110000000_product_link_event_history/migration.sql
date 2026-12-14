-- linked-products / T12 (doc 75 §8, §8.1) — the link history of a product
-- (GET /products/:id/link-history): every product_link_events row names the
-- product on each side, the excluded keys, the warnings and the error code.
--
--   1. "sourceProductId" / "targetProductId": nullable TEXT, plain ids with
--      NO foreign key on purpose: the history of a product survives the
--      deletion of the other product (and of its own). Null on a side
--      without a product (a copy that was not created) and on every row
--      written before this migration.
--   2. "excludedKeys" (APPLY: the target's excludeChanges), "warnings"
--      (COST_NOT_COPIED / IMAGES_NOT_COPIED), both TEXT[] DEFAULT '{}' like
--      "fields"; "code" (the code of a SKIPPED VALIDATION), nullable TEXT.
--   3. Indexes (sourceTenantId, sourceProductId, createdAt DESC, id DESC)
--      and (targetTenantId, targetProductId, createdAt DESC, id DESC): the
--      two sides of a product's history, newest first, read as a UNION.
--
-- Additive only: nullable columns / constant defaults (no table rewrite on
-- PostgreSQL 11+), no backfill — older rows keep null product ids and are
-- shown through their groupId (doc 75 §8.1, last bullet). The index builds
-- take a SHARE lock on product_link_events (audit rows only; dev holds a
-- handful of rows).
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270110000000_product_link_event_history
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; the new columns' data is
-- lost — the rows themselves stay):
--   DROP INDEX "product_link_events_source_history_idx";
--   DROP INDEX "product_link_events_target_history_idx";
--   ALTER TABLE "product_link_events" DROP COLUMN "sourceProductId",
--     DROP COLUMN "targetProductId", DROP COLUMN "excludedKeys",
--     DROP COLUMN "warnings", DROP COLUMN "code";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270110000000_product_link_event_history';
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "product_link_events" ADD COLUMN "sourceProductId" TEXT,
ADD COLUMN "targetProductId" TEXT,
ADD COLUMN "excludedKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "warnings" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "code" TEXT;

-- CreateIndex
CREATE INDEX "product_link_events_source_history_idx" ON "product_link_events"("sourceTenantId", "sourceProductId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "product_link_events_target_history_idx" ON "product_link_events"("targetTenantId", "targetProductId", "createdAt" DESC, "id" DESC);
