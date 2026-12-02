/**
 * pos-orders-shipping / T2 (S1, S3; contract §1.2, §2.2, §2.3, §10.6,
 * §11.1, §11.3) — pure POS quote rules.
 */
import {
  applyShippingCredit,
  computeShippingCredit,
  DEFAULT_SHIPPING_CREDIT_RULE,
} from '../../quotes/domain/shipping-credit';
import {
  buildPosOptions,
  computeSelectionCharge,
  enviosPerrosPickupRules,
  findQuoteStaleness,
  ownRouteCharge,
  posCreditLines,
  resolveZoneMethods,
  type PosQuoteBinding,
} from './pos-quote';
import type { ProviderRate } from './shipping-label-provider.port';

const NOW = new Date('2026-12-01T18:00:00.000Z'); // Tuesday, 12:00 in CDMX
const EP_WINDOWS = [
  { from: '11:00', to: '16:00' },
  { from: '12:00', to: '17:00' },
  { from: '13:00', to: '18:00' },
  { from: '14:00', to: '19:00' },
];

function rate(partial: Partial<ProviderRate>): ProviderRate {
  return {
    carrier: 'Estafeta',
    service: 'Económica',
    etaDays: 3,
    costCents: 15000,
    insuranceCostCents: null,
    validUntil: null,
    pickupAvailable: true,
    pickupRequiredAtPurchase: false,
    providerRef: {},
    ...partial,
  };
}

describe('resolveZoneMethods (owner Q1, contract §11.1)', () => {
  const zone = (type: string, isActive = true) => ({
    type: type as 'FREE',
    isActive,
    surchargeCents: type === 'SURCHARGE' ? 5000 : null,
  });

  it.each([
    ['FREE', true],
    ['SURCHARGE', true],
    ['CARRIER_ONLY', false],
    ['DENIED', false],
  ])('%s → own route %s, carrier always', (type, ownRoute) => {
    expect(resolveZoneMethods(zone(type))).toEqual({
      zoneStatus: type,
      methods: ownRoute
        ? ['CARRIER', 'OWN_ROUTE', 'STORE_PICKUP']
        : ['CARRIER', 'STORE_PICKUP'],
    });
  });

  it('missing or inactive zone → PENDING, carrier and pickup only', () => {
    expect(resolveZoneMethods(null)).toEqual({
      zoneStatus: 'PENDING',
      methods: ['CARRIER', 'STORE_PICKUP'],
    });
    expect(resolveZoneMethods(zone('FREE', false)).zoneStatus).toBe('PENDING');
  });
});

describe('ownRouteCharge (same credit engine as the bot, Q6)', () => {
  const rule = DEFAULT_SHIPPING_CREDIT_RULE;

  it('FREE costs 0', () => {
    expect(
      ownRouteCharge(
        { type: 'FREE', isActive: true, surchargeCents: null },
        12000,
        rule,
      ),
    ).toEqual({ costCents: 0, creditCents: 0, customerChargeCents: 0 });
  });

  it('SURCHARGE equals the bot formula (credit when appliesToSurcharge)', () => {
    const zone = {
      type: 'SURCHARGE' as const,
      isActive: true,
      surchargeCents: 9000,
    };
    expect(ownRouteCharge(zone, 12000, rule)).toEqual(
      applyShippingCredit({ costCents: 9000, creditCents: 12000 }, true),
    );
    expect(
      ownRouteCharge(zone, 12000, { ...rule, appliesToSurcharge: false }),
    ).toEqual({ costCents: 9000, creditCents: 0, customerChargeCents: 9000 });
  });

  it('is null where own route is not allowed', () => {
    expect(
      ownRouteCharge(
        { type: 'CARRIER_ONLY', isActive: true, surchargeCents: null },
        0,
        rule,
      ),
    ).toBeNull();
    expect(ownRouteCharge(null, 0, rule)).toBeNull();
  });
});

