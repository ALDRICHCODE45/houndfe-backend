/**
 * shipping-support-policy / T1 (S1; contract §1, §3, §11.1) — the pure
 * support engine: every rule type, MAX combination, caps (cost, then
 * maxPerOrderCents), scope (carrier vs own-route surcharge), FREE zones and
 * the free-shipping upsell remainder.
 */
import {
  computeShippingSupport,
  seedPolicyFromCreditRule,
  supportCharge,
  supportSnapshot,
  type ShippingSupportPolicyRules,
  type SupportInput,
  type SupportRule,
} from './shipping-support';

const policy = (
  rules: SupportRule[],
  overrides: Partial<ShippingSupportPolicyRules> = {},
): ShippingSupportPolicyRules => ({
  rules,
  appliesTo: { carrier: true, ownRouteSurcharge: true },
  maxPerOrderCents: null,
  ...overrides,
});

const line = (netUnitPriceCents: number, quantity: number) => ({
  netUnitPriceCents,
  quantity,
});

const input = (overrides: Partial<SupportInput> = {}): SupportInput => ({
  lines: [line(60000, 2)],
  merchandiseTotalCents: 120000,
  costCents: 30000,
  zoneType: 'CARRIER',
  ...overrides,
});

const PER_PIECE: SupportRule = {
  type: 'PER_PIECE',
  amountCents: 12000,
  minUnitPriceCents: 50000,
};

describe('computeShippingSupport — rule types', () => {
  it('NONE gives no support and no winner', () => {
    expect(computeShippingSupport(policy([{ type: 'NONE' }]), input())).toEqual(
      {
        supportCents: 0,
        breakdown: [
          { type: 'NONE', amountCents: 0, applies: true, rule: null },
        ],
        winningRule: null,
        cappedBy: null,
        freeShippingRemainingCents: null,
      },
    );
  });

  it('PER_PIECE counts every unit whose net unit price is strictly above the threshold', () => {
    const result = computeShippingSupport(
      policy([PER_PIECE]),
      input({
        lines: [line(60000, 2), line(50001, 1), line(50000, 3), line(1000, 5)],
        costCents: 100000,
      }),
    );
    expect(result).toEqual({
      supportCents: 3 * 12000,
      breakdown: [
        {
          type: 'PER_PIECE',
          amountCents: 36000,
          applies: true,
          rule: {
            amountCents: 12000,
            minUnitPriceCents: 50000,
            qualifyingUnits: 3,
          },
        },
      ],
      winningRule: 'PER_PIECE',
      cappedBy: null,
      freeShippingRemainingCents: null,
    });
  });

  it('PER_PIECE compares the exact line total when given (no division rounding)', () => {
    // 3 units at a 150001 line total: 50000.33 per unit > 50000.
    expect(
      computeShippingSupport(
        policy([PER_PIECE]),
        input({
          lines: [
            { netUnitPriceCents: 50000, quantity: 3, lineTotalCents: 150001 },
          ],
          costCents: 100000,
        }),
      ).supportCents,
    ).toBe(36000);
    // Exactly the threshold earns nothing.
    expect(
      computeShippingSupport(
        policy([PER_PIECE]),
        input({
          lines: [
            { netUnitPriceCents: 50000, quantity: 2, lineTotalCents: 100000 },
          ],
        }),
      ).supportCents,
    ).toBe(0);
  });

  it('FREE_FROM_TOTAL covers the whole cost when the merchandise total reaches the threshold (≥)', () => {
    const rule: SupportRule = {
      type: 'FREE_FROM_TOTAL',
      minOrderTotalCents: 150000,
    };
    expect(
      computeShippingSupport(
        policy([rule]),
        input({ merchandiseTotalCents: 150000, costCents: 23456 }),
      ),
    ).toEqual({
      supportCents: 23456,
      breakdown: [
        {
          type: 'FREE_FROM_TOTAL',
          amountCents: 23456,
          applies: true,
          rule: { minOrderTotalCents: 150000 },
        },
      ],
      winningRule: 'FREE_FROM_TOTAL',
      cappedBy: null,
      freeShippingRemainingCents: null,
    });
  });

  it('FREE_FROM_TOTAL below the threshold gives 0 and the upsell remainder', () => {
    expect(
      computeShippingSupport(
        policy([{ type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 }]),
        input({ merchandiseTotalCents: 127000 }),
      ),
    ).toEqual({
      supportCents: 0,
      breakdown: [
        {
          type: 'FREE_FROM_TOTAL',
          amountCents: 0,
          applies: true,
          rule: { minOrderTotalCents: 150000 },
        },
      ],
      winningRule: null,
      cappedBy: null,
      freeShippingRemainingCents: 23000,
    });
  });

  it.each([
    [10, 30000, 3000],
    [50, 12345, 6173], // 6172.5 rounds half up
    [33, 1000, 330],
    [100, 30000, 30000],
  ])(
    'PERCENT_OF_COST %i%% of %i → %i (Math.round)',
    (percent, costCents, expected) => {
      expect(
        computeShippingSupport(
          policy([{ type: 'PERCENT_OF_COST', percent }]),
          input({ costCents }),
        ).supportCents,
      ).toBe(expected);
    },
  );

  it('FIXED_PER_ORDER gives its amount', () => {
    expect(
      computeShippingSupport(
        policy([{ type: 'FIXED_PER_ORDER', amountCents: 5000 }]),
        input(),
      ),
    ).toMatchObject({
      supportCents: 5000,
      winningRule: 'FIXED_PER_ORDER',
      breakdown: [
        { type: 'FIXED_PER_ORDER', amountCents: 5000, applies: true },
      ],
    });
  });
});

