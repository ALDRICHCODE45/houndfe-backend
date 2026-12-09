-- customer-credit / T1 (S1, S2, S4): branch credit defaults, the per-customer
-- credit override and the audit of manager-approved credit overrides.
-- Additive: new enums (no value is added to an existing enum), new nullable or
-- defaulted columns and one new table. With the defaults (15 days, no limit,
-- WARN, overdue OFF) every existing branch and customer keeps the historic
-- behaviour.
CREATE TYPE "CreditOverLimitPolicy" AS ENUM ('ALLOW', 'WARN', 'ALLOW_WITH_PIN', 'BLOCK');
CREATE TYPE "CreditOverduePolicy" AS ENUM ('OFF', 'WARN', 'ALLOW_WITH_PIN', 'BLOCK');

ALTER TABLE "tenant_pos_settings"
  ADD COLUMN "defaultCreditDays" INTEGER NOT NULL DEFAULT 15,
  ADD COLUMN "defaultCreditLimitCents" INTEGER,
  ADD COLUMN "creditOverLimitPolicy" "CreditOverLimitPolicy" NOT NULL DEFAULT 'WARN',
  ADD COLUMN "creditOverduePolicy" "CreditOverduePolicy" NOT NULL DEFAULT 'OFF',
  ADD CONSTRAINT "tenant_pos_settings_default_credit_days_range" CHECK ("defaultCreditDays" BETWEEN 1 AND 365),
  ADD CONSTRAINT "tenant_pos_settings_default_credit_limit_nonneg" CHECK ("defaultCreditLimitCents" IS NULL OR "defaultCreditLimitCents" >= 0);

ALTER TABLE "customers"
  ADD COLUMN "creditEnabled" BOOLEAN,
  ADD COLUMN "creditLimitCents" INTEGER,
  ADD COLUMN "creditDays" INTEGER,
  ADD COLUMN "creditNote" TEXT,
  ADD CONSTRAINT "customers_credit_days_range" CHECK ("creditDays" IS NULL OR "creditDays" BETWEEN 1 AND 365),
  ADD CONSTRAINT "customers_credit_limit_nonneg" CHECK ("creditLimitCents" IS NULL OR "creditLimitCents" >= 0);

CREATE TABLE "sale_credit_overrides" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "overLimit" BOOLEAN NOT NULL,
    "overdue" BOOLEAN NOT NULL,
    "limitCents" INTEGER,
    "openDebtCents" INTEGER NOT NULL,
    "requestedCents" INTEGER NOT NULL,
    "overdueDebtCents" INTEGER NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "approverUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_credit_overrides_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sale_credit_overrides_reason_present" CHECK ("overLimit" OR "overdue"),
    CONSTRAINT "sale_credit_overrides_requested_positive" CHECK ("requestedCents" > 0)
);

CREATE INDEX "sale_credit_overrides_tenantId_saleId_idx" ON "sale_credit_overrides"("tenantId", "saleId");
CREATE INDEX "sale_credit_overrides_tenantId_customerId_createdAt_idx" ON "sale_credit_overrides"("tenantId", "customerId", "createdAt");

ALTER TABLE "sale_credit_overrides" ADD CONSTRAINT "sale_credit_overrides_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sale_credit_overrides" ADD CONSTRAINT "sale_credit_overrides_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
