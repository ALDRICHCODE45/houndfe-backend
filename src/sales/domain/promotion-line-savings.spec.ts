import { Sale } from './sale.entity';
import { promotionLineSavings } from './promotion-line-savings';

const item = (over: Record<string, unknown>) => ({
  saleId: 'sale-1',
  variantId: null,
  productName: 'Producto',
  variantName: null,
  unitPriceCurrency: 'MXN',
  ...over,
});

describe('audit-fixes D18 / bulk-selling T4 — promotionLineSavings', () => {
  it('sums the whole-line saving per promotion: per-unit × qty on unit lines, scaled on by-weight lines, R on rewards', () => {
    const sale = Sale.fromPersistence({
      id: 'sale-1',
      userId: 'user-1',
      status: 'DRAFT',
      createdAt: new Date(),
      updatedAt: new Date(),
      items: [
        item({
          id: 'unit',
          productId: 'p-unit',
          quantity: 5,
          unitPriceCents: 800,
          prePriceCentsBeforeDiscount: 1000,
          discountType: 'amount',
          discountValue: 200,
          discountAmountCents: 200,
          promotionId: 'promo-a',
        }),
        item({
          id: 'bulk',
          productId: 'p-bulk',
          quantity: 400,
          quantityScale: 1000,
          quantityUnit: 'kg',
          unitPriceCents: 9500,
          prePriceCentsBeforeDiscount: 10000,
          discountType: 'amount',
          discountValue: 500,
          discountAmountCents: 500,
          promotionId: 'promo-a',
        }),
        item({
          id: 'reward',
          productId: 'p-reward',
          quantity: 3,
          unitPriceCents: 1000,
          prePriceCentsBeforeDiscount: 1000,
          discountType: 'amount',
          discountValue: 1000,
          discountAmountCents: 1000,
          promotionId: 'promo-b',
          rewardKind: 'buy_x_get_y',
        }),
      ] as never,
    });

    expect(promotionLineSavings(sale)).toEqual(
      new Map([
        // 200 × 5 + (4000 − 3800)
        ['promo-a', 1200],
        ['promo-b', 1000],
      ]),
    );
  });
});
