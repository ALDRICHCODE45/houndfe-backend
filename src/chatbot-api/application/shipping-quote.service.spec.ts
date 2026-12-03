/**
 * shipping-zones / T8 (S6, S8) — the persisted quote never has
 * expiresAt <= createdAt (the `shipping_quotes` CHECK would answer 500).
 * The quote is stamped with the instant the carrier rate was chosen, and a
 * rate that is not valid after that instant is never chosen.
 */
import type { ConfigService } from '@nestjs/config';
import type { IDeliveryZoneRepository } from '../../delivery-zones/domain/delivery-zone.repository';
import type { ProductPackagingService } from '../../shipping/packaging/application/product-packaging.service';
import type { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import type {
  CarrierRateOption,
  ShippingCarrier,
} from '../../shipping/quotes/domain/shipping-carrier.port';
import { DEFAULT_SHIPPING_CREDIT_RULE } from '../../shipping/quotes/domain/shipping-credit';
import type {
  NewShippingQuote,
  IShippingQuoteRepository,
} from '../../shipping/quotes/domain/shipping-quote.repository';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { ShippingSupportPolicyService } from '../../shipping/support/application/shipping-support-policy.service';
import {
  seedPolicyFromCreditRule,
  type ShippingSupportPolicy,
} from '../../shipping/support/domain/shipping-support';
import { shippingChargePinsHash } from '../../shipping/support/domain/shipping-charge-review';
import type { ChatbotApiService } from './chatbot-api.service';
import { ShippingQuoteService } from './shipping-quote.service';

/** Time spent after the carrier choice (repricing, credit, ETA, I/O). */
let msAfterChoice = 0;
jest.mock('../../shipping/quotes/domain/carrier-quote.engine', () => {
  const actual = jest.requireActual<
    typeof import('../../shipping/quotes/domain/carrier-quote.engine')
  >('../../shipping/quotes/domain/carrier-quote.engine');
  return {
    ...actual,
    quoteCheapest: async (...args: Parameters<typeof actual.quoteCheapest>) => {
      const best = await actual.quoteCheapest(...args);
      jest.setSystemTime(Date.now() + msAfterChoice);
      return best;
    },
  };
});

const T0 = new Date('2026-11-05T18:00:00.000Z').getTime();

const rate = (
  service: string,
  totalCents: number,
  validUntil: Date | null,
): CarrierRateOption => ({
  carrier: 'Fake',
  service,
  totalCents,
  etaDays: 3,
  rateId: service,
  validUntil,
});

const seededV1: ShippingSupportPolicy = {
  ...seedPolicyFromCreditRule(DEFAULT_SHIPPING_CREDIT_RULE),
  id: 'policy-1',
  version: 1,
  active: true,
  createdByUserId: null,
  createdAt: new Date(T0),
};

function setup(
  options: CarrierRateOption[],
  extra: {
    policy?: ShippingSupportPolicy;
    zone?: {
      type: 'CARRIER_ONLY' | 'SURCHARGE' | 'FREE' | 'DENIED';
      surchargeCents: number | null;
    } | null;
    finalPriceCents?: number;
    quantity?: number;
    approval?: {
      approvedChargeCents: number;
      approvedCostCents: number | null;
      approvedSupportCents: number | null;
    } | null;
  } = {},
) {
  const client = {
    product: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: 'p1', useStock: false, hasVariants: false, quantity: 0 },
        ]),
    },
    variant: { findMany: jest.fn().mockResolvedValue([]) },
    customer: { findMany: jest.fn().mockResolvedValue([{ id: 'c1' }]) },
    lot: { findMany: jest.fn().mockResolvedValue([]) },
    customerAddress: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'addr-1',
        zipCode: '64000',
        state: 'Nuevo León',
        municipality: 'Monterrey',
        neighborhood: 'Centro',
      }),
    },
    // shipping-support-policy / T5: live SHIPPING_CHARGE approval lookup.
    shippingChargeRequest: {
      findFirst: jest.fn().mockResolvedValue(extra.approval ?? null),
    },
    shippingOrigin: {
      findFirst: jest.fn().mockResolvedValue({
        postalCode: '06000',
        state: 'Ciudad de México',
        municipality: 'Cuauhtémoc',
        neighborhood: 'Centro',
        addressLine1: 'Av. Juárez 123',
        addressLine2: null,
        contactPhone: '5512345678',
      }),
    },
  };
  const tenantPrisma = {
    getTenantId: () => 'tenant-1',
    getClient: () => client,
  } as unknown as TenantPrismaService;
  const chatbotApi = {
    evaluateCart: jest.fn().mockResolvedValue({
      items: [
        {
          productId: 'p1',
          variantId: null,
          quantity: extra.quantity ?? 1,
          finalPriceCents: extra.finalPriceCents ?? 1,
        },
      ],
    }),
  } as unknown as ChatbotApiService;
  const zones = {
    findByZipCode: jest.fn().mockResolvedValue(
      extra.zone === null
        ? null
        : {
            id: 'zone-1',
            zipCode: '64000',
            type: extra.zone?.type ?? 'CARRIER_ONLY',
            surchargeCents: extra.zone?.surchargeCents ?? null,
            etaDays: null,
            isActive: true,
          },
    ),
  } as unknown as IDeliveryZoneRepository;
  const packaging = {
    resolvePackageItems: jest.fn().mockResolvedValue([
      {
        productId: 'p1',
        variantId: null,
        quantity: 1,
        packageWeightG: 500,
        dims: { lengthCm: 10, widthCm: 10, heightCm: 10 },
      },
    ]),
  } as unknown as ProductPackagingService;
  const settings = {
    listActiveBoxes: jest.fn().mockResolvedValue([
      {
        id: 'box-1',
        name: 'Caja',
        innerLengthCm: 30,
        innerWidthCm: 30,
        innerHeightCm: 30,
        weightG: 100,
        maxContentWeightG: 10000,
      },
    ]),
  } as unknown as ShippingSettingsService;
  const carrier: ShippingCarrier = {
    name: 'fake',
    quote: () => Promise.resolve(options),
  };
  const create = jest.fn<Promise<string>, [NewShippingQuote]>(() =>
    Promise.resolve('quote-row-1'),
  );
  const quotes = { create } as unknown as IShippingQuoteRepository;
  const getActive = jest.fn((tenantId: string) => {
    void tenantId;
    return Promise.resolve(extra.policy ?? seededV1);
  });
  const supportPolicies = {
    getActive,
  } as unknown as ShippingSupportPolicyService;
  const service = new ShippingQuoteService(
    chatbotApi,
    tenantPrisma,
    { get: () => undefined } as unknown as ConfigService,
    zones,
    packaging,
    settings,
    [carrier],
    quotes,
    {
      ttlMinutes: 30,
      carrierTimeoutMs: 1000,
      credit: DEFAULT_SHIPPING_CREDIT_RULE,
      fakeCarrierEnabled: false,
      isProduction: false,
    },
    supportPolicies,
  );
  const quote = () =>
    service.quote({
      phoneCountryCode: '52',
      phone: '5512345678',
      items: [{ productId: 'p1', quantity: extra.quantity ?? 1 }],
      destination: {
        zipCode: '64000',
        state: 'Nuevo León',
        municipality: 'Monterrey',
        neighborhood: 'Centro',
      },
    });
  return { quote, create, getActive, client, service };
}

