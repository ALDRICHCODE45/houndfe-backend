/**
 * shipping-support-policy / T2 (S3, contract §5.1, §11.1 Q8) — the public
 * `support` block of a POS quote option, of the own-route block and of the
 * order `shipping` view, read from the policy snapshot stored with each
 * option by T1 (`supportPolicyVersion` + `supportBreakdown`).
 *
 * A quote stored before T1 has no snapshot: its block is `null`.
 *
 * L16 — every breakdown row carries `rule` (the parameters of the policy
 * version used). Rows stored before L16, or with a malformed rule, read as
 * `rule: null`; only the documented keys of each rule type are exposed.
 */
import type {
  StoredSupportBreakdownItem,
  SupportBreakdownItem,
  SupportBreakdownRule,
  SupportCap,
  SupportRuleType,
} from '../../shipping/support/domain/shipping-support';

export interface PosSupportView {
  policyVersion: number;
  /** Every rule in policy order with its raw amount (before MAX and caps). */
  breakdown: SupportBreakdownItem[];
  /** The rule that won the MAX; null when the support is 0. */
  winningRule: SupportRuleType | null;
  cappedBy: SupportCap | null;
  /** Merchandise missing for an unmet FREE_FROM_TOTAL rule; null otherwise. */
  freeShippingRemainingCents: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value);

/** The stored rule of a breakdown row, or null when absent / malformed. */
function breakdownRule(
  type: unknown,
  rule: unknown,
): SupportBreakdownRule | null {
  if (!isRecord(rule)) return null;
  switch (type) {
    case 'PER_PIECE':
      return isInt(rule.amountCents) &&
        isInt(rule.minUnitPriceCents) &&
        isInt(rule.qualifyingUnits)
        ? {
            amountCents: rule.amountCents,
            minUnitPriceCents: rule.minUnitPriceCents,
            qualifyingUnits: rule.qualifyingUnits,
          }
        : null;
    case 'FREE_FROM_TOTAL':
      return isInt(rule.minOrderTotalCents)
        ? { minOrderTotalCents: rule.minOrderTotalCents }
        : null;
    case 'PERCENT_OF_COST':
      return typeof rule.percent === 'number' && Number.isFinite(rule.percent)
        ? { percent: rule.percent }
        : null;
    case 'FIXED_PER_ORDER':
      return isInt(rule.amountCents) ? { amountCents: rule.amountCents } : null;
    default:
      return null;
  }
}

/** The `support` block of a stored option / own-route charge, or null. */
export function posSupportView(stored: unknown): PosSupportView | null {
  if (!isRecord(stored)) return null;
  const version = stored.supportPolicyVersion;
  const snapshot = stored.supportBreakdown;
  if (typeof version !== 'number' || !isRecord(snapshot)) return null;
  if (!Array.isArray(snapshot.breakdown)) return null;
  // SAFETY: the snapshot is written only by `supportSnapshot` (T1) from a
  // `SupportResult`; these are its exact shapes (`rule` absent before L16,
  // parsed defensively below).
  const breakdown = snapshot.breakdown as StoredSupportBreakdownItem[];
  return {
    policyVersion: version,
    breakdown: breakdown.map((item) => ({
      type: item.type,
      amountCents: item.amountCents,
      applies: item.applies,
      rule: breakdownRule(item.type, item.rule),
    })),
    winningRule: (snapshot.winningRule as SupportRuleType | null) ?? null,
    cappedBy: (snapshot.cappedBy as SupportCap | null) ?? null,
    freeShippingRemainingCents:
      typeof snapshot.freeShippingRemainingCents === 'number'
        ? snapshot.freeShippingRemainingCents
        : null,
  };
}
