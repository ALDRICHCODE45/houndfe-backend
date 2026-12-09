/**
 * bulk-selling / T2 (S3, S8) — the engine with by-weight lines
 * (`quantityScale` 1000: grams priced per kg):
 *   - BUY_X_GET_Y never applies to a by-weight line (even through a
 *     category target the create guard cannot see);
 *   - a percentage PRODUCT_DISCOUNT applies per kg;
 *   - ORDER_DISCOUNT bases use round(price × g / 1000), never price × g;
 *   - capacity counts a by-weight line as ONE unit.
 */
import { PosEvaluatePromotionsUseCase } from './pos-evaluate-promotions.use-case';
import type { IPromotionRepository } from '../domain/promotion.repository';
import { Promotion } from '../domain/promotion.entity';
import type {
  PosEvalInput,
  PosEvalLine,
} from './ports/pos-evaluate-promotions.port';

const NOW = new Date('2026-06-10T15:00:00.000Z');
const YESTERDAY = new Date('2026-06-09T15:00:00.000Z');

type PromoOverrides = Partial<Parameters<typeof Promotion.fromPersistence>[0]>;

function makePromotion(overrides: PromoOverrides = {}): Promotion {
  return Promotion.fromPersistence({
    id: 'promo-x',
    title: 'X',
    type: 'PRODUCT_DISCOUNT',
    method: 'AUTOMATIC',
    status: 'ACTIVE',
    startDate: null,
    endDate: null,
    customerScope: 'ALL',
    discountType: 'PERCENTAGE',
    discountValue: 10,
    minPurchaseAmountCents: null,
    appliesTo: 'PRODUCTS',
    buyQuantity: null,
    getQuantity: null,
    getDiscountPercent: null,
    buyTargetType: null,
    getTargetType: null,
    createdAt: YESTERDAY,
    updatedAt: YESTERDAY,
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
}

function useCaseWith(promotions: Promotion[]): PosEvaluatePromotionsUseCase {
  const repo = {
    save: jest.fn(),
    findById: jest.fn(),
    findAll: jest
      .fn()
      .mockResolvedValue({ data: promotions, total: promotions.length }),
    delete: jest.fn(),
    updateStatus: jest.fn(),
  } as unknown as IPromotionRepository;
  return new PosEvaluatePromotionsUseCase(repo);
}

/** 400 g at $100.00 / kg in category `cat-1`. */
function bulkLine(overrides: Partial<PosEvalLine> = {}): PosEvalLine {
  return {
    itemId: 'item-bulk',
    productId: 'prod-1',
    variantId: null,
    quantity: 400,
    quantityScale: 1000,
    effectiveUnitPriceCents: 10000,
    appliedPriceListId: null,
    appliedGlobalPriceListId: null,
    categoryId: 'cat-1',
    brandId: null,
    hasManualDiscount: false,
    ...overrides,
  };
}

function input(lines: PosEvalLine[]): PosEvalInput {
  return {
    now: NOW,
    customerId: null,
    lines,
    vetoedPromotionIds: [],
    optedInManualPromotionIds: [],
  };
}

describe('PosEvaluatePromotionsUseCase — by-weight lines (bulk-selling T2)', () => {
  it('BUY_X_GET_Y through a category target never rewards a by-weight line', async () => {
    const bxgy = makePromotion({
      id: 'promo-bxgy',
      type: 'BUY_X_GET_Y',
      appliesTo: 'CATEGORIES',
      discountType: null,
      discountValue: null,
      buyQuantity: 1,
      getQuantity: 1,
      getDiscountPercent: 100,
      targetItems: [
        {
          id: 't-c',
          side: 'DEFAULT',
          targetType: 'CATEGORIES',
          targetId: 'cat-1',
        },
      ],
    });

    const result = await useCaseWith([bxgy]).evaluate(input([bulkLine()]));

    expect(result.lines).toEqual([]);
  });

  it('a percentage PRODUCT_DISCOUNT applies per kg', async () => {
    const result = await useCaseWith([makePromotion()]).evaluate(
      input([bulkLine()]),
    );

    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({
      itemId: 'item-bulk',
      discountType: 'percentage',
      discountValue: 10,
    });
  });

  it('ORDER_DISCOUNT minimum and base use the scaled amount ($40.00, not $40,000)', async () => {
    const order = makePromotion({
      id: 'promo-order',
      type: 'ORDER_DISCOUNT',
      discountType: 'PERCENTAGE',
      discountValue: 10,
      minPurchaseAmountCents: 5000,
      appliesTo: null,
      targetItems: [],
    });

    // 400 g × $100/kg = $40.00 < $50.00 minimum → no order promotion.
    const below = await useCaseWith([order]).evaluate(input([bulkLine()]));
    expect(below.order).toBeNull();

    // 600 g = $60.00 ≥ $50.00 → 10% of $60.00.
    const above = await useCaseWith([order]).evaluate(
      input([bulkLine({ quantity: 600 })]),
    );
    expect(above.order).toMatchObject({
      promotionId: 'promo-order',
      discountAmountCents: 600,
    });
  });

  it('capacity: a by-weight line is one unit of a capped promotion', async () => {
    const capped = makePromotion({
      maxProductUnits: 5,
      productUnitsConsumed: 0,
    });

    const result = await useCaseWith([capped]).evaluate(input([bulkLine()]));

    expect(result.promotionCapacityDemands).toEqual([
      { promotionId: 'promo-x', units: 1 },
    ]);
    expect(result.lines[0]).toMatchObject({ discountValue: 10 });
  });
});
