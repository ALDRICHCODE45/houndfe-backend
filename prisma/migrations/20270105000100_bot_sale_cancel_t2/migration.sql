-- bot-sale-cancel / T2 (S9 approval modes, S12 deductions;
-- docs/chatbot-handoff/sale-cancel-bot-contract.md §4.7, §6, §7;
-- docs/frontend-handoff/74-cancelaciones-y-reembolsos.md §2–§5, §9). Additive:
--
--   1. tenant_pos_settings: "botCancelMode" (default INSTANT = as before),
--      "botCancelApprovalThresholdCents" (NULL = none; required by
--      APPROVAL_ABOVE_THRESHOLD, enforced by the app; CHECK ≥ 0), the reminder period
--      "botCancelApprovalReminderHours" (default 24, CHECK 1..168) and the
--      refund deduction policy "refundDeductionType" (default NONE) +
--      "refundDeductionPercent" (NUMERIC(5,2), CHECK 0 < p ≤ 100, set exactly
--      when the type is PERCENT).
--   2. sale_refunds: "grossCents" (NULL on refunds created before T2: gross =
--      amountCents), the applied "deductions" snapshot (JSONB array, default
--      '[]') and "version" (default 1). "amountCents" keeps meaning what is
--      owed (now the NET), so settlements are unchanged.
--   3. sale_refund_events: the append-only refund history (CREATED,
--      DEDUCTIONS_CHANGED; T3 adds more), tenant-consistent FK to the refund.
--   4. sale_cancellation_requests: the wrapped row of a CANCELLATION request
--      (sale, reason, bot actor, reminder bookkeeping), tenant-consistent FK
--      to the sale; partial index on "nextReminderAt" for the reminder sweep.
--   5. chatbot_requests."saleCancellationRequestId": nullable, unique per
--      tenant, tenant-consistent FK (NO ACTION, like the other wrapped links);
--      the kind_subtype / wrapped_link CHECKs gain CANCELLATION (a DECISION
--      carrying exactly its own link).
--   6. Partial UNIQUE index "chatbot_feed_items_sale_cancel_request_uq": at
--      most one sale.cancel_approved / sale.cancel_rejected /
--      sale.cancel_still_pending item per (request, type) (the writer inserts
--      with ON CONFLICT DO NOTHING).
--
-- Locks: the CHECK swaps scan chatbot_requests under ACCESS EXCLUSIVE (small
-- table); `SET LOCAL lock_timeout` bounds every wait to 5 s.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270105000100_bot_sale_cancel_t2
-- and deploy again.
--
-- Rollback (manual, after reverting the code; no CANCELLATION request may
-- exist):
--   DROP INDEX "chatbot_feed_items_sale_cancel_request_uq";
--   DELETE FROM "chatbot_feed_items" WHERE "type" IN ('sale.cancel_approved',
--     'sale.cancel_rejected', 'sale.cancel_still_pending');
--   restore the two chatbot_requests CHECKs of 20261203400100;
--   ALTER TABLE "chatbot_requests" DROP CONSTRAINT
--     "chatbot_requests_tenantId_saleCancellationRequestId_fkey",
--     DROP COLUMN "saleCancellationRequestId";
--   DROP TABLE "sale_cancellation_requests"; DROP TABLE "sale_refund_events";
--   ALTER TABLE "sale_refunds" DROP COLUMN "grossCents", DROP COLUMN
--     "deductions", DROP COLUMN "version";
--   ALTER TABLE "tenant_pos_settings" DROP CONSTRAINT
--     "tenant_pos_settings_bot_cancel_reminder_hours_chk", DROP CONSTRAINT
--     "tenant_pos_settings_refund_deduction_percent_chk", DROP COLUMN
--     "botCancelMode", DROP COLUMN "botCancelApprovalThresholdCents", DROP
--     COLUMN "botCancelApprovalReminderHours", DROP COLUMN
--     "refundDeductionType", DROP COLUMN "refundDeductionPercent";
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "tenant_pos_settings" ADD COLUMN     "botCancelApprovalReminderHours" INTEGER NOT NULL DEFAULT 24,
ADD COLUMN     "botCancelApprovalThresholdCents" INTEGER,
ADD COLUMN     "botCancelMode" "BotCancelMode" NOT NULL DEFAULT 'INSTANT',
ADD COLUMN     "refundDeductionPercent" DECIMAL(5,2),
ADD COLUMN     "refundDeductionType" "RefundDeductionType" NOT NULL DEFAULT 'NONE';

ALTER TABLE "tenant_pos_settings"
  ADD CONSTRAINT "tenant_pos_settings_bot_cancel_reminder_hours_chk"
    CHECK ("botCancelApprovalReminderHours" BETWEEN 1 AND 168),
  ADD CONSTRAINT "tenant_pos_settings_bot_cancel_threshold_chk"
    CHECK ("botCancelApprovalThresholdCents" IS NULL OR "botCancelApprovalThresholdCents" >= 0),
  ADD CONSTRAINT "tenant_pos_settings_refund_deduction_percent_chk"
    CHECK (
      ("refundDeductionType" = 'PERCENT'
        AND "refundDeductionPercent" > 0 AND "refundDeductionPercent" <= 100)
      OR ("refundDeductionType" <> 'PERCENT' AND "refundDeductionPercent" IS NULL)
    );

