-- linked-customers / T14 (S6, doc 76 §9.8) — direction of the inter-branch
-- store credit account. A sucursal's store credit balance is that
-- sucursal's debt to the customer: when Norte (the sale) spends the
-- customer's Centro balance, Centro's liability drops and Norte delivered
-- goods unpaid → CENTRO OWES NORTE. From this release USE / REVERSAL rows
-- are written with "debtorTenantId" = the SOURCE sucursal (whose balance was
-- used) and "creditorTenantId" = the sucursal of the sale; SETTLEMENT keeps
-- its meaning (the debtor pays the creditor).
--
-- The columns that pointed at "the creditor's" customer and ledger movement
-- now point at the debtor side, so they are renamed after what they are:
--   "creditorCustomerId" → "sourceCustomerId"  (the source sucursal's customer)
--   "creditorMovementId" → "sourceMovementId"  (its SALE_DEBIT on USE,
--                                               SALE_CANCEL_RESTORE on REVERSAL)
-- with their foreign keys (names Prisma derives from the column). The
-- indexes are on "debtorTenantId" / "creditorTenantId" / "saleId" /
-- "salePaymentId" and keep their names.
--
-- No backfill: pre-existing USE / REVERSAL rows (dev only, the feature was
-- never deployed to production) keep the old orientation (debtor = the
-- sale's sucursal). Delete or re-create them in dev if the report matters.
--
-- Renames only: metadata changes under an ACCESS EXCLUSIVE lock of the
-- (small, new) table for an instant; no data rewrite, no scan.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270112000200_inter_branch_direction
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; rows written meanwhile keep
-- the NEW orientation):
--   ALTER TABLE "inter_branch_store_credit_movements" RENAME CONSTRAINT "inter_branch_store_credit_movements_sourceCustomerId_fkey" TO "inter_branch_store_credit_movements_creditorCustomerId_fkey";
--   ALTER TABLE "inter_branch_store_credit_movements" RENAME CONSTRAINT "inter_branch_store_credit_movements_sourceMovementId_fkey" TO "inter_branch_store_credit_movements_creditorMovementId_fkey";
--   ALTER TABLE "inter_branch_store_credit_movements" RENAME COLUMN "sourceCustomerId" TO "creditorCustomerId";
--   ALTER TABLE "inter_branch_store_credit_movements" RENAME COLUMN "sourceMovementId" TO "creditorMovementId";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270112000200_inter_branch_direction';
SET LOCAL lock_timeout = '5s';

-- RenameColumn
ALTER TABLE "inter_branch_store_credit_movements" RENAME COLUMN "creditorCustomerId" TO "sourceCustomerId";

-- RenameColumn
ALTER TABLE "inter_branch_store_credit_movements" RENAME COLUMN "creditorMovementId" TO "sourceMovementId";

-- RenameForeignKey
ALTER TABLE "inter_branch_store_credit_movements" RENAME CONSTRAINT "inter_branch_store_credit_movements_creditorCustomerId_fkey" TO "inter_branch_store_credit_movements_sourceCustomerId_fkey";

-- RenameForeignKey
ALTER TABLE "inter_branch_store_credit_movements" RENAME CONSTRAINT "inter_branch_store_credit_movements_creditorMovementId_fkey" TO "inter_branch_store_credit_movements_sourceMovementId_fkey";
