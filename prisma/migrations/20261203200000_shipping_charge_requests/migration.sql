-- shipping-support-policy / T5 (S6; contract §10) — bot SHIPPING_CHARGE human
-- decisions (docs/chatbot-handoff/shipping-support-fields.md §6,
-- docs/frontend-handoff/42-shipping-charge-decisions.md).
--
-- Additive only, hand-written: one new table, no existing row changes.
--   * One row per bot intake (`sourceRequestId`), same PENDING -> RESOLVED
--     (version 1 -> 2) -> ACK cycle and ACK columns as delivery_zone_requests;
--     the HumanDecisionStatus / HumanDecisionBotOutcome / DeliveryZoneType
--     enums are reused.
--   * `pinsHash` binds the review to the quote pins (phone, lines,
--     destination, expected merchandise total). At most ONE PENDING row per
--     tenant + pins (partial unique index): the intake answers 200 with the
--     existing one.
--   * `approvedQuote` keeps the signed quote of an approval (its opaque id is
--     what the bot reads); the shipping_quotes row holds only the hash.
--
-- Rollback (manual): DROP TABLE "shipping_charge_requests";

-- CreateTable
CREATE TABLE "shipping_charge_requests" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceRequestId" TEXT NOT NULL,
    "canonicalRequestHash" TEXT NOT NULL,
    "submittedCredentialId" TEXT NOT NULL,
    "branchName" TEXT,
    "reasonCode" TEXT NOT NULL,
    "expectedTotalCents" INTEGER NOT NULL,
    "items" JSONB NOT NULL,
    "destination" JSONB NOT NULL,
    "pinsHash" CHAR(64) NOT NULL,
    "customerPhoneCountryCode" TEXT NOT NULL,
    "customerPhone" TEXT NOT NULL,
    "conversationRef" TEXT NOT NULL,
    "lastCustomerMessageAt" TIMESTAMP(3) NOT NULL,
    "zoneType" "DeliveryZoneType" NOT NULL,
    "costCents" INTEGER NOT NULL,
    "computedSupportCents" INTEGER NOT NULL,
    "supportPolicyVersion" INTEGER,
    "status" "HumanDecisionStatus" NOT NULL DEFAULT 'PENDING',
    "version" INTEGER NOT NULL DEFAULT 1,
    "outcome" TEXT,
    "approvedChargeCents" INTEGER,
    "approvedQuote" JSONB,
    "resolutionRequestId" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByActorId" TEXT,
    "resolvedByDisplayName" TEXT,
    "applicationOutcome" "HumanDecisionBotOutcome",
    "applicationAttemptId" TEXT,
    "applicationEvidenceHash" TEXT,
    "providerMessageId" TEXT,
    "providerAcceptedObservedAt" TIMESTAMP(3),
    "applicationAttemptedAt" TIMESTAMP(3),
    "ackReceivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shipping_charge_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shipping_charge_requests_reason_chk" CHECK ("reasonCode" IN ('ORDER_OVER_LIMIT', 'SUPPORT_OVER_LIMIT')),
    CONSTRAINT "shipping_charge_requests_zone_chk" CHECK ("zoneType" IN ('FREE', 'SURCHARGE', 'CARRIER_ONLY')),
    CONSTRAINT "shipping_charge_requests_cents_chk" CHECK (
      "expectedTotalCents" >= 0 AND "costCents" >= 0 AND "computedSupportCents" >= 0
      AND ("approvedChargeCents" IS NULL OR "approvedChargeCents" >= 0)
    ),
    CONSTRAINT "shipping_charge_requests_state_chk" CHECK (
      ("status" = 'PENDING' AND "version" = 1 AND "outcome" IS NULL AND "resolvedAt" IS NULL
        AND "approvedChargeCents" IS NULL AND "approvedQuote" IS NULL)
      OR ("status" = 'RESOLVED' AND "version" = 2 AND "resolvedAt" IS NOT NULL AND (
        ("outcome" = 'APPROVED' AND "approvedChargeCents" IS NOT NULL AND "approvedQuote" IS NOT NULL)
        OR ("outcome" = 'REJECTED' AND "approvedChargeCents" IS NULL AND "approvedQuote" IS NULL)
      ))
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "shipping_charge_requests_tenantId_source_sourceRequestId_key" ON "shipping_charge_requests"("tenantId", "source", "sourceRequestId");

-- CreateIndex
CREATE INDEX "shipping_charge_requests_tenantId_pinsHash_status_idx" ON "shipping_charge_requests"("tenantId", "pinsHash", "status");

-- CreateIndex
CREATE INDEX "shipping_charge_requests_tenantId_status_lastCustomerMessageAt_idx" ON "shipping_charge_requests"("tenantId", "status", "lastCustomerMessageAt");

-- One PENDING review per tenant + pins (migration-authoritative).
CREATE UNIQUE INDEX "shipping_charge_requests_one_pending_per_pins" ON "shipping_charge_requests"("tenantId", "pinsHash") WHERE "status" = 'PENDING';

-- AddForeignKey
ALTER TABLE "shipping_charge_requests" ADD CONSTRAINT "shipping_charge_requests_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
