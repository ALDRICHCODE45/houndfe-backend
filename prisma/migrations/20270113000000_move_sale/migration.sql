-- move-sale / T1 (doc 79 §1, §5, §6; S1, S4, S7, S8) — move a sale to
-- another sucursal, phase 1: the model only (no move is written yet).
--
--   1. "SaleStatus" + MOVED: the origin sale of a move (read-only, out of
--      the origin totals). The GENERATED column "sales"."openDebtCents"
--      (CASE WHEN status = 'CANCELED' THEN 0 ELSE "debtCents" END) is NOT
--      touched (it would rewrite the table): only fully paid sales move, so
--      a MOVED sale has "debtCents" = 0 and therefore "openDebtCents" = 0.
--      CHECK "sales_moved_no_debt_chk" makes that a database fact (NOT
--      VALID: no row is MOVED yet, so it holds; no scan under the lock).
--   2. "StockMovementType" + SALE_MOVE_RETURN (units back to the origin) and
--      SALE_MOVE_SALE (units out of the destination; may go negative).
--   3. "CashMovementKind" + SALE_MOVED_OUT (negative) and SALE_MOVED_IN
--      (positive), any non-CREDIT method ("cash_movements_method_not_credit"
--      already rejects CREDIT for every kind). "cash_movements_delta_direction"
--      is recreated with the two new branches; the six existing branches are
--      verbatim and it still forbids a zero delta (no branch accepts 0).
--   4. "cash_movements"."afterClose" BOOLEAN NULL DEFAULT false: a
--      correction booked after its session was closed. Only SALE_MOVED_OUT
--      may carry true (CHECK "cash_movements_after_close_kind").
--   5. Table "sale_moves": one row per move, two tenants. NOT tenant-scoped
--      (no "tenantId"; not in TENANT_SCOPED_MODELS): readers and writers
--      name both tenants explicitly. Composite FKs (tenant, id) to "sales"
--      and "cash_sessions" so a sale / session of another sucursal can never
--      be referenced. "originSaleId" unique (a sale moves once),
--      "targetSaleId" unique and NULL until the move commits,
--      ("originTenantId", "idempotencyKey") unique. CHECKs: different
--      tenants, reason 3–500 characters.
--
-- The new enum labels are not USED in this transaction: every CHECK
-- compares them as text ("kind"::text / "status"::text), which needs no
-- committed label (the 20261218000000_driver_cash_custody pattern).
--
-- Locking: dropping / adding the cash_movements CHECKs and the sales CHECK
-- take an ACCESS EXCLUSIVE lock held until COMMIT. Every new or recreated
-- CHECK is NOT VALID, so nothing is scanned under the lock: every existing
-- cash_movements row satisfied the previous (stricter) direction CHECK and
-- has "afterClose" = false (the column default), and no sale is MOVED yet.
-- "afterClose" is a metadata-only ADD COLUMN (constant default). The new
-- FKs point FROM the new (empty) table. `lock_timeout` makes every DDL fail
-- fast instead of queueing POS writes behind it. Deploy in a quiet window.
--
-- Failed deploy: fix the cause, then
--   npx prisma migrate resolve --rolled-back 20270113000000_move_sale
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; loses every move record —
-- export "sale_moves" first if any row exists, and only after checking that
-- no sale is MOVED, no stock movement is SALE_MOVE_* and no cash movement is
-- SALE_MOVED_*):
--   DROP TABLE "sale_moves";
--   ALTER TABLE "cash_movements" DROP CONSTRAINT "cash_movements_after_close_kind",
--     DROP COLUMN "afterClose";
--   ALTER TABLE "sales" DROP CONSTRAINT "sales_moved_no_debt_chk";
--   -- restore the six-branch "cash_movements_delta_direction" CHECK of
--   -- 20261218000000_driver_cash_custody. Enum labels cannot be dropped
--   -- (unused labels are harmless).
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270113000000_move_sale';
SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "SaleStatus" ADD VALUE IF NOT EXISTS 'MOVED';

-- AlterEnum
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'SALE_MOVE_RETURN';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'SALE_MOVE_SALE';

-- AlterEnum
ALTER TYPE "CashMovementKind" ADD VALUE IF NOT EXISTS 'SALE_MOVED_OUT';
ALTER TYPE "CashMovementKind" ADD VALUE IF NOT EXISTS 'SALE_MOVED_IN';

