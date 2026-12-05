/**
 * audit-fixes D18 / COT-13 — «Descuento parcial hasta el cupo, con aviso».
 *
 * When a promotion's remaining capacity (maxProductUnits − consumed) is
 * smaller than the units it would discount, the shared POS engine applies
 * it to the remaining units only and reports the cap (`cappedPromotions`)
 * — unless leaving it out lets the customer save more (best-wins), and
 * except ORDER_DISCOUNT (whole-order, still all-or-nothing).
 */
import { PosEvaluatePromotionsUseCase } from './pos-evaluate-promotions.use-case';
import type { IPromotionRepository } from '../domain/promotion.repository';
import { Promotion } from '../domain/promotion.entity';
import type {
  PosEvalInput,
  PosEvalLine,
  PosEvalResult,
} from './ports/pos-evaluate-promotions.port';

const NOW = new Date('2026-06-10T15:00:00.000Z');

type PromoOverrides = Partial<Parameters<typeof Promotion.fromPersistence>[0]>;

const promotion = (overrides: PromoOverrides = {}): Promotion =>
  Promotion.fromPersistence({
    id: 'promo-x',
    title: 'Audit Promo Producto 20%',
    type: 'PRODUCT_DISCOUNT',
    method: 'AUTOMATIC',
    status: 'ACTIVE',
    startDate: null,
    endDate: null,
    customerScope: 'ALL',
    discountType: 'PERCENTAGE',
    discountValue: 20,
    minPurchaseAmountCents: null,
    appliesTo: 'PRODUCTS',
    buyQuantity: null,
    getQuantity: null,
    getDiscountPercent: null,
    buyTargetType: null,
    getTargetType: null,
    createdAt: NOW,
    updatedAt: NOW,
    targetItems: [
      {
        id: 't-1',
        side: 'DEFAULT',
        targetType: 'PRODUCTS',
        targetId: 'prod-1',
      },
    ],
    customers: [],
    priceLists: [],
    daysOfWeek: [],
    ...overrides,
  });

const line = (overrides: Partial<PosEvalLine> = {}): PosEvalLine => ({
  itemId: 'item-1',
  productId: 'prod-1',
  variantId: null,
  quantity: 1,
  effectiveUnitPriceCents: 6900,
  appliedPriceListId: null,
  appliedGlobalPriceListId: null,
  categoryId: null,
  brandId: null,
  hasManualDiscount: false,
  ...overrides,
});

const capped = (
  maxProductUnits: number,
  consumedProductUnits = 0,
): PromoOverrides => ({ maxProductUnits, consumedProductUnits });

function run(
  promotions: Promotion[],
  input: Partial<PosEvalInput> = {},
): Promise<PosEvalResult> {
  const repository = {
    findAll: jest
      .fn()
      .mockResolvedValue({ data: promotions, total: promotions.length }),
  } as unknown as jest.Mocked<IPromotionRepository>;
  return new PosEvaluatePromotionsUseCase(repository).evaluate({
    now: NOW,
    customerId: null,
    lines: [line()],
    vetoedPromotionIds: [],
    optedInManualPromotionIds: [],
    ...input,
  });
}

