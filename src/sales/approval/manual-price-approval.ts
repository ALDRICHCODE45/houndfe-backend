/**
 * pos-manager-approval / T1 (S2) — pure arithmetic of the manual price gate.
 *
 * reduction % = (reference − after) / reference × 100, where `reference` is
 * the current list price of the line and `after` its manual unit price.
 * "More than the threshold" is compared exactly in integers
 * ((reference − after) × 100 > threshold × reference); the reported percent
 * is rounded to 2 decimals. A price increase has a negative reduction and is
 * never gated.
 */
import type { ManualPriceChangeKind } from '../../pos-settings/domain/manager-approval.errors';

export function exceedsApprovalThreshold(
  referenceCents: number,
  afterCents: number,
  thresholdPercent: number,
): boolean {
  return (
    (referenceCents - afterCents) * 100 > thresholdPercent * referenceCents
  );
}

/**
 * Lowest storable reduction (a price increase is negative): the audit column
 * is DECIMAL(12,2), so the percent is clamped to its range (verify fix L8).
 * A reduction can never exceed 100 (prices are >= 0).
 */
export const REDUCTION_PERCENT_MIN = -9_999_999_999.99;

export function reductionPercent(
  referenceCents: number,
  afterCents: number,
): number {
  const percent =
    Math.round(((referenceCents - afterCents) * 10_000) / referenceCents) / 100;
  return Math.max(REDUCTION_PERCENT_MIN, percent);
}

/** A line whose unit price a manual action just changed (in memory). */
export interface ManualPriceChange {
  itemId: string;
  kind: ManualPriceChangeKind;
  beforeUnitPriceCents: number;
  afterUnitPriceCents: number;
  /** false = audited only (e.g. picking a configured price list). */
  gated: boolean;
}

/** Row written to `sale_manual_price_audits` (one per changed line). */
export interface ManualPriceAuditRow {
  tenantId: string;
  saleId: string;
  saleItemId: string;
  kind: ManualPriceChangeKind;
  actorUserId: string;
  approverUserId: string | null;
  reason: string | null;
  beforeUnitPriceCents: number;
  afterUnitPriceCents: number;
  referencePriceCents: number | null;
  reductionPercent: number | null;
  thresholdPercent: number | null;
  approvalRequired: boolean;
}
