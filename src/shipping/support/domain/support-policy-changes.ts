/**
 * shipping-support-policy / T1 (S2; frontend contract) — the short Spanish
 * summary (`changes`) of a policy version against the previous one, shown
 * in the version history. Pure; the note is not part of it (it is shown on
 * its own).
 */
import type {
  SupportPolicyDraft,
  SupportRule,
  SupportRuleType,
} from './shipping-support';

/** 12000 → «$120», 150000 → «$1,500», 12050 → «$120.50». */
export function formatPesos(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const pesos = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rest = abs % 100;
  return `${sign}$${pesos}${rest === 0 ? '' : `.${String(rest).padStart(2, '0')}`}`;
}

const limit = (cents: number | null, none: string): string =>
  cents === null ? none : formatPesos(cents);

const yesNo = (value: boolean): string => (value ? 'sí' : 'no');

/** Report order: the money rules first, «Sin apoyo» last. */
const ORDER: readonly SupportRuleType[] = [
  'PER_PIECE',
  'FREE_FROM_TOTAL',
  'PERCENT_OF_COST',
  'FIXED_PER_ORDER',
  'NONE',
];

function added(rule: SupportRule): string {
  switch (rule.type) {
    case 'NONE':
      return 'Sin apoyo';
    case 'PER_PIECE':
      return `Se agregó apoyo por pieza: ${formatPesos(rule.amountCents)} por pieza mayor a ${formatPesos(rule.minUnitPriceCents)}`;
    case 'FREE_FROM_TOTAL':
      return `Se agregó envío gratis desde ${formatPesos(rule.minOrderTotalCents)}`;
    case 'PERCENT_OF_COST':
      return `Se agregó apoyo del ${rule.percent} % del envío`;
    case 'FIXED_PER_ORDER':
      return `Se agregó apoyo fijo de ${formatPesos(rule.amountCents)} por pedido`;
  }
}

function removed(rule: SupportRule): string | null {
  switch (rule.type) {
    case 'NONE':
      return null;
    case 'PER_PIECE':
      return 'Se quitó el apoyo por pieza';
    case 'FREE_FROM_TOTAL':
      return `Se quitó el envío gratis desde ${formatPesos(rule.minOrderTotalCents)}`;
    case 'PERCENT_OF_COST':
      return `Se quitó el apoyo del ${rule.percent} % del envío`;
    case 'FIXED_PER_ORDER':
      return 'Se quitó el apoyo fijo por pedido';
  }
}

function money(label: string, before: number, after: number): string[] {
  return before === after
    ? []
    : [`${label}: ${formatPesos(before)} → ${formatPesos(after)}`];
}

function changed(before: SupportRule, after: SupportRule): string[] {
  if (before.type === 'PER_PIECE' && after.type === 'PER_PIECE') {
    return [
      ...money('Apoyo por pieza', before.amountCents, after.amountCents),
      ...money(
        'Precio mínimo por pieza',
        before.minUnitPriceCents,
        after.minUnitPriceCents,
      ),
    ];
  }
  if (before.type === 'FREE_FROM_TOTAL' && after.type === 'FREE_FROM_TOTAL') {
    return money(
      'Envío gratis desde',
      before.minOrderTotalCents,
      after.minOrderTotalCents,
    );
  }
  if (before.type === 'PERCENT_OF_COST' && after.type === 'PERCENT_OF_COST') {
    return before.percent === after.percent
      ? []
      : [`Porcentaje del envío: ${before.percent} % → ${after.percent} %`];
  }
  if (before.type === 'FIXED_PER_ORDER' && after.type === 'FIXED_PER_ORDER') {
    return money(
      'Apoyo fijo por pedido',
      before.amountCents,
      after.amountCents,
    );
  }
  return [];
}

type Comparable = Pick<
  SupportPolicyDraft,
  'rules' | 'appliesTo' | 'maxPerOrderCents' | 'botEscalation'
>;

export function describePolicyChanges(
  previous: Comparable | null,
  current: Comparable,
): string[] {
  if (!previous) return ['Versión inicial'];
  const lines: string[] = [];

  const byType = (rules: SupportRule[]) =>
    new Map(rules.map((rule) => [rule.type, rule]));
  const before = byType(previous.rules);
  const after = byType(current.rules);
  for (const type of ORDER) {
    const was = before.get(type);
    if (was && !after.has(type)) {
      const text = removed(was);
      if (text) lines.push(text);
    }
  }
  for (const type of ORDER) {
    const was = before.get(type);
    const now = after.get(type);
    if (now && !was) lines.push(added(now));
    if (now && was) lines.push(...changed(was, now));
  }

  if (previous.appliesTo.carrier !== current.appliesTo.carrier) {
    lines.push(
      `Aplica a paquetería: ${yesNo(previous.appliesTo.carrier)} → ${yesNo(current.appliesTo.carrier)}`,
    );
  }
  if (
    previous.appliesTo.ownRouteSurcharge !== current.appliesTo.ownRouteSurcharge
  ) {
    lines.push(
      `Aplica a recargo de reparto propio: ${yesNo(previous.appliesTo.ownRouteSurcharge)} → ${yesNo(current.appliesTo.ownRouteSurcharge)}`,
    );
  }
  if (previous.maxPerOrderCents !== current.maxPerOrderCents) {
    lines.push(
      `Tope por pedido: ${limit(previous.maxPerOrderCents, 'sin tope')} → ${limit(current.maxPerOrderCents, 'sin tope')}`,
    );
  }
  const was = previous.botEscalation;
  const now = current.botEscalation;
  if (was.orderTotalAboveCents !== now.orderTotalAboveCents) {
    lines.push(
      `Escalar en el bot si el pedido supera: ${limit(was.orderTotalAboveCents, 'sin límite')} → ${limit(now.orderTotalAboveCents, 'sin límite')}`,
    );
  }
  if (was.supportAboveCents !== now.supportAboveCents) {
    lines.push(
      `Escalar en el bot si el apoyo supera: ${limit(was.supportAboveCents, 'sin límite')} → ${limit(now.supportAboveCents, 'sin límite')}`,
    );
  }

  return lines.length > 0 ? lines : ['Sin cambios en las reglas'];
}
