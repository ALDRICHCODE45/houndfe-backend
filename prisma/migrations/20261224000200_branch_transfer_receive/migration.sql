-- branch-transfers / T2 (S3-S7): receipt in the destination, shortage
-- resolution by the source and the destination's saved product links.
-- Additive only.

CREATE TYPE "BranchTransferShortageResolution" AS ENUM ('RETURN_TO_SOURCE', 'WRITE_OFF');

ALTER TABLE "branch_transfer_lines" ADD COLUMN     "destinationProductId" TEXT,
ADD COLUMN     "destinationVariantId" TEXT,
ADD COLUMN     "receiveWarnings" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "receivedQuantity" INTEGER,
ADD COLUMN     "shortageReason" TEXT,
ADD COLUMN     "shortageResolution" "BranchTransferShortageResolution",
ADD COLUMN     "shortageResolvedAt" TIMESTAMP(3),
ADD COLUMN     "shortageResolvedByActorId" TEXT,
ADD COLUMN     "shortageResolvedByDisplayName" TEXT,
ADD COLUMN     "surplusNote" TEXT;

-- A received line names its destination product; the received quantity is
-- never negative; a surplus note fits 500 characters; a resolution exists
-- only on a line received short and carries who / when / why.
ALTER TABLE "branch_transfer_lines"
  ADD CONSTRAINT "bt_line_received_check" CHECK (
    ("receivedQuantity" IS NULL AND "destinationProductId" IS NULL AND "destinationVariantId" IS NULL)
    OR ("receivedQuantity" >= 0 AND "destinationProductId" IS NOT NULL)),
  ADD CONSTRAINT "bt_line_surplus_note_check" CHECK ("surplusNote" IS NULL OR char_length("surplusNote") <= 500),
  ADD CONSTRAINT "bt_line_resolution_check" CHECK (
    ("shortageResolution" IS NULL AND "shortageReason" IS NULL AND "shortageResolvedAt" IS NULL
      AND "shortageResolvedByActorId" IS NULL AND "shortageResolvedByDisplayName" IS NULL)
    OR ("shortageResolution" IS NOT NULL AND "receivedQuantity" < "quantity"
      AND "shortageReason" IS NOT NULL AND char_length("shortageReason") BETWEEN 1 AND 500
      AND "shortageResolvedAt" IS NOT NULL AND "shortageResolvedByActorId" IS NOT NULL
      AND "shortageResolvedByDisplayName" IS NOT NULL));

CREATE TABLE "branch_transfer_product_links" (
    "tenantId" TEXT NOT NULL,
    "sourceTenantId" TEXT NOT NULL,
    "sourceProductId" TEXT NOT NULL,
    "sourceVariantKey" TEXT NOT NULL,
    "destProductId" TEXT NOT NULL,
    "destVariantId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bt_link_pk" PRIMARY KEY ("tenantId","sourceTenantId","sourceProductId","sourceVariantKey"),
    CONSTRAINT "bt_link_distinct_tenants_check" CHECK ("tenantId" <> "sourceTenantId")
);

CREATE INDEX "branch_transfer_product_links_tenantId_destProductId_idx" ON "branch_transfer_product_links"("tenantId", "destProductId");

ALTER TABLE "branch_transfer_product_links" ADD CONSTRAINT "bt_link_tenant_fk" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "branch_transfer_product_links" ADD CONSTRAINT "bt_link_source_tenant_fk" FOREIGN KEY ("sourceTenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
