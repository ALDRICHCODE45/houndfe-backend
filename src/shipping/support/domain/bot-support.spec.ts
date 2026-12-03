/**
 * shipping-support-policy / T4 (S5; contract §9.2, §10.3, §11.1 Q8) — the
 * bot quote `support` block and the optional `freeShippingRemainingCents`.
 */
import { botSupportFields } from './bot-support';
import {
  computeShippingSupport,
  type ShippingSupportPolicyRules,
  type SupportRule,
} from './shipping-support';

const policy = (
  rules: SupportRule[],
  extra: Partial<ShippingSupportPolicyRules> = {},
): ShippingSupportPolicyRules => ({
  rules,
  appliesTo: { carrier: true, ownRouteSurcharge: true },
  maxPerOrderCents: null,
  ...extra,
});

/** One line of `quantity` units at `unitCents` each, shipping `costCents`. */
function fields(
  p: ShippingSupportPolicyRules,
  {
    unitCents = 60000,
    quantity = 1,
    costCents = 30000,
    zoneType = 'CARRIER' as const,
  }: {
    unitCents?: number;
    quantity?: number;
    costCents?: number;
    zoneType?: 'CARRIER' | 'SURCHARGE' | 'FREE';
  } = {},
) {
  const result = computeShippingSupport(p, {
    lines: [
      {
        quantity,
        netUnitPriceCents: unitCents,
        lineTotalCents: unitCents * quantity,
      },
    ],
    merchandiseTotalCents: unitCents * quantity,
    costCents,
    zoneType,
  });
  return botSupportFields(p, result);
}

const PER_PIECE: SupportRule = {
  type: 'PER_PIECE',
  amountCents: 12000,
  minUnitPriceCents: 50000,
};
const FREE_1500: SupportRule = {
  type: 'FREE_FROM_TOTAL',
  minOrderTotalCents: 150000,
};

describe('botSupportFields — support block', () => {
  it('PER_PIECE → PER_UNIT with the rule amounts', () => {
    expect(fields(policy([PER_PIECE]))).toEqual({
      support: {
        policy: 'PER_UNIT',
        label: 'Apoyo de envío de $120 por pieza mayor a $500',
      },
    });
  });

  it('FREE_FROM_TOTAL met → FREE_OVER_TOTAL, thousands separator', () => {
    expect(fields(policy([FREE_1500]), { unitCents: 150000 })).toEqual({
      support: {
        policy: 'FREE_OVER_TOTAL',
        label: 'Envío gratis por compra desde $1,500',
      },
    });
  });

  it('PERCENT_OF_COST → PERCENT_OF_SHIPPING', () => {
    expect(fields(policy([{ type: 'PERCENT_OF_COST', percent: 50 }]))).toEqual({
      support: {
        policy: 'PERCENT_OF_SHIPPING',
        label: '50% de descuento en el envío',
      },
    });
  });

  it('FIXED_PER_ORDER → FIXED_PER_ORDER, cents shown when not whole pesos', () => {
    expect(
      fields(policy([{ type: 'FIXED_PER_ORDER', amountCents: 5000 }])),
    ).toEqual({
      support: { policy: 'FIXED_PER_ORDER', label: 'Apoyo de envío de $50' },
    });
    expect(
      fields(policy([{ type: 'FIXED_PER_ORDER', amountCents: 5050 }])),
    ).toEqual({
      support: {
        policy: 'FIXED_PER_ORDER',
        label: 'Apoyo de envío de $50.50',
      },
    });
  });

  it('MAX combination: the label is the winning rule', () => {
    expect(
      fields(
        policy([
          { type: 'FIXED_PER_ORDER', amountCents: 5000 },
          { type: 'PERCENT_OF_COST', percent: 50 },
        ]),
      ).support,
    ).toEqual({
      policy: 'PERCENT_OF_SHIPPING',
      label: '50% de descuento en el envío',
    });
  });

  it('capped by maxPerOrderCents: the label states the amount actually given', () => {
    expect(
      fields(policy([FREE_1500], { maxPerOrderCents: 10000 }), {
        unitCents: 200000,
      }).support,
    ).toEqual({ policy: 'FREE_OVER_TOTAL', label: 'Apoyo de envío de $100' });
  });

  it('capped by the cost keeps the rule label (the shipping is covered)', () => {
    expect(
      fields(policy([PER_PIECE]), { quantity: 3, costCents: 9000 }).support,
    ).toEqual({
      policy: 'PER_UNIT',
      label: 'Apoyo de envío de $120 por pieza mayor a $500',
    });
  });

  it('null when there is no support: NONE, rule not met, out of scope, FREE zone, cap 0', () => {
    expect(fields(policy([{ type: 'NONE' }]))).toEqual({ support: null });
    expect(fields(policy([PER_PIECE]), { unitCents: 50000 })).toEqual({
      support: null,
    });
    expect(
      fields(
        policy([PER_PIECE], {
          appliesTo: { carrier: false, ownRouteSurcharge: true },
        }),
      ),
    ).toEqual({ support: null });
    expect(
      fields(policy([PER_PIECE]), { zoneType: 'FREE', costCents: 0 }),
    ).toEqual({ support: null });
    expect(
      fields(policy([PER_PIECE], { maxPerOrderCents: 0 })).support,
    ).toBeNull();
  });
});

