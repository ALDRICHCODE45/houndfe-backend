/**
 * shipping-support-policy / T1 (S1; contract §8.2, §11.2 slice 1) —
 * differential test: the former fixed engine (`computeShippingCredit` +
 * `applyShippingCredit`) and the new engine with the seeded version 1 give
 * IDENTICAL `creditCents` / `customerChargeCents` over a table of inputs, for
 * the default env rule and for configured ones.
 */
import {
  applyShippingCredit,
  computeShippingCredit,
  DEFAULT_SHIPPING_CREDIT_RULE,
  type CreditLine,
  type ShippingCreditRule,
} from '../../quotes/domain/shipping-credit';
import {
  computeShippingSupport,
  seedPolicyFromCreditRule,
  supportCharge,
  supportInputFromCreditLines,
  type SupportZoneType,
} from './shipping-support';

type Delivery = 'CARRIER' | 'SURCHARGE' | 'FREE';

/** Exactly the pre-policy bot/POS flow. */
function oldEngine(
  lines: CreditLine[],
  costCents: number,
  delivery: Delivery,
  rule: ShippingCreditRule,
) {
  const earned = computeShippingCredit(lines, rule);
  const cost = delivery === 'FREE' ? 0 : costCents;
  const applies = delivery === 'CARRIER' ? true : rule.appliesToSurcharge;
  return applyShippingCredit({ costCents: cost, creditCents: earned }, applies);
}

function newEngine(
  lines: CreditLine[],
  costCents: number,
  delivery: Delivery,
  rule: ShippingCreditRule,
) {
  const policy = seedPolicyFromCreditRule(rule);
  const cost = delivery === 'FREE' ? 0 : costCents;
  const result = computeShippingSupport(policy, {
    ...supportInputFromCreditLines(lines),
    costCents: cost,
    zoneType: delivery satisfies SupportZoneType,
  });
  return supportCharge(cost, result);
}

const LINE_TABLES: Array<[string, CreditLine[]]> = [
  ['below threshold', [{ quantity: 1, finalPriceCents: 49999 }]],
  ['exactly the threshold', [{ quantity: 1, finalPriceCents: 50000 }]],
  ['exactly the threshold × 2', [{ quantity: 2, finalPriceCents: 100000 }]],
  ['one cent above', [{ quantity: 1, finalPriceCents: 50001 }]],
  ['fractional unit above', [{ quantity: 3, finalPriceCents: 150001 }]],
  ['fractional unit below', [{ quantity: 3, finalPriceCents: 149999 }]],
  ['several units above', [{ quantity: 5, finalPriceCents: 5 * 60000 }]],
  [
    'mixed lines',
    [
      { quantity: 3, finalPriceCents: 3 * 60000 },
      { quantity: 1, finalPriceCents: 50001 },
      { quantity: 4, finalPriceCents: 4 * 20000 },
    ],
  ],
  // A 2x1 reward / order discount lowers the net unit price below $500.
  ['discounted below', [{ quantity: 2, finalPriceCents: 60000 }]],
  ['discount to zero', [{ quantity: 1, finalPriceCents: 0 }]],
  ['empty cart', []],
  ['quantity zero', [{ quantity: 0, finalPriceCents: 0 }]],
];

const COSTS = [0, 1, 4500, 9000, 12000, 23999, 24000, 30000, 100000];
const DELIVERIES: Delivery[] = ['CARRIER', 'SURCHARGE', 'FREE'];
const RULES: Array<[string, ShippingCreditRule]> = [
  ['default env rule', DEFAULT_SHIPPING_CREDIT_RULE],
  [
    'surcharge excluded',
    { ...DEFAULT_SHIPPING_CREDIT_RULE, appliesToSurcharge: false },
  ],
  [
    'custom amounts',
    {
      perUnitCreditCents: 5000,
      unitPriceThresholdCents: 10000,
      appliesToSurcharge: true,
    },
  ],
  [
    'zero credit',
    {
      perUnitCreditCents: 0,
      unitPriceThresholdCents: 0,
      appliesToSurcharge: true,
    },
  ],
];

describe('seeded v1 ≡ former computeShippingCredit (differential)', () => {
  const cases = RULES.flatMap(([ruleName, rule]) =>
    LINE_TABLES.flatMap(([linesName, lines]) =>
      DELIVERIES.flatMap((delivery) =>
        COSTS.map(
          (cost) => [ruleName, linesName, delivery, cost, rule, lines] as const,
        ),
      ),
    ),
  );

  it('covers a non-trivial table (anti-vacuous guard)', () => {
    expect(cases.length).toBe(
      RULES.length * LINE_TABLES.length * DELIVERIES.length * COSTS.length,
    );
    // Both capped and uncapped credits appear in the table.
    const credits = cases.map(([, , d, c, r, l]) => oldEngine(l, c, d, r));
    expect(
      credits.some((x) => x.creditCents > 0 && x.customerChargeCents > 0),
    ).toBe(true);
    expect(
      credits.some((x) => x.creditCents > 0 && x.customerChargeCents === 0),
    ).toBe(true);
  });

  it.each(cases)(
    '%s / %s / %s / cost %i',
    (_rule, _lines, delivery, cost, rule, lines) => {
      const before = oldEngine(lines, cost, delivery, rule);
      const after = newEngine(lines, cost, delivery, rule);
      expect(after).toEqual(before);
    },
  );
});
