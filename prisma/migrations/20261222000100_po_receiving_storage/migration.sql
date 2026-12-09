-- po-receiving / T1 (O4 / D27): goods receipts against purchase orders and
-- direct purchases. Additive: existing orders keep their status and every new
-- column gets a neutral default (received/closed "0", close fields NULL).

-- ---------------------------------------------------------------------------
-- Purchase orders: close-short header fields and per-line progress.
-- ---------------------------------------------------------------------------
ALTER TABLE "procurement_purchase_orders"
  ADD COLUMN "closedAt" TIMESTAMP(3),
  ADD COLUMN "closedByDisplayName" TEXT,
  ADD COLUMN "closeReason" TEXT;

ALTER TABLE "procurement_purchase_order_lines"
  ADD COLUMN "receivedQuantity" TEXT NOT NULL DEFAULT '0',
  ADD COLUMN "closedQuantity" TEXT NOT NULL DEFAULT '0',
  ADD COLUMN "lineCloseReason" TEXT;

ALTER TABLE "procurement_purchase_order_lines"
  ADD CONSTRAINT "po_line_received_check" CHECK ("receivedQuantity" ~ '^(0|[1-9][0-9]*)(\.[0-9]{1,3})?$'),
  ADD CONSTRAINT "po_line_closed_check" CHECK ("closedQuantity" ~ '^(0|[1-9][0-9]*)(\.[0-9]{1,3})?$'),
  ADD CONSTRAINT "po_line_close_reason_check" CHECK ("lineCloseReason" IS NULL OR char_length("lineCloseReason") <= 500);

-- Receiving statuses all come from CONFIRMED: confirmation fields set, no
-- cancellation; only CLOSED carries the close fields.
ALTER TABLE "procurement_purchase_orders"
  DROP CONSTRAINT "po_status_transition_check",
  DROP CONSTRAINT "po_frozen_subtotals_check";
ALTER TABLE "procurement_purchase_orders"
  ADD CONSTRAINT "po_status_transition_check" CHECK (
    ("status" = 'DRAFT' AND "confirmedAt" IS NULL AND "confirmedByDisplayName" IS NULL
      AND "cancelledAt" IS NULL AND "cancelledByDisplayName" IS NULL)
    OR ("status" IN ('CONFIRMED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED')
      AND "confirmedAt" IS NOT NULL AND "confirmedByDisplayName" IS NOT NULL
      AND "cancelledAt" IS NULL AND "cancelledByDisplayName" IS NULL)
    OR ("status" = 'CANCELLED' AND "cancelledAt" IS NOT NULL AND "cancelledByDisplayName" IS NOT NULL
      AND (("confirmedAt" IS NULL AND "confirmedByDisplayName" IS NULL)
        OR ("confirmedAt" IS NOT NULL AND "confirmedByDisplayName" IS NOT NULL)))),
  ADD CONSTRAINT "po_frozen_subtotals_check" CHECK (
    ("status" = 'DRAFT' AND "lineSubtotalsSnapshot" IS NULL)
    OR ("status" IN ('CONFIRMED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED')
      AND "lineSubtotalsSnapshot" IS NOT NULL AND jsonb_typeof("lineSubtotalsSnapshot") = 'array')
    OR ("status" = 'CANCELLED' AND ("lineSubtotalsSnapshot" IS NULL OR jsonb_typeof("lineSubtotalsSnapshot") = 'array'))),
  ADD CONSTRAINT "po_closed_check" CHECK (
    ("status" = 'CLOSED' AND "closedAt" IS NOT NULL AND "closedByDisplayName" IS NOT NULL
      AND "closeReason" IS NOT NULL AND char_length("closeReason") BETWEEN 1 AND 500)
    OR ("status" <> 'CLOSED' AND "closedAt" IS NULL AND "closedByDisplayName" IS NULL
      AND "closeReason" IS NULL));

