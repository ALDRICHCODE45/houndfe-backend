-- bot-sale-cancel / T4 (S11 store credit; docs/frontend-handoff/74-cancelaciones-y-reembolsos.md
-- §7–§8, docs/chatbot-handoff/sale-cancel-bot-contract.md §8). Enum values
-- only, in their own migration: a value added by ALTER TYPE … ADD VALUE
-- cannot be used in the same transaction (T2 precedent,
-- 20270105000000_bot_sale_cancel_t2_enums).
--
--   1. "SalePaymentMethod" gains 'STORE_CREDIT' («Saldo a favor», the fixed
--      tender of the POS charge and the bot checkout). Cash sessions never
--      record it (the sales service keeps it out of the cash ledger).
--   2. "StoreCreditMovementType" (REFUND_CREDIT | SALE_DEBIT |
--      SALE_CANCEL_RESTORE | MANUAL_ADJUST | PAYOUT_TO_TRANSFER) for the
--      ledger table of the next migration.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270107000000_bot_sale_cancel_t4_enums
-- and deploy again (additive).
--
-- Rollback (manual, after 20270107000100 was rolled back):
--   DROP TYPE "StoreCreditMovementType";
--   -- 'STORE_CREDIT' cannot be dropped from an enum in place (no payment or
--   -- refund may use it): recreate the type without it, or leave the unused
--   -- value.
SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "SalePaymentMethod" ADD VALUE 'STORE_CREDIT';

-- CreateEnum
CREATE TYPE "StoreCreditMovementType" AS ENUM ('REFUND_CREDIT', 'SALE_DEBIT', 'SALE_CANCEL_RESTORE', 'MANUAL_ADJUST', 'PAYOUT_TO_TRANSFER');
