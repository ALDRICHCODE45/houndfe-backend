-- audit-fixes D32 / CHATBOT-CATALOGO-02: owner-entered WhatsApp number of the
-- online store (owner: «En Configuración > Catálogo en línea. El número me lo
-- tenés que dar vos.»). Stored on "tenants" next to the other catalog
-- settings; E.164 (+ and 8–15 digits) validated at the HTTP boundary.
-- audit-fixes D33 / CHATBOT-CATALOGO-17: customer-facing name per global price
-- list (owner: «Un campo “Nombre para clientes” en cada lista, por ejemplo
-- “Precio regular”.»); ≤ 60 chars, null falls back to the internal name.
--
-- Additive only: two nullable columns, no default, no backfill, no index.
-- Locks: catalog-only ADD COLUMN, but ACCESS EXCLUSIVE for an instant on each
-- table; `SET LOCAL lock_timeout` bounds the wait (Prisma runs this file as one
-- transaction, so on timeout nothing is applied).
-- Deploy note: on lock timeout run
--   prisma migrate resolve --rolled-back 20261212000000_catalog_whatsapp_and_price_list_customer_name
-- and redeploy.
--
-- Rollback (manual):
--   ALTER TABLE "tenants" DROP COLUMN IF EXISTS "catalogWhatsappNumber";
--   ALTER TABLE "global_price_lists" DROP COLUMN IF EXISTS "customerFacingName";

SET LOCAL lock_timeout = '5s';

ALTER TABLE "tenants" ADD COLUMN "catalogWhatsappNumber" VARCHAR(16);

ALTER TABLE "global_price_lists" ADD COLUMN "customerFacingName" VARCHAR(60);
