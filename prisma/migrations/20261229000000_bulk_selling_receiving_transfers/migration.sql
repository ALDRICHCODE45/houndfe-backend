-- bulk-selling / T3 (S7): purchase receipts and branch transfers of bulk
-- («granel») products. Additive only: every existing line keeps
-- quantityScale = 1 unless its stock movements prove otherwise.
--
--   quantityScale   snapshot of the product scale when the line was written
--                   (1000 = quantity, lots and over-receipt in grams /
--                   millilitres). Reversals, recalls and shortage returns
--                   read it to give back exactly what entered / left.
--
-- Backfill: a receipt / transfer line written before this migration for a
-- product that was already bulk wrote stock movements stamped with scale
-- 1000; the line takes that scale so its reversal stays consistent.
--
-- Rollback (manual): drop the two constraints and the two columns below.

ALTER TABLE "procurement_goods_receipt_lines"
  ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "procurement_goods_receipt_lines"
  ADD CONSTRAINT "gr_line_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000));

UPDATE "procurement_goods_receipt_lines" l
SET "quantityScale" = 1000
WHERE EXISTS (
  SELECT 1 FROM "stock_movements" m
  WHERE m."tenantId" = l."tenantId"
    AND m."groupType" = 'PURCHASE_RECEIPT'
    AND m."groupId" = l."receiptId"
    AND m."type" = 'PURCHASE_RECEIPT'
    AND m."productId" = l."productId"
    AND m."quantityScale" = 1000);

ALTER TABLE "branch_transfer_lines"
  ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "branch_transfer_lines"
  ADD CONSTRAINT "bt_line_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000));

UPDATE "branch_transfer_lines" l
SET "quantityScale" = 1000
FROM "branch_transfers" t
WHERE t."id" = l."transferId"
  AND (
    EXISTS (
      SELECT 1 FROM "stock_movements" m
      WHERE m."tenantId" = t."sourceTenantId"
        AND m."groupType" = 'TRANSFER'
        AND m."groupId" = t."id"
        AND m."type" = 'TRANSFER_OUT'
        AND m."productId" = l."sourceProductId"
        AND m."quantityScale" = 1000)
    OR (t."status" = 'DRAFT' AND EXISTS (
      SELECT 1 FROM "products" p
      WHERE p."id" = l."sourceProductId" AND p."quantityScale" = 1000)));
