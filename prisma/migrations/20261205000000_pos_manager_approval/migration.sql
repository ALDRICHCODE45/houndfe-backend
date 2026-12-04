-- pos-manager-approval / T1 (S1, S2 + L4, S3) — manager-approved manual
-- price on POS drafts.
--
--   tenant_pos_settings       per-sucursal POS settings; no row = defaults
--                             (manualPriceManagerApprovalPercent NULL = never)
--   user_approval_pins        personal manager approval PIN (bcrypt hash),
--                             failure streak and timed lock — per USER
--   sale_manual_price_audits  one row per line for every manual price change
--                             (override or manual discount), with the
--                             approver when one was required
--
-- Additive only, hand-written: one enum, three new tables, no change to an
-- existing table (no rewrite, no backfill, no lock on hot tables beyond the
-- FK validation of the new, empty tables). The audit has no FK to sales /
-- sale_items on purpose (drafts are hard-deleted, the audit must outlive
-- them); its actor / approver FKs are RESTRICT like the cash audit actors.
--
-- Rollback (manual; drops the audit trail and every PIN):
--   DROP TABLE "sale_manual_price_audits";
--   DROP TABLE "user_approval_pins";
--   DROP TABLE "tenant_pos_settings";
--   DROP TYPE "SaleManualPriceChangeKind";

-- CreateEnum
CREATE TYPE "SaleManualPriceChangeKind" AS ENUM ('PRICE_OVERRIDE', 'DISCOUNT');

-- CreateTable
CREATE TABLE "tenant_pos_settings" (
    "tenantId" TEXT NOT NULL,
    "manualPriceManagerApprovalPercent" INTEGER,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenant_pos_settings_pkey" PRIMARY KEY ("tenantId"),
    CONSTRAINT "tenant_pos_settings_approval_percent_range" CHECK (
        "manualPriceManagerApprovalPercent" IS NULL
        OR "manualPriceManagerApprovalPercent" BETWEEN 1 AND 99
    )
);

-- CreateTable
CREATE TABLE "user_approval_pins" (
    "userId" TEXT NOT NULL,
    "pinHash" TEXT NOT NULL,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_approval_pins_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "user_approval_pins_failed_attempts_nonnegative" CHECK ("failedAttempts" >= 0)
);

-- CreateTable
CREATE TABLE "sale_manual_price_audits" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "saleItemId" TEXT NOT NULL,
    "kind" "SaleManualPriceChangeKind" NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "approverUserId" TEXT,
    "reason" TEXT,
    "beforeUnitPriceCents" INTEGER NOT NULL,
    "afterUnitPriceCents" INTEGER NOT NULL,
    "referencePriceCents" INTEGER,
    "reductionPercent" DECIMAL(12,2),
    "thresholdPercent" INTEGER,
    "approvalRequired" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_manual_price_audits_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sale_manual_price_audits_approver_when_required" CHECK (
        NOT "approvalRequired" OR ("approverUserId" IS NOT NULL AND "reason" IS NOT NULL)
    )
);

-- CreateIndex
CREATE INDEX "sale_manual_price_audits_tenantId_saleId_createdAt_idx" ON "sale_manual_price_audits"("tenantId", "saleId", "createdAt");

-- CreateIndex
CREATE INDEX "sale_manual_price_audits_tenantId_createdAt_idx" ON "sale_manual_price_audits"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "sale_manual_price_audits_actorUserId_idx" ON "sale_manual_price_audits"("actorUserId");

-- CreateIndex
CREATE INDEX "sale_manual_price_audits_approverUserId_idx" ON "sale_manual_price_audits"("approverUserId");

-- AddForeignKey
ALTER TABLE "tenant_pos_settings" ADD CONSTRAINT "tenant_pos_settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_approval_pins" ADD CONSTRAINT "user_approval_pins_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_manual_price_audits" ADD CONSTRAINT "sale_manual_price_audits_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_manual_price_audits" ADD CONSTRAINT "sale_manual_price_audits_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_manual_price_audits" ADD CONSTRAINT "sale_manual_price_audits_approverUserId_fkey" FOREIGN KEY ("approverUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
