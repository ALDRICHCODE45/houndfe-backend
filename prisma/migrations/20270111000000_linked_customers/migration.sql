-- linked-customers / T1 (doc 76 §1, §2, §7) — cross-branch customer link
-- groups, the «¿es el mismo cliente?» pair decisions and the link audit.
-- Mirrors 20270108000000_linked_products, 20270109000000_product_link_dismissals
-- and 20270110000000_product_link_event_history.
--
--   1. Enums "CustomerLinkOrigin" (COPY | LINK | DUPLICATE_CHECK) and
--      "CustomerPairDecisionStatus" (PENDING | DISTINCT; SAME is never stored:
--      it links the pair).
--   2. Unique index "customers_tenantId_id_key" on customers(tenantId, id):
--      the target of the composite FKs below (customers had only its PK).
--      Always satisfiable ("id" is the PK, so no existing row can violate
--      it). The build holds a SHARE lock on "customers" (reads go on, writes
--      wait) for the duration of one btree build; bounded by lock_timeout
--      for acquiring it. Same pattern as "sales_tenantId_id_key"
--      (20260921233000_add_promotion_capacity_usage).
--   3. "customer_link_groups": one row per group of "the same customer"
--      across sucursales. "createdById" FK users ON DELETE SET NULL.
--   4. "customer_link_members": one customer per sucursal per group
--      (unique (groupId, tenantId), which also serves groupId lookups) and
--      one group per customer (unique (tenantId, customerId)). Composite FK
--      (tenantId, customerId) → customers(tenantId, id) ON DELETE CASCADE.
--      Group FK CASCADE; tenant FK CASCADE; "linkedById" SET NULL.
--   5. "customer_pair_decisions": one row per unordered pair, canonical
--      order (side A = the smaller tenant id, byte order). CHECK "tenantAId"
--      < "tenantBId" (COLLATE "C") fixes the order and forbids a pair inside
--      one sucursal; the unique pair then makes A–B and B–A the same row.
--      CHECK "matchedBy" non-null, non-empty, subset of {PHONE, EMAIL}.
--      Composite FKs to customers ON DELETE CASCADE on both sides;
--      "createdById" / "resolvedById" FK users ON DELETE SET NULL. Index
--      (tenantBId, customerBId) serves side B (the unique serves side A).
--   6. "customer_link_events": audit, one row per target sucursal, same
--      columns as product_link_events after its phase 4. "op" / "status"
--      text validated in code; never values, only key names. Customer ids
--      are plain ids with NO FK (the history survives deleting a customer).
--      Actor and tenants RESTRICT (audit evidence), group SET NULL (history
--      survives a dissolve). Indexes (groupId, createdAt) and the two
--      history sides (tenant, customer, createdAt DESC, id DESC).
--
-- Not tenant-scoped (names several tenants): the models are NOT in
-- TENANT_SCOPED_MODELS; every query names its tenants (src/customer-links/).
-- Never copied nor propagated through a link: credit, store credit,
-- isTrusted, sales (doc 76 §1, §6.1) — no column here references them.
--
-- Additive only: new tables, enums and one index; no existing row or column
-- is rewritten. Every new FK points from a new (empty) table, so the
-- referenced tables only take a SHARE ROW EXCLUSIVE lock for the validation
-- of an empty table.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270111000000_linked_customers
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; links, decisions and their
-- audit are lost — export them first if they matter):
--   DROP TABLE "customer_link_events";
--   DROP TABLE "customer_pair_decisions";
--   DROP TABLE "customer_link_members";
--   DROP TABLE "customer_link_groups";
--   DROP TYPE "CustomerPairDecisionStatus";
--   DROP TYPE "CustomerLinkOrigin";
--   DROP INDEX "customers_tenantId_id_key";
--   DELETE FROM "user_preferences" WHERE "key" = 'linked-customers';  -- optional
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270111000000_linked_customers';
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "CustomerLinkOrigin" AS ENUM ('COPY', 'LINK', 'DUPLICATE_CHECK');

-- CreateEnum
CREATE TYPE "CustomerPairDecisionStatus" AS ENUM ('PENDING', 'DISTINCT');

