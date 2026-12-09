import { lineStockDisplay, scaledLineDiscountCents } from './bulk-line';

describe('bulk-selling / T4 — scaledLineDiscountCents (whole-line saving of a per-unit discount)', () => {
  it('scale 1: per-unit discount × quantity (ordinary lines unchanged)', () => {
    expect(scaledLineDiscountCents(800, 200, 5, 1)).toBe(1000);
    expect(scaledLineDiscountCents(800, 200, 5, null)).toBe(1000);
  });

  it('scale 1000: the difference of the two rounded line amounts, never discount × grams', () => {
    // $5.00/kg off $100.00/kg on 400 g: 4000 − 3800 = 200
    expect(scaledLineDiscountCents(9500, 500, 400, 1000)).toBe(200);
    // $123.45 − $0.01 per kg on 333 g: round(41.1088…)=4111 − round(41.1055…)=4111 = 0
    expect(scaledLineDiscountCents(12344, 1, 333, 1000)).toBe(0);
    expect(scaledLineDiscountCents(9500, 0, 400, 1000)).toBe(0);
  });
});

describe('bulk-read-gaps — lineStockDisplay (base-unit quantities of a line)', () => {
  it('by-weight line: grams with 3 decimals', () => {
    expect(
      lineStockDisplay(400, { quantityScale: 1000, quantityUnit: 'kg' }),
    ).toBe('0.400');
  });

  it('presentation line: packs × base are grams too (scale 1 snapshot)', () => {
    expect(
      lineStockDisplay(800, {
        quantityScale: 1,
        presentationBaseQuantity: 400,
        presentationId: 'bp1',
        presentationName: 'Bolsa 400 g',
      }),
    ).toBe('0.800');
  });

  it('ordinary line and legacy rows without bulk columns: the integer', () => {
    expect(lineStockDisplay(3, { quantityScale: 1 })).toBe('3');
    expect(lineStockDisplay(0, null)).toBe('0');
  });
});