describe('PosEvaluatePromotionsUseCase — partial discount up to the capacity (D18)', () => {
  it('COT-13: Peine × 5 with 3 units left → 20 % on 3 units, warning with remainingUnits', async () => {
    const result = await run([promotion({ id: 'promo-a', ...capped(10, 7) })], {
      lines: [line({ quantity: 5 })],
    });

    expect(result.lines).toEqual([
      {
        kind: 'capped',
        itemId: 'item-1',
        promotionId: 'promo-a',
        discountTitle: 'Audit Promo Producto 20%',
        discountType: 'percentage',
        discountValue: 20,
        perUnitDiscountCents: 1380,
        discountedUnitCount: 3,
        lineDiscountCents: 4140,
        cappedUnits: 2,
      },
    ]);
    expect(result.cappedPromotions).toEqual([
      {
        promotionId: 'promo-a',
        title: 'Audit Promo Producto 20%',
        remainingUnits: 3,
        requestedUnits: 5,
        appliedUnits: 3,
      },
    ]);
    expect(result.capacityExcludedPromotionIds).toEqual([]);
    // The claim never exceeds what is left.
    expect(result.promotionCapacityDemands).toEqual([
      { promotionId: 'promo-a', units: 3 },
    ]);
  });

  it('regression: capacity not exceeded → the per-unit result is unchanged and no warning', async () => {
    const result = await run([promotion({ id: 'promo-a', ...capped(10, 7) })], {
      lines: [line({ quantity: 3 })],
    });
    expect(result.lines).toEqual([
      {
        itemId: 'item-1',
        promotionId: 'promo-a',
        discountType: 'percentage',
        discountValue: 20,
        discountTitle: 'Audit Promo Producto 20%',
      },
    ]);
    expect(result.cappedPromotions).toEqual([]);
    expect(result.promotionCapacityDemands).toEqual([
      { promotionId: 'promo-a', units: 3 },
    ]);
  });

  it('allocates the remaining units to the lines in itemId order', async () => {
    const result = await run([promotion({ id: 'promo-a', ...capped(4) })], {
      lines: [
        line({ itemId: 'item-b', quantity: 3 }),
        line({ itemId: 'item-a', quantity: 3 }),
      ],
    });
    const byItem = new Map(result.lines.map((l) => [l.itemId, l]));
    // item-a takes 3 (whole line, per-unit as usual) …
    expect(byItem.get('item-a')?.kind).toBeUndefined();
    // … item-b gets the 1 remaining unit.
    expect(byItem.get('item-b')).toMatchObject({
      kind: 'capped',
      discountedUnitCount: 1,
      lineDiscountCents: 1380,
      cappedUnits: 2,
    });
    expect(result.cappedPromotions?.[0]).toMatchObject({
      remainingUnits: 4,
      requestedUnits: 6,
      appliedUnits: 4,
    });
  });

  it('caps a BUY_X_GET_Y reward to the remaining get-units', async () => {
    const result = await run(
      [
        promotion({
          id: 'promo-2x1',
          type: 'BUY_X_GET_Y',
          discountType: null,
          discountValue: null,
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 100,
          ...capped(5, 4),
        }),
      ],
      { lines: [line({ quantity: 4, effectiveUnitPriceCents: 1000 })] },
    );
    expect(result.lines).toEqual([
      expect.objectContaining({
        kind: 'buy-x-get-y',
        promotionId: 'promo-2x1',
        discountedUnitCount: 1,
        lineDiscountCents: 1000,
        perUnitRewardCents: 1000,
        cappedUnits: 1,
      }),
    ]);
    expect(result.cappedPromotions).toEqual([
      expect.objectContaining({
        promotionId: 'promo-2x1',
        remainingUnits: 1,
        requestedUnits: 2,
        appliedUnits: 1,
      }),
    ]);
  });

  it('a FIXED discount is capped the same way (per-unit cents × remaining units)', async () => {
    const result = await run(
      [
        promotion({
          id: 'promo-fixed',
          discountType: 'FIXED',
          discountValue: 500,
          ...capped(2),
        }),
      ],
      { lines: [line({ quantity: 5 })] },
    );
    expect(result.lines[0]).toMatchObject({
      kind: 'capped',
      discountType: 'amount',
      discountValue: 500,
      perUnitDiscountCents: 500,
      discountedUnitCount: 2,
      lineDiscountCents: 1000,
      cappedUnits: 3,
    });
  });

  it('the ORDER_DISCOUNT base is net of the capped line discount', async () => {
    const result = await run(
      [
        promotion({ id: 'promo-a', ...capped(3) }),
        promotion({
          id: 'order-10',
          title: 'Pedido 10%',
          type: 'ORDER_DISCOUNT',
          appliesTo: null,
          targetItems: [],
          discountValue: 10,
        }),
      ],
      { lines: [line({ quantity: 5 })] },
    );
    // 5 × 6900 = 34500 − 3 × 1380 = 30360 → 10 % = 3036
    expect(result.order?.discountAmountCents).toBe(3036);
  });

  it('best-wins: a competitor on every unit beats a weaker partial (fallback as before)', async () => {
    const result = await run(
      [
        promotion({ id: 'promo-a', discountValue: 20, ...capped(1) }),
        promotion({ id: 'promo-b', discountValue: 10 }),
      ],
      { lines: [line({ quantity: 3 })] },
    );
    expect(result.lines.map((l) => [l.promotionId, l.kind])).toEqual([
      ['promo-b', undefined],
    ]);
    expect(result.capacityExcludedPromotionIds).toEqual(['promo-a']);
    expect(result.cappedPromotions).toEqual([]);
  });

  it('best-wins: a stronger partial beats the fallback competitor', async () => {
    const result = await run(
      [
        promotion({ id: 'promo-a', discountValue: 50, ...capped(2) }),
        promotion({ id: 'promo-b', discountValue: 10 }),
      ],
      { lines: [line({ quantity: 3, effectiveUnitPriceCents: 1000 })] },
    );
    // 2 × 500 = 1000 > 3 × 100 = 300
    expect(result.lines[0]).toMatchObject({
      kind: 'capped',
      promotionId: 'promo-a',
      lineDiscountCents: 1000,
    });
    expect(result.capacityExcludedPromotionIds).toEqual([]);
  });

  it('zero units left → still left out entirely (nothing to apply partially)', async () => {
    const result = await run([promotion({ id: 'promo-a', ...capped(3, 3) })], {
      lines: [line({ quantity: 2 })],
    });
    expect(result.lines).toEqual([]);
    expect(result.capacityExcludedPromotionIds).toEqual(['promo-a']);
    expect(result.cappedPromotions).toEqual([]);
  });

  it('verify D3: an over-consumed counter reports remainingUnits 0 (never negative)', async () => {
    const result = await run([promotion({ id: 'promo-a', ...capped(3, 5) })], {
      lines: [line({ quantity: 2 })],
    });
    expect(result.lines).toEqual([]);
    expect(result.capacityExcludedPromotions).toEqual([
      {
        promotionId: 'promo-a',
        title: 'Audit Promo Producto 20%',
        remainingUnits: 0,
      },
    ]);
  });
});
