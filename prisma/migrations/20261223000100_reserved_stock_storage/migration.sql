-- reserved-stock / T1 (S2, S6, S8, S10): per-branch stock deduction mode and
-- reserved-stock policy, the stock mode captured on each sale, and the index
-- behind the deferred-sale reserved read. Additive: every existing branch and
-- sale keeps the historic behaviour (AT_SALE / BLOCK).
CREATE TYPE "StockDeductionMode" AS ENUM ('AT_SALE', 'AT_DELIVERY');
CREATE TYPE "ReservedStockPolicy" AS ENUM ('BLOCK', 'ALLOW_WITH_PIN');

ALTER TABLE "tenant_pos_settings"
  ADD COLUMN "stockDeductionMode" "StockDeductionMode" NOT NULL DEFAULT 'AT_SALE',
  ADD COLUMN "reservedStockPolicy" "ReservedStockPolicy" NOT NULL DEFAULT 'BLOCK';

ALTER TABLE "sales"
  ADD COLUMN "stockMode" "StockDeductionMode" NOT NULL DEFAULT 'AT_SALE';

-- Migration-only (Prisma cannot express the predicate): units still held by
-- deferred sales are Σ of these rows per product/variant.
CREATE INDEX "stock_movements_sale_hold_idx" ON "stock_movements" ("tenantId", "productId")
  WHERE "type" IN ('SALE_RESERVE', 'SALE_RELEASE');