describe('botSupportFields — WhatsApp-safe labels', () => {
  it('never contain * or _ (WhatsApp formatting) nor a space before %', () => {
    const rules: SupportRule[] = [
      PER_PIECE,
      FREE_1500,
      { type: 'PERCENT_OF_COST', percent: 50 },
      { type: 'FIXED_PER_ORDER', amountCents: 5050 },
    ];
    const labels = [
      ...rules.map(
        (rule) => fields(policy([rule]), { unitCents: 200000 }).support?.label,
      ),
      fields(policy([FREE_1500], { maxPerOrderCents: 10000 }), {
        unitCents: 200000,
      }).support?.label,
    ];
    for (const label of labels) {
      expect(typeof label).toBe('string');
      expect(label).not.toMatch(/[*_]/);
      expect(label).not.toMatch(/\s%/);
    }
  });
});

describe('botSupportFields — freeShippingRemainingCents (Q8)', () => {
  it('present when the FREE_FROM_TOTAL rule is not met and nothing else gives support', () => {
    expect(fields(policy([FREE_1500]), { unitCents: 120000 })).toEqual({
      support: null,
      freeShippingRemainingCents: 30000,
    });
  });

  it('omitted when another rule wins (the bot accepts it only with FREE_OVER_TOTAL)', () => {
    const out = fields(policy([PER_PIECE, FREE_1500]), { unitCents: 120000 });
    expect(out).toEqual({
      support: {
        policy: 'PER_UNIT',
        label: 'Apoyo de envío de $120 por pieza mayor a $500',
      },
    });
    expect(out).not.toHaveProperty('freeShippingRemainingCents');
  });

  it('omitted when the threshold is met, out of scope, FREE zone or no FREE_FROM_TOTAL rule', () => {
    for (const out of [
      fields(policy([FREE_1500]), { unitCents: 150000 }),
      fields(
        policy([FREE_1500], {
          appliesTo: { carrier: false, ownRouteSurcharge: true },
        }),
        { unitCents: 120000 },
      ),
      fields(policy([FREE_1500]), {
        unitCents: 120000,
        zoneType: 'FREE',
        costCents: 0,
      }),
      fields(policy([{ type: 'NONE' }]), { unitCents: 120000 }),
    ]) {
      expect(out).not.toHaveProperty('freeShippingRemainingCents');
    }
  });

  it('never 0 nor a fraction (the bot discards those quotes)', () => {
    const result = {
      supportCents: 0,
      breakdown: [],
      winningRule: null,
      cappedBy: null,
    };
    const p = policy([FREE_1500]);
    for (const bad of [0, -5, 10.5, Number.NaN]) {
      expect(
        botSupportFields(p, { ...result, freeShippingRemainingCents: bad }),
      ).toEqual({ support: null });
    }
  });
});
