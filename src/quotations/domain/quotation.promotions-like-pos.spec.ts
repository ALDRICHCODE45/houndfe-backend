/**
 * audit-fixes D16 / COT-02 («Que las apliquen igual que la caja») and
 * D18 / COT-13 («Descuento parcial hasta el cupo, con aviso») — the
 * quotation aggregate carries what the POS engine applies:
 *   - whole-line rewards (BUY_X_GET_Y / ADVANCED / a capped discount):
 *     full unit price, whole-line saving on `discountAmountCents`;
 *   - the ORDER_DISCOUNT snapshot (`appliedOrderPromotion`).
 */
import { Quotation } from './quotation.entity';
import { QuotationItem } from './quotation-item.entity';

const SELLER = 'seller-1';

const draftWith = (
  items: Array<{ id: string; quantity: number; unitPriceCents: number }>,
): Quotation => {
  const quotation = Quotation.create({ id: 'q-1', sellerUserId: SELLER });
  for (const item of items) {
    quotation.addItem({
      id: item.id,
      quotationId: 'q-1',
      productId: `prod-${item.id}`,
      variantId: null,
      productName: `Producto ${item.id}`,
      variantName: null,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      ivaRateClassification: 'IVA_16',
      chargeProductTaxesSnapshot: true,
    });
  }
  return quotation;
};

const itemOf = (quotation: Quotation, id: string): QuotationItem =>
  quotation.items.find((item) => item.id === id)!;

describe('QuotationItem — whole-line reward (D16 / D18)', () => {
  it('a reward keeps the unit price full and stores the whole-line saving', () => {
    const quotation = draftWith([
      { id: 'raton', quantity: 1, unitPriceCents: 6900 },
    ]);
    const item = itemOf(quotation, 'raton');

    item.applyReward({
      kind: 'ADVANCED',
      lineDiscountCents: 3450,
      perUnitRewardCents: 3450,
      discountedUnitCount: 1,
      discountPercent: 50,
      cappedUnits: null,
      discountTitle:
        'Compra tu alimento y lleva un complemento a mitad de precio',
      promotionId: 'promo-adv',
    });

    expect(item.unitPriceCents).toBe(6900);
    expect(item.discountAmountCents).toBe(3450);
    expect(item.isReward).toBe(true);
    expect(item.lineNetCents).toBe(3450);
    expect(item.toResponse()).toMatchObject({
      unitPriceCents: 6900,
      discountType: 'amount',
      discountValue: 3450,
      discountAmountCents: 3450,
      lineDiscountCents: 3450,
      grossUnitPriceCents: 6900,
      subtotalCents: 3450,
      rewardKind: 'ADVANCED',
      rewardDiscountPercent: 50,
      rewardUnitCount: 1,
      cappedUnits: null,
      promotionId: 'promo-adv',
    });

    item.removeDiscount();
    expect(item.unitPriceCents).toBe(6900);
    expect(item.discountAmountCents).toBe(0);
    expect(item.isReward).toBe(false);
    expect(item.toResponse()).toMatchObject({
      rewardKind: null,
      rewardUnitCount: null,
      cappedUnits: null,
      promotionId: null,
    });
  });

  it('D18: a capped discount on 3 of 5 units', () => {
    const quotation = draftWith([
      { id: 'peine', quantity: 5, unitPriceCents: 6900 },
    ]);
    const item = itemOf(quotation, 'peine');
    item.applyReward({
      kind: 'CAPPED_DISCOUNT',
      lineDiscountCents: 4140,
      perUnitRewardCents: 1380,
      discountedUnitCount: 3,
      discountPercent: 20,
      cappedUnits: 2,
      discountTitle: 'Audit Promo Producto 20%',
      promotionId: 'promo-peine',
    });
    expect(item.toResponse()).toMatchObject({
      rewardKind: 'CAPPED_DISCOUNT',
      rewardUnitCount: 3,
      cappedUnits: 2,
      lineDiscountCents: 4140,
      subtotalCents: 30360,
    });
  });

  it('rejects a reward larger than the line or not positive', () => {
    const quotation = draftWith([
      { id: 'a', quantity: 1, unitPriceCents: 100 },
    ]);
    const item = itemOf(quotation, 'a');
    const base = {
      kind: 'BUY_X_GET_Y' as const,
      perUnitRewardCents: 100,
      discountedUnitCount: 1,
      discountPercent: 100,
      cappedUnits: null,
      discountTitle: 'x',
      promotionId: 'p',
    };
    expect(() => item.applyReward({ ...base, lineDiscountCents: 0 })).toThrow();
    expect(() =>
      item.applyReward({ ...base, lineDiscountCents: 101 }),
    ).toThrow();
  });
});