describe('posCreditLines (POS draft prices feed the bot credit engine)', () => {
  it('uses the net line totals and spreads the order discount', () => {
    const lines = posCreditLines(
      [
        { productId: 'a', variantId: null, quantity: 2, netCents: 120000 },
        { productId: 'b', variantId: 'v', quantity: 1, netCents: 40000 },
      ],
      16000,
    );
    // 16000 spread 3:1 → 12000 / 4000.
    expect(lines).toEqual([
      { productId: 'a', variantId: null, quantity: 2, finalPriceCents: 108000 },
      { productId: 'b', variantId: 'v', quantity: 1, finalPriceCents: 36000 },
    ]);
    // Parity: the bot engine on the same lines (2 units above $500).
    expect(computeShippingCredit(lines, DEFAULT_SHIPPING_CREDIT_RULE)).toBe(
      24000,
    );
  });

  it('never loses or invents cents when spreading', () => {
    const lines = posCreditLines(
      [
        { productId: 'a', variantId: null, quantity: 1, netCents: 1000 },
        { productId: 'b', variantId: null, quantity: 1, netCents: 1000 },
        { productId: 'c', variantId: null, quantity: 1, netCents: 1000 },
      ],
      100,
    );
    expect(lines.reduce((sum, l) => sum + l.finalPriceCents, 0)).toBe(2900);
  });

  it('clamps an order discount above the total to 0 per line', () => {
    const lines = posCreditLines(
      [{ productId: 'a', variantId: null, quantity: 1, netCents: 500 }],
      900,
    );
    expect(lines[0].finalPriceCents).toBe(0);
  });
});

describe('buildPosOptions (D1: all rates, cheapest recommended)', () => {
  it('applies the credit, sorts by charge → eta → name and marks the cheapest', () => {
    const options = buildPosOptions(
      [
        {
          provider: 'SKYDROPX',
          rate: rate({ carrier: 'FedEx', costCents: 20000, etaDays: 1 }),
        },
        {
          provider: 'ENVIOS_PERROS',
          rate: rate({ carrier: 'Estafeta', costCents: 15000, etaDays: 5 }),
        },
        {
          provider: 'ENVIOS_PERROS',
          rate: rate({ carrier: 'DHL', costCents: 15000, etaDays: 2 }),
        },
        {
          provider: 'SKYDROPX',
          rate: rate({ carrier: 'UPS', costCents: 15000, etaDays: null }),
        },
      ],
      12000,
      NOW,
    );
    expect(
      options.map((o) => [
        o.optionId,
        o.carrier,
        o.customerChargeCents,
        o.recommended,
      ]),
    ).toEqual([
      ['opt_1', 'DHL', 3000, true],
      ['opt_2', 'Estafeta', 3000, false],
      ['opt_3', 'UPS', 3000, false],
      ['opt_4', 'FedEx', 8000, false],
    ]);
    expect(options[0]).toMatchObject({ costCents: 15000, creditCents: 12000 });
  });

  it('credit never exceeds the cost', () => {
    const [option] = buildPosOptions(
      [{ provider: 'SKYDROPX', rate: rate({ costCents: 5000 }) }],
      12000,
      NOW,
    );
    expect(option).toMatchObject({ creditCents: 5000, customerChargeCents: 0 });
  });

  it('drops expired, negative or non-integer rates', () => {
    const options = buildPosOptions(
      [
        {
          provider: 'SKYDROPX',
          rate: rate({ validUntil: new Date(NOW.getTime() - 1) }),
        },
        { provider: 'SKYDROPX', rate: rate({ costCents: -1 }) },
        { provider: 'SKYDROPX', rate: rate({ costCents: 10.5 }) },
      ],
      0,
      NOW,
    );
    expect(options).toEqual([]);
  });

  it('builds the pickup object of §10.6 per provider', () => {
    const [ep, sky] = buildPosOptions(
      [
        {
          provider: 'ENVIOS_PERROS',
          rate: rate({ carrier: 'DHL', costCents: 100 }),
        },
        {
          provider: 'SKYDROPX',
          rate: rate({ carrier: 'FedEx', costCents: 200 }),
        },
      ],
      0,
      NOW,
    );
    expect(ep.pickup).toEqual({
      available: true,
      requiredAtPurchase: false,
      earliestDate: '2026-12-02',
      // EP audit: at most 3 days ahead of today (403 «más de 3 días de
      // anticipación») and never after label + 4 days.
      latestDate: '2026-12-04',
      weekdaysOnly: true,
      windows: EP_WINDOWS,
    });
    expect(sky.pickup).toEqual({
      available: true,
      requiredAtPurchase: false,
      earliestDate: null,
      latestDate: null,
      weekdaysOnly: null,
      windows: null,
    });
  });
});