-- RECEIVE / CLOSE / RECEIPT_REVERSAL audits carry both snapshots, like
-- CONFIRM / CANCEL. Their idempotency records live in
-- procurement_receiving_commands, so the PO receipt checks stay unchanged.
ALTER TABLE "procurement_purchase_order_audits"
  DROP CONSTRAINT "po_audit_snapshots_check";
ALTER TABLE "procurement_purchase_order_audits"
  ADD CONSTRAINT "po_audit_snapshots_check" CHECK (
    ("operation" = 'CREATE' AND "beforeSnapshot" IS NULL AND "afterSnapshot" IS NOT NULL AND jsonb_typeof("afterSnapshot") = 'object') OR
    ("operation" = 'REPLACE' AND "beforeSnapshot" IS NOT NULL AND jsonb_typeof("beforeSnapshot") = 'object' AND "afterSnapshot" IS NOT NULL AND jsonb_typeof("afterSnapshot") = 'object') OR
    ("operation" = 'DELETE' AND "beforeSnapshot" IS NOT NULL AND jsonb_typeof("beforeSnapshot") = 'object' AND "afterSnapshot" IS NULL) OR
    ("operation" IN ('CONFIRM', 'CANCEL', 'RECEIVE', 'CLOSE', 'RECEIPT_REVERSAL') AND "beforeSnapshot" IS NOT NULL AND jsonb_typeof("beforeSnapshot") = 'object' AND "afterSnapshot" IS NOT NULL AND jsonb_typeof("afterSnapshot") = 'object'));

-- ---------------------------------------------------------------------------
-- New enums.
-- ---------------------------------------------------------------------------
CREATE TYPE "ProcurementGoodsReceiptStatus" AS ENUM ('ACTIVE', 'REVERSED');
CREATE TYPE "ProcurementGoodsReceiptPaymentStatus" AS ENUM ('PAID', 'OWED');
CREATE TYPE "ProcurementCostPolicy" AS ENUM ('LAST_COST', 'WEIGHTED_AVERAGE', 'KEEP');
CREATE TYPE "ProcurementOverReceiptPolicy" AS ENUM ('BLOCK', 'ALLOW_WITH_NOTE', 'ALLOW_WITH_TOLERANCE');
CREATE TYPE "ProcurementReceivingOperation" AS ENUM ('CREATE_RECEIPT', 'UPDATE_PAYMENT', 'REVERSE_RECEIPT', 'CLOSE_ORDER', 'UPDATE_SETTINGS');

-- ---------------------------------------------------------------------------
-- Goods receipts.
-- ---------------------------------------------------------------------------
CREATE TABLE "procurement_goods_receipts" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "folioPrefix" TEXT NOT NULL,
    "folioNumber" INTEGER NOT NULL,
    "orderId" TEXT,
    "supplierId" TEXT NOT NULL,
    "supplierDisplaySnapshot" JSONB NOT NULL,
    "supplierInvoiceNumber" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "costPolicy" "ProcurementCostPolicy",
    "status" "ProcurementGoodsReceiptStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 1,
    "paymentStatus" "ProcurementGoodsReceiptPaymentStatus" NOT NULL,
    "paymentDueDate" DATE,
    "subtotalCents" INTEGER NOT NULL,
    "taxCents" INTEGER NOT NULL,
    "totalCents" INTEGER NOT NULL,
    "createdByActorId" TEXT NOT NULL,
    "createdByDisplayName" TEXT NOT NULL,
    "reversedAt" TIMESTAMP(3),
    "reversedByDisplayName" TEXT,
    "reverseReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "procurement_goods_receipts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gr_version_check" CHECK ("version" > 0),
    CONSTRAINT "gr_folio_check" CHECK ("folioNumber" > 0 AND "folio" = "folioPrefix" || "folioNumber"::text),
    CONSTRAINT "gr_totals_check" CHECK ("subtotalCents" >= 0 AND "taxCents" >= 0 AND "totalCents" = "subtotalCents" + "taxCents"),
    CONSTRAINT "gr_payment_check" CHECK ("paymentStatus" = 'OWED' OR "paymentDueDate" IS NULL),
    CONSTRAINT "gr_note_check" CHECK ("note" IS NULL OR char_length("note") <= 2000),
    CONSTRAINT "gr_invoice_check" CHECK ("supplierInvoiceNumber" IS NULL OR char_length("supplierInvoiceNumber") <= 100),
    CONSTRAINT "gr_reversal_check" CHECK (
      ("status" = 'ACTIVE' AND "reversedAt" IS NULL AND "reversedByDisplayName" IS NULL AND "reverseReason" IS NULL)
      OR ("status" = 'REVERSED' AND "reversedAt" IS NOT NULL AND "reversedByDisplayName" IS NOT NULL))
);

