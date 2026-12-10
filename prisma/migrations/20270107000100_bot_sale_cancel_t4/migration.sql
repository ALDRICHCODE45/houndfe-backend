-- bot-sale-cancel / T4 (S11 store credit, owner L5; doc 74 §7–§8, bot
-- contract §8). Additive:
--
--   1. "customers"."storeCreditBalanceCents" INTEGER NOT NULL DEFAULT 0 and
--      CHECK "customers_store_credit_balance_chk" (≥ 0): the balance never goes
--      negative even if a writer forgot the row lock. Metadata-only ADD
--      COLUMN (constant default); the CHECK validates every row (all 0).
--   2. Table "customer_store_credit_movements" (append-only ledger): signed
--      "amountCents" (≠ 0, CHECK), "balanceAfterCents" (≥ 0, CHECK), optional
--      "saleId" (FK SET NULL), "refundId" (plain id), "reason", "byUserId"
--      (plain id, staff actor; NULL = automatic), "seq" (SERIAL, insertion
--      order: movements of one transaction share createdAt). Tenant +
--      customer FKs CASCADE. Index (tenantId, customerId, seq) for the
--      history (newest first, cursor = seq).
--   3. "sale_refunds"."storeCreditedCents" INTEGER NOT NULL DEFAULT 0 + CHECK
--      (0 ≤ storeCreditedCents ≤ settledCents): what went back to store
--      credit when the refund was created (bot contract §4.6).
--
-- Writers lock the customer row FOR NO KEY UPDATE before reading the balance
-- (lock order customer → sale, like the credit charge).
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270107000100_bot_sale_cancel_t4
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; balances are lost — export
-- them first if any is > 0):
--   ALTER TABLE "sale_refunds" DROP CONSTRAINT "sale_refunds_store_credited_chk",
--     DROP COLUMN "storeCreditedCents";
--   DROP TABLE "customer_store_credit_movements";
--   ALTER TABLE "customers" DROP CONSTRAINT "customers_store_credit_balance_chk",
--     DROP COLUMN "storeCreditBalanceCents";
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "storeCreditBalanceCents" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "customers"
  ADD CONSTRAINT "customers_store_credit_balance_chk"
  CHECK ("storeCreditBalanceCents" >= 0);

-- AlterTable
ALTER TABLE "sale_refunds" ADD COLUMN     "storeCreditedCents" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "sale_refunds"
  ADD CONSTRAINT "sale_refunds_store_credited_chk"
  CHECK ("storeCreditedCents" >= 0 AND "storeCreditedCents" <= "settledCents");

-- CreateTable
CREATE TABLE "customer_store_credit_movements" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "type" "StoreCreditMovementType" NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "balanceAfterCents" INTEGER NOT NULL,
    "saleId" TEXT,
    "refundId" TEXT,
    "reason" TEXT,
    "byUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_store_credit_movements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "customer_store_credit_movements_amount_chk" CHECK ("amountCents" <> 0),
    CONSTRAINT "customer_store_credit_movements_balance_chk" CHECK ("balanceAfterCents" >= 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "customer_store_credit_movements_seq_key" ON "customer_store_credit_movements"("seq");

-- CreateIndex
CREATE INDEX "customer_store_credit_movements_tenantId_customerId_seq_idx" ON "customer_store_credit_movements"("tenantId", "customerId", "seq");

-- CreateIndex
CREATE INDEX "customer_store_credit_movements_saleId_idx" ON "customer_store_credit_movements"("saleId");

-- AddForeignKey
ALTER TABLE "customer_store_credit_movements" ADD CONSTRAINT "customer_store_credit_movements_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_store_credit_movements" ADD CONSTRAINT "customer_store_credit_movements_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_store_credit_movements" ADD CONSTRAINT "customer_store_credit_movements_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE SET NULL ON UPDATE CASCADE;