describe('enviosPerrosPickupRules', () => {
  it('Estafeta has no pickup', () => {
    expect(
      enviosPerrosPickupRules(rate({ carrier: 'Estafeta' }), NOW),
    ).toMatchObject({ available: false, earliestDate: null, windows: null });
  });

  it.each(['J&T Express', 'JTExpress', 'J & T'])(
    'J&T (%s) has no pickup either (docs «Recolecciones»)',
    (carrier) => {
      expect(
        enviosPerrosPickupRules(rate({ carrier, pickupAvailable: true }), NOW),
      ).toMatchObject({ available: false, windows: null });
    },
  );

  it('the four documented pickup windows (11–16, 12–17, 13–18, 14–19)', () => {
    expect(
      enviosPerrosPickupRules(
        rate({ carrier: 'DHL', pickupAvailable: true }),
        NOW,
      ).windows,
    ).toEqual(EP_WINDOWS);
  });

  it('«Económica con Recolección» needs the pickup at purchase', () => {
    expect(
      enviosPerrosPickupRules(
        rate({
          carrier: 'PaqueteExpress',
          service: 'Económica con Recolección',
          pickupRequiredAtPurchase: true,
        }),
        NOW,
      ),
    ).toMatchObject({ available: true, requiredAtPurchase: true });
  });

  it('a service the provider reports without pickup is unavailable', () => {
    expect(
      enviosPerrosPickupRules(
        rate({ carrier: 'DHL', pickupAvailable: false }),
        NOW,
      ),
    ).toMatchObject({ available: false });
  });
});

describe('computeSelectionCharge (Q5 insurance switch)', () => {
  const option = { customerChargeCents: 3000, insuranceCostCents: 2500 };

  it('no insurance → the option charge', () => {
    expect(computeSelectionCharge(option, null)).toBe(3000);
  });

  it('insurance charged to the customer is added', () => {
    expect(
      computeSelectionCharge(option, { enabled: true, chargeToCustomer: true }),
    ).toBe(5500);
  });

  it('insurance absorbed by the store is not added', () => {
    expect(
      computeSelectionCharge(option, {
        enabled: true,
        chargeToCustomer: false,
      }),
    ).toBe(3000);
    expect(
      computeSelectionCharge(option, {
        enabled: false,
        chargeToCustomer: true,
      }),
    ).toBe(3000);
  });
});

describe('findQuoteStaleness (binding: lines, destination, declared value, package)', () => {
  const binding: PosQuoteBinding = {
    lines: [
      { productId: 'a', variantId: null, quantity: 2, finalPriceCents: 1000 },
      { productId: 'b', variantId: 'v', quantity: 1, finalPriceCents: 500 },
    ],
    destination: {
      zipCode: '44630',
      state: 'Jalisco',
      municipality: 'Guadalajara',
      neighborhood: 'Providencia',
    },
    declaredValueCents: 150000,
    package: {
      source: 'BOX',
      boxId: 'box1',
      lengthCm: 30,
      widthCm: 20,
      heightCm: 15,
      weightGrams: 2500,
    },
  };

  it('nothing changed → []', () => {
    expect(
      findQuoteStaleness(binding, {
        ...binding,
        lines: [...binding.lines].reverse(),
        destination: { ...binding.destination, neighborhood: ' providéncia ' },
      }),
    ).toEqual([]);
  });

  it('detects lines (quantity or price), destination, package and declared value', () => {
    expect(
      findQuoteStaleness(binding, {
        lines: [{ ...binding.lines[0], quantity: 3 }, binding.lines[1]],
        destination: { ...binding.destination, zipCode: '44600' },
        declaredValueCents: null,
        package: { ...binding.package, weightGrams: 2600 },
      }),
    ).toEqual(['LINES', 'DESTINATION', 'PACKAGE', 'DECLARED_VALUE']);
    expect(
      findQuoteStaleness(binding, {
        ...binding,
        lines: [
          { ...binding.lines[0], finalPriceCents: 900 },
          binding.lines[1],
        ],
      }),
    ).toEqual(['LINES']);
  });

  it('skips the declared value and package when the caller cannot know them', () => {
    expect(
      findQuoteStaleness(binding, {
        ...binding,
        declaredValueCents: undefined,
        package: undefined,
      }),
    ).toEqual([]);
  });
});
