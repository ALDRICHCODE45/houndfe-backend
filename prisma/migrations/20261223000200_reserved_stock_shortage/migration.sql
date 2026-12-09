-- reserved-stock / T2 (S6, S7): deferred-sale shortages caused by a
-- manager-approved sale of reserved stock (ALLOW_WITH_PIN) and the audit of
-- those overrides. Additive: two new tables, no change to existing rows.

CREATE TABLE "sale_stock_shortages" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT,
    "quantity" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sale_stock_shortages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sale_stock_shortages_quantity_positive" CHECK ("quantity" > 0)
);

CREATE INDEX "sale_stock_shortages_tenantId_saleId_idx" ON "sale_stock_shortages"("tenantId", "saleId");

-- One row per sale + product + variant (NULL variant = product level).
CREATE UNIQUE INDEX "sale_stock_shortages_line_key" ON "sale_stock_shortages"("saleId", "productId", COALESCE("variantId", ''));

ALTER TABLE "sale_stock_shortages" ADD CONSTRAINT "sale_stock_shortages_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sale_stock_shortages" ADD CONSTRAINT "sale_stock_shortages_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "sale_reserved_stock_overrides" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "donorSaleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT,
    "quantity" INTEGER NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "approverUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_reserved_stock_overrides_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sale_reserved_stock_overrides_quantity_positive" CHECK ("quantity" > 0)
);

CREATE INDEX "sale_reserved_stock_overrides_tenantId_saleId_idx" ON "sale_reserved_stock_overrides"("tenantId", "saleId");
CREATE INDEX "sale_reserved_stock_overrides_tenantId_donorSaleId_idx" ON "sale_reserved_stock_overrides"("tenantId", "donorSaleId");

ALTER TABLE "sale_reserved_stock_overrides" ADD CONSTRAINT "sale_reserved_stock_overrides_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sale_reserved_stock_overrides" ADD CONSTRAINT "sale_reserved_stock_overrides_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sale_reserved_stock_overrides" ADD CONSTRAINT "sale_reserved_stock_overrides_donorSaleId_fkey" FOREIGN KEY ("donorSaleId") REFERENCES "sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
