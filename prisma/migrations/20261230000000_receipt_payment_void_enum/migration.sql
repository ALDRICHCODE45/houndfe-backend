-- po-receiving / reversed-receipt payment: enum value only. It is used by the
-- next migration (20261230000100_receipt_payment_void_storage), which must run
-- in a later transaction than the ADD VALUE statement.
ALTER TYPE "ProcurementGoodsReceiptPaymentStatus" ADD VALUE 'VOID';
