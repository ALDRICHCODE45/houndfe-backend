-- shipping-support-policy / T1 (S1; contract §1, §4, §8) — versioned shipping
-- support («apoyo de envío») policies and the policy snapshot on quotes.
--
-- Additive only, hand-written: one new table and three nullable columns on
-- shipping_quotes; no existing row changes.
--   * shipping_support_policies: one row per published version, immutable.
--     Version unique per tenant; at most ONE active row per tenant (partial
--     unique index — Prisma cannot express it), the backstop of the publish
--     transaction (deactivate old + insert new).
--   * No row is inserted here: version 1 of each tenant is seeded lazily on
--     first read from the SHIPPING_CREDIT_* env rule (runtime values SQL
--     cannot see), INSERT … ON CONFLICT DO NOTHING (idempotent, race-free).
--   * shipping_quotes.supportPolicyId / supportPolicyVersion /
--     supportBreakdown: the policy that priced the quote's credit. Null on
--     rows written before this migration. Snapshot only (no FK).

-- CreateTable
CREATE TABLE "shipping_support_policies" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL,
    "rules" JSONB NOT NULL,
    "combine" TEXT NOT NULL DEFAULT 'MAX',
    "appliesToCarrier" BOOLEAN NOT NULL,
    "appliesToOwnRouteSurcharge" BOOLEAN NOT NULL,
    "maxPerOrderCents" INTEGER,
    "botEscalationOrderTotalAboveCents" INTEGER,
    "botEscalationSupportAboveCents" INTEGER,
    "note" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shipping_support_policies_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shipping_support_policies_version_chk" CHECK ("version" >= 1),
    CONSTRAINT "shipping_support_policies_combine_chk" CHECK ("combine" = 'MAX'),
    CONSTRAINT "shipping_support_policies_rules_chk" CHECK (jsonb_typeof("rules") = 'array'),
    CONSTRAINT "shipping_support_policies_cents_chk" CHECK (
      ("maxPerOrderCents" IS NULL OR "maxPerOrderCents" >= 0)
      AND ("botEscalationOrderTotalAboveCents" IS NULL OR "botEscalationOrderTotalAboveCents" >= 0)
      AND ("botEscalationSupportAboveCents" IS NULL OR "botEscalationSupportAboveCents" >= 0)
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "shipping_support_policies_tenantId_version_key" ON "shipping_support_policies"("tenantId", "version");

-- CreateIndex
CREATE INDEX "shipping_support_policies_tenantId_createdAt_idx" ON "shipping_support_policies"("tenantId", "createdAt");

-- One active version per tenant (migration-authoritative).
CREATE UNIQUE INDEX "shipping_support_policies_one_active_per_tenant" ON "shipping_support_policies"("tenantId") WHERE "active";

-- AddForeignKey
ALTER TABLE "shipping_support_policies" ADD CONSTRAINT "shipping_support_policies_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "shipping_quotes"
    ADD COLUMN "supportPolicyId" TEXT,
    ADD COLUMN "supportPolicyVersion" INTEGER,
    ADD COLUMN "supportBreakdown" JSONB;