CREATE TABLE "procurement_goods_receipt_lines" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "orderLineId" TEXT,
    "outsideOrder" BOOLEAN NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT,
    "productName" TEXT NOT NULL,
    "variantName" TEXT,
    "unitSnapshot" "UnitOfMeasure" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitCostAmount" TEXT NOT NULL,
    "unitCostTaxBasis" "ProcurementPurchaseOrderTaxBasis" NOT NULL,
    "unitCostNetCents" INTEGER NOT NULL,
    "costPolicyApplied" "ProcurementCostPolicy" NOT NULL,
    "previousCostNetCents" INTEGER NOT NULL,
    "newCostNetCents" INTEGER NOT NULL,
    "subtotalCents" INTEGER NOT NULL,
    "taxCents" INTEGER NOT NULL,
    "overReceiptQuantity" INTEGER NOT NULL DEFAULT 0,
    "overReceiptNote" TEXT,
    "stockApplied" BOOLEAN NOT NULL,

    CONSTRAINT "procurement_goods_receipt_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gr_line_position_check" CHECK ("position" >= 0),
    CONSTRAINT "gr_line_quantity_check" CHECK ("quantity" > 0),
    CONSTRAINT "gr_line_amount_check" CHECK ("unitCostAmount" ~ '^(0|[1-9][0-9]{0,11})(\.[0-9]{1,4})?$'),
    CONSTRAINT "gr_line_cents_check" CHECK ("unitCostNetCents" >= 0 AND "previousCostNetCents" >= 0 AND "newCostNetCents" >= 0 AND "subtotalCents" >= 0 AND "taxCents" >= 0),
    CONSTRAINT "gr_line_over_check" CHECK ("overReceiptQuantity" >= 0 AND "overReceiptQuantity" <= "quantity"),
    CONSTRAINT "gr_line_order_check" CHECK ("outsideOrder" = ("orderLineId" IS NULL))
);

CREATE TABLE "procurement_goods_receipt_lots" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "receiptLineId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "lotId" TEXT NOT NULL,
    "lotNumber" TEXT NOT NULL,
    "expirationDate" DATE NOT NULL,
    "manufactureDate" DATE,
    "quantity" INTEGER NOT NULL,
    "lotCreated" BOOLEAN NOT NULL,

    CONSTRAINT "procurement_goods_receipt_lots_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gr_lot_position_check" CHECK ("position" >= 0),
    CONSTRAINT "gr_lot_quantity_check" CHECK ("quantity" > 0)
);

CREATE TABLE "procurement_receiving_settings" (
    "tenantId" TEXT NOT NULL,
    "folioPrefix" TEXT NOT NULL DEFAULT 'C',
    "nextFolioNumber" INTEGER NOT NULL DEFAULT 1,
    "overReceiptPolicy" "ProcurementOverReceiptPolicy" NOT NULL DEFAULT 'ALLOW_WITH_NOTE',
    "overReceiptTolerancePercent" INTEGER NOT NULL DEFAULT 0,
    "defaultCostPolicy" "ProcurementCostPolicy" NOT NULL DEFAULT 'LAST_COST',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "procurement_receiving_settings_pkey" PRIMARY KEY ("tenantId"),
    CONSTRAINT "receiving_settings_prefix_check" CHECK ("folioPrefix" ~ '^[A-Za-z0-9-]{0,10}$'),
    CONSTRAINT "receiving_settings_folio_check" CHECK ("nextFolioNumber" > 0),
    CONSTRAINT "receiving_settings_tolerance_check" CHECK ("overReceiptTolerancePercent" BETWEEN 0 AND 1000),
    CONSTRAINT "receiving_settings_version_check" CHECK ("version" > 0)
);

