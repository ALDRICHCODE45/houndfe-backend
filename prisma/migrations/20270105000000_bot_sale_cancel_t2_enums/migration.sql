-- bot-sale-cancel / T2 (S9, S12; docs/chatbot-handoff/sale-cancel-bot-contract.md
-- §6, docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §2, §4). Enum
-- values only, in their own migration: a value added by ALTER TYPE … ADD
-- VALUE cannot be used (the CHECKs of 20270105000100) in the same
-- transaction (SHIPPING_CHARGE precedent, 20261203400000 / 20261203400100).
--
--   1. "ChatbotRequestSubtype" gains 'CANCELLATION' (the bot's paid-sale
--      cancellation that the branch must approve).
--   2. "BotCancelMode" (INSTANT | APPROVAL_ABOVE_THRESHOLD | ALWAYS_APPROVAL)
--      and "RefundDeductionType" (NONE | SHIPPING | PERCENT) for the POS
--      settings columns of the next migration.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270105000000_bot_sale_cancel_t2_enums
-- and deploy again (additive).
--
-- Rollback (manual, after 20270105000100 was rolled back):
--   DROP TYPE "BotCancelMode"; DROP TYPE "RefundDeductionType";
--   -- 'CANCELLATION' cannot be dropped from an enum in place (no request
--   -- may use it): recreate the type without it, or leave the unused value.
SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "ChatbotRequestSubtype" ADD VALUE 'CANCELLATION';

-- CreateEnum
CREATE TYPE "BotCancelMode" AS ENUM ('INSTANT', 'APPROVAL_ABOVE_THRESHOLD', 'ALWAYS_APPROVAL');

-- CreateEnum
CREATE TYPE "RefundDeductionType" AS ENUM ('NONE', 'SHIPPING', 'PERCENT');