describe('computeShippingSupport — combination (owner Q1: largest wins, never summed)', () => {
  it('takes the single largest rule and keeps every rule in the breakdown', () => {
    const result = computeShippingSupport(
      policy([
        PER_PIECE, // 2 × 12000 = 24000
        { type: 'FIXED_PER_ORDER', amountCents: 10000 },
        { type: 'PERCENT_OF_COST', percent: 50 }, // 15000
      ]),
      input({ costCents: 30000 }),
    );
    expect(result.supportCents).toBe(24000);
    expect(result.winningRule).toBe('PER_PIECE');
    expect(result.breakdown).toEqual([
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
        type: 'FIXED_PER_ORDER',
        amountCents: 10000,
        applies: true,
        rule: { amountCents: 10000 },
      },
      {
        type: 'PERCENT_OF_COST',
        amountCents: 15000,
        applies: true,
        rule: { percent: 50 },
      },
    ]);
  });

  it('a met FREE_FROM_TOTAL beats a per-piece support', () => {
    const result = computeShippingSupport(
      policy([
        PER_PIECE,
        { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 100000 },
      ]),
      input({ costCents: 30000 }),
    );
    expect(result).toMatchObject({
      supportCents: 30000,
      winningRule: 'FREE_FROM_TOTAL',
      freeShippingRemainingCents: null,
    });
  });

  it('ties keep the first rule in policy order as the winner', () => {
    expect(
      computeShippingSupport(
        policy([
          { type: 'FIXED_PER_ORDER', amountCents: 15000 },
          { type: 'PERCENT_OF_COST', percent: 50 },
        ]),
        input({ costCents: 30000 }),
      ).winningRule,
    ).toBe('FIXED_PER_ORDER');
  });

  it('reports the upsell remainder next to another winning rule while FREE_FROM_TOTAL is not met', () => {
    expect(
      computeShippingSupport(
        policy([
          PER_PIECE,
          { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 200000 },
        ]),
        input({ merchandiseTotalCents: 120000 }),
      ),
    ).toMatchObject({
      supportCents: 24000,
      winningRule: 'PER_PIECE',
      freeShippingRemainingCents: 80000,
    });
  });
});

