-- branch-transfers zero receive (doc 71 §10.2). Relaxing only, no backfill.
--
-- A line received with 0 units no longer names a destination product: the
-- receipt ignores any destination sent for it (no copy, no link, no
-- TRANSFER_IN) and stores destinationProductId / VariantId / Name as null.
-- The product requirement now applies only when receivedQuantity > 0; a 0
-- line keeps accepting the rows written before this migration (product set).
-- Every row valid under the old rule stays valid.
--
-- Rollback (manual, only while no 0 line has a null destinationProductId):
-- drop the constraint and re-add the T2 rule from
-- 20261224000200_branch_transfer_receive.

ALTER TABLE "branch_transfer_lines"
  DROP CONSTRAINT "bt_line_received_check",
  ADD CONSTRAINT "bt_line_received_check" CHECK (
    ("receivedQuantity" IS NULL AND "destinationProductId" IS NULL AND "destinationVariantId" IS NULL)
    OR ("receivedQuantity" > 0 AND "destinationProductId" IS NOT NULL)
    OR ("receivedQuantity" = 0 AND ("destinationProductId" IS NOT NULL OR "destinationVariantId" IS NULL)));
