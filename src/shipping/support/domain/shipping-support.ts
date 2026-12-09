/**
 * shipping-support-policy / T1 (S1; contract §1, §3, §8, §11.1) — the pure
 * shipping support («apoyo de envío») engine. No clock, database or env.
 *
 * Order of evaluation (§1): compute each rule → combine with MAX (owner Q1:
 * the largest support wins, never summed) → cap by the shipping cost → cap
 * by `maxPerOrderCents` when set. Scope: carrier shipments follow
 * `appliesTo.carrier`; own-route deliveries (FREE / SURCHARGE zones) follow
 * `appliesTo.ownRouteSurcharge`; a FREE zone costs 0, so its support is 0.
 * Insurance is never part of `costCents`.
 *
 * Replaces `computeShippingCredit` (kept in `quotes/domain/shipping-credit.ts`
 * only as the reference of the seeded-v1 differential test).
 */
import type {
  CreditLine,
  ShippingCreditRule,
} from '../../quotes/domain/shipping-credit';

export type SupportRuleType =
  | 'NONE'
  | 'PER_PIECE'
  | 'FREE_FROM_TOTAL'
  | 'PERCENT_OF_COST'
  | 'FIXED_PER_ORDER';

export const SUPPORT_RULE_TYPES: readonly SupportRuleType[] = [
  'NONE',
  'PER_PIECE',
  'FREE_FROM_TOTAL',
  'PERCENT_OF_COST',
  'FIXED_PER_ORDER',
];

export type SupportRule =
  | { type: 'NONE' }
  | { type: 'PER_PIECE'; amountCents: number; minUnitPriceCents: number }
  | { type: 'FREE_FROM_TOTAL'; minOrderTotalCents: number }
  | { type: 'PERCENT_OF_COST'; percent: number }
  | { type: 'FIXED_PER_ORDER'; amountCents: number };

export interface SupportAppliesTo {
  carrier: boolean;
  ownRouteSurcharge: boolean;
}

export interface SupportBotEscalation {
  orderTotalAboveCents: number | null;
  supportAboveCents: number | null;
}

/** What the engine reads from a policy (stored or a draft being previewed). */
export interface ShippingSupportPolicyRules {
  rules: SupportRule[];
  appliesTo: SupportAppliesTo;
  maxPerOrderCents: number | null;
}

/** The editable part of a policy: the `PUT` body (§2) and the seed. */
export interface SupportPolicyDraft extends ShippingSupportPolicyRules {
  combine: 'MAX';
  botEscalation: SupportBotEscalation;
  note: string | null;
}

/** A published, immutable version. */
export interface ShippingSupportPolicy extends SupportPolicyDraft {
  id: string;
  version: number;
  active: boolean;
  createdByUserId: string | null;
  createdAt: Date;
}

/**
 * `CARRIER` — a carrier shipment (any zone); `SURCHARGE` — own route at the
 * zone surcharge; `FREE` — own route in a free zone (cost 0).
 */
export type SupportZoneType = 'CARRIER' | 'SURCHARGE' | 'FREE';

export interface SupportLine {
  quantity: number;
  /** Net unit price after every discount (line total / quantity). */
  netUnitPriceCents: number;
  /**
   * Net line total when known: PER_PIECE then compares
   * `lineTotalCents > minUnitPriceCents × quantity` in integers, exactly as
   * the former engine (no division rounding).
   */
  lineTotalCents?: number;
}

export interface SupportInput {
  lines: readonly SupportLine[];
  /** Merchandise net total (after discounts), the FREE_FROM_TOTAL base. */
  merchandiseTotalCents: number;
  /** Shipping cost (insurance excluded). */
  costCents: number;
  zoneType: SupportZoneType;
}

/**
 * Repriced lines (`finalPriceCents` = net line total after every discount,
 * the bot repricing / POS `posCreditLines`) → engine lines and the
 * merchandise net total. Both quote paths use it.
 */
export function supportInputFromCreditLines(
  lines: readonly CreditLine[],
): Pick<SupportInput, 'lines' | 'merchandiseTotalCents'> {
  return {
    lines: lines.map((line) => {
      // bulk-selling / T3 (S8): a by-weight line is one piece (doc 73 §9.5
      // precedent), never a fraction of pieces.
      const quantity = line.soldInBulk === true ? 1 : line.quantity;
      return {
        quantity,
        netUnitPriceCents: quantity > 0 ? line.finalPriceCents / quantity : 0,
        lineTotalCents: line.finalPriceCents,
      };
    }),
    merchandiseTotalCents: lines.reduce(
      (sum, line) => sum + line.finalPriceCents,
      0,
    ),
  };
}

