-- branch-transfers read gaps (doc 71 §4.2, §10.1). Additive only, no
-- backfill: rows written before this migration read null.
--
--   branch_transfer_product_links.linkedFromTransferId
--       the transfer whose receipt saved / last refreshed the link
--       (receive-preview exposes its folio as `linkedFromFolio`). Plain id,
--       no FK: transfers are cross-tenant and only reached through
--       src/transfers/transfer-scope.ts.
--   branch_transfer_lines.destinationProductName / destinationVariantName
--       names of the destination product / variant frozen at receive.
--
-- Rollback (manual): drop the three columns below.

ALTER TABLE "branch_transfer_product_links"
  ADD COLUMN "linkedFromTransferId" TEXT;

ALTER TABLE "branch_transfer_lines"
  ADD COLUMN "destinationProductName" TEXT,
  ADD COLUMN "destinationVariantName" TEXT;
