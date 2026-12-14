-- linked-products / T1 (doc 75 §1, §2, §7, §8) — cross-branch product link
-- groups, their variant links, the link audit and per-person preferences.
--
--   1. Enum "ProductLinkOrigin" (COPY | LINK_EXISTING | IMPORT).
--   2. "product_link_groups": one row per group of "the same product" across
--      sucursales. "createdById" FK users ON DELETE SET NULL (attribution
--      only: deleting a person never deletes nor blocks a shared group).
--   3. "product_link_members": one product per sucursal per group
--      (unique (groupId, tenantId), which also serves groupId lookups) and
--      one group per product (unique (tenantId, productId)). Composite FK
--      (tenantId, productId) → products(tenantId, id) ON DELETE CASCADE: the
--      product lives in that sucursal and deleting it removes its membership.
--      Group FK CASCADE; tenant FK CASCADE; "linkedById" SET NULL.
--   4. "product_variant_links": variants of one group joined by
--      "variantLinkKey" (uuid). unique (tenantId, variantId) and
--      (groupId, variantLinkKey, tenantId). FK (groupId, tenantId) →
--      product_link_members(groupId, tenantId) CASCADE (the sucursal must be a
--      member; unlinking it drops its variant links), group / tenant / variant
--      FKs CASCADE.
--   5. "product_link_events": audit, one row per target sucursal. "op" and
--      "status" are text validated in code. actor and tenants RESTRICT (audit
--      evidence), group SET NULL (history survives a dissolve). Index
--      (groupId, createdAt).
--   6. "user_preferences": PK (userId, key), value JSONB, user CASCADE.
--
-- New tables only: no existing row is rewritten. Every new FK points from a
-- new (empty) table, so the referenced tables only take a SHARE ROW EXCLUSIVE
-- lock for the validation of an empty table.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270108000000_linked_products
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; the links and their audit are
-- lost — export them first if they matter):
--   DROP TABLE "user_preferences";
--   DROP TABLE "product_link_events";
--   DROP TABLE "product_variant_links";
--   DROP TABLE "product_link_members";
--   DROP TABLE "product_link_groups";
--   DROP TYPE "ProductLinkOrigin";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270108000000_linked_products';
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "ProductLinkOrigin" AS ENUM ('COPY', 'LINK_EXISTING', 'IMPORT');

-- CreateTable
CREATE TABLE "product_link_groups" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,

    CONSTRAINT "product_link_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_link_members" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "origin" "ProductLinkOrigin" NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "linkedById" TEXT,

    CONSTRAINT "product_link_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_variant_links" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "variantLinkKey" UUID NOT NULL,
    "tenantId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,

    CONSTRAINT "product_variant_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_link_events" (
    "id" TEXT NOT NULL,
    "groupId" TEXT,
    "actorId" TEXT NOT NULL,
    "sourceTenantId" TEXT NOT NULL,
    "targetTenantId" TEXT,
    "op" TEXT NOT NULL,
    "fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_link_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_preferences" (
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_preferences_pkey" PRIMARY KEY ("userId","key")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_link_members_tenantId_productId_key" ON "product_link_members"("tenantId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "product_link_members_groupId_tenantId_key" ON "product_link_members"("groupId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "product_variant_links_tenantId_variantId_key" ON "product_variant_links"("tenantId", "variantId");

-- CreateIndex
CREATE UNIQUE INDEX "product_variant_links_groupId_variantLinkKey_tenantId_key" ON "product_variant_links"("groupId", "variantLinkKey", "tenantId");

-- CreateIndex
CREATE INDEX "product_link_events_groupId_createdAt_idx" ON "product_link_events"("groupId", "createdAt");

-- AddForeignKey
ALTER TABLE "product_link_groups" ADD CONSTRAINT "product_link_groups_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_members" ADD CONSTRAINT "product_link_members_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "product_link_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_members" ADD CONSTRAINT "product_link_members_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_members" ADD CONSTRAINT "product_link_members_tenantId_productId_fkey" FOREIGN KEY ("tenantId", "productId") REFERENCES "products"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_members" ADD CONSTRAINT "product_link_members_linkedById_fkey" FOREIGN KEY ("linkedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variant_links" ADD CONSTRAINT "product_variant_links_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "product_link_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variant_links" ADD CONSTRAINT "product_variant_links_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variant_links" ADD CONSTRAINT "product_variant_links_groupId_tenantId_fkey" FOREIGN KEY ("groupId", "tenantId") REFERENCES "product_link_members"("groupId", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variant_links" ADD CONSTRAINT "product_variant_links_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_events" ADD CONSTRAINT "product_link_events_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "product_link_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_events" ADD CONSTRAINT "product_link_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_events" ADD CONSTRAINT "product_link_events_sourceTenantId_fkey" FOREIGN KEY ("sourceTenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_events" ADD CONSTRAINT "product_link_events_targetTenantId_fkey" FOREIGN KEY ("targetTenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_preferences" ADD CONSTRAINT "user_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
