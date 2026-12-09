-- owner decision 2026-12-09 (#3) — «Borrar un borrador que vino de una
-- cotización: la cotización vuelve a SENT (convertedSaleId null y estado
-- SENT) para poder convertirla otra vez».
--
-- Data-fix only, no DDL. Since this release `PrismaSaleRepository.delete`
-- reverts the source quotation in the same transaction as the draft delete.
-- Before it, the `convertedSaleId` FK (ON DELETE SET NULL) left every
-- quotation whose converted draft was discarded as CONVERTED_TO_SALE with a
-- NULL link (an "orphan"). This statement gives those rows the state the new
-- rule produces: SENT, no link, no conversion stamp (`sentAt` is kept — the
-- quotation was sent, or stamped at conversion by audit COT-16).
--
-- A quotation whose `expiresAt` already passed also goes back to SENT: the
-- lazy expiry still shows it EXPIRED and refuses its conversion
-- (QUOTATION_EXPIRED), exactly like a SENT quotation that was never
-- converted.
--
-- Idempotent: a second run matches no row (only CONVERTED_TO_SALE rows with
-- a NULL link are touched; a converted row always has its link). Rows of a
-- live conversion (link set) are never touched.
--
-- Rollback: not needed (the orphan state is no longer produced, and the
-- conversion accepts both states). The previous orphan rows are not
-- recorded; restore from backup if the old state is ever required.

SET LOCAL lock_timeout = '5s';

UPDATE "quotations"
SET "status" = 'SENT',
    "convertedAt" = NULL,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'CONVERTED_TO_SALE'
  AND "convertedSaleId" IS NULL;
