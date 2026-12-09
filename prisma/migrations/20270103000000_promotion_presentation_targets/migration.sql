-- bulk-selling L4 (owner 2026-12-09, 9b-b) — «BUY_X_GET_Y permitido para
-- paquetes (contando paquetes como piezas)». A promotion target can name a
-- bulk presentation (pack): targetType PRODUCTS + targetId = the product +
-- presentationId. Additive: one nullable column (existing rows stay NULL =
-- the whole product / entity, unchanged behavior), its FK and index, and the
-- target uniqueness widened to include the presentation (NULL folded to '')
-- so two packs of the same product can be targeted while the old
-- one-row-per-(promotion, side, type, target) rule still holds for NULL.
--
-- Rollback: DROP INDEX "promotion_target_items_target_key"; DELETE the rows
-- with a presentationId; DROP the column (drops its FK and index); recreate
-- "promotion_target_items_promotionId_side_targetType_targetId_key".

SET LOCAL lock_timeout = '5s';

ALTER TABLE "promotion_target_items" ADD COLUMN "presentationId" TEXT;

ALTER TABLE "promotion_target_items" ADD CONSTRAINT "promotion_target_items_presentationId_fkey" FOREIGN KEY ("presentationId") REFERENCES "bulk_presentations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "promotion_target_items_presentationId_idx" ON "promotion_target_items"("presentationId");

DROP INDEX "promotion_target_items_promotionId_side_targetType_targetId_key";

CREATE UNIQUE INDEX "promotion_target_items_target_key" ON "promotion_target_items"("promotionId", "side", "targetType", "targetId", COALESCE("presentationId", ''));
