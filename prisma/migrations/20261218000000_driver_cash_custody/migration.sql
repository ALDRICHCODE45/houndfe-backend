-- audit-decisions-r2 / T7 (S9, owner L4) — «Efectivo del repartidor sin
-- caja»: driver cash custody ledger and driver → cashier handover.
--
--   CashMovementKind        + DRIVER_HANDOVER (positive CASH into the
--                             receiving cashier's OPEN session)
--   cash_movements_delta_direction  recreated with the DRIVER_HANDOVER branch
--   driver_cash_custody     one row per CASH sale payment a driver collected
--                           at a route stop without a cash session
--   driver_cash_handovers   driver → cashier handover (declared vs received)
--
-- Additive, hand-written. No existing row is touched. The new enum label is
-- not USED in this transaction: the CHECK compares it as text
-- ("kind"::text), which needs no committed enum value. The five existing
-- branches are recreated verbatim.
--
-- Locking (verify LOW-1, review R3-002): dropping and re-adding the CHECK
-- takes an ACCESS EXCLUSIVE lock on cash_movements, and the ADD scans every
-- existing row. Prisma runs this file in ONE transaction, so that lock is
-- held until COMMIT: POS writes and reads on cash_movements wait for the
-- whole migration (a NOT VALID + VALIDATE split would not release it earlier
-- either, so the CHECK is a plain ADD CONSTRAINT).
-- `lock_timeout` is the only protection: every DDL fails fast instead of
-- queueing behind a long transaction on cash_movements (and making new POS
-- writes queue behind it). The 20261111100000 pattern. Deploy in a
-- low-traffic window.
--
-- Failed deploy (review R4-002): if any statement fails (for example the
-- lock_timeout above), the transaction rolls back and nothing is applied, but
-- Prisma records the migration as FAILED and every later `prisma migrate
-- deploy` refuses to run (P3009) until an operator marks it rolled back:
--   npx prisma migrate resolve --rolled-back 20261218000000_driver_cash_custody
-- then re-runs `npx prisma migrate deploy` (in a quieter moment if the lock
-- timed out).
--
-- Shortfall (owner L21, «El faltante sigue en manos del repartidor»): a
-- custody row is either a COLLECTION (one CASH sale payment collected at a
-- stop) or a SHORTFALL. When a cashier receives less than the handover's
-- expected total, every claimed entry is still HANDED_OVER (the handover took
-- them), and the uncovered part (expected − received) is re-opened as new
-- IN_HANDS SHORTFALL rows with the same driver/route/stop/sale, linked to the
-- handover that produced them (`originHandoverId`) and to the entry they
-- remain from (`sourceEntryId`, unique: one remainder per entry). So for every
-- received handover: receivedCents + Σ its SHORTFALL rows = expectedCents
-- (when received ≤ expected), and the existing IN_HANDS reads (driver
-- balance, manager list, route pendingCashCents) keep showing the debt.
--
-- User FKs are RESTRICT on purpose (review R3-002): money custody must keep
-- who held it and who received it; a user with custody or handover history
-- cannot be hard-deleted (deactivate instead).
--
-- Rollback (manual; loses every custody row and driver handover):
--   DROP TABLE "driver_cash_custody";
--   DROP TABLE "driver_cash_handovers";
--   DROP TYPE "DriverCashCustodyStatus";
--   DROP TYPE "DriverCashCustodyKind";
--   DROP TYPE "DriverCashHandoverStatus";
--   -- after checking that no cash_movements row has kind DRIVER_HANDOVER,
--   -- restore the five-branch cash_movements_delta_direction CHECK. The enum
--   -- label itself cannot be dropped (unused labels are harmless).

SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "CashMovementKind" ADD VALUE IF NOT EXISTS 'DRIVER_HANDOVER';

-- CheckConstraint (recreated with the new branch)
ALTER TABLE "cash_movements" DROP CONSTRAINT "cash_movements_delta_direction";
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_delta_direction" CHECK (
    ("kind" = 'SALE_PAYMENT' AND "deltaCents" > 0)
    OR ("kind" = 'SALE_CHANGE' AND "deltaCents" < 0)
    OR ("kind" = 'REFUND_SETTLEMENT' AND "deltaCents" < 0)
    OR ("kind" = 'CASH_IN' AND "deltaCents" > 0)
    OR ("kind" = 'CASH_OUT' AND "deltaCents" < 0)
    OR ("kind"::text = 'DRIVER_HANDOVER' AND "deltaCents" > 0)
);

-- CreateEnum
CREATE TYPE "DriverCashCustodyStatus" AS ENUM ('IN_HANDS', 'HANDED_OVER');

-- CreateEnum
CREATE TYPE "DriverCashCustodyKind" AS ENUM ('COLLECTION', 'SHORTFALL');

-- CreateEnum
CREATE TYPE "DriverCashHandoverStatus" AS ENUM ('PENDING', 'RECEIVED');

