-- po-receiving / reversed-receipt payment (doc 69 §3.2, §3.3).
-- Reversing an OWED receipt voids its payment: status VOID, no due date, the
-- amount (totalCents) is kept for history and it no longer counts as supplier
-- debt. A reversed PAID receipt stays PAID (refundDue on the wire).

-- Data fix: receipts reversed before this rule still read OWED. Idempotent:
-- a second run matches no row.
UPDATE "procurement_goods_receipts"
SET "paymentStatus" = 'VOID',
    "paymentDueDate" = NULL,
    "version" = "version" + 1,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'REVERSED' AND "paymentStatus" = 'OWED';

-- Due date only on OWED (unchanged); a reversed receipt is never OWED; VOID
-- only on a reversed receipt.
ALTER TABLE "procurement_goods_receipts" DROP CONSTRAINT "gr_payment_check";
ALTER TABLE "procurement_goods_receipts" ADD CONSTRAINT "gr_payment_check" CHECK (("paymentStatus" = 'OWED' OR "paymentDueDate" IS NULL)
    AND ("status" = 'ACTIVE' OR "paymentStatus" <> 'OWED')
    AND ("status" = 'REVERSED' OR "paymentStatus" <> 'VOID'));
