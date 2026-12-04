-- pos-manager-approval / T2 (S4) — removing AUTOMATIC promotions from a POS
-- draft with a reason, re-applying them, and auditing both.
--
--   sale_promotion_vetoes.excludedByUserId / reason
--       who removed the promotion and why (`createdAt` = when). Nullable:
--       legacy rows, MANUAL vetoes and vetoes carried over from a quotation
--       have neither. SET NULL when the user is deleted.
--   sale_promotion_exclusion_audits
--       one row per removal (EXCLUDED, reason mandatory — CHECK) and per
--       re-apply (RESTORED, reason optional). No FK to the sale or the
--       promotion: the audit outlives hard-deleted drafts and promotions.
--
-- Additive only (two nullable columns, two enums, one new table).
--
-- Rollback (manual):
--   DROP TABLE "sale_promotion_exclusion_audits";
--   DROP TYPE "SalePromotionExclusionAction";
--   DROP TYPE "SalePromotionScope";
--   ALTER TABLE "sale_promotion_vetoes" DROP CONSTRAINT "sale_promotion_vetoes_excludedByUserId_fkey";
--   ALTER TABLE "sale_promotion_vetoes" DROP COLUMN "excludedByUserId", DROP COLUMN "reason";

-- CreateEnum
CREATE TYPE "SalePromotionExclusionAction" AS ENUM ('EXCLUDED', 'RESTORED');

-- CreateEnum
CREATE TYPE "SalePromotionScope" AS ENUM ('ORDER', 'LINE');

-- AlterTable
ALTER TABLE "sale_promotion_vetoes" ADD COLUMN "excludedByUserId" TEXT,
ADD COLUMN "reason" TEXT;

-- CreateTable
CREATE TABLE "sale_promotion_exclusion_audits" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "promotionId" TEXT NOT NULL,
    "promotionTitle" TEXT,
    "scope" "SalePromotionScope",
    "action" "SalePromotionExclusionAction" NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_promotion_exclusion_audits_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sale_promotion_exclusion_audits_reason_when_excluded" CHECK (
        "action" <> 'EXCLUDED' OR "reason" IS NOT NULL
    )
);

-- CreateIndex
CREATE INDEX "sale_promotion_exclusion_audits_tenantId_saleId_createdAt_idx" ON "sale_promotion_exclusion_audits"("tenantId", "saleId", "createdAt");

-- CreateIndex
CREATE INDEX "sale_promotion_exclusion_audits_tenantId_createdAt_idx" ON "sale_promotion_exclusion_audits"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "sale_promotion_exclusion_audits_actorUserId_idx" ON "sale_promotion_exclusion_audits"("actorUserId");

-- AddForeignKey
ALTER TABLE "sale_promotion_vetoes" ADD CONSTRAINT "sale_promotion_vetoes_excludedByUserId_fkey" FOREIGN KEY ("excludedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_promotion_exclusion_audits" ADD CONSTRAINT "sale_promotion_exclusion_audits_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_promotion_exclusion_audits" ADD CONSTRAINT "sale_promotion_exclusion_audits_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