-- CreateTable
CREATE TABLE "driver_cash_handovers" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "driverUserId" TEXT NOT NULL,
    "status" "DriverCashHandoverStatus" NOT NULL DEFAULT 'PENDING',
    "expectedCents" INTEGER NOT NULL,
    "declaredCents" INTEGER NOT NULL,
    "receivedCents" INTEGER,
    "cashSessionId" TEXT,
    "receivedByUserId" TEXT,
    "notes" TEXT,
    "receiptNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receivedAt" TIMESTAMP(3),

    CONSTRAINT "driver_cash_handovers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "driver_cash_handovers_amounts_nonnegative" CHECK (
        "expectedCents" > 0
        AND "declaredCents" >= 0
        AND ("receivedCents" IS NULL OR "receivedCents" >= 0)
    ),
    -- RECEIVED ⇔ the receipt columns are all set.
    CONSTRAINT "driver_cash_handovers_receipt_complete" CHECK (
        ("status" = 'PENDING'
            AND "receivedCents" IS NULL AND "cashSessionId" IS NULL
            AND "receivedByUserId" IS NULL AND "receivedAt" IS NULL)
        OR ("status" = 'RECEIVED'
            AND "receivedCents" IS NOT NULL AND "cashSessionId" IS NOT NULL
            AND "receivedByUserId" IS NOT NULL AND "receivedAt" IS NOT NULL)
    )
);

-- CreateTable
CREATE TABLE "driver_cash_custody" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "driverUserId" TEXT NOT NULL,
    "routeId" TEXT NOT NULL,
    "stopId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "kind" "DriverCashCustodyKind" NOT NULL DEFAULT 'COLLECTION',
    "salePaymentId" TEXT,
    "originHandoverId" TEXT,
    "sourceEntryId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "status" "DriverCashCustodyStatus" NOT NULL DEFAULT 'IN_HANDS',
    "handoverId" TEXT,
    "collectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "handedOverAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "driver_cash_custody_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "driver_cash_custody_amount_positive" CHECK ("amountCents" > 0),
    -- COLLECTION = one CASH sale payment; SHORTFALL = the uncovered part of a
    -- received handover (owner L21), linked to it and to its source entry.
    CONSTRAINT "driver_cash_custody_kind_shape" CHECK (
        ("kind" = 'COLLECTION' AND "salePaymentId" IS NOT NULL
            AND "originHandoverId" IS NULL AND "sourceEntryId" IS NULL)
        OR ("kind" = 'SHORTFALL' AND "salePaymentId" IS NULL
            AND "originHandoverId" IS NOT NULL AND "sourceEntryId" IS NOT NULL)
    ),
    -- HANDED_OVER ⇔ a handover took it and stamped the instant.
    CONSTRAINT "driver_cash_custody_handed_over_complete" CHECK (
        ("status" = 'IN_HANDS' AND "handedOverAt" IS NULL)
        OR ("status" = 'HANDED_OVER' AND "handoverId" IS NOT NULL
            AND "handedOverAt" IS NOT NULL)
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "driver_cash_custody_salePaymentId_key" ON "driver_cash_custody"("salePaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "driver_cash_custody_sourceEntryId_key" ON "driver_cash_custody"("sourceEntryId");

-- CreateIndex
CREATE INDEX "driver_cash_custody_tenantId_originHandoverId_idx" ON "driver_cash_custody"("tenantId", "originHandoverId");

-- CreateIndex
CREATE INDEX "driver_cash_custody_tenantId_status_driverUserId_idx" ON "driver_cash_custody"("tenantId", "status", "driverUserId");

-- CreateIndex
CREATE INDEX "driver_cash_custody_tenantId_routeId_status_idx" ON "driver_cash_custody"("tenantId", "routeId", "status");

-- CreateIndex
CREATE INDEX "driver_cash_custody_tenantId_handoverId_idx" ON "driver_cash_custody"("tenantId", "handoverId");

-- CreateIndex
CREATE UNIQUE INDEX "driver_cash_handovers_tenantId_id_key" ON "driver_cash_handovers"("tenantId", "id");

-- CreateIndex
CREATE INDEX "driver_cash_handovers_tenantId_status_createdAt_idx" ON "driver_cash_handovers"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "driver_cash_handovers_tenantId_status_receivedAt_idx" ON "driver_cash_handovers"("tenantId", "status", "receivedAt");

-- CreateIndex
CREATE INDEX "driver_cash_handovers_tenantId_driverUserId_idx" ON "driver_cash_handovers"("tenantId", "driverUserId");

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_driverUserId_fkey" FOREIGN KEY ("driverUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_routeId_fkey" FOREIGN KEY ("routeId") REFERENCES "delivery_routes"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_stopId_fkey" FOREIGN KEY ("stopId") REFERENCES "delivery_route_stops"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_salePaymentId_fkey" FOREIGN KEY ("salePaymentId") REFERENCES "sale_payments"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_tenantId_handoverId_fkey" FOREIGN KEY ("tenantId", "handoverId") REFERENCES "driver_cash_handovers"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_tenantId_originHandoverId_fkey" FOREIGN KEY ("tenantId", "originHandoverId") REFERENCES "driver_cash_handovers"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_custody" ADD CONSTRAINT "driver_cash_custody_sourceEntryId_fkey" FOREIGN KEY ("sourceEntryId") REFERENCES "driver_cash_custody"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_handovers" ADD CONSTRAINT "driver_cash_handovers_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_handovers" ADD CONSTRAINT "driver_cash_handovers_driverUserId_fkey" FOREIGN KEY ("driverUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_handovers" ADD CONSTRAINT "driver_cash_handovers_receivedByUserId_fkey" FOREIGN KEY ("receivedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_cash_handovers" ADD CONSTRAINT "driver_cash_handovers_tenantId_cashSessionId_fkey" FOREIGN KEY ("tenantId", "cashSessionId") REFERENCES "cash_sessions"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
