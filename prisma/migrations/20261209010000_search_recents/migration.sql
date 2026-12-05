-- global-search T3 (S9): Ctrl K recents per person and sucursal behind
-- GET/POST/DELETE /me/search-recents (src/search-recents). Additive only: one
-- new enum type and one new table, no change to an existing table or column.
--
-- `dedupeKey` = refId ?? lower(label), computed by the service; the unique
-- key ("tenantId", "userId", "kind", "dedupeKey") lets the service upsert a
-- repeated recent (moved to the top) instead of duplicating it. The cap of 20
-- rows per person and sucursal is enforced by the service in the same
-- transaction as the insert. Names follow the Prisma convention so the
-- schema does not drift from the database.
--
-- Locks: CREATE TABLE/INDEX target an empty new table. The two FKs take a
-- SHARE ROW EXCLUSIVE lock on "tenants" and "users" until the migration
-- commits. `SET LOCAL lock_timeout` bounds that wait to 5 s and Prisma runs
-- this file as one transaction, so on timeout nothing is applied.
-- Deploy note: if it fails on lock timeout, run
--   prisma migrate resolve --rolled-back 20261209010000_search_recents
-- and redeploy.
--
-- Rollback (manual):
--   DROP TABLE IF EXISTS "search_recents";
--   DROP TYPE IF EXISTS "SearchRecentKind";

SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SearchRecentKind" AS ENUM ('query', 'product', 'customer', 'sale', 'quotation', 'page');

-- CreateTable
CREATE TABLE "search_recents" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "SearchRecentKind" NOT NULL,
    "refId" TEXT,
    "label" VARCHAR(120) NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "search_recents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: "my recents, newest first" and the trim to 20.
CREATE INDEX "search_recents_tenantId_userId_at_id_idx" ON "search_recents"("tenantId", "userId", "at" DESC, "id" DESC);

-- CreateIndex: the user FK (cascade on user delete).
CREATE INDEX "search_recents_userId_idx" ON "search_recents"("userId");

-- CreateIndex: dedupe key (upsert target).
CREATE UNIQUE INDEX "search_recents_tenantId_userId_kind_dedupeKey_key" ON "search_recents"("tenantId", "userId", "kind", "dedupeKey");

-- AddForeignKey
ALTER TABLE "search_recents" ADD CONSTRAINT "search_recents_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "search_recents" ADD CONSTRAINT "search_recents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