-- AlterTable
ALTER TABLE "sale_refunds" ADD COLUMN     "deductions" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "grossCents" INTEGER,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "sale_refund_events" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleRefundId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorName" TEXT,
    "reason" TEXT,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_refund_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sale_cancellation_requests" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "reason" "SaleCancelReason" NOT NULL,
    "requestedByUserId" TEXT,
    "reminderCount" INTEGER NOT NULL DEFAULT 0,
    "lastReminderAt" TIMESTAMP(3),
    "nextReminderAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sale_cancellation_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sale_refund_events_tenantId_saleRefundId_createdAt_idx" ON "sale_refund_events"("tenantId", "saleRefundId", "createdAt");

-- CreateIndex
CREATE INDEX "sale_cancellation_requests_tenantId_saleId_idx" ON "sale_cancellation_requests"("tenantId", "saleId");

-- CreateIndex
CREATE UNIQUE INDEX "sale_cancellation_requests_tenantId_id_key" ON "sale_cancellation_requests"("tenantId", "id");

-- CreateIndex (partial; the reminder sweep's due rows. Not expressible in
-- schema.prisma, the migration is authoritative)
CREATE INDEX "sale_cancellation_requests_reminder_due_idx"
  ON "sale_cancellation_requests" ("nextReminderAt")
  WHERE "nextReminderAt" IS NOT NULL;

-- AddForeignKey
ALTER TABLE "sale_refund_events" ADD CONSTRAINT "sale_refund_events_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_refund_events" ADD CONSTRAINT "sale_refund_events_tenantId_saleRefundId_fkey" FOREIGN KEY ("tenantId", "saleRefundId") REFERENCES "sale_refunds"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_cancellation_requests" ADD CONSTRAINT "sale_cancellation_requests_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sale_cancellation_requests" ADD CONSTRAINT "sale_cancellation_requests_tenantId_saleId_fkey" FOREIGN KEY ("tenantId", "saleId") REFERENCES "sales"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "chatbot_requests" ADD COLUMN     "saleCancellationRequestId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "chatbot_requests_tenantId_saleCancellationRequestId_key" ON "chatbot_requests"("tenantId", "saleCancellationRequestId");

-- AddForeignKey
ALTER TABLE "chatbot_requests" ADD CONSTRAINT "chatbot_requests_tenantId_saleCancellationRequestId_fkey" FOREIGN KEY ("tenantId", "saleCancellationRequestId") REFERENCES "sale_cancellation_requests"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- Same CHECKs as 20261203400100_chatbot_request_shipping_charge_link, plus
-- CANCELLATION.
ALTER TABLE "chatbot_requests"
  DROP CONSTRAINT "chatbot_requests_kind_subtype_chk",
  DROP CONSTRAINT "chatbot_requests_wrapped_link_chk",
  ADD CONSTRAINT "chatbot_requests_kind_subtype_chk" CHECK (
    ("kind" = 'DECISION' AND "subtype" IN ('RESTOCK', 'EXPIRATION', 'DELIVERY_ZONE', 'TRANSFER_RECEIPT', 'DISCOUNT', 'SHIPPING_CHARGE', 'CANCELLATION'))
    OR ("kind" = 'CLARIFICATION' AND "subtype" = 'UNKNOWN_QUESTION')
    OR ("kind" = 'CONVERSATION' AND "subtype" IN ('TALK_TO_HUMAN', 'COMPLAINT'))
  ),
  -- Exactly the wrapped link the subtype requires, hence at most one.
  ADD CONSTRAINT "chatbot_requests_wrapped_link_chk" CHECK (
    ("humanDecisionId" IS NOT NULL) = ("subtype" IN ('RESTOCK', 'EXPIRATION'))
    AND ("deliveryZoneRequestId" IS NOT NULL) = ("subtype" = 'DELIVERY_ZONE')
    AND ("receiptEvidenceId" IS NOT NULL) = ("subtype" = 'TRANSFER_RECEIPT')
    AND ("shippingChargeRequestId" IS NOT NULL) = ("subtype" = 'SHIPPING_CHARGE')
    AND ("saleCancellationRequestId" IS NOT NULL) = ("subtype" = 'CANCELLATION')
  );

-- CreateIndex (partial; not expressible in schema.prisma, the migration is
-- authoritative)
CREATE UNIQUE INDEX "chatbot_feed_items_sale_cancel_request_uq"
  ON "chatbot_feed_items" ("tenantId", "type", (("payload" ->> 'requestId')))
  WHERE "type" IN ('sale.cancel_approved', 'sale.cancel_rejected', 'sale.cancel_still_pending');
