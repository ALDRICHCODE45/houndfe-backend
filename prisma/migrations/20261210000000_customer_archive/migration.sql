-- audit-fixes D14 / CLIENTES-01: archive a customer instead of deleting it
-- (owner: «Bloquear el borrado mientras deba; ofrecer “Archivar”»).
-- Additive only: two nullable columns on "customers", no default, no backfill,
-- no index (the listing reads `"archivedAt" IS NULL` next to the tenant
-- filter it already has). Every existing customer stays active.
--
-- Locks: ADD COLUMN of a nullable column without a default is a catalog-only
-- change, but it still takes ACCESS EXCLUSIVE on "customers" for an instant.
-- `SET LOCAL lock_timeout` bounds the wait to 5 s; Prisma runs this file as
-- one transaction, so on timeout nothing is applied.
-- Deploy note: if it fails on lock timeout, run
--   prisma migrate resolve --rolled-back 20261210000000_customer_archive
-- and redeploy.
--
-- Rollback (manual):
--   ALTER TABLE "customers" DROP COLUMN IF EXISTS "archivedAt",
--                           DROP COLUMN IF EXISTS "archivedBy";

SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "customers" ADD COLUMN "archivedAt" TIMESTAMP(3),
ADD COLUMN "archivedBy" TEXT;