describe('computeShippingSupport — caps (cost first, then maxPerOrderCents)', () => {
  it('never exceeds the shipping cost', () => {
    expect(
      computeShippingSupport(policy([PER_PIECE]), input({ costCents: 9000 })),
    ).toMatchObject({ supportCents: 9000, cappedBy: 'COST' });
  });

  it('then caps by maxPerOrderCents', () => {
    expect(
      computeShippingSupport(
        policy([PER_PIECE], { maxPerOrderCents: 20000 }),
        input({ costCents: 30000 }),
      ),
    ).toMatchObject({ supportCents: 20000, cappedBy: 'MAX_PER_ORDER' });
  });

  it('reports MAX_PER_ORDER when it binds after the cost cap', () => {
    expect(
      computeShippingSupport(
        policy([PER_PIECE], { maxPerOrderCents: 5000 }),
        input({ costCents: 9000 }),
      ),
    ).toMatchObject({ supportCents: 5000, cappedBy: 'MAX_PER_ORDER' });
  });

  it('keeps COST when maxPerOrderCents does not bind', () => {
    expect(
      computeShippingSupport(
        policy([PER_PIECE], { maxPerOrderCents: 50000 }),
        input({ costCents: 9000 }),
      ),
    ).toMatchObject({ supportCents: 9000, cappedBy: 'COST' });
  });

  it('no cap when the support fits', () => {
    expect(
      computeShippingSupport(
        policy([PER_PIECE], { maxPerOrderCents: 24000 }),
        input({ costCents: 24000 }),
      ),
    ).toMatchObject({ supportCents: 24000, cappedBy: null });
  });

  it('a maxPerOrderCents of 0 removes every support', () => {
    expect(
      computeShippingSupport(
        policy([PER_PIECE], { maxPerOrderCents: 0 }),
        input(),
      ),
    ).toMatchObject({ supportCents: 0, cappedBy: 'MAX_PER_ORDER' });
  });
});

describe('computeShippingSupport — scope', () => {
  it('carrier support follows appliesTo.carrier', () => {
    const off = policy([PER_PIECE], {
      appliesTo: { carrier: false, ownRouteSurcharge: true },
    });
    // Out of scope: every rule is listed with what it would give, applies false.
    expect(computeShippingSupport(off, input())).toEqual({
      supportCents: 0,
      breakdown: [
        {
          type: 'PER_PIECE',
          amountCents: 24000,
          applies: false,
          rule: {
            amountCents: 12000,
            minUnitPriceCents: 50000,
            qualifyingUnits: 2,
          },
        },
      ],
      winningRule: null,
      cappedBy: null,
      freeShippingRemainingCents: null,
    });
  });

  it('own-route surcharge support follows appliesTo.ownRouteSurcharge', () => {
    const on = policy([PER_PIECE]);
    const off = policy([PER_PIECE], {
      appliesTo: { carrier: true, ownRouteSurcharge: false },
    });
    const surcharge = input({ zoneType: 'SURCHARGE', costCents: 9000 });
    expect(computeShippingSupport(on, surcharge).supportCents).toBe(9000);
    expect(computeShippingSupport(off, surcharge)).toMatchObject({
      supportCents: 0,
      breakdown: [
        { type: 'PER_PIECE', amountCents: 12000 * 2, applies: false },
      ],
    });
  });

  it('a FREE zone costs 0, so the support is 0 whatever the input cost', () => {
    const result = computeShippingSupport(
      policy([{ type: 'FIXED_PER_ORDER', amountCents: 5000 }]),
      input({ zoneType: 'FREE', costCents: 9999 }),
    );
    expect(result.supportCents).toBe(0);
    expect(result.freeShippingRemainingCents).toBeNull();
  });

  it('no upsell remainder where support does not apply', () => {
    const off = policy(
      [{ type: 'FREE_FROM_TOTAL', minOrderTotalCents: 900000 }],
      {
        appliesTo: { carrier: false, ownRouteSurcharge: false },
      },
    );
    expect(
      computeShippingSupport(off, input()).freeShippingRemainingCents,
    ).toBeNull();
  });
});

describe('supportCharge / supportSnapshot', () => {
  it('derives the money fields: credit = support, customer pays the rest', () => {
    const result = computeShippingSupport(
      policy([PER_PIECE]),
      input({ costCents: 30000 }),
    );
    expect(supportCharge(30000, result)).toEqual({
      costCents: 30000,
      creditCents: 24000,
      customerChargeCents: 6000,
    });
  });

  it('snapshots the policy id, version and breakdown', () => {
    const result = computeShippingSupport(
      policy([PER_PIECE]),
      input({ costCents: 9000 }),
    );
    expect(supportSnapshot({ id: 'pol-1', version: 3 }, result)).toEqual({
      supportPolicyId: 'pol-1',
      supportPolicyVersion: 3,
      supportBreakdown: {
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
        ],
        winningRule: 'PER_PIECE',
        cappedBy: 'COST',
        freeShippingRemainingCents: null,
      },
    });
  });
});

