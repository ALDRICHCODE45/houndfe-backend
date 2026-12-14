-- linked-customers / T13a (S6, doc 76 §9.7, §9.8) — shared store credit:
-- a sale of one sucursal may be paid with the store credit of the SAME
-- customer (linked) in another sucursal, and every such use is booked in an
-- inter-branch account («Norte le debe a Centro»).
--
--   1. "sale_payments"."storeCreditSourceTenantId" / "storeCreditSourceCustomerId"
--      (TEXT NULL): set ONLY on a STORE_CREDIT part paid with another
--      sucursal's balance (where it came from, where it goes back on
--      cancellation). CHECK "sale_payments_store_credit_source_chk": both or
--      neither, only on STORE_CREDIT, never the row's own tenant. Plain ids
--      (no FK: the payment keeps its origin even if that customer is deleted).
--      Metadata-only ADD COLUMN; the CHECK is added NOT VALID (every existing
--      row has both columns NULL, so it holds; no table scan under the lock)
--      and is enforced for every new / updated row.
--   2. Enum "InterBranchStoreCreditMovementKind" (USE | REVERSAL | SETTLEMENT)
--      and table "inter_branch_store_credit_movements" (append-only):
--      "debtorTenantId" (the sucursal whose sale used the credit),
--      "creditorTenantId" (the sucursal whose balance was used),
--      "amountCents" > 0, the debtor's "saleId" / "salePaymentId", the
--      creditor's "creditorCustomerId" / "creditorMovementId" (its ledger
--      movement), "note", "createdById". CHECKs: debtor <> creditor, amount
--      > 0. FKs: tenants CASCADE (like every tenant row), the rest SET NULL
--      (the account row outlives them). Partial unique indexes: one USE and
--      one REVERSAL per sale payment row (a double restore is impossible).
--      Indexes (debtor, creditor, createdAt), (creditor, createdAt), saleId,
--      salePaymentId.
--
-- Not tenant-scoped (no "tenantId"): the model is NOT in
-- TENANT_SCOPED_MODELS; readers and writers name both tenants explicitly.
--
-- Additive only: two new columns (NULL), one NOT VALID CHECK, one enum, one
-- table. Every new FK points from the new table, so the referenced tables
-- only take a SHARE ROW EXCLUSIVE lock for the validation of an empty table.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270112000100_shared_store_credit
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; the inter-branch account and
-- the payment origins are lost — export them first if any row exists):
--   DROP TABLE "inter_branch_store_credit_movements";
--   DROP TYPE "InterBranchStoreCreditMovementKind";
--   ALTER TABLE "sale_payments" DROP CONSTRAINT "sale_payments_store_credit_source_chk",
--     DROP COLUMN "storeCreditSourceTenantId", DROP COLUMN "storeCreditSourceCustomerId";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270112000100_shared_store_credit';
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "sale_payments" ADD COLUMN "storeCreditSourceTenantId" TEXT,
ADD COLUMN "storeCreditSourceCustomerId" TEXT;

ALTER TABLE "sale_payments"
  ADD CONSTRAINT "sale_payments_store_credit_source_chk"
  CHECK (
    ("storeCreditSourceTenantId" IS NULL AND "storeCreditSourceCustomerId" IS NULL)
    OR (
      "storeCreditSourceTenantId" IS NOT NULL
      AND "storeCreditSourceCustomerId" IS NOT NULL
      AND "method" = 'STORE_CREDIT'
      AND "storeCreditSourceTenantId" <> "tenantId"
    )
  ) NOT VALID;

-- CreateEnum
CREATE TYPE "InterBranchStoreCreditMovementKind" AS ENUM ('USE', 'REVERSAL', 'SETTLEMENT');

-- CreateTable
CREATE TABLE "inter_branch_store_credit_movements" (
    "id" TEXT NOT NULL,
    "kind" "InterBranchStoreCreditMovementKind" NOT NULL,
    "debtorTenantId" TEXT NOT NULL,
    "creditorTenantId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "saleId" TEXT,
    "salePaymentId" TEXT,
    "creditorCustomerId" TEXT,
    "creditorMovementId" TEXT,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inter_branch_store_credit_movements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "inter_branch_store_credit_movements_tenants_chk" CHECK ("debtorTenantId" <> "creditorTenantId"),
    CONSTRAINT "inter_branch_store_credit_movements_amount_chk" CHECK ("amountCents" > 0)
);

-- CreateIndex
CREATE INDEX "inter_branch_store_credit_movements_debtorTenantId_creditor_idx" ON "inter_branch_store_credit_movements"("debtorTenantId", "creditorTenantId", "createdAt");

-- CreateIndex
CREATE INDEX "inter_branch_store_credit_movements_creditorTenantId_create_idx" ON "inter_branch_store_credit_movements"("creditorTenantId", "createdAt");

-- CreateIndex
CREATE INDEX "inter_branch_store_credit_movements_saleId_idx" ON "inter_branch_store_credit_movements"("saleId");

-- CreateIndex
CREATE INDEX "inter_branch_store_credit_movements_salePaymentId_idx" ON "inter_branch_store_credit_movements"("salePaymentId");

-- One USE and one REVERSAL per sale payment row (migration-only).
CREATE UNIQUE INDEX "inter_branch_store_credit_movements_use_payment_key" ON "inter_branch_store_credit_movements"("salePaymentId") WHERE "kind" = 'USE';

CREATE UNIQUE INDEX "inter_branch_store_credit_movements_reversal_payment_key" ON "inter_branch_store_credit_movements"("salePaymentId") WHERE "kind" = 'REVERSAL';

-- AddForeignKey
ALTER TABLE "inter_branch_store_credit_movements" ADD CONSTRAINT "inter_branch_store_credit_movements_debtorTenantId_fkey" FOREIGN KEY ("debtorTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inter_branch_store_credit_movements" ADD CONSTRAINT "inter_branch_store_credit_movements_creditorTenantId_fkey" FOREIGN KEY ("creditorTenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inter_branch_store_credit_movements" ADD CONSTRAINT "inter_branch_store_credit_movements_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inter_branch_store_credit_movements" ADD CONSTRAINT "inter_branch_store_credit_movements_salePaymentId_fkey" FOREIGN KEY ("salePaymentId") REFERENCES "sale_payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inter_branch_store_credit_movements" ADD CONSTRAINT "inter_branch_store_credit_movements_creditorCustomerId_fkey" FOREIGN KEY ("creditorCustomerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inter_branch_store_credit_movements" ADD CONSTRAINT "inter_branch_store_credit_movements_creditorMovementId_fkey" FOREIGN KEY ("creditorMovementId") REFERENCES "customer_store_credit_movements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inter_branch_store_credit_movements" ADD CONSTRAINT "inter_branch_store_credit_movements_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
