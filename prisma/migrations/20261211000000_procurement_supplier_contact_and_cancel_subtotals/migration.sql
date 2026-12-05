-- D29: optional supplier contact data (additive, nullable).
ALTER TABLE "procurement_suppliers" ADD COLUMN "contactName" TEXT;
ALTER TABLE "procurement_suppliers" ADD COLUMN "phone" TEXT;
ALTER TABLE "procurement_suppliers" ADD COLUMN "email" TEXT;

-- COMPRAS-03 backfill: orders cancelled from DRAFT before this fix stored no
-- subtotals. The CANCEL audit's beforeSnapshot is the last saved DRAFT wire
-- response; freeze its lineSubtotals (the amounts the order showed). Rows
-- cancelled after confirmation already have a snapshot and are untouched.
UPDATE "procurement_purchase_orders" o
SET "lineSubtotalsSnapshot" = a."beforeSnapshot"->'lineSubtotals'
FROM "procurement_purchase_order_audits" a
WHERE a."tenantId" = o."tenantId"
  AND a."orderId" = o."id"
  AND a."operation" = 'CANCEL'
  AND a."orderVersion" = o."version"
  AND o."status" = 'CANCELLED'
  AND o."confirmedAt" IS NULL
  AND o."lineSubtotalsSnapshot" IS NULL
  AND jsonb_typeof(a."beforeSnapshot"->'lineSubtotals') = 'array';
