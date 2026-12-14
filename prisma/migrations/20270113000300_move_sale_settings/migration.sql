-- move-sale / T4 (L23, owner 2026-12-14) — per-branch setting
-- `saleMove.closedTillCorrectionMaxDays`: how many days after a till's cut
-- (closedAt, or frozenAt while counting) a sale whose money is in it may
-- still be moved (the money leaves as a post-close correction, doc 79 §6).
-- Read from the ORIGIN branch of the till; older → eligibility / preview /
-- move blocker CLOSED_TILL_TOO_OLD.
--
--   "saleMoveClosedTillCorrectionMaxDays" INTEGER NULL DEFAULT 30
--     30 (default, also for a branch without a settings row) = the owner's
--     default; NULL = no limit; 0..3650 (CHECK).
--
-- Locking: ADD COLUMN with a constant default is metadata-only (no table
-- rewrite); the CHECK scans "tenant_pos_settings" (one row per branch) under
-- its ACCESS EXCLUSIVE lock. `lock_timeout` fails fast instead of queueing.
--
-- Failed deploy: fix the cause, then
--   npx prisma migrate resolve --rolled-back 20270113000300_move_sale_settings
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code):
--   ALTER TABLE "tenant_pos_settings" DROP CONSTRAINT
--     "tenant_pos_settings_sale_move_closed_till_days_chk", DROP COLUMN
--     "saleMoveClosedTillCorrectionMaxDays";
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "tenant_pos_settings" ADD COLUMN "saleMoveClosedTillCorrectionMaxDays" INTEGER DEFAULT 30;

ALTER TABLE "tenant_pos_settings"
  ADD CONSTRAINT "tenant_pos_settings_sale_move_closed_till_days_chk"
    CHECK ("saleMoveClosedTillCorrectionMaxDays" IS NULL OR "saleMoveClosedTillCorrectionMaxDays" BETWEEN 0 AND 3650);
