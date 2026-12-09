/**
 * bulk-selling / T2 (S3, S4, S5, S6) — pure line helpers: quantity input
 * resolution, «$X» → grams, scaled line amounts and the line wire view.
 */
import {
  bulkLineView,
  printedLineQuantity,
  scaledLineCents,
  stockQuantityOf,
} from '../domain/bulk-line';
import {
  gramsForRequestedAmount,
  resolveLineQuantity,
} from './bulk-line-input';

const codeOf = (fn: () => unknown): { status: number; code: string } => {
  try {
    fn();
  } catch (error) {
    const http = error as {
      getStatus: () => number;
      getResponse: () => { code: string };
    };
    return { status: http.getStatus(), code: http.getResponse().code };
  }
  throw new Error('expected a throw');
};

describe('resolveLineQuantity', () => {
  it('bulk: quantity = grams, quantityKg → grams, amountCents kept', () => {
    expect(resolveLineQuantity({ quantity: 750 }, 'bulk')).toEqual({
      kind: 'grams',
      quantity: 750,
    });
    expect(resolveLineQuantity({ quantityKg: '0.4' }, 'bulk')).toEqual({
      kind: 'grams',
      quantity: 400,
    });
    expect(resolveLineQuantity({ quantityKg: '1.25' }, 'bulk')).toEqual({
      kind: 'grams',
      quantity: 1250,
    });
    expect(resolveLineQuantity({ amountCents: 2000 }, 'bulk')).toEqual({
      kind: 'amount',
      amountCents: 2000,
    });
  });

  it('units / packs keep whole numbers (previous integer behavior)', () => {
    expect(resolveLineQuantity({ quantity: 3 }, 'units')).toEqual({
      kind: 'units',
      quantity: 3,
    });
    expect(resolveLineQuantity({ quantity: 2 }, 'packs')).toEqual({
      kind: 'units',
      quantity: 2,
    });
  });

  it('exactly one input; kg / amount only for bulk by weight', () => {
    expect(codeOf(() => resolveLineQuantity({}, 'bulk'))).toEqual({
      status: 400,
      code: 'QUANTITY_REQUIRED',
    });
    expect(
      codeOf(() =>
        resolveLineQuantity({ quantity: 1, quantityKg: '1' }, 'bulk'),
      ),
    ).toEqual({ status: 400, code: 'QUANTITY_AMBIGUOUS' });
    expect(
      codeOf(() => resolveLineQuantity({ quantityKg: '1' }, 'units')),
    ).toEqual({ status: 400, code: 'PRODUCT_NOT_BULK' });
    expect(
      codeOf(() => resolveLineQuantity({ amountCents: 500 }, 'units')),
    ).toEqual({ status: 400, code: 'PRODUCT_NOT_BULK' });
    expect(
      codeOf(() => resolveLineQuantity({ quantityKg: '1' }, 'packs')),
    ).toEqual({ status: 400, code: 'PRESENTATION_QUANTITY_INVALID' });
    expect(
      codeOf(() => resolveLineQuantity({ quantity: 1.5 }, 'units')),
    ).toEqual({ status: 400, code: 'QUANTITY_INVALID' });
    expect(
      codeOf(() => resolveLineQuantity({ quantityKg: '0' }, 'bulk')),
    ).toEqual({ status: 400, code: 'BULK_QUANTITY_INVALID' });
    expect(
      codeOf(() => resolveLineQuantity({ quantityKg: '0.0004' }, 'bulk')),
    ).toEqual({ status: 400, code: 'BULK_QUANTITY_INVALID' });
  });
});

describe('gramsForRequestedAmount', () => {
  it('floors: $20 at $100/kg = 200 g, $20 at $70/kg = 285 g', () => {
    expect(gramsForRequestedAmount(2000, 10000)).toBe(200);
    expect(gramsForRequestedAmount(2000, 7000)).toBe(285);
  });

  it('422 below one gram or without a price', () => {
    expect(codeOf(() => gramsForRequestedAmount(5, 10000))).toEqual({
      status: 422,
      code: 'BULK_AMOUNT_TOO_SMALL',
    });
    expect(codeOf(() => gramsForRequestedAmount(2000, 0))).toEqual({
      status: 422,
      code: 'BULK_AMOUNT_UNPRICED',
    });
  });
});

describe('bulk line amounts and views', () => {
  it('scaledLineCents: unit × qty at scale 1, half-up per kg at 1000', () => {
    expect(scaledLineCents(1000, 3, 1)).toBe(3000);
    expect(scaledLineCents(1000, 3, null)).toBe(3000);
    expect(scaledLineCents(10000, 400, 1000)).toBe(4000);
    expect(scaledLineCents(12345, 333, 1000)).toBe(4111);
    expect(scaledLineCents(7000, 285, 1000)).toBe(1995);
  });

  it('stock drawn: packs × base on a presentation line', () => {
    expect(stockQuantityOf(2, { presentationBaseQuantity: 400 })).toBe(800);
    expect(stockQuantityOf(400, { presentationBaseQuantity: null })).toBe(400);
  });

  it('wire view of by-weight, amount, presentation and ordinary lines', () => {
    expect(
      bulkLineView(400, {
        quantityScale: 1000,
        quantityUnit: 'kg',
        requestedAmountCents: 4000,
      }),
    ).toEqual({
      quantityScale: 1000,
      displayUnit: 'kg',
      quantityDisplay: '0.400',
      requestedAmountCents: 4000,
      presentation: null,
      stockQuantity: 400,
      stockQuantityDisplay: '0.400',
    });
    expect(
      bulkLineView(2, {
        quantityScale: 1,
        quantityUnit: 'kg',
        presentationId: 'p-1',
        presentationName: 'Bolsa 400 g',
        presentationBaseQuantity: 400,
      }),
    ).toEqual({
      quantityScale: 1,
      displayUnit: null,
      quantityDisplay: '2',
      requestedAmountCents: null,
      presentation: {
        id: 'p-1',
        name: 'Bolsa 400 g',
        baseQuantity: 400,
        baseQuantityDisplay: '0.400',
        displayUnit: 'kg',
      },
      stockQuantity: 800,
      stockQuantityDisplay: '0.800',
    });
    expect(bulkLineView(3, null)).toEqual({
      quantityScale: 1,
      displayUnit: null,
      quantityDisplay: '3',
      requestedAmountCents: null,
      presentation: null,
      stockQuantity: 3,
      stockQuantityDisplay: '3',
    });
  });

  it('printed quantity: «0.400 kg» by weight, integer otherwise', () => {
    expect(
      printedLineQuantity(400, { quantityScale: 1000, quantityUnit: 'kg' }),
    ).toBe('0.400 kg');
    expect(printedLineQuantity(2, { quantityScale: 1 })).toBe('2');
  });
});