describe('Quotation — totals with rewards and the ORDER promotion (D16)', () => {
  const build = () => {
    const quotation = draftWith([
      { id: 'dentastix', quantity: 1, unitPriceCents: 15895 },
      { id: 'raton', quantity: 1, unitPriceCents: 6900 },
    ]);
    itemOf(quotation, 'raton').applyReward({
      kind: 'ADVANCED',
      lineDiscountCents: 3450,
      perUnitRewardCents: 3450,
      discountedUnitCount: 1,
      discountPercent: 50,
      cappedUnits: null,
      discountTitle: 'Complemento a mitad de precio',
      promotionId: 'promo-adv',
    });
    quotation.setAppliedOrderPromotion({
      promotionId: 'promo-order',
      discountType: 'amount',
      discountValue: 5000,
      discountAmountCents: 5000,
      discountTitle: 'Pedido $50 desde $300',
    });
    return quotation;
  };

  it('subtotal = gross, total = net lines − order discount, discount = the rest', () => {
    const quotation = build();
    // gross 22795; net lines 22795 − 3450 = 19345; − 5000 = 14345
    expect(quotation.recomputeTotals()).toEqual({
      subtotalCents: 22795,
      discountCents: 8450,
      totalCents: 14345,
    });
    const wire = quotation.toResponse();
    expect(wire.appliedOrderPromotion).toEqual({
      promotionId: 'promo-order',
      discountType: 'amount',
      discountValue: 5000,
      discountAmountCents: 5000,
      discountTitle: 'Pedido $50 desde $300',
    });
    expect(wire.appliedPromotions).toEqual([
      {
        promotionId: 'promo-adv',
        title: 'Complemento a mitad de precio',
        discountCents: 3450,
      },
      {
        promotionId: 'promo-order',
        title: 'Pedido $50 desde $300',
        discountCents: 5000,
      },
    ]);
  });

  it('the included IVA follows the order discount (prorated over the lines)', () => {
    const quotation = build();
    quotation.recomputeTaxableBases();
    // Net after the order discount: 14345, all IVA 16 % → base 12366, IVA 1979
    const included = quotation
      .computeIvaBreakdown()
      .reduce((sum, entry) => sum + entry.amountCents, 0);
    const base = quotation.items.reduce(
      (sum, item) => sum + (item.taxableBaseCents ?? 0),
      0,
    );
    expect(base + included).toBe(14345);
    expect(included).toBeGreaterThanOrEqual(1978);
    expect(included).toBeLessThanOrEqual(1980);
  });

  it('clearing the order promotion drops it from totals and the wire', () => {
    const quotation = build();
    quotation.clearAppliedOrderPromotion();
    expect(quotation.recomputeTotals().totalCents).toBe(19345);
    expect(quotation.toResponse().appliedOrderPromotion).toBeNull();
  });

  it('send / cancel / convert keep the order promotion (frozen price promise)', () => {
    const quotation = build();
    expect(quotation.send().appliedOrderPromotion?.promotionId).toBe(
      'promo-order',
    );
    expect(quotation.cancel('OTHER').appliedOrderPromotion?.promotionId).toBe(
      'promo-order',
    );
    expect(
      quotation.markConvertedToSale('sale-1').appliedOrderPromotion
        ?.discountAmountCents,
    ).toBe(5000);
  });
});
