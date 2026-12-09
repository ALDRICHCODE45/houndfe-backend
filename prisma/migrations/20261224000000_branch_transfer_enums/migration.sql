-- branch-transfers / T1 (S12): enum values only. They are used by the next
-- migration (20261224000100_branch_transfer_storage) and by the transfer
-- commands, which must run in a later transaction than the ADD VALUE
-- statements.
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_OUT';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_IN';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_OUT_REVERSAL';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'TRANSFER_SHORTAGE_RETURN';
ALTER TYPE "StockMovementGroupType" ADD VALUE IF NOT EXISTS 'TRANSFER';
