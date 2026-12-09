-- bulk-selling / T2 (S4, S5, S6, S9): sale and quotation lines of bulk
-- («granel») products. Additive only: every existing line keeps
-- quantityScale = 1 and NULL bulk columns, so nothing changes for it.
--
--   quantityScale            snapshot of the product scale at write time
--                            (1000 = quantity in grams / millilitres)
--   quantityUnit             'kg' / 'l' of the bulk product (NULL otherwise)
--   presentationId / Name /  presentation line: quantity = packs (scale 1),
--   presentationBaseQuantity stock drawn = quantity × base quantity
--   requestedAmountCents     the amount an amount-based line was sold by
--
-- Rollback (manual): drop the constraints, the indexes, the foreign keys and
-- the six columns below on both tables.

ALTER TABLE "sale_items"
  ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "quantityUnit" TEXT,
  ADD COLUMN "presentationId" TEXT,
  ADD COLUMN "presentationName" TEXT,
  ADD COLUMN "presentationBaseQuantity" INTEGER,
  ADD COLUMN "requestedAmountCents" INTEGER;

ALTER TABLE "sale_items"
  ADD CONSTRAINT "sale_items_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000)),
  ADD CONSTRAINT "sale_items_quantity_unit_check" CHECK ("quantityUnit" IS NULL OR "quantityUnit" IN ('kg', 'l')),
  ADD CONSTRAINT "sale_items_scale_unit_check" CHECK ("quantityScale" = 1 OR "quantityUnit" IS NOT NULL),
  ADD CONSTRAINT "sale_items_presentation_check" CHECK (
    ("presentationBaseQuantity" IS NULL AND "presentationName" IS NULL)
    OR ("presentationBaseQuantity" > 0 AND "presentationName" IS NOT NULL
        AND "quantityScale" = 1 AND "quantityUnit" IS NOT NULL)),
  ADD CONSTRAINT "sale_items_presentation_id_check" CHECK ("presentationId" IS NULL OR "presentationBaseQuantity" IS NOT NULL),
  ADD CONSTRAINT "sale_items_requested_amount_check" CHECK (
    "requestedAmountCents" IS NULL
    OR ("requestedAmountCents" > 0 AND "quantityScale" = 1000));

CREATE INDEX "sale_items_presentationId_idx" ON "sale_items"("presentationId");

ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_presentationId_fkey" FOREIGN KEY ("presentationId") REFERENCES "bulk_presentations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "quotation_items"
  ADD COLUMN "quantityScale" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "quantityUnit" TEXT,
  ADD COLUMN "presentationId" TEXT,
  ADD COLUMN "presentationName" TEXT,
  ADD COLUMN "presentationBaseQuantity" INTEGER,
  ADD COLUMN "requestedAmountCents" INTEGER;

ALTER TABLE "quotation_items"
  ADD CONSTRAINT "quotation_items_quantity_scale_check" CHECK ("quantityScale" IN (1, 1000)),
  ADD CONSTRAINT "quotation_items_quantity_unit_check" CHECK ("quantityUnit" IS NULL OR "quantityUnit" IN ('kg', 'l')),
  ADD CONSTRAINT "quotation_items_scale_unit_check" CHECK ("quantityScale" = 1 OR "quantityUnit" IS NOT NULL),
  ADD CONSTRAINT "quotation_items_presentation_check" CHECK (
    ("presentationBaseQuantity" IS NULL AND "presentationName" IS NULL)
    OR ("presentationBaseQuantity" > 0 AND "presentationName" IS NOT NULL
        AND "quantityScale" = 1 AND "quantityUnit" IS NOT NULL)),
  ADD CONSTRAINT "quotation_items_presentation_id_check" CHECK ("presentationId" IS NULL OR "presentationBaseQuantity" IS NOT NULL),
  ADD CONSTRAINT "quotation_items_requested_amount_check" CHECK (
    "requestedAmountCents" IS NULL
    OR ("requestedAmountCents" > 0 AND "quantityScale" = 1000));

CREATE INDEX "quotation_items_presentationId_idx" ON "quotation_items"("presentationId");

ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_presentationId_fkey" FOREIGN KEY ("presentationId") REFERENCES "bulk_presentations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
