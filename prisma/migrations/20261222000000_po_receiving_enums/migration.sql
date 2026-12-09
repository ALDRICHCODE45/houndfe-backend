-- po-receiving / T1: enum values only. They are used by the next migration
-- (20261222000100_po_receiving_storage), which must run in a later
-- transaction than the ADD VALUE statements.
ALTER TYPE "ProcurementPurchaseOrderStatus" ADD VALUE 'PARTIALLY_RECEIVED';
ALTER TYPE "ProcurementPurchaseOrderStatus" ADD VALUE 'RECEIVED';
ALTER TYPE "ProcurementPurchaseOrderStatus" ADD VALUE 'CLOSED';
ALTER TYPE "ProcurementPurchaseOrderOperation" ADD VALUE 'RECEIVE';
ALTER TYPE "ProcurementPurchaseOrderOperation" ADD VALUE 'CLOSE';
ALTER TYPE "ProcurementPurchaseOrderOperation" ADD VALUE 'RECEIPT_REVERSAL';
ALTER TYPE "StockMovementType" ADD VALUE 'PURCHASE_RECEIPT';
ALTER TYPE "StockMovementType" ADD VALUE 'PURCHASE_RECEIPT_REVERSAL';
ALTER TYPE "StockMovementGroupType" ADD VALUE 'PURCHASE_RECEIPT';
