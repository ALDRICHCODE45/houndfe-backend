/**
 * global-search T1 (S5) — race-safe quotation folio allocation.
 *
 * Same counter-table pattern as `sale_folio_counters` (one row per tenant
 * and `YYYYMM` period, `lastNumber` incremented atomically), written as ONE
 * explicit `INSERT … ON CONFLICT ("tenantId", "period") DO UPDATE …
 * RETURNING` so concurrency never depends on how the ORM plans an upsert:
 *
 *   - the first create of a month inserts `lastNumber = 1`; a concurrent
 *     first create conflicts on the unique key and takes the UPDATE branch
 *     (no P2002 race);
 *   - the UPDATE row-locks the counter until the surrounding transaction
 *     ends, so concurrent creates in one tenant/month are serialized on
 *     that single row and each one reads a distinct number;
 *   - it runs inside the quotation-insert transaction, so a rolled-back
 *     create also rolls back its increment (no burned numbers).
 */
import { randomUUID } from 'node:crypto';
import {
  formatQuotationFolio,
  quotationFolioPeriod,
} from '../domain/quotation-folio';

/** Minimal raw-query surface (tenant client, tx client or a test double). */
export interface QuotationFolioRawClient {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): PromiseLike<unknown>;
}

export async function allocateQuotationFolio(
  client: QuotationFolioRawClient,
  tenantId: string,
  now: Date,
): Promise<string> {
  const period = quotationFolioPeriod(now);
  const rows = (await client.$queryRaw`
    INSERT INTO "quotation_folio_counters" ("id", "tenantId", "period", "lastNumber", "updatedAt")
    VALUES (${randomUUID()}, ${tenantId}, ${period}, 1, ${now})
    ON CONFLICT ("tenantId", "period") DO UPDATE
      SET "lastNumber" = "quotation_folio_counters"."lastNumber" + 1,
          "updatedAt" = EXCLUDED."updatedAt"
    RETURNING "lastNumber"
  `) as Array<{ lastNumber: number }>;

  const lastNumber = rows[0]?.lastNumber;
  if (lastNumber === undefined) {
    throw new Error(
      `QUOTATION_FOLIO_ALLOCATION_FAILED: no counter row for period ${period}`,
    );
  }
  return formatQuotationFolio(period, Number(lastNumber));
}
