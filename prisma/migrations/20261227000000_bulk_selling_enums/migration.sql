-- bulk-selling / T1 (S2): enum value only. It is used by the conversion
-- endpoint (POST /products/:id/bulk), which must run in a later transaction
-- than the ADD VALUE statement.
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'UNIT_CONVERSION';
