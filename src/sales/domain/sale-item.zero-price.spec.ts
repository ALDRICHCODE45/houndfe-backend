/**
 * zero-price-lines / T2 (S3, S4) — the $0.00-with-approval line flag on the
 * SaleItem entity and the Sale aggregate.
 *
 *   - S4 gift = a 100% MANUAL line discount (promotionId null, so the line is
 *     sticky: never repriced, never promoted) plus the GIFT flag. Removing
 *     or replacing the discount drops the flag; a global discount skips the
 *     line and removing the global discount keeps it; re-adding the product
 *     never stacks onto the gift.
 *   - S3 unpriced approval = only the flag (the line is already at $0.00).
 */
import { Sale } from './sale.entity';
import { SaleItem, type SaleItemProps } from './sale-item.entity';

const approval = {
  approverUserId: 'manager-1',
  approverName: 'Gerente',
  reason: 'Cliente frecuente',
};

function props(overrides: Partial<SaleItemProps> = {}): SaleItemProps {
  return {
    id: 'item-1',
    saleId: 'sale-1',
    productId: 'product-1',
    variantId: null,
    productName: 'Arnés',
    variantName: null,
    quantity: 2,
    unitPriceCents: 38_900,
    unitPriceCurrency: 'MXN',
    priceSource: 'price_list',
    ...overrides,
  };
}

describe('SaleItem — gift (S4)', () => {
  it('applyGift: unit price 0 through a 100% manual discount, flag GIFT with the approver', () => {
    const item = SaleItem.create(props());
    item.applyGift(approval);

    expect(item.unitPriceCents).toBe(0);
    expect(item.prePriceCentsBeforeDiscount).toBe(38_900);
    expect(item.discountType).toBe('percentage');
    expect(item.discountValue).toBe(100);
    expect(item.discountAmountCents).toBe(38_900);
    expect(item.discountTitle).toBe('Regalo');
    expect(item.promotionId).toBeNull();
    expect(item.isGift()).toBe(true);
    expect(item.zeroPriceApproval).toEqual({ kind: 'gift', ...approval });
    expect(item.toResponse().zeroPriceApproval).toEqual({
      kind: 'gift',
      ...approval,
    });
    // The draft attribution shows the whole line as the saving.
    expect(item.appliedPromotionView()).toEqual({
      promotionId: null,
      title: 'Regalo',
      discountCents: 77_800,
    });
  });

  it('applyGift over a promotion discount uses the price before the promotion', () => {
    const item = SaleItem.create(props());
    item.applyDiscount({ type: 'percentage', percent: 10, promotionId: 'p-1' });
    item.applyGift(approval);
    expect(item.prePriceCentsBeforeDiscount).toBe(38_900);
    expect(item.unitPriceCents).toBe(0);
    expect(item.promotionId).toBeNull();
  });

  it('applyGift refuses a line without a price (S3 is the path for those)', () => {
    const item = SaleItem.create(props({ unitPriceCents: 0 }));
    expect(() => item.applyGift(approval)).toThrow('GIFT_NOT_APPLICABLE');
  });

  it('removeDiscount restores the price and drops the flag', () => {
    const item = SaleItem.create(props());
    item.applyGift(approval);
    item.removeDiscount();
    expect(item.unitPriceCents).toBe(38_900);
    expect(item.isGift()).toBe(false);
    expect(item.zeroPriceApproval).toBeNull();
  });

  it('a manual discount replacing the gift drops the flag', () => {
    const item = SaleItem.create(props());
    item.applyGift(approval);
    item.applyDiscount({ type: 'percentage', percent: 10 });
    expect(item.unitPriceCents).toBe(35_010);
    expect(item.zeroPriceApproval).toBeNull();
  });

  it('round-trips through persistence', () => {
    const item = SaleItem.fromPersistence(
      props({
        unitPriceCents: 0,
        prePriceCentsBeforeDiscount: 38_900,
        discountType: 'percentage',
        discountValue: 100,
        discountAmountCents: 38_900,
        discountTitle: 'Regalo',
        zeroPriceApproval: { kind: 'gift', ...approval },
      }),
    );
    expect(item.isGift()).toBe(true);
    expect(item.zeroPriceApproval).toEqual({ kind: 'gift', ...approval });
  });

  it('a plain line has no flag on the wire', () => {
    expect(SaleItem.create(props()).toResponse().zeroPriceApproval).toBeNull();
  });
});

