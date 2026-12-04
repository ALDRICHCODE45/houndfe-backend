/**
 * Promotion effective status — the ONE rule shared by every read path.
 *
 * Consumers:
 *   - `Promotion.getEffectiveStatus()` → API `status` field (list/detail),
 *     POS / quotation / chatbot engine eligibility gate.
 *   - `buildPromotionEffectiveStatusWhere()` (infrastructure) → the
 *     promotions list `?status=` filter, its `total` count, and the
 *     engine's candidate preload. That builder is the SQL translation of
 *     this function and is pinned against it by a truth-table spec.
 *
 * Rule (evaluated at read time against `now`):
 *   1. `manuallyEnded` → ENDED (permanent operator override).
 *   2. `startDate > now` → SCHEDULED.
 *   3. `endDate < now` → ENDED.
 *   4. otherwise → ACTIVE.
 *
 * Bounds are inclusive: at exactly `startDate` or exactly `endDate` the
 * promotion is ACTIVE. Dates are persisted as UTC instants of local
 * business-day boundaries (`startOfBusinessDay` 00:00:00.000 /
 * `endOfBusinessDay` 23:59:59.999 in `PROMOTIONS_BUSINESS_TIMEZONE`, see
 * `promotion-date-range.ts`), so a plain instant comparison already
 * honours the business time zone.
 *
 * The persisted `status` column is deliberately NOT an input: it is only
 * written on create/update/end/activate and no job advances it with
 * time, so it goes stale as soon as a window opens or closes.
 */
import type { PromotionStatus } from './promotion.entity';

export interface PromotionStatusFacts {
  manuallyEnded: boolean;
  startDate: Date | null;
  endDate: Date | null;
}

export function derivePromotionEffectiveStatus(
  facts: PromotionStatusFacts,
  now: Date,
): PromotionStatus {
  if (facts.manuallyEnded) return 'ENDED';
  if (facts.startDate && facts.startDate > now) return 'SCHEDULED';
  if (facts.endDate && facts.endDate < now) return 'ENDED';
  return 'ACTIVE';
}