-- CreateIndex
CREATE UNIQUE INDEX "customers_tenantId_id_key" ON "customers"("tenantId", "id");

-- CreateTable
CREATE TABLE "customer_link_groups" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,

    CONSTRAINT "customer_link_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_link_members" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "origin" "CustomerLinkOrigin" NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "linkedById" TEXT,

    CONSTRAINT "customer_link_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_pair_decisions" (
    "id" TEXT NOT NULL,
    "tenantAId" TEXT NOT NULL,
    "customerAId" TEXT NOT NULL,
    "tenantBId" TEXT NOT NULL,
    "customerBId" TEXT NOT NULL,
    "status" "CustomerPairDecisionStatus" NOT NULL,
    "matchedBy" TEXT[],
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "customer_pair_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "customer_pair_decisions_canonical_pair_check" CHECK ("tenantAId" COLLATE "C" < "tenantBId" COLLATE "C"),
    CONSTRAINT "customer_pair_decisions_matched_by_check" CHECK ("matchedBy" IS NOT NULL AND cardinality("matchedBy") > 0 AND "matchedBy" <@ ARRAY['PHONE', 'EMAIL']::TEXT[])
);

-- CreateTable
CREATE TABLE "customer_link_events" (
    "id" TEXT NOT NULL,
    "groupId" TEXT,
    "actorId" TEXT NOT NULL,
    "sourceTenantId" TEXT NOT NULL,
    "targetTenantId" TEXT,
    "sourceCustomerId" TEXT,
    "targetCustomerId" TEXT,
    "op" TEXT NOT NULL,
    "fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "excludedKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "warnings" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "code" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_link_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "customer_link_members_tenantId_customerId_key" ON "customer_link_members"("tenantId", "customerId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_link_members_groupId_tenantId_key" ON "customer_link_members"("groupId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "customer_pair_decisions_pair_key" ON "customer_pair_decisions"("tenantAId", "customerAId", "tenantBId", "customerBId");

-- CreateIndex
CREATE INDEX "customer_pair_decisions_tenantBId_customerBId_idx" ON "customer_pair_decisions"("tenantBId", "customerBId");

-- CreateIndex
CREATE INDEX "customer_link_events_groupId_createdAt_idx" ON "customer_link_events"("groupId", "createdAt");

-- CreateIndex
CREATE INDEX "customer_link_events_source_history_idx" ON "customer_link_events"("sourceTenantId", "sourceCustomerId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "customer_link_events_target_history_idx" ON "customer_link_events"("targetTenantId", "targetCustomerId", "createdAt" DESC, "id" DESC);

-- AddForeignKey
ALTER TABLE "customer_link_groups" ADD CONSTRAINT "customer_link_groups_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_members" ADD CONSTRAINT "customer_link_members_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "customer_link_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_members" ADD CONSTRAINT "customer_link_members_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_members" ADD CONSTRAINT "customer_link_members_tenantId_customerId_fkey" FOREIGN KEY ("tenantId", "customerId") REFERENCES "customers"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_members" ADD CONSTRAINT "customer_link_members_linkedById_fkey" FOREIGN KEY ("linkedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_pair_decisions" ADD CONSTRAINT "customer_pair_decisions_tenantAId_customerAId_fkey" FOREIGN KEY ("tenantAId", "customerAId") REFERENCES "customers"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_pair_decisions" ADD CONSTRAINT "customer_pair_decisions_tenantBId_customerBId_fkey" FOREIGN KEY ("tenantBId", "customerBId") REFERENCES "customers"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_pair_decisions" ADD CONSTRAINT "customer_pair_decisions_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_pair_decisions" ADD CONSTRAINT "customer_pair_decisions_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_events" ADD CONSTRAINT "customer_link_events_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "customer_link_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_events" ADD CONSTRAINT "customer_link_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_events" ADD CONSTRAINT "customer_link_events_sourceTenantId_fkey" FOREIGN KEY ("sourceTenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_link_events" ADD CONSTRAINT "customer_link_events_targetTenantId_fkey" FOREIGN KEY ("targetTenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