describe('seedPolicyFromCreditRule (contract §8.2, owner Q2/Q3/Q4)', () => {
  it('builds version 1 from the env rule: PER_PIECE, both scopes as configured, no caps, no escalation', () => {
    expect(
      seedPolicyFromCreditRule({
        perUnitCreditCents: 12000,
        unitPriceThresholdCents: 50000,
        appliesToSurcharge: true,
      }),
    ).toEqual({
      rules: [
        { type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 },
      ],
      combine: 'MAX',
      appliesTo: { carrier: true, ownRouteSurcharge: true },
      maxPerOrderCents: null,
      botEscalation: { orderTotalAboveCents: null, supportAboveCents: null },
      note: 'Migrado de la regla fija',
    });
    expect(
      seedPolicyFromCreditRule({
        perUnitCreditCents: 5000,
        unitPriceThresholdCents: 10000,
        appliesToSurcharge: false,
      }).appliesTo,
    ).toEqual({ carrier: true, ownRouteSurcharge: false });
  });
});

describe('computeShippingSupport — winningRule with zero support (verify D1)', () => {
  it('FREE zone: support 0 → winningRule null even though a rule was evaluated', () => {
    const result = computeShippingSupport(
      policy([{ type: 'FIXED_PER_ORDER', amountCents: 5000 }]),
      input({ zoneType: 'FREE', costCents: 0 }),
    );
    expect(result.supportCents).toBe(0);
    expect(result.winningRule).toBeNull();
  });

  it('maxPerOrderCents 0 caps support to 0 → winningRule null', () => {
    const result = computeShippingSupport(
      policy([PER_PIECE], { maxPerOrderCents: 0 }),
      input(),
    );
    expect(result.supportCents).toBe(0);
    expect(result.cappedBy).toBe('MAX_PER_ORDER');
    expect(result.winningRule).toBeNull();
  });
});

describe('breakdown rule parameters (L16 — «Por qué este apoyo»)', () => {
  it('every row carries the parameters of the policy rule that produced it', () => {
    const result = computeShippingSupport(
      policy([
        PER_PIECE,
        { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
        { type: 'PERCENT_OF_COST', percent: 50 },
        { type: 'FIXED_PER_ORDER', amountCents: 5000 },
        { type: 'NONE' },
      ]),
      input({
        lines: [line(60000, 2), line(50001, 1), line(50000, 3), line(1000, 5)],
        costCents: 30000,
      }),
    );
    expect(result.breakdown).toEqual([
      {
        type: 'PER_PIECE',
        amountCents: 36000,
        applies: true,
        rule: {
          amountCents: 12000,
          minUnitPriceCents: 50000,
          qualifyingUnits: 3,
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
      // NONE has no parameters.
      { type: 'NONE', amountCents: 0, applies: true, rule: null },
    ]);
  });

  it('qualifyingUnits uses the exact line-total comparison and is 0 when nothing qualifies', () => {
    const units = (lines: SupportInput['lines']) =>
      computeShippingSupport(policy([PER_PIECE]), input({ lines })).breakdown[0]
        .rule;
    expect(
      units([
        { netUnitPriceCents: 50000, quantity: 3, lineTotalCents: 150001 },
        { netUnitPriceCents: 50000, quantity: 2, lineTotalCents: 100000 },
      ]),
    ).toEqual({
      amountCents: 12000,
      minUnitPriceCents: 50000,
      qualifyingUnits: 3,
    });
    expect(units([line(1000, 4)])).toEqual({
      amountCents: 12000,
      minUnitPriceCents: 50000,
      qualifyingUnits: 0,
    });
  });

  it('out-of-scope rows (applies false) still carry the rule', () => {
    const off = policy([PER_PIECE], {
      appliesTo: { carrier: false, ownRouteSurcharge: true },
    });
    expect(computeShippingSupport(off, input()).breakdown).toEqual([
      {
        type: 'PER_PIECE',
        amountCents: 24000,
        applies: false,
        rule: {
          amountCents: 12000,
          minUnitPriceCents: 50000,
          qualifyingUnits: 2,
        },
      },
    ]);
  });

  it('the stored snapshot keeps the rule of every row', () => {
    const result = computeShippingSupport(
      policy([PER_PIECE, { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 9 }]),
      input({ costCents: 30000 }),
    );
    expect(
      supportSnapshot({ id: 'pol-1', version: 3 }, result).supportBreakdown
        .breakdown,
    ).toEqual([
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
        amountCents: 30000,
        applies: true,
        rule: { minOrderTotalCents: 9 },
      },
    ]);
  });
});