CREATE TABLE "procurement_receiving_commands" (
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "operation" "ProcurementReceivingOperation" NOT NULL,
    "target" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "responseBody" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "receiving_command_namespace_pk" PRIMARY KEY ("tenantId","actorId","operation","target","idempotencyKey"),
    CONSTRAINT "receiving_command_key_check" CHECK (char_length("idempotencyKey") BETWEEN 1 AND 200),
    CONSTRAINT "receiving_command_hash_check" CHECK ("requestHash" ~ '^[0-9a-f]{64}$')
);

CREATE INDEX "procurement_goods_receipts_tenantId_createdAt_id_idx" ON "procurement_goods_receipts"("tenantId", "createdAt" DESC, "id" DESC);
CREATE INDEX "procurement_goods_receipts_tenantId_orderId_idx" ON "procurement_goods_receipts"("tenantId", "orderId");
CREATE INDEX "procurement_goods_receipts_tenantId_supplierId_createdAt_idx" ON "procurement_goods_receipts"("tenantId", "supplierId", "createdAt" DESC);
CREATE INDEX "procurement_goods_receipts_tenantId_folioPrefix_folioNumber_idx" ON "procurement_goods_receipts"("tenantId", "folioPrefix", "folioNumber");
CREATE UNIQUE INDEX "procurement_goods_receipts_tenantId_id_key" ON "procurement_goods_receipts"("tenantId", "id");
CREATE UNIQUE INDEX "gr_folio_key" ON "procurement_goods_receipts"("tenantId", "folio");
CREATE INDEX "procurement_goods_receipt_lines_tenantId_productId_idx" ON "procurement_goods_receipt_lines"("tenantId", "productId");
CREATE UNIQUE INDEX "procurement_goods_receipt_lines_tenantId_id_key" ON "procurement_goods_receipt_lines"("tenantId", "id");
CREATE UNIQUE INDEX "gr_line_position_key" ON "procurement_goods_receipt_lines"("tenantId", "receiptId", "position");
CREATE INDEX "procurement_goods_receipt_lots_tenantId_lotId_idx" ON "procurement_goods_receipt_lots"("tenantId", "lotId");
CREATE UNIQUE INDEX "gr_lot_position_key" ON "procurement_goods_receipt_lots"("tenantId", "receiptLineId", "position");
CREATE INDEX "procurement_receiving_commands_tenantId_resourceId_idx" ON "procurement_receiving_commands"("tenantId", "resourceId");

ALTER TABLE "procurement_goods_receipts" ADD CONSTRAINT "gr_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_goods_receipts" ADD CONSTRAINT "gr_order_fk" FOREIGN KEY ("tenantId", "orderId") REFERENCES "procurement_purchase_orders"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_goods_receipts" ADD CONSTRAINT "gr_supplier_fk" FOREIGN KEY ("tenantId", "supplierId") REFERENCES "procurement_suppliers"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_goods_receipt_lines" ADD CONSTRAINT "gr_line_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_goods_receipt_lines" ADD CONSTRAINT "gr_line_receipt_fk" FOREIGN KEY ("tenantId", "receiptId") REFERENCES "procurement_goods_receipts"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_goods_receipt_lots" ADD CONSTRAINT "gr_lot_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_goods_receipt_lots" ADD CONSTRAINT "gr_lot_line_fk" FOREIGN KEY ("tenantId", "receiptLineId") REFERENCES "procurement_goods_receipt_lines"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_receiving_settings" ADD CONSTRAINT "receiving_settings_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "procurement_receiving_commands" ADD CONSTRAINT "receiving_command_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
