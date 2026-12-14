-- move-sale / T2 (doc 79 §5; owner decision S6) — the destination of a
-- moved sale may go negative.
--
-- "stock_movements_balance_check" (20261104020000_inventory_journal_storage:
-- "balanceAfter" >= 0 AND "productBalanceAfter" >= 0 on every row) is
-- recreated keeping that condition and accepting, besides it, only:
--   - "type" = SALE_MOVE_SALE: the destination of a moved sale may take a
--     bucket below zero (the journal's `chargeMovedSale`, the ONLY path that
--     plans it);
--   - "delta" > 0: any increase (receipt, adjustment, transfer-in,
--     cancellation / move return) of a negative bucket recovers it even if
--     it still lands below zero;
--   - "balanceAfter" >= 0 on a VARIANT bucket: a sibling variant that HAS
--     stock still sells while another variant is negative (its derived
--     "productBalanceAfter", the sum of the variants, may be negative).
-- Every other row — in particular any DECREASE that takes a bucket below
-- zero (a normal SALE, ADJUSTMENT, REMOVAL, TRANSFER_OUT…) — is still
-- rejected, and the journal planner keeps refusing it before (409).
--
-- Locking: DROP / ADD CONSTRAINT take an ACCESS EXCLUSIVE lock on
-- "stock_movements" until COMMIT; the new CHECK is NOT VALID (every existing
-- row satisfied the old, stricter CHECK), so nothing is scanned under the
-- lock. `lock_timeout` fails fast instead of queueing stock writes behind
-- it. Deploy in a quiet window.
--
-- Failed deploy: fix the cause, then
--   npx prisma migrate resolve --rolled-back 20270113000200_move_sale_negative_stock
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code, and only when no
-- stock_movements row has a negative "balanceAfter" / "productBalanceAfter"):
--   ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_balance_check";
--   ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_balance_check"
--     CHECK ("balanceAfter" >= 0 AND "productBalanceAfter" >= 0);
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270113000200_move_sale_negative_stock';
SET LOCAL lock_timeout = '5s';

-- CheckConstraint (recreated: negative only through a moved sale)
ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_balance_check";
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_balance_check" CHECK (
    ("balanceAfter" >= 0 AND "productBalanceAfter" >= 0)
    OR "type"::text = 'SALE_MOVE_SALE'
    OR "delta" > 0
    OR ("balanceAfter" >= 0 AND "bucketKind" = 'VARIANT')
) NOT VALID;
