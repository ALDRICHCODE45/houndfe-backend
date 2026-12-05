-- audit-fixes W3b2b — D31 «Agregar “Vales” y “Otro”, y permitir
-- desactivarlos» (ADMIN-SISTEMA-17) and D11 «Efectivo, Tarjeta,
-- Transferencia y Vales» (VENTAS-16). Handoff 58 §D31/D11.
--
--   SalePaymentMethod      + VOUCHER, OTHER (sale_payments, sale refunds /
--                            settlements, cash_movements)
--   PaymentMethodCategory  + VOUCHER, OTHER (payment_methods catalog)
--
-- Additive only, hand-written: enum values are appended (catalog-only
-- change, no table rewrite, no row touched). Both are non-cash tenders: the
-- existing `cash_movements_method_not_credit` CHECK keeps rejecting CREDIT
-- only, so VOUCHER / OTHER movements land as non-cash channels.
-- «Desactivar» already exists (`payment_methods.isActive`), so no column.
--
-- PostgreSQL ≥ 12 allows ADD VALUE inside the migration transaction; the new
-- labels are not used in this same transaction. IF NOT EXISTS keeps a
-- re-run harmless.
--
-- Rollback: PostgreSQL cannot drop an enum value. Leave the values in place
-- (unused values are harmless) or rebuild the types after checking that no
-- row uses VOUCHER / OTHER.

ALTER TYPE "SalePaymentMethod" ADD VALUE IF NOT EXISTS 'VOUCHER';
ALTER TYPE "SalePaymentMethod" ADD VALUE IF NOT EXISTS 'OTHER';

ALTER TYPE "PaymentMethodCategory" ADD VALUE IF NOT EXISTS 'VOUCHER';
ALTER TYPE "PaymentMethodCategory" ADD VALUE IF NOT EXISTS 'OTHER';