/**
 * shipping-support-policy L16 — the parameters of the policy rule behind a
 * breakdown row (so the POS can explain «Por qué este apoyo» with the
 * version actually used). `NONE` has no parameters → null.
 */
export type SupportBreakdownRule =
  | {
      amountCents: number;
      minUnitPriceCents: number;
      /** Σ quantity of the lines whose net unit price > minUnitPriceCents. */
      qualifyingUnits: number;
    }
  | { minOrderTotalCents: number }
  | { percent: number }
  | { amountCents: number };

export interface SupportBreakdownItem {
  type: SupportRuleType;
  /** What the rule gives on this input, before combination and caps. */
  amountCents: number;
  /**
   * False when the policy does not cover this delivery (carrier or own-route
   * surcharge out of scope): the amount is informative and never counts.
   */
  applies: boolean;
  /** L16: the rule parameters (null for NONE). */
  rule: SupportBreakdownRule | null;
}

/**
 * A breakdown row as stored in a snapshot: rows written before L16 have no
 * `rule` (readers map that to `rule: null`).
 */
export type StoredSupportBreakdownItem = Omit<SupportBreakdownItem, 'rule'> & {
  rule?: SupportBreakdownRule | null;
};

export type SupportCap = 'COST' | 'MAX_PER_ORDER';

export interface SupportResult {
  supportCents: number;
  /** Every rule's raw amount, before combination and caps, in policy order. */
  breakdown: SupportBreakdownItem[];
  /** The rule whose amount won the MAX (first on ties); null when 0. */
  winningRule: SupportRuleType | null;
  cappedBy: SupportCap | null;
  /**
   * `minOrderTotalCents − merchandise total` when the policy has a
   * FREE_FROM_TOTAL rule not yet met and support applies to a paid shipment
   * (owner Q8); null otherwise.
   */
  freeShippingRemainingCents: number | null;
}

function qualifies(line: SupportLine, minUnitPriceCents: number): boolean {
  return line.lineTotalCents !== undefined
    ? line.lineTotalCents > minUnitPriceCents * line.quantity
    : line.netUnitPriceCents > minUnitPriceCents;
}

function qualifyingUnits(
  lines: readonly SupportLine[],
  minUnitPriceCents: number,
): number {
  return lines.reduce(
    (sum, line) =>
      qualifies(line, minUnitPriceCents) ? sum + line.quantity : sum,
    0,
  );
}

function breakdownRule(
  rule: SupportRule,
  input: SupportInput,
): SupportBreakdownRule | null {
  switch (rule.type) {
    case 'NONE':
      return null;
    case 'PER_PIECE':
      return {
        amountCents: rule.amountCents,
        minUnitPriceCents: rule.minUnitPriceCents,
        qualifyingUnits: qualifyingUnits(input.lines, rule.minUnitPriceCents),
      };
    case 'FREE_FROM_TOTAL':
      return { minOrderTotalCents: rule.minOrderTotalCents };
    case 'PERCENT_OF_COST':
      return { percent: rule.percent };
    case 'FIXED_PER_ORDER':
      return { amountCents: rule.amountCents };
  }
}

function ruleAmount(
  rule: SupportRule,
  input: SupportInput,
  costCents: number,
): number {
  switch (rule.type) {
    case 'NONE':
      return 0;
    case 'PER_PIECE':
      return (
        rule.amountCents * qualifyingUnits(input.lines, rule.minUnitPriceCents)
      );
    case 'FREE_FROM_TOTAL':
      return input.merchandiseTotalCents >= rule.minOrderTotalCents
        ? costCents
        : 0;
    case 'PERCENT_OF_COST':
      return Math.round((costCents * rule.percent) / 100);
    case 'FIXED_PER_ORDER':
      return rule.amountCents;
  }
}

