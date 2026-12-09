import {
  amountToTenThousandths,
  nextNetCost,
  receiptLineAmounts,
  taxTenths,
} from './receiving-cost';

describe('receiving cost arithmetic (doc 69 §4)', () => {
  it('parses decimal amounts exactly', () => {
    expect(amountToTenThousandths('125.5')).toBe(BigInt(1255000));
    expect(amountToTenThousandths('0.0001')).toBe(BigInt(1));
    expect(amountToTenThousandths('7')).toBe(BigInt(70000));
  });

  it('adds IVA and IEPS in tenths of a percent', () => {
    expect(taxTenths(16, 0)).toBe(BigInt(160));
    expect(taxTenths(16, 26.5)).toBe(BigInt(425));
    expect(taxTenths(0, 30.4)).toBe(BigInt(304));
  });

  it('EXCLUDES_TAX: net is the amount, tax on the net subtotal', () => {
    expect(
      receiptLineAmounts('120.00', 'EXCLUDES_TAX', BigInt(160), 2),
    ).toEqual({
      unitCostNetCents: BigInt(12000),
      subtotalCents: BigInt(24000),
      taxCents: BigInt(3840),
    });
    // 4-decimal amounts round half up to cents.
    expect(
      receiptLineAmounts('10.005', 'EXCLUDES_TAX', BigInt(0), 1)
        .unitCostNetCents,
    ).toBe(BigInt(1001));
  });

  it('INCLUDES_TAX: strips IVA + IEPS of the product; tax = gross - net', () => {
    expect(
      receiptLineAmounts('139.20', 'INCLUDES_TAX', BigInt(160), 10),
    ).toEqual({
      unitCostNetCents: BigInt(12000),
      subtotalCents: BigInt(120000),
      taxCents: BigInt(19200),
    });
    // IVA 16 % + IEPS 8 %: 124.00 gross → 100.00 net.
    expect(
      receiptLineAmounts('124.00', 'INCLUDES_TAX', BigInt(240), 1)
        .unitCostNetCents,
    ).toBe(BigInt(10000));
  });

  it.each([
    ['LAST_COST', 10000, 10, 10, 12000, 12000],
    ['KEEP', 10000, 10, 10, 12000, 10000],
    ['WEIGHTED_AVERAGE', 10000, 10, 10, 12000, 11000],
    // (3 × 1000 + 1 × 2000) / 4 = 1250
    ['WEIGHTED_AVERAGE', 1000, 3, 1, 2000, 1250],
    // Rounds half up: (1 × 1 + 2 × 2) / 3 = 1.67 → 2
    ['WEIGHTED_AVERAGE', 1, 1, 2, 2, 2],
    // No stock or no previous cost: equals the last cost.
    ['WEIGHTED_AVERAGE', 10000, 0, 5, 12000, 12000],
    ['WEIGHTED_AVERAGE', 0, 10, 5, 12000, 12000],
  ] as const)(
    '%s prev=%i onHand=%i qty=%i unit=%i → %i',
    (policy, previous, onHand, quantity, unit, expected) => {
      expect(nextNetCost(policy, previous, onHand, quantity, unit)).toBe(
        expected,
      );
    },
  );
});
