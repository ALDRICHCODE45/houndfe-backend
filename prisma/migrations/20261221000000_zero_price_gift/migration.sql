-- zero-price-lines / T2 (S3, S4): approved $0.00 sale lines.
--
--   SaleManualPriceChangeKind + UNPRICED_LINE_ZERO  (S3 — a line nothing
--                                                    prices, approved per
--                                                    line at charge time)
--                             + GIFT                (S4 — «Regalar»)
--   SaleItemZeroPriceKind      new enum (GIFT, UNPRICED_APPROVED)
--   sale_items                 + zeroPriceKind, zeroPriceApproverUserId,
--                                zeroPriceApproverName, zeroPriceReason
--   sale_manual_price_audits   CHECK approver_when_required: an approved row
--                                still needs an approver, but the reason is
--                                optional for the two new kinds only (the
--                                owner left S3/S4 reasons optional). Every
--                                older kind keeps «approver AND reason».
--
-- Additive only: every new column is nullable (existing lines read as «no
-- approval») and no row is rewritten. The new enum values are only compared
-- as text in the CHECK (`"kind"::text IN (...)`), never used as enum
-- constants, so ADD VALUE is safe inside the migration transaction. The
-- relaxed CHECK accepts every existing row (it is strictly weaker).
--
-- Locks: adding nullable columns without a default is metadata-only, but it
-- still takes a short ACCESS EXCLUSIVE lock on sale_items; `lock_timeout`
-- makes the deploy fail fast instead of queueing behind POS writes. A failed
-- deploy is retried after `prisma migrate resolve --rolled-back
-- 20261221000000_zero_price_gift`.
--
-- Rollback: drop the four columns and the SaleItemZeroPriceKind type, and
-- restore the original CHECK (after deleting UNPRICED_LINE_ZERO / GIFT rows
-- without a reason). The
-- two SaleManualPriceChangeKind values cannot be dropped in place; delete
-- the UNPRICED_LINE_ZERO / GIFT audit rows and recreate the type if needed.
--   * Data loss: dropping the columns loses the gift / approved-unpriced
--     marks (kind, approver, reason) on CONFIRMED sales. A confirmed gift
--     keeps its 100% manual line discount ("Regalo"), so totals, receipts
--     and refunds are unchanged, but it then reads as a plain manual
--     discount and the seller report no longer lists it.
--   * Clear DRAFT gifts first: a draft line with zeroPriceKind = 'GIFT' is a
--     100% discount the older code cannot produce (its clamp is 1..99%) nor
--     protect from repricing; undo those gifts (DELETE …/items/:itemId/gift)
--     or delete the drafts before rolling back.

SET LOCAL lock_timeout = '5s';

ALTER TYPE "SaleManualPriceChangeKind" ADD VALUE 'UNPRICED_LINE_ZERO';
ALTER TYPE "SaleManualPriceChangeKind" ADD VALUE 'GIFT';

CREATE TYPE "SaleItemZeroPriceKind" AS ENUM ('GIFT', 'UNPRICED_APPROVED');

ALTER TABLE "sale_items"
  ADD COLUMN "zeroPriceKind" "SaleItemZeroPriceKind",
  ADD COLUMN "zeroPriceApproverUserId" TEXT,
  ADD COLUMN "zeroPriceApproverName" TEXT,
  ADD COLUMN "zeroPriceReason" TEXT;

ALTER TABLE "sale_manual_price_audits"
  DROP CONSTRAINT "sale_manual_price_audits_approver_when_required",
  ADD CONSTRAINT "sale_manual_price_audits_approver_when_required" CHECK (
    NOT "approvalRequired"
    OR (
      "approverUserId" IS NOT NULL
      AND ("reason" IS NOT NULL OR "kind"::text IN ('UNPRICED_LINE_ZERO', 'GIFT'))
    )
  );
