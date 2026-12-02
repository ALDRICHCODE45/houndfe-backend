-- pos-orders-shipping L18 (owner, 2026-12-02) — a confirmed carrier order
-- without an active shipment may re-quote and choose another option without
-- changing the customer charge. Each change is audited in
-- `sale_shipping_charge_adjustments` with the new kind OPTION_CHANGE and
-- `details = { previous, new }` (quote ids, option, costs).
--
-- Additive only: one new enum value; existing rows and CHECKs unchanged
-- (OPTION_CHANGE rows carry previousCents = newCents = the unchanged charge).
ALTER TYPE "SaleShippingAdjustmentKind" ADD VALUE IF NOT EXISTS 'OPTION_CHANGE';
