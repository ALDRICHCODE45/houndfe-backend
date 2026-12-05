-- audit-fixes W3b2 — schema follow-ups of the 2026-12-05 audit
-- (handoffs 48 ENVIOS-06, 50 PRODUCTOS-08, 52 D8 / D9, 56 COT-16 / D17).
--
--   delivery_routes                + createdByUserId, startedByUserId,
--                                    completedByUserId, cancelledByUserId
--   delivery_route_stops           + checkedInByUserId, skippedByUserId,
--                                    skippedAt
--   products                       + archivedAt, archivedBy (no FK)
--   sales                          + cancelNote
--   quotations                     + sentAt (backfill: converted rows get
--                                    their convertedAt, the same rule a new
--                                    conversion applies)
--   SaleManualPriceChangeKind      + ZERO_TOTAL
--   sale_manual_price_audits       saleItemId DROP NOT NULL (sale-level
--                                    ZERO_TOTAL rows)
--   quotation_manual_price_audits  new table (mirrors the sale audit)
--
-- Additive only, hand-written: nullable columns without defaults (catalog-
-- only ADD COLUMN), one DROP NOT NULL (catalog-only), one enum value, one
-- new empty table, actor FKs ON DELETE SET NULL. Every existing row keeps
-- its meaning: actor columns stay NULL for history written before this
-- migration (the API answers `actor: null` for them).
--
-- ALTER TYPE … ADD VALUE: the new value is not used anywhere in this file,
-- so it is safe inside the migration transaction.
--
-- Locks: each ALTER TABLE takes ACCESS EXCLUSIVE for an instant; the FK
-- additions validate against the (all-NULL) new columns. `SET LOCAL
-- lock_timeout` bounds every wait to 5 s.
-- Deploy note: on lock timeout, run
--   prisma migrate resolve --rolled-back 20261213000000_audit_schema_followups
-- and redeploy.
--
-- Rollback (manual; drops the recorded actors, archive state, notes, sentAt
-- and the quotation audit trail; ZERO_TOTAL rows must be deleted before
-- restoring NOT NULL, and an enum value cannot be dropped in place):
--   DROP TABLE "quotation_manual_price_audits";
--   DELETE FROM "sale_manual_price_audits" WHERE "saleItemId" IS NULL;
--   ALTER TABLE "sale_manual_price_audits" ALTER COLUMN "saleItemId" SET NOT NULL;
--   ALTER TABLE "quotations" DROP COLUMN "sentAt";
--   ALTER TABLE "sales" DROP COLUMN "cancelNote";
--   ALTER TABLE "products" DROP COLUMN "archivedAt", DROP COLUMN "archivedBy";
--   ALTER TABLE "delivery_route_stops" DROP COLUMN "checkedInByUserId",
--     DROP COLUMN "skippedByUserId", DROP COLUMN "skippedAt";
--   ALTER TABLE "delivery_routes" DROP COLUMN "createdByUserId",
--     DROP COLUMN "startedByUserId", DROP COLUMN "completedByUserId",
--     DROP COLUMN "cancelledByUserId";

SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "SaleManualPriceChangeKind" ADD VALUE 'ZERO_TOTAL';

-- AlterTable
ALTER TABLE "delivery_routes" ADD COLUMN "cancelledByUserId" TEXT,
ADD COLUMN "completedByUserId" TEXT,
ADD COLUMN "createdByUserId" TEXT,
ADD COLUMN "startedByUserId" TEXT;

-- AlterTable
ALTER TABLE "delivery_route_stops" ADD COLUMN "checkedInByUserId" TEXT,
ADD COLUMN "skippedAt" TIMESTAMP(3),
ADD COLUMN "skippedByUserId" TEXT;

-- AlterTable
ALTER TABLE "products" ADD COLUMN "archivedAt" TIMESTAMP(3),
ADD COLUMN "archivedBy" TEXT;

-- AlterTable
ALTER TABLE "sales" ADD COLUMN "cancelNote" TEXT;

-- AlterTable
ALTER TABLE "quotations" ADD COLUMN "sentAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "sale_manual_price_audits" ALTER COLUMN "saleItemId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "quotation_manual_price_audits" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "quotationId" TEXT NOT NULL,
    "quotationItemId" TEXT NOT NULL,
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

    CONSTRAINT "quotation_manual_price_audits_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "quotation_manual_price_audits_approver_when_required" CHECK (
        NOT "approvalRequired" OR ("approverUserId" IS NOT NULL AND "reason" IS NOT NULL)
    )
);

-- CreateIndex
CREATE INDEX "quotation_manual_price_audits_tenantId_quotationId_createdAt_idx" ON "quotation_manual_price_audits"("tenantId", "quotationId", "createdAt");

-- CreateIndex
CREATE INDEX "quotation_manual_price_audits_tenantId_createdAt_idx" ON "quotation_manual_price_audits"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "quotation_manual_price_audits_actorUserId_idx" ON "quotation_manual_price_audits"("actorUserId");

-- CreateIndex
CREATE INDEX "quotation_manual_price_audits_approverUserId_idx" ON "quotation_manual_price_audits"("approverUserId");

-- AddForeignKey
ALTER TABLE "delivery_routes" ADD CONSTRAINT "delivery_routes_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_routes" ADD CONSTRAINT "delivery_routes_startedByUserId_fkey" FOREIGN KEY ("startedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_routes" ADD CONSTRAINT "delivery_routes_completedByUserId_fkey" FOREIGN KEY ("completedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_routes" ADD CONSTRAINT "delivery_routes_cancelledByUserId_fkey" FOREIGN KEY ("cancelledByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_route_stops" ADD CONSTRAINT "delivery_route_stops_checkedInByUserId_fkey" FOREIGN KEY ("checkedInByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_route_stops" ADD CONSTRAINT "delivery_route_stops_skippedByUserId_fkey" FOREIGN KEY ("skippedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_manual_price_audits" ADD CONSTRAINT "quotation_manual_price_audits_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_manual_price_audits" ADD CONSTRAINT "quotation_manual_price_audits_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "quotations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_manual_price_audits" ADD CONSTRAINT "quotation_manual_price_audits_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotation_manual_price_audits" ADD CONSTRAINT "quotation_manual_price_audits_approverUserId_fkey" FOREIGN KEY ("approverUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill (COT-16): a converted quotation counts as sent at its conversion
-- (the rule `convert-to-sale` applies from now on). SENT / CANCELLED rows
-- keep NULL: their send instant was never stored.
UPDATE "quotations"
SET "sentAt" = "convertedAt"
WHERE "status" = 'CONVERTED_TO_SALE'
  AND "sentAt" IS NULL
  AND "convertedAt" IS NOT NULL;