describe('SaleItem — unpriced line approved at $0.00 (S3)', () => {
  it('markUnpricedApproved sets the flag and keeps the price at 0', () => {
    const item = SaleItem.create(props({ unitPriceCents: 0 }));
    item.markUnpricedApproved({ ...approval, reason: null });
    expect(item.unitPriceCents).toBe(0);
    expect(item.isGift()).toBe(false);
    expect(item.zeroPriceApproval).toEqual({
      kind: 'unpriced_approved',
      approverUserId: 'manager-1',
      approverName: 'Gerente',
      reason: null,
    });
  });

  // verify M1 — an approved unpriced line is ALWAYS charged at $0.00, even
  // when it still carries an old price or a sticky manual discount.
  it('markUnpricedApproved forces the unit price to 0 and clears a manual discount', () => {
    const item = SaleItem.create(props({ unitPriceCents: 1_000 }));
    item.applyDiscount({ type: 'percentage', percent: 10 });
    expect(item.unitPriceCents).toBe(900);

    item.markUnpricedApproved({ ...approval, reason: null });

    expect(item.unitPriceCents).toBe(0);
    expect(item.discountType).toBeNull();
    expect(item.discountValue).toBeNull();
    expect(item.discountAmountCents).toBeNull();
    expect(item.prePriceCentsBeforeDiscount).toBeNull();
    expect(item.promotionId).toBeNull();
    expect(item.zeroPriceApproval?.kind).toBe('unpriced_approved');
    expect(item.toResponse().subtotalCents).toBe(0);
  });

  it('markUnpricedApproved zeroes a line that kept an old price (deleted catalog row)', () => {
    const item = SaleItem.create(props({ unitPriceCents: 1_000 }));
    item.markUnpricedApproved({ ...approval, reason: null });
    expect(item.unitPriceCents).toBe(0);
  });

  it('markUnpricedApproved never overwrites a gift', () => {
    const item = SaleItem.create(props());
    item.applyGift(approval);
    expect(() =>
      item.markUnpricedApproved({ ...approval, reason: null }),
    ).toThrow();
    expect(item.isGift()).toBe(true);
  });
});

describe('Sale — gifts vs global discounts and stacking (S4)', () => {
  function saleWithGift(): Sale {
    const sale = Sale.create({ id: 'sale-1', userId: 'cashier' });
    sale.addItem(props());
    sale.addItem(
      props({ id: 'item-2', productId: 'product-2', unitPriceCents: 1_000 }),
    );
    sale.items.find((i) => i.id === 'item-1')!.applyGift(approval);
    return sale;
  }

  it('a global discount skips the gifted line with reason GIFT', () => {
    const sale = saleWithGift();
    const result = sale.applyGlobalDiscount({
      type: 'percentage',
      percent: 10,
    });
    expect(result.skippedItems).toEqual([{ itemId: 'item-1', reason: 'GIFT' }]);
    const giftLine = sale.items.find((i) => i.id === 'item-1')!;
    expect(giftLine.unitPriceCents).toBe(0);
    expect(giftLine.isGift()).toBe(true);
    expect(sale.items.find((i) => i.id === 'item-2')!.unitPriceCents).toBe(900);
  });

  it('removing the global discount keeps the gift', () => {
    const sale = saleWithGift();
    sale.applyGlobalDiscount({ type: 'percentage', percent: 10 });
    sale.removeGlobalDiscount();
    expect(sale.items.find((i) => i.id === 'item-1')!.isGift()).toBe(true);
    expect(sale.items.find((i) => i.id === 'item-2')!.unitPriceCents).toBe(
      1_000,
    );
  });

  it('adding the same product again opens a new line instead of stacking on the gift', () => {
    const sale = saleWithGift();
    sale.addItem(props({ id: 'item-3', quantity: 1 }));
    expect(sale.items.map((i) => [i.id, i.quantity])).toEqual([
      ['item-1', 2],
      ['item-2', 2],
      ['item-3', 1],
    ]);
  });
});
