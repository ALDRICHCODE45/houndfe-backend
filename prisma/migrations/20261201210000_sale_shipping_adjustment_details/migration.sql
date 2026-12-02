-- pos-orders-shipping / T2 fix D5 (contract §11.1 Q8) — the PACKAGE_OVERRIDE
-- audit row keeps what was overridden: the dimensions/weight and the POS quote
-- row they priced, as `{ packageOverride: {...}, shippingQuoteId }`.
--
-- Additive only: one nullable column, existing rows keep NULL (no backfill).
ALTER TABLE "sale_shipping_charge_adjustments" ADD COLUMN "details" JSONB;
