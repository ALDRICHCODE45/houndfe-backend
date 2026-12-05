-- audit-fixes W3b2b — quotations apply promotions like the POS
-- (owner D16 «Que las apliquen igual que la caja», COT-02) and a promotion
-- short of capacity is applied up to what is left (D18 «Descuento parcial
-- hasta el cupo, con aviso», COT-13). Handoff 56 §12.
--
--   QuotationItemRewardKind       new enum (BUY_X_GET_Y, ADVANCED,
--                                  CAPPED_DISCOUNT)
--   quotation_items               + rewardKind, rewardDiscountPercent,
--                                  rewardUnitCount, cappedUnits
--   quotation_promotion_applied   new table (mirrors sale_promotion_applied:
--                                  the ORDER_DISCOUNT of a quotation)
--
-- Additive only, hand-written: nullable columns without defaults (catalog-
-- only ADD COLUMN, no rewrite), one new enum, one new empty table. Every
-- existing quotation line keeps its meaning (null reward = plain line or a
-- per-unit discount, exactly what it was).
--
-- Locks: the ALTER TABLE takes ACCESS EXCLUSIVE for an instant; the new
-- table's FKs validate against an empty table. `SET LOCAL lock_timeout`
-- bounds every wait to 5 s.
-- Deploy note: on lock timeout, run
--   prisma migrate resolve --rolled-back 20261214000000_quotation_promotions_like_pos
-- and redeploy.
--
-- Rollback (manual; drops the stored rewards / order promotions, so DRAFT
-- quotations recompute without them and SENT ones lose those savings):
--   DROP TABLE "quotation_promotion_applied";
--   ALTER TABLE "quotation_items" DROP COLUMN "rewardKind",
--     DROP COLUMN "rewardDiscountPercent", DROP COLUMN "rewardUnitCount",
--     DROP COLUMN "cappedUnits";
--   DROP TYPE "QuotationItemRewardKind";

SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "QuotationItemRewardKind" AS ENUM ('BUY_X_GET_Y', 'ADVANCED', 'CAPPED_DISCOUNT');

-- AlterTable
ALTER TABLE "quotation_items" ADD COLUMN "rewardKind" "QuotationItemRewardKind",
ADD COLUMN "rewardDiscountPercent" INTEGER,
ADD COLUMN "rewardUnitCount" INTEGER,
ADD COLUMN "cappedUnits" INTEGER;

-- CreateTable
CREATE TABLE "quotation_promotion_applied" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "quotationId" TEXT NOT NULL,
    "promotionId" TEXT,
    "discountType" "QuotationItemDiscountType",
    "discountValue" INTEGER,
    "discountAmountCents" INTEGER NOT NULL,
    "discountTitle" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quotation_promotion_applied_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "quotation_promotion_applied_quotationId_key" ON "quotation_promotion_applied"("quotationId");

-- CreateIndex
CREATE INDEX "quotation_promotion_applied_tenantId_idx" ON "quotation_promotion_applied"("tenantId");

-- CreateIndex
CREATE INDEX "quotation_promotion_applied_promotionId_idx" ON "quotation_promotion_applied"("promotionId");

-- AddForeignKey
ALTER TABLE "quotation_promotion_applied" ADD CONSTRAINT "quotation_promotion_applied_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_promotion_applied" ADD CONSTRAINT "quotation_promotion_applied_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "quotations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_promotion_applied" ADD CONSTRAINT "quotation_promotion_applied_promotionId_fkey" FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
