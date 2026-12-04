-- pos-sale-ux-fixes / S4 — persisted «priced from the default list» marker on
-- POS sale lines (the S3 fallback), exposed on DRAFT responses as
-- `items[].priceFallback`.
--
-- Additive only, hand-written: two nullable columns on "sale_items" (every
-- existing row reads NULL = priced normally; metadata-only ADD COLUMN, no
-- rewrite, no backfill), their indexes (serve the SET NULL cascade when a
-- global list is deleted) and two FKs to "global_price_lists" ON DELETE SET
-- NULL. The FK validation scans "sale_items" once (all NULL); the index builds
-- block writes on "sale_items" for their duration — run at low traffic.
--
-- Rollback (manual):
--   DROP INDEX "sale_items_priceFallbackRequestedListId_idx";
--   DROP INDEX "sale_items_priceFallbackUsedListId_idx";
--   ALTER TABLE "sale_items"
--     DROP CONSTRAINT "sale_items_priceFallbackRequestedListId_fkey",
--     DROP CONSTRAINT "sale_items_priceFallbackUsedListId_fkey",
--     DROP COLUMN "priceFallbackRequestedListId",
--     DROP COLUMN "priceFallbackUsedListId";

-- AlterTable
ALTER TABLE "sale_items" ADD COLUMN     "priceFallbackRequestedListId" TEXT,
ADD COLUMN     "priceFallbackUsedListId" TEXT;

-- CreateIndex
CREATE INDEX "sale_items_priceFallbackRequestedListId_idx" ON "sale_items"("priceFallbackRequestedListId");

-- CreateIndex
CREATE INDEX "sale_items_priceFallbackUsedListId_idx" ON "sale_items"("priceFallbackUsedListId");

-- AddForeignKey
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_priceFallbackRequestedListId_fkey" FOREIGN KEY ("priceFallbackRequestedListId") REFERENCES "global_price_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_priceFallbackUsedListId_fkey" FOREIGN KEY ("priceFallbackUsedListId") REFERENCES "global_price_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE;