-- A MOVED sale carries no debt (so its generated "openDebtCents" is 0).
ALTER TABLE "sales" ADD CONSTRAINT "sales_moved_no_debt_chk"
  CHECK ("status"::text <> 'MOVED' OR "debtCents" = 0) NOT VALID;

-- AlterTable
ALTER TABLE "cash_movements" ADD COLUMN "afterClose" BOOLEAN DEFAULT false;

-- CheckConstraint (recreated with the two move branches)
ALTER TABLE "cash_movements" DROP CONSTRAINT "cash_movements_delta_direction";
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_delta_direction" CHECK (
    ("kind" = 'SALE_PAYMENT' AND "deltaCents" > 0)
    OR ("kind" = 'SALE_CHANGE' AND "deltaCents" < 0)
    OR ("kind" = 'REFUND_SETTLEMENT' AND "deltaCents" < 0)
    OR ("kind" = 'CASH_IN' AND "deltaCents" > 0)
    OR ("kind" = 'CASH_OUT' AND "deltaCents" < 0)
    OR ("kind"::text = 'DRIVER_HANDOVER' AND "deltaCents" > 0)
    OR ("kind"::text = 'SALE_MOVED_OUT' AND "deltaCents" < 0)
    OR ("kind"::text = 'SALE_MOVED_IN' AND "deltaCents" > 0)
) NOT VALID;

-- Only a moved sale's origin correction may be booked after the close.
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_after_close_kind"
  CHECK ("afterClose" IS NOT TRUE OR "kind"::text = 'SALE_MOVED_OUT') NOT VALID;

-- CreateTable
CREATE TABLE "sale_moves" (
    "id" TEXT NOT NULL,
    "originTenantId" TEXT NOT NULL,
    "originSaleId" TEXT NOT NULL,
    "targetTenantId" TEXT NOT NULL,
    "targetSaleId" TEXT,
    "reason" TEXT NOT NULL,
    "movedById" TEXT NOT NULL,
    "movedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "originCashSessionId" TEXT,
    "originSessionClosed" BOOLEAN NOT NULL DEFAULT false,
    "targetCashSessionId" TEXT NOT NULL,
    "resolutionsJson" JSONB NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_moves_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sale_moves_tenants_chk" CHECK ("originTenantId" <> "targetTenantId"),
    CONSTRAINT "sale_moves_reason_chk" CHECK (char_length(btrim("reason")) BETWEEN 3 AND 500)
);

-- CreateIndex
CREATE UNIQUE INDEX "sale_moves_originSaleId_key" ON "sale_moves"("originSaleId");

-- CreateIndex
CREATE UNIQUE INDEX "sale_moves_targetSaleId_key" ON "sale_moves"("targetSaleId");

-- CreateIndex
CREATE UNIQUE INDEX "sale_moves_originTenantId_idempotencyKey_key" ON "sale_moves"("originTenantId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "sale_moves_originTenantId_movedAt_idx" ON "sale_moves"("originTenantId", "movedAt");

-- CreateIndex
CREATE INDEX "sale_moves_targetTenantId_movedAt_idx" ON "sale_moves"("targetTenantId", "movedAt");

-- CreateIndex
CREATE INDEX "sale_moves_movedById_idx" ON "sale_moves"("movedById");

-- AddForeignKey
ALTER TABLE "sale_moves" ADD CONSTRAINT "sale_moves_originTenantId_fkey" FOREIGN KEY ("originTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_moves" ADD CONSTRAINT "sale_moves_targetTenantId_fkey" FOREIGN KEY ("targetTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_moves" ADD CONSTRAINT "sale_moves_originTenantId_originSaleId_fkey" FOREIGN KEY ("originTenantId", "originSaleId") REFERENCES "sales"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_moves" ADD CONSTRAINT "sale_moves_targetTenantId_targetSaleId_fkey" FOREIGN KEY ("targetTenantId", "targetSaleId") REFERENCES "sales"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_moves" ADD CONSTRAINT "sale_moves_originTenantId_originCashSessionId_fkey" FOREIGN KEY ("originTenantId", "originCashSessionId") REFERENCES "cash_sessions"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_moves" ADD CONSTRAINT "sale_moves_targetTenantId_targetCashSessionId_fkey" FOREIGN KEY ("targetTenantId", "targetCashSessionId") REFERENCES "cash_sessions"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_moves" ADD CONSTRAINT "sale_moves_movedById_fkey" FOREIGN KEY ("movedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