describe('ShippingQuoteService — expiry never at or before creation', () => {
  beforeEach(() => {
    msAfterChoice = 0;
    // Only Date is faked: the engine timeout keeps real timers.
    jest.useFakeTimers({
      now: T0,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  });
  afterEach(() => jest.useRealTimers());

  it('stamps the quote at the choice instant, so a rate ending just after it still persists', async () => {
    msAfterChoice = 5;
    const { quote, create } = setup([rate('fast', 9000, new Date(T0 + 1))]);

    const response = await quote();

    const stored = create.mock.calls[0][0];
    expect(stored.createdAt.getTime()).toBe(T0);
    expect(stored.expiresAt.getTime()).toBe(T0 + 1);
    expect(stored.expiresAt.getTime()).toBeGreaterThan(
      stored.createdAt.getTime(),
    );
    expect(response.expiresAt).toBe(new Date(T0 + 1).toISOString());
  });

  it('treats a rate valid only until the choice instant as unusable and falls back to the next cheapest', async () => {
    const { quote, create } = setup([
      rate('ending-now', 9000, new Date(T0)),
      rate('next', 15000, new Date(T0 + 24 * 3_600_000)),
    ]);

    const response = await quote();

    expect(response.option?.service).toBe('next');
    expect(response.costCents).toBe(15000);
    const stored = create.mock.calls[0][0];
    expect(stored.expiresAt.getTime()).toBe(T0 + 30 * 60_000);
    expect(stored.createdAt.getTime()).toBe(T0);
  });

  it('answers SHIPPING_QUOTE_UNAVAILABLE and stores nothing when no rate outlives the choice instant', async () => {
    const { quote, create } = setup([
      rate('ended', 9000, new Date(T0 - 1)),
      rate('ending-now', 12000, new Date(T0)),
    ]);

    await expect(quote()).rejects.toMatchObject({
      code: 'SHIPPING_QUOTE_UNAVAILABLE',
    });
    expect(create).not.toHaveBeenCalled();
  });
});

describe('ShippingQuoteService — support policy (shipping-support-policy T1)', () => {
  const RESPONSE_KEYS = [
    'costCents',
    'creditCents',
    'currency',
    'customerChargeCents',
    'eta',
    'expiresAt',
    'option',
    'quoteId',
    'review',
    'support',
    'zoneStatus',
  ];
  const valid = () => rate('std', 30000, new Date(Date.now() + 86_400_000));

  it('prices the credit with the active policy of the tenant and snapshots it', async () => {
    const policy: ShippingSupportPolicy = {
      ...seededV1,
      id: 'policy-7',
      version: 7,
      rules: [{ type: 'FIXED_PER_ORDER', amountCents: 5000 }],
    };
    const { quote, create, getActive } = setup([valid()], { policy });

    const response = await quote();

    expect(getActive).toHaveBeenCalledWith('tenant-1');
    expect(response).toMatchObject({
      costCents: 30000,
      creditCents: 5000,
      customerChargeCents: 25000,
    });
    expect(create.mock.calls[0][0]).toMatchObject({
      costCents: 30000,
      creditCents: 5000,
      customerChargeCents: 25000,
      supportPolicyId: 'policy-7',
      supportPolicyVersion: 7,
      supportBreakdown: {
        breakdown: [
          { type: 'FIXED_PER_ORDER', amountCents: 5000, applies: true },
        ],
        winningRule: 'FIXED_PER_ORDER',
        cappedBy: null,
        freeShippingRemainingCents: null,
      },
    });
  });

  it('shipping-support-policy / T4: review and support always present, the support labelled', async () => {
    const { quote } = setup([valid()], {
      quantity: 2,
      finalPriceCents: 120000,
    });
    const response = await quote();
    expect(Object.keys(response).sort()).toEqual(RESPONSE_KEYS);
    expect(response).toMatchObject({
      creditCents: 24000,
      review: null,
      support: {
        policy: 'PER_UNIT',
        label: 'Apoyo de envío de $120 por pieza mayor a $500',
      },
    });
  });

  it('shipping-support-policy / L16: the snapshot stores the breakdown rule, the bot response never carries it', async () => {
    const { quote, create } = setup([valid()], {
      quantity: 2,
      finalPriceCents: 120000,
    });
    const response = await quote();
    expect(create.mock.calls[0][0].supportBreakdown.breakdown).toEqual([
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
    ]);
    expect(Object.keys(response).sort()).toEqual(RESPONSE_KEYS);
    expect(response.support).toEqual({
      policy: 'PER_UNIT',
      label: 'Apoyo de envío de $120 por pieza mayor a $500',
    });
    const body = JSON.stringify(response);
    for (const key of [
      'breakdown',
      'rule',
      'qualifyingUnits',
      'minUnitPriceCents',
    ]) {
      expect(body).not.toContain(`"${key}"`);
    }
  });

  it('shipping-support-policy / T4: freeShippingRemainingCents only while FREE_FROM_TOTAL is not met and nothing else wins', async () => {
    const free = (rules: ShippingSupportPolicy['rules']) =>
      setup([valid()], {
        finalPriceCents: 120000,
        policy: { ...seededV1, rules },
      }).quote();
    const pending = await free([
      { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
    ]);
    expect(Object.keys(pending).sort()).toEqual(
      [...RESPONSE_KEYS, 'freeShippingRemainingCents'].sort(),
    );
    expect(pending).toMatchObject({
      support: null,
      freeShippingRemainingCents: 30000,
    });
    const otherWins = await free([
      { type: 'FIXED_PER_ORDER', amountCents: 5000 },
      { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
    ]);
    expect(Object.keys(otherWins).sort()).toEqual(RESPONSE_KEYS);
    expect(otherWins.support).toEqual({
      policy: 'FIXED_PER_ORDER',
      label: 'Apoyo de envío de $50',
    });
  });

  it('shipping-support-policy / T4: PENDING / DENIED carry review and support null', async () => {
    for (const zone of [
      null,
      { type: 'DENIED' as const, surchargeCents: null },
    ]) {
      const response = await setup([], { zone }).quote();
      expect(Object.keys(response).sort()).toEqual(RESPONSE_KEYS);
      expect(response).toMatchObject({ review: null, support: null });
    }
  });

  it('seeded v1 on a carrier quote: 2 units above $500 → 24000 credit, capped by cost', async () => {
    const { quote } = setup(
      [rate('std', 9000, new Date(Date.now() + 86_400_000))],
      {
        quantity: 2,
        finalPriceCents: 120000,
      },
    );
    expect(await quote()).toMatchObject({
      costCents: 9000,
      creditCents: 9000,
      customerChargeCents: 0,
    });
  });

  it('own-route SURCHARGE follows appliesTo.ownRouteSurcharge', async () => {
    const on = setup([], {
      zone: { type: 'SURCHARGE', surchargeCents: 9000 },
      quantity: 1,
      finalPriceCents: 60000,
    });
    expect(await on.quote()).toMatchObject({
      costCents: 9000,
      creditCents: 9000,
      customerChargeCents: 0,
    });
    const off = setup([], {
      zone: { type: 'SURCHARGE', surchargeCents: 9000 },
      quantity: 1,
      finalPriceCents: 60000,
      policy: {
        ...seededV1,
        appliesTo: { carrier: true, ownRouteSurcharge: false },
      },
    });
    expect(await off.quote()).toMatchObject({
      costCents: 9000,
      creditCents: 0,
      customerChargeCents: 9000,
    });
    expect(off.create.mock.calls[0][0]).toMatchObject({
      supportPolicyId: 'policy-1',
      supportPolicyVersion: 1,
      supportBreakdown: {
        breakdown: [{ type: 'PER_PIECE', amountCents: 12000, applies: false }],
        winningRule: null,
      },
    });
  });

  it('a FREE zone stays free', async () => {
    const { quote } = setup([], {
      zone: { type: 'FREE', surchargeCents: null },
      quantity: 3,
      finalPriceCents: 300000,
    });
    expect(await quote()).toMatchObject({
      costCents: 0,
      creditCents: 0,
      customerChargeCents: 0,
    });
  });
});

describe('ShippingQuoteService — SHIPPING_CHARGE escalation (shipping-support-policy T5)', () => {
  const RESPONSE_KEYS = [
    'costCents',
    'creditCents',
    'currency',
    'customerChargeCents',
    'eta',
    'expiresAt',
    'option',
    'quoteId',
    'review',
    'support',
    'zoneStatus',
  ];
  const valid = () => rate('std', 30000, new Date(Date.now() + 86_400_000));
  const limits = (
    orderTotalAboveCents: number | null,
    supportAboveCents: number | null,
  ): ShippingSupportPolicy => ({
    ...seededV1,
    rules: [{ type: 'FIXED_PER_ORDER', amountCents: 20000 }],
    botEscalation: { orderTotalAboveCents, supportAboveCents },
  });

  it('order total above the limit → review variant, money 0, nothing stored', async () => {
    const { quote, create } = setup([valid()], {
      policy: limits(100000, null),
      finalPriceCents: 120000,
    });
    const response = await quote();
    expect(Object.keys(response).sort()).toEqual(RESPONSE_KEYS);
    expect(response).toEqual({
      quoteId: null,
      expiresAt: null,
      zoneStatus: 'CARRIER_ONLY',
      option: null,
      eta: { days: null, reason: null },
      costCents: 0,
      creditCents: 0,
      customerChargeCents: 0,
      currency: 'MXN',
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'ORDER_OVER_LIMIT' },
      support: null,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('computed support above the limit → SUPPORT_OVER_LIMIT, zoneStatus kept (SURCHARGE)', async () => {
    const { quote, create } = setup([], {
      zone: { type: 'SURCHARGE', surchargeCents: 30000 },
      policy: limits(null, 19999),
    });
    expect(await quote()).toMatchObject({
      quoteId: null,
      zoneStatus: 'SURCHARGE',
      option: null,
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'SUPPORT_OVER_LIMIT' },
      support: null,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('no freeShippingRemainingCents on the review variant', async () => {
    const { quote } = setup([valid()], {
      finalPriceCents: 120000,
      policy: {
        ...seededV1,
        rules: [{ type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 }],
        botEscalation: { orderTotalAboveCents: 1, supportAboveCents: null },
      },
    });
    const response = await quote();
    expect(response).not.toHaveProperty('freeShippingRemainingCents');
    expect(response.review).toEqual({
      type: 'SHIPPING_CHARGE',
      reasonCode: 'ORDER_OVER_LIMIT',
    });
  });

  it('limits null or not crossed → a normal quote', async () => {
    for (const policy of [limits(null, null), limits(120000, 20000)]) {
      const { quote, create } = setup([valid()], {
        policy,
        finalPriceCents: 120000,
      });
      expect(await quote()).toMatchObject({
        quoteId: expect.any(String) as string,
        creditCents: 20000,
        review: null,
      });
      expect(create).toHaveBeenCalledTimes(1);
    }
  });

  it('PENDING / DENIED never escalate', async () => {
    for (const zone of [
      null,
      { type: 'DENIED' as const, surchargeCents: null },
    ]) {
      const response = await setup([], {
        zone,
        policy: limits(0, 0),
        finalPriceCents: 120000,
      }).quote();
      expect(response.review).toBeNull();
    }
  });

  it('a live approval for the same pins → fresh approved quote instead of escalating', async () => {
    const { quote, create, client } = setup([valid()], {
      policy: limits(100000, null),
      finalPriceCents: 120000,
      approval: {
        approvedChargeCents: 5000,
        approvedCostCents: 30000,
        approvedSupportCents: 25000,
      },
    });
    const response = await quote();
    expect(Object.keys(response).sort()).toEqual(RESPONSE_KEYS);
    expect(response).toMatchObject({
      quoteId: expect.stringMatching(/^shq_/) as string,
      zoneStatus: 'CARRIER_ONLY',
      option: { carrier: 'Fake', service: 'std', etaDays: 3 },
      costCents: 30000,
      creditCents: 25000,
      customerChargeCents: 5000,
      review: null,
      support: null,
    });
    expect(create.mock.calls[0][0]).toMatchObject({
      costCents: 30000,
      creditCents: 25000,
      customerChargeCents: 5000,
    });
    const where = (
      client.shippingChargeRequest.findFirst.mock.calls[0] as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where).toMatchObject({
      tenantId: 'tenant-1',
      status: 'RESOLVED',
      outcome: 'APPROVED',
      pinsHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      resolvedAt: { gt: expect.any(Date) as Date },
    });
    const since = (where.resolvedAt as { gt: Date }).gt.getTime();
    expect(Date.now() - since).toBeGreaterThanOrEqual(24 * 3_600_000 - 1000);
    expect(Date.now() - since).toBeLessThanOrEqual(24 * 3_600_000 + 1000);
  });
  const approval = (approvedCostCents: number | null) => ({
    approvedChargeCents: 5000,
    approvedCostCents,
    approvedSupportCents:
      approvedCostCents === null ? null : approvedCostCents - 5000,
  });

  it('T5 verify: the cost rose above the approved cost → review again, the support never grows', async () => {
    const { quote, create } = setup([valid()], {
      policy: limits(100000, null),
      finalPriceCents: 120000,
      approval: approval(29999),
    });
    expect(await quote()).toMatchObject({
      quoteId: null,
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'ORDER_OVER_LIMIT' },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('T5 verify: the cost rose but no limit is crossed any more → the normal policy quote', async () => {
    const { quote } = setup([valid()], {
      policy: limits(null, null),
      finalPriceCents: 120000,
      approval: approval(29999),
    });
    expect(await quote()).toMatchObject({
      quoteId: expect.stringMatching(/^shq_/) as string,
      creditCents: 20000,
      customerChargeCents: 10000,
      review: null,
    });
  });

  it('T5 verify: an approval without a recorded cost is never reused (fail safe)', async () => {
    const { quote, create } = setup([valid()], {
      policy: limits(100000, null),
      finalPriceCents: 120000,
      approval: approval(null),
    });
    expect((await quote()).review).toEqual({
      type: 'SHIPPING_CHARGE',
      reasonCode: 'ORDER_OVER_LIMIT',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('T5 verify: cheaper now → approved charge kept, support below the approved one; the snapshot is marked as a staff override', async () => {
    const { quote, create } = setup(
      [rate('std', 28000, new Date(Date.now() + 86_400_000))],
      {
        policy: limits(100000, null),
        finalPriceCents: 120000,
        approval: approval(30000),
      },
    );
    expect(await quote()).toMatchObject({
      costCents: 28000,
      creditCents: 23000,
      customerChargeCents: 5000,
      review: null,
      support: null,
    });
    expect(create.mock.calls[0][0]).toMatchObject({
      creditCents: 23000,
      supportPolicyVersion: 1,
      supportBreakdown: {
        override: 'SHIPPING_CHARGE_REVIEW',
        winningRule: 'FIXED_PER_ORDER',
        computedSupportCents: 20000,
      },
    });
  });

  it('T5 verify: a policy quote carries no override mark', async () => {
    const { quote, create } = setup([valid()], {
      policy: limits(null, null),
      finalPriceCents: 120000,
    });
    await quote();
    expect(create.mock.calls[0][0].supportBreakdown).not.toHaveProperty(
      'override',
    );
  });

  it('T5 verify: a FREE zone (cost 0) never escalates, even with limits 0', async () => {
    const { quote, service } = setup([], {
      zone: { type: 'FREE', surchargeCents: null },
      policy: limits(0, 0),
      finalPriceCents: 120000,
    });
    expect(await quote()).toMatchObject({
      zoneStatus: 'FREE',
      quoteId: expect.stringMatching(/^shq_/) as string,
      costCents: 0,
      review: null,
    });
    await expect(
      service.assessShippingCharge(
        {
          phoneCountryCode: '52',
          phone: '5512345678',
          items: [{ productId: 'p1', quantity: 1 }],
          destination: {
            zipCode: '64000',
            state: 'Nuevo León',
            municipality: 'Monterrey',
            neighborhood: 'Centro',
          },
        },
        120000,
      ),
    ).rejects.toMatchObject({ code: 'SHIPPING_CHARGE_REVIEW_NOT_REQUIRED' });
  });

  describe('assessShippingCharge with an approval of the same pins', () => {
    const input = {
      phoneCountryCode: '52',
      phone: '5512345678',
      items: [{ productId: 'p1', quantity: 1 }],
      destination: {
        zipCode: '64000',
        state: 'Nuevo León',
        municipality: 'Monterrey',
        neighborhood: 'Centro',
      },
    };

    it('reusable (cost ≤ approved) → NOT_REQUIRED', async () => {
      const { service } = setup([valid()], {
        policy: limits(100000, null),
        finalPriceCents: 120000,
        approval: approval(30000),
      });
      await expect(
        service.assessShippingCharge(input, 120000),
      ).rejects.toMatchObject({ code: 'SHIPPING_CHARGE_REVIEW_NOT_REQUIRED' });
    });

    it('cost rose → a new review may be opened', async () => {
      const { service } = setup([valid()], {
        policy: limits(100000, null),
        finalPriceCents: 120000,
        approval: approval(29999),
      });
      await expect(
        service.assessShippingCharge(input, 120000),
      ).resolves.toMatchObject({
        reasonCode: 'ORDER_OVER_LIMIT',
        costCents: 30000,
      });
    });
  });

  it('T5 verify: staff approval returns the approved cost and support and marks the quote as an override', async () => {
    const { service, create } = setup([valid()], {
      policy: limits(100000, null),
      finalPriceCents: 120000,
    });
    const signed = await service.signApprovedShippingCharge(
      {
        phoneCountryCode: '52',
        phone: '5512345678',
        items: [{ productId: 'p1', quantity: 1 }],
        destination: {
          zipCode: '64000',
          state: 'Nuevo León',
          municipality: 'Monterrey',
          neighborhood: 'Centro',
        },
      },
      120000,
      { supportCents: 26000 },
    );
    expect(signed).toMatchObject({
      approvedChargeCents: 4000,
      approvedCostCents: 30000,
      approvedSupportCents: 26000,
    });
    expect(create.mock.calls[0][0].supportBreakdown).toMatchObject({
      override: 'SHIPPING_CHARGE_REVIEW',
      winningRule: 'FIXED_PER_ORDER',
      computedSupportCents: 20000,
    });
  });

  it('T5 verify: a saved address pins with its place read now (editing it under the same id changes the pins)', async () => {
    const { client, service } = setup([valid()], {
      policy: limits(100000, null),
      finalPriceCents: 120000,
    });
    const input = {
      phoneCountryCode: '52',
      phone: '5512345678',
      items: [{ productId: 'p1', quantity: 1 }],
      destination: { shippingAddressId: 'addr-1' },
    };
    await service.quote(input);
    const where = (
      client.shippingChargeRequest.findFirst.mock.calls[0] as [
        { where: { pinsHash: string } },
      ]
    )[0].where;
    const expected = shippingChargePinsHash({
      phoneCountryCode: '52',
      phone: '5512345678',
      items: [{ productId: 'p1', variantId: null, quantity: 1 }],
      destination: {
        shippingAddressId: 'addr-1',
        zipCode: '64000',
        state: 'Nuevo León',
        municipality: 'Monterrey',
        neighborhood: 'Centro',
      },
      expectedTotalCents: 120000,
    });
    expect(where.pinsHash).toBe(expected);
    // The intake computes the same pins.
    await expect(service.shippingChargePinsOf(input, 120000)).resolves.toBe(
      expected,
    );
    client.customerAddress.findFirst.mockResolvedValue({
      id: 'addr-1',
      zipCode: '64000',
      state: 'Nuevo León',
      municipality: 'Monterrey',
      neighborhood: 'Obispado',
    });
    await expect(service.shippingChargePinsOf(input, 120000)).resolves.not.toBe(
      expected,
    );
  });
});
