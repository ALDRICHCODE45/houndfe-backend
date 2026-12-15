-- move-user-customer / T7 (doc 80 §4) — moving a customer to another
-- sucursal: the trail table and the «moved» marks.
--
-- Additive only: one new table and four nullable columns (no default, no
-- backfill, no data rewrite):
--   customers."movedToTenantId" / "movedToCustomerId" / "movedAt"
--       set together with "archivedAt" by POST /customers/:id/move; the
--       origin customer cannot be sold to anymore (409 CUSTOMER_MOVED)
--   quotations."cancelNote"
--       «Movida a Norte — C-…» on the quotation the move cancelled
--   customer_moves
--       unique ("fromTenantId", "idempotencyKey")   idempotent replay
--       ("fromTenantId", "fromCustomerId", "movedAt") movedTo of the origin
--       ("toTenantId", "toCustomerId", "movedAt")     movedFrom of the target
--
-- SQL as printed by `prisma migrate diff` for these objects (the statements
-- of the new table and columns only; no unrelated drift was included).
--
-- Locking: ADD COLUMN without default is a catalog-only change (ACCESS
-- EXCLUSIVE, brief); CREATE TABLE plus FKs to "users" / "tenants" (SHARE ROW
-- EXCLUSIVE on them, brief, the new table is empty). `lock_timeout` fails
-- fast.
--
-- Failed deploy: fix the cause, then
--   npx prisma migrate resolve --rolled-back 20270115000000_customer_move
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code):
--   DROP TABLE "customer_moves";
--   ALTER TABLE "customers" DROP COLUMN "movedToTenantId",
--     DROP COLUMN "movedToCustomerId", DROP COLUMN "movedAt";
--   ALTER TABLE "quotations" DROP COLUMN "cancelNote";
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "movedAt" TIMESTAMP(3),
ADD COLUMN     "movedToCustomerId" TEXT,
ADD COLUMN     "movedToTenantId" TEXT;

-- AlterTable
ALTER TABLE "quotations" ADD COLUMN     "cancelNote" TEXT;

-- CreateTable
CREATE TABLE "customer_moves" (
    "id" TEXT NOT NULL,
    "fromTenantId" TEXT NOT NULL,
    "fromCustomerId" TEXT NOT NULL,
    "toTenantId" TEXT NOT NULL,
    "toCustomerId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "resultJson" JSONB NOT NULL,
    "movedById" TEXT NOT NULL,
    "movedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idempotencyKey" TEXT NOT NULL,

    CONSTRAINT "customer_moves_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "customer_moves_fromTenantId_fromCustomerId_movedAt_idx" ON "customer_moves"("fromTenantId", "fromCustomerId", "movedAt");

-- CreateIndex
CREATE INDEX "customer_moves_toTenantId_toCustomerId_movedAt_idx" ON "customer_moves"("toTenantId", "toCustomerId", "movedAt");

-- CreateIndex
CREATE INDEX "customer_moves_movedById_idx" ON "customer_moves"("movedById");

-- CreateIndex
CREATE UNIQUE INDEX "customer_moves_fromTenantId_idempotencyKey_key" ON "customer_moves"("fromTenantId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "customer_moves" ADD CONSTRAINT "customer_moves_fromTenantId_fkey" FOREIGN KEY ("fromTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_moves" ADD CONSTRAINT "customer_moves_toTenantId_fkey" FOREIGN KEY ("toTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_moves" ADD CONSTRAINT "customer_moves_movedById_fkey" FOREIGN KEY ("movedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
