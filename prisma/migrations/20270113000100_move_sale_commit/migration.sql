-- move-sale / T2 (doc 79 §4, §6; phase-1 verify L2, L3) — the move commit.
--
--   1. "cash_movements"."afterClose" NOT NULL (DEFAULT false kept). Phase 1
--      added it nullable with a constant default, so every existing row is
--      false; the UPDATE is a defensive no-op. SET NOT NULL does not rewrite
--      the table: PostgreSQL only scans it once to verify there is no NULL,
--      under the ACCESS EXCLUSIVE lock of this transaction (bounded by the
--      lock_timeout below; deploy in a quiet window like 20270113000000).
--      Readers (expected cash, closing) then never have to treat NULL as
--      false.
--   2. Indexes on "sale_moves"("originCashSessionId") and
--      ("targetCashSessionId"): the till / closing reads of moved money and
--      the composite FKs to "cash_sessions" (a session delete check would
--      otherwise scan "sale_moves"). The table is new and small.
--
-- Failed deploy: fix the cause, then
--   npx prisma migrate resolve --rolled-back 20270113000100_move_sale_commit
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code):
--   DROP INDEX "sale_moves_originCashSessionId_idx";
--   DROP INDEX "sale_moves_targetCashSessionId_idx";
--   ALTER TABLE "cash_movements" ALTER COLUMN "afterClose" DROP NOT NULL;
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270113000100_move_sale_commit';
SET LOCAL lock_timeout = '5s';

-- AlterTable
UPDATE "cash_movements" SET "afterClose" = false WHERE "afterClose" IS NULL;
ALTER TABLE "cash_movements" ALTER COLUMN "afterClose" SET DEFAULT false,
  ALTER COLUMN "afterClose" SET NOT NULL;

-- CreateIndex
CREATE INDEX "sale_moves_originCashSessionId_idx" ON "sale_moves"("originCashSessionId");

-- CreateIndex
CREATE INDEX "sale_moves_targetCashSessionId_idx" ON "sale_moves"("targetCashSessionId");
