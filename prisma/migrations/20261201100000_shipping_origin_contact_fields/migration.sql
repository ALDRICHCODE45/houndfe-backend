-- pos-orders-shipping / T1 (contract §6, §11.2) — label sender data and Carta
-- Porte defaults on the sucursal shipping origin, edited in the existing
-- shipping-origin settings screen.
--
-- Additive only, hand-written: six nullable TEXT columns (metadata-only ADD
-- COLUMN, existing rows get NULL, no rewrite). Formats (email, RFC, SAT codes)
-- are validated by the API, so no CHECK pins a catalog that may change.
ALTER TABLE "shipping_origins"
  ADD COLUMN "contactName" TEXT,
  ADD COLUMN "contactEmail" TEXT,
  ADD COLUMN "rfc" TEXT,
  ADD COLUMN "defaultSatProductCode" TEXT,
  ADD COLUMN "defaultSatUnitCode" TEXT,
  ADD COLUMN "defaultSkydropxPackageType" TEXT;
