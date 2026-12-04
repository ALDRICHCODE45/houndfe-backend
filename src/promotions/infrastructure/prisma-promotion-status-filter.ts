import type { Prisma } from '@prisma/client';
import type { PromotionStatus } from '../domain/promotion.entity';

/**
 * SQL translation of `derivePromotionEffectiveStatus()` (domain) — the
 * single rule behind the API `status` field. Used by the promotions list
 * `?status=` filter (rows AND `total`), the POS/quotation engine preload
 * (`findAll({ status: 'ACTIVE' })`) and the bot snapshot, so filters,
 * counts and engine eligibility can never disagree with the response.
 *
 * Inputs are `manuallyEnded` + `startDate` + `endDate` only; the persisted
 * `status` column is a stale compatibility hint and is never consulted.
 * Bounds are inclusive (ACTIVE at exactly startDate / endDate), matching
 * the domain comparison on business-day UTC boundaries.
 *
 * The truth-table spec pins every branch of this builder to the domain
 * function — change both together.
 */
export function buildPromotionEffectiveStatusWhere(
  status: PromotionStatus,
  now: Date,
): Prisma.PromotionWhereInput {
  const started: Prisma.PromotionWhereInput = {
    OR: [{ startDate: null }, { startDate: { lte: now } }],
  };
  switch (status) {
    case 'ACTIVE':
      return {
        manuallyEnded: false,
        AND: [started, { OR: [{ endDate: null }, { endDate: { gte: now } }] }],
      };
    case 'SCHEDULED':
      return { manuallyEnded: false, startDate: { gt: now } };
    case 'ENDED':
      return {
        OR: [
          { manuallyEnded: true },
          // SCHEDULED takes precedence in the domain rule, hence `started`.
          { AND: [{ endDate: { lt: now } }, started] },
        ],
      };
  }
}
