-- bot-sale-cancel / T1 (S5, S6, S7; docs/chatbot-handoff/sale-cancel-bot-contract.md,
-- docs/frontend-handoff/74-cancelaciones-y-reembolsos.md). Additive only:
--
--   1. Enum "SaleCancelChannel" (BOT | POS | SYSTEM) and the nullable column
--      "sales"."canceledVia". No backfill: sales cancelled before T1 keep NULL
--      (legacy), every new cancellation writes its channel.
--   2. "ChatbotRequestCancelReason" gains 'SALE_CANCELED': the system closes
--      the TRANSFER_RECEIPT request of a PENDING receipt when its sale is
--      cancelled (the value is not used in this migration's transaction).
--   3. Partial UNIQUE index "chatbot_feed_items_sale_canceled_by_staff_uq":
--      at most one `sale.canceled_by_staff` feed item per sale (the writer
--      inserts with ON CONFLICT DO NOTHING). Not expressible in schema.prisma;
--      the migration is authoritative.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270104000000_bot_sale_cancel
-- and deploy again (every statement is additive).
--
-- Rollback (manual, after reverting the code):
--   DROP INDEX "chatbot_feed_items_sale_canceled_by_staff_uq";
--   DELETE FROM "chatbot_feed_items" WHERE "type" = 'sale.canceled_by_staff';
--   ALTER TABLE "sales" DROP COLUMN "canceledVia";
--   DROP TYPE "SaleCancelChannel";
--   -- 'SALE_CANCELED' cannot be dropped from an enum in place: first
--   -- UPDATE "chatbot_requests" SET "cancelReason" = 'AUTO_RESOLVED'
--   --   WHERE "cancelReason" = 'SALE_CANCELED';
--   -- then recreate the type without it (or leave the unused value).
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SaleCancelChannel" AS ENUM ('BOT', 'POS', 'SYSTEM');

-- AlterTable
ALTER TABLE "sales" ADD COLUMN "canceledVia" "SaleCancelChannel";

-- AlterEnum
ALTER TYPE "ChatbotRequestCancelReason" ADD VALUE 'SALE_CANCELED';

-- CreateIndex (partial; not expressible in schema.prisma, the migration is
-- authoritative)
CREATE UNIQUE INDEX "chatbot_feed_items_sale_canceled_by_staff_uq"
  ON "chatbot_feed_items" ("tenantId", "saleId")
  WHERE "type" = 'sale.canceled_by_staff';
