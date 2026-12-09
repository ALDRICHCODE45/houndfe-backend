-- reserved-stock / T1: enum values only. They are used by the next migration
-- (20261223000100_reserved_stock_storage, partial index predicate), which must
-- run in a later transaction than the ADD VALUE statements.
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'SALE_RESERVE';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'SALE_RELEASE';
