-- linked-products / T9 (doc 75 §6.5) — «No son el mismo»: the visible,
-- permanent decision that two products of DIFFERENT sucursales are not the
-- same product. It only hides the pair from GET /product-links/suggestions.
--
--   1. "product_link_dismissals": one row per unordered pair, stored in
--      canonical order (side A = the smaller tenant id, byte order). The
--      CHECK "tenantAId" < "tenantBId" (COLLATE "C") both fixes the order and
--      forbids a pair inside one sucursal; the unique (A, B) pair then makes
--      A–B and B–A the same row. Index (tenantBId, productBId) serves the
--      lookups from side B (the unique serves side A).
--   2. Composite FKs (tenantId, productId) → products(tenantId, id) ON
--      DELETE CASCADE on both sides: each product lives in its sucursal and
--      deleting either product deletes the dismissal (doc 75 §6.5).
--      "createdById" FK users ON DELETE SET NULL (attribution only).
--
-- Not tenant-scoped (names two tenants, like product_link_*): every query
-- filters the tenants explicitly (src/product-links/suggestions/).
--
-- New table only: no existing row is rewritten. Every new FK points from a
-- new (empty) table, so "products" / "users" only take a SHARE ROW EXCLUSIVE
-- lock for the validation of an empty table.
--
-- Failed deploy: fix the cause, then
--   prisma migrate resolve --rolled-back 20270109000000_product_link_dismissals
-- and deploy again (one transaction: nothing stays half applied).
--
-- Rollback (manual, after reverting the code; dismissals are lost — the
-- suggestions show those pairs again; their DISMISS / UNDISMISS audit rows in
-- product_link_events stay):
--   DROP TABLE "product_link_dismissals";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270109000000_product_link_dismissals';
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "product_link_dismissals" (
    "id" TEXT NOT NULL,
    "tenantAId" TEXT NOT NULL,
    "productAId" TEXT NOT NULL,
    "tenantBId" TEXT NOT NULL,
    "productBId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_link_dismissals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "product_link_dismissals_canonical_pair_check" CHECK ("tenantAId" COLLATE "C" < "tenantBId" COLLATE "C")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_link_dismissals_pair_key" ON "product_link_dismissals"("tenantAId", "productAId", "tenantBId", "productBId");

-- CreateIndex
CREATE INDEX "product_link_dismissals_tenantBId_productBId_idx" ON "product_link_dismissals"("tenantBId", "productBId");

-- AddForeignKey
ALTER TABLE "product_link_dismissals" ADD CONSTRAINT "product_link_dismissals_tenantAId_productAId_fkey" FOREIGN KEY ("tenantAId", "productAId") REFERENCES "products"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_dismissals" ADD CONSTRAINT "product_link_dismissals_tenantBId_productBId_fkey" FOREIGN KEY ("tenantBId", "productBId") REFERENCES "products"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_link_dismissals" ADD CONSTRAINT "product_link_dismissals_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
