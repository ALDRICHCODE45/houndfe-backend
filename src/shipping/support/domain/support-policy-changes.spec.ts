/**
 * shipping-support-policy / T1 (S2; frontend contract) — the short Spanish
 * `changes` summary of each version in `GET /shipping/support-policy/versions`,
 * computed against the previous version.
 */
import type { SupportPolicyDraft } from './shipping-support';
import { describePolicyChanges, formatPesos } from './support-policy-changes';

const base = (
  overrides: Partial<SupportPolicyDraft> = {},
): SupportPolicyDraft => ({
  rules: [{ type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 }],
  combine: 'MAX',
  appliesTo: { carrier: true, ownRouteSurcharge: true },
  maxPerOrderCents: null,
  botEscalation: { orderTotalAboveCents: null, supportAboveCents: null },
  note: null,
  ...overrides,
});

describe('formatPesos', () => {
  it.each([
    [0, '$0'],
    [12000, '$120'],
    [150000, '$1,500'],
    [12050, '$120.50'],
    [123456789, '$1,234,567.89'],
  ])('%i cents → %s', (cents, text) => {
    expect(formatPesos(cents)).toBe(text);
  });
});

describe('describePolicyChanges', () => {
  it('v1 → «Versión inicial»', () => {
    expect(describePolicyChanges(null, base())).toEqual(['Versión inicial']);
  });

  it('reports a changed per-piece amount and threshold', () => {
    expect(
      describePolicyChanges(
        base(),
        base({
          rules: [
            { type: 'PER_PIECE', amountCents: 15000, minUnitPriceCents: 60000 },
          ],
        }),
      ),
    ).toEqual([
      'Apoyo por pieza: $120 → $150',
      'Precio mínimo por pieza: $500 → $600',
    ]);
  });

  it('reports added and removed rules', () => {
    expect(
      describePolicyChanges(
        base(),
        base({
          rules: [
            { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
            { type: 'PERCENT_OF_COST', percent: 50 },
            { type: 'FIXED_PER_ORDER', amountCents: 10000 },
          ],
        }),
      ),
    ).toEqual([
      'Se quitó el apoyo por pieza',
      'Se agregó envío gratis desde $1,500',
      'Se agregó apoyo del 50 % del envío',
      'Se agregó apoyo fijo de $100 por pedido',
    ]);
  });

  it('reports changes inside the other rule types', () => {
    const before = base({
      rules: [
        { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
        { type: 'PERCENT_OF_COST', percent: 50 },
        { type: 'FIXED_PER_ORDER', amountCents: 10000 },
      ],
    });
    const after = base({
      rules: [
        { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 200000 },
        { type: 'PERCENT_OF_COST', percent: 30 },
        { type: 'FIXED_PER_ORDER', amountCents: 15000 },
      ],
    });
    expect(describePolicyChanges(before, after)).toEqual([
      'Envío gratis desde: $1,500 → $2,000',
      'Porcentaje del envío: 50 % → 30 %',
      'Apoyo fijo por pedido: $100 → $150',
    ]);
  });

  it('switching to «Sin apoyo»', () => {
    expect(
      describePolicyChanges(base(), base({ rules: [{ type: 'NONE' }] })),
    ).toEqual(['Se quitó el apoyo por pieza', 'Sin apoyo']);
    expect(
      describePolicyChanges(base({ rules: [{ type: 'NONE' }] }), base()),
    ).toEqual(['Se agregó apoyo por pieza: $120 por pieza mayor a $500']);
  });

  it('reports scope, cap and bot escalation limits', () => {
    expect(
      describePolicyChanges(
        base(),
        base({
          appliesTo: { carrier: false, ownRouteSurcharge: true },
          maxPerOrderCents: 50000,
          botEscalation: {
            orderTotalAboveCents: 500000,
            supportAboveCents: 30000,
          },
        }),
      ),
    ).toEqual([
      'Aplica a paquetería: sí → no',
      'Tope por pedido: sin tope → $500',
      'Escalar en el bot si el pedido supera: sin límite → $5,000',
      'Escalar en el bot si el apoyo supera: sin límite → $300',
    ]);
    expect(
      describePolicyChanges(
        base({
          appliesTo: { carrier: true, ownRouteSurcharge: false },
          maxPerOrderCents: 50000,
        }),
        base(),
      ),
    ).toEqual([
      'Aplica a recargo de reparto propio: no → sí',
      'Tope por pedido: $500 → sin tope',
    ]);
  });

  it('only the note changed → «Sin cambios en las reglas»', () => {
    expect(describePolicyChanges(base(), base({ note: 'otra' }))).toEqual([
      'Sin cambios en las reglas',
    ]);
  });
});
