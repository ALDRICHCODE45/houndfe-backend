-- move-user-customer / T6 (doc 80 §3.5) — the trail of a staff move.
--
-- Additive only: one new table, no data rewrite, no change to existing
-- tables (the FKs only reference "users" / "tenants").
--   unique ("fromTenantId", "idempotencyKey")  idempotent POST /users/:id/move
--   ("userId", "movedAt")                      403 MEMBERSHIP_MOVED lookup
--   ("fromTenantId" | "toTenantId", "movedAt") reads of a branch (phase 4)
--
-- Generated with `prisma migrate diff` against the test database; the
-- unrelated drift it also printed (sales."openDebtCents" SET DEFAULT,
-- search_recents column types, index renames) was left out on purpose.
--
-- Locking: CREATE TABLE plus FKs to "users" / "tenants" (SHARE ROW EXCLUSIVE
-- on them, brief, the new table is empty). `lock_timeout` fails fast.
--
-- Failed deploy: fix the cause, then
--   npx prisma migrate resolve --rolled-back 20270114000000_staff_move
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code):
--   DROP TABLE "staff_moves";
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "staff_moves" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "fromTenantId" TEXT NOT NULL,
    "toTenantId" TEXT NOT NULL,
    "keepOrigin" BOOLEAN NOT NULL,
    "fromRoleNames" TEXT[],
    "toRoleNames" TEXT[],
    "reason" TEXT NOT NULL,
    "resolutionsJson" JSONB NOT NULL,
    "movedById" TEXT NOT NULL,
    "movedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idempotencyKey" TEXT NOT NULL,

    CONSTRAINT "staff_moves_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "staff_moves_userId_movedAt_idx" ON "staff_moves"("userId", "movedAt");

-- CreateIndex
CREATE INDEX "staff_moves_fromTenantId_movedAt_idx" ON "staff_moves"("fromTenantId", "movedAt");

-- CreateIndex
CREATE INDEX "staff_moves_toTenantId_movedAt_idx" ON "staff_moves"("toTenantId", "movedAt");

-- CreateIndex
CREATE INDEX "staff_moves_movedById_idx" ON "staff_moves"("movedById");

-- CreateIndex
CREATE UNIQUE INDEX "staff_moves_fromTenantId_idempotencyKey_key" ON "staff_moves"("fromTenantId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "staff_moves" ADD CONSTRAINT "staff_moves_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_moves" ADD CONSTRAINT "staff_moves_fromTenantId_fkey" FOREIGN KEY ("fromTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_moves" ADD CONSTRAINT "staff_moves_toTenantId_fkey" FOREIGN KEY ("toTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_moves" ADD CONSTRAINT "staff_moves_movedById_fkey" FOREIGN KEY ("movedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