export function computeShippingSupport(
  policy: ShippingSupportPolicyRules,
  input: SupportInput,
): SupportResult {
  const applies =
    input.zoneType === 'CARRIER'
      ? policy.appliesTo.carrier
      : policy.appliesTo.ownRouteSurcharge;
  const costCents = input.zoneType === 'FREE' ? 0 : input.costCents;
  const breakdown: SupportBreakdownItem[] = policy.rules.map((rule) => ({
    type: rule.type,
    amountCents: ruleAmount(rule, input, costCents),
    applies,
    rule: breakdownRule(rule, input),
  }));
  if (!applies) {
    return {
      supportCents: 0,
      breakdown,
      winningRule: null,
      cappedBy: null,
      freeShippingRemainingCents: null,
    };
  }

  let winner: SupportBreakdownItem | null = null;
  for (const item of breakdown) {
    if (item.amountCents > (winner?.amountCents ?? 0)) winner = item;
  }

  let supportCents = winner?.amountCents ?? 0;
  let cappedBy: SupportCap | null = null;
  if (supportCents > costCents) {
    supportCents = costCents;
    cappedBy = 'COST';
  }
  if (
    policy.maxPerOrderCents !== null &&
    supportCents > policy.maxPerOrderCents
  ) {
    supportCents = policy.maxPerOrderCents;
    cappedBy = 'MAX_PER_ORDER';
  }

  let freeShippingRemainingCents: number | null = null;
  if (costCents > 0) {
    for (const rule of policy.rules) {
      if (
        rule.type === 'FREE_FROM_TOTAL' &&
        input.merchandiseTotalCents < rule.minOrderTotalCents
      ) {
        const remaining = rule.minOrderTotalCents - input.merchandiseTotalCents;
        freeShippingRemainingCents =
          freeShippingRemainingCents === null
            ? remaining
            : Math.min(freeShippingRemainingCents, remaining);
      }
    }
  }

  return {
    supportCents,
    breakdown,
    // A cap can bring the support to 0 after a winner was picked; no support
    // means no winning rule (the report groups those orders as NO_SUPPORT).
    winningRule: supportCents > 0 ? (winner?.type ?? null) : null,
    cappedBy,
    freeShippingRemainingCents,
  };
}

export interface SupportChargeFields {
  costCents: number;
  /** Support actually applied (≤ cost). */
  creditCents: number;
  customerChargeCents: number;
}

/** The quote money fields, unchanged since the former credit engine. */
export function supportCharge(
  costCents: number,
  result: SupportResult,
): SupportChargeFields {
  return {
    costCents,
    creditCents: result.supportCents,
    customerChargeCents: costCents - result.supportCents,
  };
}

/** `supportBreakdown` JSON stored with every quote (§4.1). */
export interface SupportBreakdownSnapshot {
  /** Rows written before L16 carry no `rule`. */
  breakdown: StoredSupportBreakdownItem[];
  winningRule: SupportRuleType | null;
  cappedBy: SupportCap | null;
  freeShippingRemainingCents: number | null;
  /**
   * shipping-support-policy T5 verify — present only on a staff-approved bot
   * quote: the money is the staff decision, not the policy. `winningRule`,
   * `breakdown` and `computedSupportCents` keep the computed policy result
   * for reference (the support report counts the difference as a manual
   * adjustment).
   */
  override?: 'SHIPPING_CHARGE_REVIEW';
  computedSupportCents?: number;
}

export interface SupportSnapshot {
  supportPolicyId: string;
  supportPolicyVersion: number;
  supportBreakdown: SupportBreakdownSnapshot;
}

export function supportSnapshot(
  policy: Pick<ShippingSupportPolicy, 'id' | 'version'>,
  result: SupportResult,
): SupportSnapshot {
  return {
    supportPolicyId: policy.id,
    supportPolicyVersion: policy.version,
    supportBreakdown: {
      breakdown: result.breakdown.map((item) => ({
        ...item,
        rule: item.rule === null ? null : { ...item.rule },
      })),
      winningRule: result.winningRule,
      cappedBy: result.cappedBy,
      freeShippingRemainingCents: result.freeShippingRemainingCents,
    },
  };
}

/** The snapshot of a staff-approved (SHIPPING_CHARGE review) bot quote. */
export function overriddenSupportSnapshot(
  policy: Pick<ShippingSupportPolicy, 'id' | 'version'>,
  result: SupportResult,
): SupportSnapshot {
  const snapshot = supportSnapshot(policy, result);
  return {
    ...snapshot,
    supportBreakdown: {
      ...snapshot.supportBreakdown,
      override: 'SHIPPING_CHARGE_REVIEW',
      computedSupportCents: result.supportCents,
    },
  };
}

export const SEED_POLICY_NOTE = 'Migrado de la regla fija';

/**
 * Version 1 of every tenant (§8.2): the former env rule as PER_PIECE,
 * carrier always covered (as before) and the own-route surcharge per
 * `SHIPPING_CREDIT_APPLIES_TO_SURCHARGE` (owner Q2), no cap (Q3), no bot
 * escalation (Q4).
 */
export function seedPolicyFromCreditRule(
  rule: ShippingCreditRule,
): SupportPolicyDraft {
  return {
    rules: [
      {
        type: 'PER_PIECE',
        amountCents: rule.perUnitCreditCents,
        minUnitPriceCents: rule.unitPriceThresholdCents,
      },
    ],
    combine: 'MAX',
    appliesTo: { carrier: true, ownRouteSurcharge: rule.appliesToSurcharge },
    maxPerOrderCents: null,
    botEscalation: { orderTotalAboveCents: null, supportAboveCents: null },
    note: SEED_POLICY_NOTE,
  };
}
