-- shipping-support-policy / T5b (S6, inbox) — SHIPPING_CHARGE becomes a
-- wrapped subtype of the unified chatbot-requests inbox, exactly like
-- DELIVERY_ZONE (docs/chatbot-handoff/chatbot-requests-bot-contract.md,
-- docs/frontend-handoff/42-shipping-charge-decisions.md).
--
-- Additive, hand-written:
--   * chatbot_requests."shippingChargeRequestId": nullable, unique per tenant
--     (("tenantId", "shippingChargeRequestId"), 1:1 like the other wrapped
--     links; Prisma needs the composite unique for a composite 1:1 FK; review
--     ids are UUIDs, so it is also globally unique), and TENANT-CONSISTENT: the FK is
--     ("tenantId", "shippingChargeRequestId") -> shipping_charge_requests
--     ("tenantId", "id"), so a request can never wrap another tenant's review
--     (the older wrapped links are single-column and proved by the app, M3).
--     NO ACTION like the other wrapped links: deleting a review alone must not
--     erase the request and its audit; a tenant cascade removes both.
--   * shipping_charge_requests ("tenantId", "id") unique: the FK target.
--   * kind_subtype / wrapped_link CHECKs: SHIPPING_CHARGE is a DECISION and
--     carries exactly its own link.
--   * chatbot_attention_settings shape CHECK: `slas` lists 8 (rows saved before
--     this migration; the read fills SHIPPING_CHARGE with its default) or 9
--     entries (every write from now on).
--
-- Locks: the CHECK swaps scan chatbot_requests / chatbot_attention_settings
-- under ACCESS EXCLUSIVE; both tables are small. `SET LOCAL lock_timeout`
-- bounds every lock wait to 5 s; on timeout nothing is applied (run
--   prisma migrate resolve --rolled-back 20261203400100_chatbot_request_shipping_charge_link
-- and redeploy at low traffic).
--
-- Rollback (manual, no SHIPPING_CHARGE request may exist):
--   ALTER TABLE "chatbot_requests"
--     DROP CONSTRAINT "chatbot_requests_tenantId_shippingChargeRequestId_fkey",
--     DROP COLUMN "shippingChargeRequestId";
--   then restore the two CHECKs of 20261110000000_chatbot_requests, the
--   settings shape CHECK of 20261111050000_chatbot_attention_settings, and
--   DROP INDEX "shipping_charge_requests_tenantId_id_key".

SET LOCAL lock_timeout = '5s';

-- CreateIndex
CREATE UNIQUE INDEX "shipping_charge_requests_tenantId_id_key" ON "shipping_charge_requests"("tenantId", "id");

-- AlterTable
ALTER TABLE "chatbot_requests" ADD COLUMN "shippingChargeRequestId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "chatbot_requests_tenantId_shippingChargeRequestId_key" ON "chatbot_requests"("tenantId", "shippingChargeRequestId");

-- AddForeignKey
ALTER TABLE "chatbot_requests" ADD CONSTRAINT "chatbot_requests_tenantId_shippingChargeRequestId_fkey" FOREIGN KEY ("tenantId", "shippingChargeRequestId") REFERENCES "shipping_charge_requests"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- Same CHECKs as 20261110000000_chatbot_requests, plus SHIPPING_CHARGE.
ALTER TABLE "chatbot_requests"
  DROP CONSTRAINT "chatbot_requests_kind_subtype_chk",
  DROP CONSTRAINT "chatbot_requests_wrapped_link_chk",
  ADD CONSTRAINT "chatbot_requests_kind_subtype_chk" CHECK (
    ("kind" = 'DECISION' AND "subtype" IN ('RESTOCK', 'EXPIRATION', 'DELIVERY_ZONE', 'TRANSFER_RECEIPT', 'DISCOUNT', 'SHIPPING_CHARGE'))
    OR ("kind" = 'CLARIFICATION' AND "subtype" = 'UNKNOWN_QUESTION')
    OR ("kind" = 'CONVERSATION' AND "subtype" IN ('TALK_TO_HUMAN', 'COMPLAINT'))
  ),
  -- Exactly the wrapped link the subtype requires, hence at most one.
  ADD CONSTRAINT "chatbot_requests_wrapped_link_chk" CHECK (
    ("humanDecisionId" IS NOT NULL) = ("subtype" IN ('RESTOCK', 'EXPIRATION'))
    AND ("deliveryZoneRequestId" IS NOT NULL) = ("subtype" = 'DELIVERY_ZONE')
    AND ("receiptEvidenceId" IS NOT NULL) = ("subtype" = 'TRANSFER_RECEIPT')
    AND ("shippingChargeRequestId" IS NOT NULL) = ("subtype" = 'SHIPPING_CHARGE')
  );

-- Per-subtype SLA list: 8 entries (saved before T5b) or 9 (with SHIPPING_CHARGE).
ALTER TABLE "chatbot_attention_settings"
  DROP CONSTRAINT "chatbot_attention_settings_shape_chk",
  ADD CONSTRAINT "chatbot_attention_settings_shape_chk" CHECK (
    jsonb_typeof("days") = 'array' AND jsonb_array_length("days") = 7
    AND jsonb_typeof("slas") = 'array' AND jsonb_array_length("slas") IN (8, 9)
  );
