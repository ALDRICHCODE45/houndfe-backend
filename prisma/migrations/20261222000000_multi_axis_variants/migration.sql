-- multi-axis-variants / T1 (S1-S4, S6, S7): ordered product axes and one value
-- per variant per axis.
--
--   product_axes           new (productId, tenantId, name, position) — the
--                          ordered, free-named axes of a product (S1).
--   variant_option_values  new (variantId, axisId, tenantId, value), unique
--                          per (variantId, axisId) — exactly one value per
--                          axis (S2).
--   variants               + combinationKey (nullable) with a unique index on
--                          (productId, combinationKey): the race-safe backstop
--                          of 409 VARIANT_COMBINATION_DUPLICATE (S3). NULL for
--                          variants of products without axes, which keeps
--                          name-only variants unconstrained, as today.
--
-- combinationKey is the variant's values in axis order, each folded with the
-- SAME fold as ProductsService (src/products/domain/variant-axes.ts →
-- foldSearchText): trim, collapse inner whitespace, translate the Spanish
-- accent table below, lower(); values joined by U+001F. "Whitespace" is the
-- exact set JavaScript `trim()` and `\s` strip (ASCII \t\n\v\f\r and space,
-- U+00A0 NBSP, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F,
-- U+3000, U+FEFF), spelled out as a bracket expression because PostgreSQL's
-- `\s` is locale-dependent and misses NBSP under the C locale. This
-- migration only ever writes one-axis keys, so no separator appears here.
--
-- Backfill rule (S7, without breaking S2/S3). A product becomes a ONE-axis
-- product only when ALL of these hold:
--   1. it has at least one variant and no axis yet (re-running is a no-op);
--   2. EVERY variant has a non-blank `option` AND a non-blank `value`;
--   3. every variant's `option` is the same name, compared folded (so
--      "Color" = "color" = " COLOR ");
--   4. no two variants share the same folded `value` (S3).
-- The axis takes the trimmed `option` of the product's earliest variant as
-- its name, position 0; each variant gets one option value (its trimmed
-- `value`) and its combinationKey. Any product failing a condition stays
-- axis-less: its variants keep being name-only with `option`/`value`
-- untouched — values are never invented to satisfy S2. `variants.name`,
-- `option` and `value` are NEVER rewritten here (existing names stay as
-- stored; sale/quotation/PO/movement snapshots are separate copies anyway).
--
-- Locks: the nullable column is metadata-only but takes a short ACCESS
-- EXCLUSIVE lock on variants; the unique index build takes a SHARE lock for
-- its duration (variants is small). `lock_timeout` makes the deploy fail fast
-- instead of queueing behind POS writes. A failed deploy is retried after
-- `prisma migrate resolve --rolled-back 20261222000000_multi_axis_variants`.
--
-- Rollback: DROP TABLE "variant_option_values", "product_axes"; DROP INDEX
-- "variants_productId_combinationKey_key"; ALTER TABLE "variants" DROP COLUMN
-- "combinationKey"; delete the `_prisma_migrations` row. No existing column
-- is modified, so nothing else needs restoring.

SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "variants" ADD COLUMN     "combinationKey" TEXT;

-- CreateTable
CREATE TABLE "product_axes" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_axes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "variant_option_values" (
    "id" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "axisId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "variant_option_values_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "product_axes_tenantId_idx" ON "product_axes"("tenantId");

-- CreateIndex
CREATE INDEX "product_axes_productId_position_idx" ON "product_axes"("productId", "position");

-- CreateIndex
CREATE INDEX "variant_option_values_tenantId_idx" ON "variant_option_values"("tenantId");

-- CreateIndex
CREATE INDEX "variant_option_values_axisId_idx" ON "variant_option_values"("axisId");

-- CreateIndex
CREATE UNIQUE INDEX "variant_option_values_variantId_axisId_key" ON "variant_option_values"("variantId", "axisId");

-- CreateIndex
CREATE UNIQUE INDEX "variants_productId_combinationKey_key" ON "variants"("productId", "combinationKey");

-- AddForeignKey
ALTER TABLE "product_axes" ADD CONSTRAINT "product_axes_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_axes" ADD CONSTRAINT "product_axes_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variant_option_values" ADD CONSTRAINT "variant_option_values_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variant_option_values" ADD CONSTRAINT "variant_option_values_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variant_option_values" ADD CONSTRAINT "variant_option_values_axisId_fkey" FOREIGN KEY ("axisId") REFERENCES "product_axes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- BACKFILL BEGIN (S7) — statements below are idempotent; the integration
-- spec src/products/multi-axis-variants-backfill.integration.spec.ts replays
-- exactly this block inside a rolled-back transaction.

CREATE TEMP TABLE "multi_axis_backfill" AS
WITH trimmed AS (
  SELECT v."id", v."productId", v."tenantId", v."createdAt",
         regexp_replace(v."option", '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g') AS "optionTrim",
         regexp_replace(v."value", '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g') AS "valueTrim"
  FROM "variants" v
  WHERE NOT EXISTS (SELECT 1 FROM "product_axes" a WHERE a."productId" = v."productId")
), keyed AS (
  SELECT t.*,
         lower(translate(regexp_replace(coalesce(t."optionTrim", ''), '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+', ' ', 'g'), 'áàâäãéèêëíìîïóòôöõúùûüñçÁÀÂÄÃÉÈÊËÍÌÎÏÓÒÔÖÕÚÙÛÜÑÇ', 'aaaaaeeeeiiiiooooouuuuncAAAAAEEEEIIIIOOOOOUUUUNC')) AS "optionKey",
         lower(translate(regexp_replace(coalesce(t."valueTrim", ''), '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+', ' ', 'g'), 'áàâäãéèêëíìîïóòôöõúùûüñçÁÀÂÄÃÉÈÊËÍÌÎÏÓÒÔÖÕÚÙÛÜÑÇ', 'aaaaaeeeeiiiiooooouuuuncAAAAAEEEEIIIIOOOOOUUUUNC')) AS "valueKey"
  FROM trimmed t
), eligible AS (
  SELECT k."productId"
  FROM keyed k
  GROUP BY k."productId"
  HAVING bool_and(k."optionKey" <> '' AND k."valueKey" <> '')
     AND count(DISTINCT k."optionKey") = 1
     AND count(DISTINCT k."valueKey") = count(*)
)
SELECT k."id" AS "variantId", k."productId", k."tenantId",
       k."valueTrim", k."valueKey",
       first_value(k."optionTrim") OVER (
         PARTITION BY k."productId" ORDER BY k."createdAt", k."id"
       ) AS "axisName"
FROM keyed k
JOIN eligible e ON e."productId" = k."productId";

INSERT INTO "product_axes" ("id", "productId", "tenantId", "name", "position", "updatedAt")
SELECT gen_random_uuid()::text, b."productId", b."tenantId", min(b."axisName"), 0, CURRENT_TIMESTAMP
FROM "multi_axis_backfill" b
GROUP BY b."productId", b."tenantId";

INSERT INTO "variant_option_values" ("id", "variantId", "axisId", "tenantId", "value", "updatedAt")
SELECT gen_random_uuid()::text, b."variantId", a."id", b."tenantId", b."valueTrim", CURRENT_TIMESTAMP
FROM "multi_axis_backfill" b
JOIN "product_axes" a ON a."productId" = b."productId" AND a."position" = 0;

UPDATE "variants" v
SET "combinationKey" = b."valueKey"
FROM "multi_axis_backfill" b
WHERE v."id" = b."variantId";

DROP TABLE "multi_axis_backfill";

-- BACKFILL END
