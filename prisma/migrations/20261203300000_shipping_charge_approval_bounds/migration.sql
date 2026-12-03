-- shipping-support-policy / T5 verify (S6; contract §10.1) — bounds of the
-- same-pin approval reuse and exact resolve replay
-- (docs/chatbot-handoff/shipping-support-fields.md §6,
-- docs/frontend-handoff/42-shipping-charge-decisions.md §5).
--
-- Additive, hand-written:
--   * `approvedCostCents` / `approvedSupportCents`: the cost the staff
--     approval was priced on and the support absorbed at it. A same-pin
--     re-quote reuses the approval only while the current cost is <= the
--     approved cost (the support never grows beyond the approved one).
--     Backfilled for existing APPROVED rows from their signed quote.
--   * `resolutionRequestHash`: sha-256 of the resolve decision and amount; a
--     replay of the same `resolutionRequestId` with another decision or
--     amount is a 409 instead of a silent replay. NULL on older rows.
--
-- Rollback (manual):
--   ALTER TABLE "shipping_charge_requests"
--     DROP CONSTRAINT "shipping_charge_requests_approval_bounds_chk",
--     DROP COLUMN "approvedCostCents",
--     DROP COLUMN "approvedSupportCents",
--     DROP COLUMN "resolutionRequestHash";

-- AlterTable
ALTER TABLE "shipping_charge_requests"
  ADD COLUMN "approvedCostCents" INTEGER,
  ADD COLUMN "approvedSupportCents" INTEGER,
  ADD COLUMN "resolutionRequestHash" CHAR(64);

-- Backfill the approvals signed before this migration (their signed quote
-- holds the cost and support of the approval).
UPDATE "shipping_charge_requests"
SET "approvedCostCents" = ("approvedQuote"->>'costCents')::int,
    "approvedSupportCents" = ("approvedQuote"->>'creditCents')::int
WHERE "outcome" = 'APPROVED'
  AND jsonb_typeof("approvedQuote"->'costCents') = 'number'
  AND jsonb_typeof("approvedQuote"->'creditCents') = 'number';

-- An approval carries both (charge + support = cost); nothing else does.
ALTER TABLE "shipping_charge_requests"
  ADD CONSTRAINT "shipping_charge_requests_approval_bounds_chk" CHECK (
    ("outcome" IS DISTINCT FROM 'APPROVED'
      AND "approvedCostCents" IS NULL AND "approvedSupportCents" IS NULL)
    OR ("outcome" = 'APPROVED'
      AND "approvedCostCents" IS NOT NULL AND "approvedSupportCents" IS NOT NULL
      AND "approvedCostCents" >= 0 AND "approvedSupportCents" >= 0
      AND "approvedChargeCents" + "approvedSupportCents" = "approvedCostCents")
  );
