/**
 * shipping-support-policy / T2 L16 — the public POS `support` block carries
 * each breakdown row's rule parameters (`rule`) from the stored snapshot; a
 * snapshot written before L16 (no `rule`) or a malformed one maps to
 * `rule: null`.
 */
import { posSupportView } from './pos-support-view';

const stored = (breakdown: unknown[]) => ({
  costCents: 30000,
  creditCents: 24000,
  customerChargeCents: 6000,
  supportPolicyId: 'policy-1',
  supportPolicyVersion: 4,
  supportBreakdown: {
    breakdown,
    winningRule: 'PER_PIECE',
    cappedBy: null,
    freeShippingRemainingCents: 20000,
  },
});

describe('posSupportView — breakdown rule (L16)', () => {
  it('maps the rule parameters of every rule type', () => {
    expect(
      posSupportView(
        stored([
          {
            type: 'PER_PIECE',
            amountCents: 24000,
            applies: true,
            rule: {
              amountCents: 12000,
              minUnitPriceCents: 50000,
              qualifyingUnits: 2,
            },
          },
          {
            type: 'FREE_FROM_TOTAL',
            amountCents: 0,
            applies: true,
            rule: { minOrderTotalCents: 150000 },
          },
          {
            type: 'PERCENT_OF_COST',
            amountCents: 15000,
            applies: true,
            rule: { percent: 50 },
          },
          {
            type: 'FIXED_PER_ORDER',
            amountCents: 5000,
            applies: true,
            rule: { amountCents: 5000 },
          },
          { type: 'NONE', amountCents: 0, applies: true, rule: null },
        ]),
      ),
    ).toEqual({
      policyVersion: 4,
      breakdown: [
        {
          type: 'PER_PIECE',
          amountCents: 24000,
          applies: true,
          rule: {
            amountCents: 12000,
            minUnitPriceCents: 50000,
            qualifyingUnits: 2,
          },
        },
        {
          type: 'FREE_FROM_TOTAL',
          amountCents: 0,
          applies: true,
          rule: { minOrderTotalCents: 150000 },
        },
        {
          type: 'PERCENT_OF_COST',
          amountCents: 15000,
          applies: true,
          rule: { percent: 50 },
        },
        {
          type: 'FIXED_PER_ORDER',
          amountCents: 5000,
          applies: true,
          rule: { amountCents: 5000 },
        },
        { type: 'NONE', amountCents: 0, applies: true, rule: null },
      ],
      winningRule: 'PER_PIECE',
      cappedBy: null,
      freeShippingRemainingCents: 20000,
    });
  });

  it('a snapshot stored before L16 (no rule) → rule null', () => {
    expect(
      posSupportView(
        stored([
          { type: 'PER_PIECE', amountCents: 24000, applies: true },
          { type: 'FREE_FROM_TOTAL', amountCents: 0, applies: true },
        ]),
      )?.breakdown,
    ).toEqual([
      { type: 'PER_PIECE', amountCents: 24000, applies: true, rule: null },
      { type: 'FREE_FROM_TOTAL', amountCents: 0, applies: true, rule: null },
    ]);
  });

  it.each([
    ['PER_PIECE', { amountCents: 12000, minUnitPriceCents: 50000 }],
    [
      'PER_PIECE',
      { amountCents: 12000, minUnitPriceCents: '50000', qualifyingUnits: 1 },
    ],
    ['FREE_FROM_TOTAL', { minOrderTotalCents: null }],
    ['PERCENT_OF_COST', {}],
    ['FIXED_PER_ORDER', 'x'],
    ['FIXED_PER_ORDER', [5000]],
    ['UNKNOWN', { amountCents: 1 }],
  ])('a malformed %s rule %j → rule null', (type, rule) => {
    expect(
      posSupportView(stored([{ type, amountCents: 0, applies: true, rule }]))
        ?.breakdown[0].rule,
    ).toBeNull();
  });

  it('drops unknown keys inside the rule', () => {
    expect(
      posSupportView(
        stored([
          {
            type: 'FIXED_PER_ORDER',
            amountCents: 5000,
            applies: true,
            rule: { amountCents: 5000, extra: 'leak' },
          },
        ]),
      )?.breakdown[0].rule,
    ).toEqual({ amountCents: 5000 });
  });
});
