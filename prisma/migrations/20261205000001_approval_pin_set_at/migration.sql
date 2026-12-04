-- pos-manager-approval / T1 verify fix (L8) — `user_approval_pins.pinSetAt`:
-- when the PIN itself was last set. `updatedAt` also moves on every failed
-- attempt, streak reset and lock, so it cannot tell the user when they set
-- their PIN; `GET|PUT /pos-settings/approval-pin` now expose `pinSetAt`
-- instead of `updatedAt`.
--
-- Additive only: one NOT NULL column with a default on a new, small table,
-- then existing rows are backfilled from `updatedAt` (best available
-- approximation of the last set).
--
-- Rollback (manual): ALTER TABLE "user_approval_pins" DROP COLUMN "pinSetAt";

-- AlterTable
ALTER TABLE "user_approval_pins" ADD COLUMN "pinSetAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill
UPDATE "user_approval_pins" SET "pinSetAt" = "updatedAt";
