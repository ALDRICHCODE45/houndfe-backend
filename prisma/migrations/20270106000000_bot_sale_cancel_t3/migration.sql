-- bot-sale-cancel / T3 (S10 refund destination, S13 closing;
-- docs/chatbot-handoff/sale-cancel-bot-contract.md §4.3, §7.5;
-- docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §5). Additive except
-- the settlement method type swap (same values plus two):
--
--   1. Enum "RefundDestinationType" (BANK_TRANSFER | STORE_CREDIT) and, on
--      "sale_refunds", the destination columns "destinationType",
--      "destinationClabe", "destinationHolderName" (NULL = no destination:
--      legacy rows and POS cancels without one). CHECK
--      "sale_refunds_destination_chk": BANK_TRANSFER carries exactly a CLABE
--      (18 digits) and a holder; any other value carries neither. The CLABE is
--      stored as entered (no field-encryption helper exists in the repo); the
--      application never returns it outside POST …/bank-details/reveal.
--   2. The same three columns on "sale_cancellation_requests"
--      ("refundDestinationType", "refundClabe", "refundHolderName") with the
--      same CHECK: the destination of an APPROVAL-mode bot cancel, copied to
--      the refund on approval.
--   3. Enum "SaleRefundSettlementMethod" = the SalePaymentMethod values +
--      BANK_TRANSFER + STORE_CREDIT (T4), and "sale_refund_settlements"."method"
--      moves to it (USING the text value: every existing value exists in the
--      new type). Rewrites the table under ACCESS EXCLUSIVE (small table).
--   4. Partial UNIQUE index "chatbot_feed_items_refund_settled_uq": at most one
--      `refund.settled` feed item per refund (the writer inserts with ON
--      CONFLICT DO NOTHING). Not expressible in schema.prisma; the migration is
--      authoritative.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270106000000_bot_sale_cancel_t3
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; no settlement may use
-- BANK_TRANSFER / STORE_CREDIT — UPDATE them to 'TRANSFER' first):
--   DROP INDEX "chatbot_feed_items_refund_settled_uq";
--   DELETE FROM "chatbot_feed_items" WHERE "type" = 'refund.settled';
--   ALTER TABLE "sale_refund_settlements" ALTER COLUMN "method" TYPE
--     "SalePaymentMethod" USING ("method"::text::"SalePaymentMethod");
--   DROP TYPE "SaleRefundSettlementMethod";
--   ALTER TABLE "sale_cancellation_requests" DROP CONSTRAINT
--     "sale_cancellation_requests_refund_destination_chk", DROP COLUMN
--     "refundDestinationType", DROP COLUMN "refundClabe", DROP COLUMN
--     "refundHolderName";
--   ALTER TABLE "sale_refunds" DROP CONSTRAINT "sale_refunds_destination_chk",
--     DROP COLUMN "destinationType", DROP COLUMN "destinationClabe",
--     DROP COLUMN "destinationHolderName";
--   DROP TYPE "RefundDestinationType";
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "RefundDestinationType" AS ENUM ('BANK_TRANSFER', 'STORE_CREDIT');

-- CreateEnum
CREATE TYPE "SaleRefundSettlementMethod" AS ENUM ('CASH', 'CARD_CREDIT', 'CARD_DEBIT', 'TRANSFER', 'CREDIT', 'VOUCHER', 'OTHER', 'BANK_TRANSFER', 'STORE_CREDIT');

-- AlterTable
ALTER TABLE "sale_refunds" ADD COLUMN     "destinationClabe" TEXT,
ADD COLUMN     "destinationHolderName" TEXT,
ADD COLUMN     "destinationType" "RefundDestinationType";

ALTER TABLE "sale_refunds"
  ADD CONSTRAINT "sale_refunds_destination_chk" CHECK (
    ("destinationType" = 'BANK_TRANSFER'
      AND "destinationClabe" ~ '^[0-9]{18}$'
      AND "destinationHolderName" IS NOT NULL)
    OR ("destinationType" IS DISTINCT FROM 'BANK_TRANSFER'
      AND "destinationClabe" IS NULL
      AND "destinationHolderName" IS NULL)
  );

-- AlterTable
ALTER TABLE "sale_cancellation_requests" ADD COLUMN     "refundClabe" TEXT,
ADD COLUMN     "refundDestinationType" "RefundDestinationType",
ADD COLUMN     "refundHolderName" TEXT;

ALTER TABLE "sale_cancellation_requests"
  ADD CONSTRAINT "sale_cancellation_requests_refund_destination_chk" CHECK (
    ("refundDestinationType" = 'BANK_TRANSFER'
      AND "refundClabe" ~ '^[0-9]{18}$'
      AND "refundHolderName" IS NOT NULL)
    OR ("refundDestinationType" IS DISTINCT FROM 'BANK_TRANSFER'
      AND "refundClabe" IS NULL
      AND "refundHolderName" IS NULL)
  );

-- AlterTable (type swap; every SalePaymentMethod value exists in the new type)
ALTER TABLE "sale_refund_settlements"
  ALTER COLUMN "method" TYPE "SaleRefundSettlementMethod"
  USING ("method"::text::"SaleRefundSettlementMethod");

-- CreateIndex (partial; not expressible in schema.prisma, the migration is
-- authoritative)
CREATE UNIQUE INDEX "chatbot_feed_items_refund_settled_uq"
  ON "chatbot_feed_items" ("tenantId", (("payload" ->> 'refundId')))
  WHERE "type" = 'refund.settled';
