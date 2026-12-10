-- bot-sale-cancel / T4 (S11 store credit payouts, owner L5; doc 74 §8.3).
-- A store credit converted into a bank transfer is a refund with NO sale:
--
--   1. Enum "SaleRefundOrigin" (SALE_CANCEL | STORE_CREDIT_PAYOUT) and
--      "sale_refunds"."origin" NOT NULL DEFAULT 'SALE_CANCEL': every existing
--      row is a sale cancellation refund (constant default: metadata-only,
--      no rewrite).
--   2. "sale_refunds"."saleId" DROP NOT NULL; "customerId" TEXT NULL (FK to
--      customers ON DELETE RESTRICT: a customer owed a payout cannot be
--      deleted) + index (tenantId, customerId).
--   3. CHECK "sale_refunds_origin_chk": SALE_CANCEL ⇒ saleId NOT NULL;
--      STORE_CREDIT_PAYOUT ⇒ saleId NULL AND customerId NOT NULL AND
--      destinationType = 'BANK_TRANSFER'. Validates every row (all
--      SALE_CANCEL with a sale).
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270107000200_bot_sale_cancel_t4_payouts
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; payout refunds must be removed
-- or settled and exported first — they have no sale):
--   DELETE FROM "sale_refunds" WHERE "origin" = 'STORE_CREDIT_PAYOUT';
--   ALTER TABLE "sale_refunds" DROP CONSTRAINT "sale_refunds_origin_chk",
--     DROP CONSTRAINT "sale_refunds_customerId_fkey",
--     DROP COLUMN "customerId", DROP COLUMN "origin",
--     ALTER COLUMN "saleId" SET NOT NULL;
--   DROP TYPE "SaleRefundOrigin";
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SaleRefundOrigin" AS ENUM ('SALE_CANCEL', 'STORE_CREDIT_PAYOUT');

-- AlterTable
ALTER TABLE "sale_refunds" ADD COLUMN     "customerId" TEXT,
ADD COLUMN     "origin" "SaleRefundOrigin" NOT NULL DEFAULT 'SALE_CANCEL',
ALTER COLUMN "saleId" DROP NOT NULL;

ALTER TABLE "sale_refunds"
  ADD CONSTRAINT "sale_refunds_origin_chk" CHECK (
    ("origin" = 'SALE_CANCEL' AND "saleId" IS NOT NULL)
    OR ("origin" = 'STORE_CREDIT_PAYOUT'
      AND "saleId" IS NULL
      AND "customerId" IS NOT NULL
      AND "destinationType" = 'BANK_TRANSFER')
  );

-- CreateIndex
CREATE INDEX "sale_refunds_tenantId_customerId_idx" ON "sale_refunds"("tenantId", "customerId");

-- AddForeignKey
ALTER TABLE "sale_refunds" ADD CONSTRAINT "sale_refunds_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
