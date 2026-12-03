/**
 * shipping-support-policy / T4 (S5; contract §9.2, §10.3, §11.1 Q8) — the
 * customer-facing support of a bot quote. Pure.
 *
 * - `support` = `{policy, label}` from the WINNING rule (bot codes map 1:1 to
 *   the rule types), or null when no support is applied.
 * - `label` is short Spanish text the bot shows verbatim. When the
 *   `maxPerOrderCents` cap cut the support, the rule text would overstate it
 *   («Envío gratis…», «50 %…»), so the label states the amount actually given.
 * - `freeShippingRemainingCents` (upsell) is present only when the engine
 *   reports a FREE_FROM_TOTAL rule not yet met (paid, in-scope shipment), the
 *   amount is an integer > 0, and `support` is null or FREE_OVER_TOTAL: the
 *   bot discards a quote carrying it with any other policy. A met
 *   FREE_FROM_TOTAL has no remainder, so in practice the key appears only
 *   while no rule gives support.
 */
import { formatPesos } from './support-policy-changes';
import type {
  ShippingSupportPolicyRules,
  SupportResult,
  SupportRule,
  SupportRuleType,
} from './shipping-support';

export type BotSupportPolicy =
  | 'PER_UNIT'
  | 'FREE_OVER_TOTAL'
  | 'PERCENT_OF_SHIPPING'
  | 'FIXED_PER_ORDER';

export interface BotSupport {
  policy: BotSupportPolicy;
  label: string;
}

export interface BotSupportFields {
  support: BotSupport | null;
  /** Omitted (not null) when not applicable. */
  freeShippingRemainingCents?: number;
}

const BOT_POLICY: Record<Exclude<SupportRuleType, 'NONE'>, BotSupportPolicy> = {
  PER_PIECE: 'PER_UNIT',
  FREE_FROM_TOTAL: 'FREE_OVER_TOTAL',
  PERCENT_OF_COST: 'PERCENT_OF_SHIPPING',
  FIXED_PER_ORDER: 'FIXED_PER_ORDER',
};

const amountLabel = (cents: number): string =>
  `Apoyo de envío de ${formatPesos(cents)}`;

function ruleLabel(rule: SupportRule, supportCents: number): string {
  switch (rule.type) {
    case 'PER_PIECE':
      return `Apoyo de envío de ${formatPesos(rule.amountCents)} por pieza mayor a ${formatPesos(rule.minUnitPriceCents)}`;
    case 'FREE_FROM_TOTAL':
      return `Envío gratis por compra desde ${formatPesos(rule.minOrderTotalCents)}`;
    case 'PERCENT_OF_COST':
      return `${rule.percent} % de descuento en el envío`;
    case 'FIXED_PER_ORDER':
      return amountLabel(rule.amountCents);
    case 'NONE':
      return amountLabel(supportCents);
  }
}

function botSupport(
  policy: ShippingSupportPolicyRules,
  result: SupportResult,
): BotSupport | null {
  const winner = result.winningRule;
  if (result.supportCents <= 0 || winner === null || winner === 'NONE') {
    return null;
  }
  const rule = policy.rules.find((candidate) => candidate.type === winner);
  const label =
    !rule || result.cappedBy === 'MAX_PER_ORDER'
      ? amountLabel(result.supportCents)
      : ruleLabel(rule, result.supportCents);
  return { policy: BOT_POLICY[winner], label };
}

export function botSupportFields(
  policy: ShippingSupportPolicyRules,
  result: SupportResult,
): BotSupportFields {
  const support = botSupport(policy, result);
  const remaining = result.freeShippingRemainingCents;
  if (
    remaining !== null &&
    Number.isInteger(remaining) &&
    remaining > 0 &&
    (support === null || support.policy === 'FREE_OVER_TOTAL')
  ) {
    return { support, freeShippingRemainingCents: remaining };
  }
  return { support };
}
