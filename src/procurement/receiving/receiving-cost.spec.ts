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
    // [amount, tenths, qty, unitCostNetCents, subtotalCents, taxCents]
    // The line is exact amount × quantity, rounded once (not unit-rounded × qty).
    ['0.125', 0, 100, 13, 1250, 0],
    ['0.125', 160, 100, 13, 1250, 200],
    // 3.0147 → 301; tax 0.482352 → 48.
    ['1.0049', 160, 3, 100, 301, 48],
    // 0.9999 → 100; tax 0.159984 → 16.
    ['0.3333', 160, 3, 33, 100, 16],
  ] as const)(
    'EXCLUDES_TAX %s × %i (tenths %i): line rounded once',
    (amount, tenths, quantity, unit, subtotal, tax) => {
      expect(
        receiptLineAmounts(amount, 'EXCLUDES_TAX', BigInt(tenths), quantity),
      ).toEqual({
        unitCostNetCents: BigInt(unit),
        subtotalCents: BigInt(subtotal),
        taxCents: BigInt(tax),
      });
    },
  );

  it.each([
    // gross 1.00, net 0.86207 → 86, tax 14 (unit-rounded math gave tax 0).
    ['0.01', 160, 100, 1, 86, 14],
    // gross 21.1104 → 2111, net 18.1986 → 1820, tax 291.
    ['2.3456', 160, 9, 202, 1820, 291],
    // IVA 16 % + IEPS 8 %: gross 8.1585 → 816, net 6.5794 → 658.
    ['1.1655', 240, 7, 94, 658, 158],
    ['0.0116', 160, 1, 1, 1, 0],
  ] as const)(
    'INCLUDES_TAX %s × %i (tenths %i): net and tax from the exact line gross',
    (amount, tenths, quantity, unit, subtotal, tax) => {
      expect(
        receiptLineAmounts(amount, 'INCLUDES_TAX', BigInt(tenths), quantity),
      ).toEqual({
        unitCostNetCents: BigInt(unit),
        subtotalCents: BigInt(subtotal),
        taxCents: BigInt(tax),
      });
    },
  );

  it('bulk-selling / T3 — kg quantities with 3 decimals stay exact (per-kg cost)', () => {
    // $80.00 / kg × 1.250 kg = $100.00; IVA 16 % = $16.00.
    expect(
      receiptLineAmounts('80.00', 'EXCLUDES_TAX', BigInt(160), '1.25'),
    ).toEqual({
      unitCostNetCents: BigInt(8000),
      subtotalCents: BigInt(10000),
      taxCents: BigInt(1600),
    });
    // 4-decimal amount × 3-decimal kg: 12.3456 × 0.333 = 4.1110848 → 411.
    expect(
      receiptLineAmounts('12.3456', 'EXCLUDES_TAX', BigInt(0), '0.333')
        .subtotalCents,
    ).toBe(BigInt(411));
    // Gross 92.80 × 1.25 = 116.00 → net 100.00, tax 16.00.
    expect(
      receiptLineAmounts('92.80', 'INCLUDES_TAX', BigInt(160), 1.25),
    ).toEqual({
      unitCostNetCents: BigInt(8000),
      subtotalCents: BigInt(10000),
      taxCents: BigInt(1600),
    });
    // Weighted average in grams: (2000 × 6000 + 1250 × 8000) / 3250 → 6769.
    expect(nextNetCost('WEIGHTED_AVERAGE', 6000, 2000, 1250, 8000)).toBe(6769);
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
