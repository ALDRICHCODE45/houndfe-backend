-- branch-transfers / T1 (S1, S2, S8): transfers between sucursales of the
-- install. One header row is shared by the source and the destination tenant,
-- so branch_transfers / branch_transfer_lines carry no single "tenantId" and
-- are read only through src/transfers/transfer-scope.ts. Settings and command
-- records are per tenant. Additive only.

CREATE TYPE "BranchTransferStatus" AS ENUM ('DRAFT', 'SENT', 'RECEIVED', 'RECEIVED_WITH_DIFFERENCES', 'CANCELLED');
CREATE TYPE "BranchTransferCopyPolicy" AS ENUM ('ASK', 'AUTO');
CREATE TYPE "BranchTransferOperation" AS ENUM ('CREATE_DRAFT', 'UPDATE_DRAFT', 'DELETE_DRAFT', 'SEND', 'CANCEL', 'RECEIVE', 'RESOLVE_SHORTAGE', 'UPDATE_SETTINGS');

CREATE TABLE "branch_transfers" (
    "id" TEXT NOT NULL,
    "sourceTenantId" TEXT NOT NULL,
    "destTenantId" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "folioPrefix" TEXT NOT NULL,
    "folioNumber" INTEGER NOT NULL,
    "status" "BranchTransferStatus" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "notes" TEXT,
    "createdByActorId" TEXT NOT NULL,
    "createdByDisplayName" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "sentByActorId" TEXT,
    "sentByDisplayName" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelledByActorId" TEXT,
    "cancelledByDisplayName" TEXT,
    "cancelReason" TEXT,
    "receivedAt" TIMESTAMP(3),
    "receivedByActorId" TEXT,
    "receivedByDisplayName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_transfers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bt_distinct_tenants_check" CHECK ("sourceTenantId" <> "destTenantId"),
    CONSTRAINT "bt_version_check" CHECK ("version" > 0),
    CONSTRAINT "bt_folio_check" CHECK ("folioNumber" > 0 AND "folio" = "folioPrefix" || "folioNumber"::text),
    CONSTRAINT "bt_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 2000),
    CONSTRAINT "bt_cancel_reason_check" CHECK ("cancelReason" IS NULL OR char_length("cancelReason") <= 500),
    -- Sent fields exist exactly when the transfer left DRAFT through a send.
    CONSTRAINT "bt_sent_check" CHECK (
      ("sentAt" IS NULL AND "sentByActorId" IS NULL AND "sentByDisplayName" IS NULL
        AND "status" IN ('DRAFT', 'CANCELLED'))
      OR ("sentAt" IS NOT NULL AND "sentByActorId" IS NOT NULL AND "sentByDisplayName" IS NOT NULL
        AND "status" <> 'DRAFT')),
    CONSTRAINT "bt_cancelled_check" CHECK (
      ("status" = 'CANCELLED' AND "cancelledAt" IS NOT NULL AND "cancelledByActorId" IS NOT NULL
        AND "cancelledByDisplayName" IS NOT NULL)
      OR ("status" <> 'CANCELLED' AND "cancelledAt" IS NULL AND "cancelledByActorId" IS NULL
        AND "cancelledByDisplayName" IS NULL AND "cancelReason" IS NULL)),
    CONSTRAINT "bt_received_check" CHECK (
      ("status" IN ('RECEIVED', 'RECEIVED_WITH_DIFFERENCES') AND "receivedAt" IS NOT NULL
        AND "receivedByActorId" IS NOT NULL AND "receivedByDisplayName" IS NOT NULL)
      OR ("status" NOT IN ('RECEIVED', 'RECEIVED_WITH_DIFFERENCES') AND "receivedAt" IS NULL
        AND "receivedByActorId" IS NULL AND "receivedByDisplayName" IS NULL))
);

CREATE TABLE "branch_transfer_lines" (
    "id" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "sourceProductId" TEXT NOT NULL,
    "sourceVariantId" TEXT,
    "productName" TEXT NOT NULL,
    "variantName" TEXT,
    "sku" TEXT,
    "unitSnapshot" "UnitOfMeasure" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "requestedLots" JSONB,
    "snapshot" JSONB,

    CONSTRAINT "branch_transfer_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bt_line_position_check" CHECK ("position" >= 0),
    CONSTRAINT "bt_line_quantity_check" CHECK ("quantity" > 0),
    CONSTRAINT "bt_line_requested_lots_check" CHECK ("requestedLots" IS NULL OR jsonb_typeof("requestedLots") = 'array'),
    CONSTRAINT "bt_line_snapshot_check" CHECK ("snapshot" IS NULL OR jsonb_typeof("snapshot") = 'object')
);

CREATE TABLE "branch_transfer_settings" (
    "tenantId" TEXT NOT NULL,
    "folioPrefix" TEXT NOT NULL DEFAULT 'T',
    "nextFolioNumber" INTEGER NOT NULL DEFAULT 1,
    "staleDays" INTEGER NOT NULL DEFAULT 3,
    "copyPolicy" "BranchTransferCopyPolicy" NOT NULL DEFAULT 'ASK',
    "copyPrices" BOOLEAN NOT NULL DEFAULT true,
    "costPolicy" "ProcurementCostPolicy" NOT NULL DEFAULT 'LAST_COST',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_transfer_settings_pkey" PRIMARY KEY ("tenantId"),
    CONSTRAINT "bt_settings_prefix_check" CHECK ("folioPrefix" ~ '^[A-Za-z0-9-]{0,10}$'),
    CONSTRAINT "bt_settings_folio_check" CHECK ("nextFolioNumber" > 0),
    CONSTRAINT "bt_settings_stale_days_check" CHECK ("staleDays" BETWEEN 1 AND 365),
    CONSTRAINT "bt_settings_version_check" CHECK ("version" > 0)
);

CREATE TABLE "branch_transfer_commands" (
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "operation" "BranchTransferOperation" NOT NULL,
    "target" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "responseBody" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bt_command_namespace_pk" PRIMARY KEY ("tenantId","actorId","operation","target","idempotencyKey"),
    CONSTRAINT "bt_command_key_check" CHECK (char_length("idempotencyKey") BETWEEN 1 AND 200),
    CONSTRAINT "bt_command_hash_check" CHECK ("requestHash" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "bt_folio_key" ON "branch_transfers"("sourceTenantId", "folio");
CREATE INDEX "branch_transfers_sourceTenantId_createdAt_id_idx" ON "branch_transfers"("sourceTenantId", "createdAt" DESC, "id" DESC);
CREATE INDEX "branch_transfers_destTenantId_status_createdAt_idx" ON "branch_transfers"("destTenantId", "status", "createdAt" DESC);
CREATE UNIQUE INDEX "bt_line_position_key" ON "branch_transfer_lines"("transferId", "position");
CREATE INDEX "branch_transfer_lines_sourceProductId_idx" ON "branch_transfer_lines"("sourceProductId");
CREATE INDEX "branch_transfer_commands_tenantId_resourceId_idx" ON "branch_transfer_commands"("tenantId", "resourceId");

ALTER TABLE "branch_transfers" ADD CONSTRAINT "bt_source_tenant_fk" FOREIGN KEY ("sourceTenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "branch_transfers" ADD CONSTRAINT "bt_dest_tenant_fk" FOREIGN KEY ("destTenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "branch_transfer_lines" ADD CONSTRAINT "bt_line_transfer_fk" FOREIGN KEY ("transferId") REFERENCES "branch_transfers"("id") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "branch_transfer_settings" ADD CONSTRAINT "bt_settings_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "branch_transfer_commands" ADD CONSTRAINT "bt_command_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
