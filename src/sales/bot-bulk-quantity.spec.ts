import { toBotBaseItems, type BotBulkProduct } from './bot-bulk-quantity';

const products = new Map<string, BotBulkProduct>([
  [
    'bulk',
    { id: 'bulk', soldInBulk: true, quantityScale: 1000, unit: 'LITRO' },
  ],
  [
    'plain',
    { id: 'plain', soldInBulk: false, quantityScale: 1, unit: 'UNIDAD' },
  ],
]);
const code = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return null;
};

describe('bulk-selling / T3 — bot quantities in base units', () => {
  it('bulk: kg / l (≤ 3 decimals) → grams with the by-weight columns; ordinary: whole units unchanged', () => {
    expect(
      toBotBaseItems(
        [
          { productId: 'bulk', quantity: 0.75 },
          { productId: 'bulk', quantity: 2 },
          { productId: 'plain', quantity: 3 },
          { productId: 'unknown', quantity: 1 },
        ],
        products,
      ),
    ).toEqual([
      {
        productId: 'bulk',
        quantity: 750,
        requestedQuantity: 0.75,
        bulk: { quantityScale: 1000, quantityUnit: 'l' },
      },
      {
        productId: 'bulk',
        quantity: 2000,
        requestedQuantity: 2,
        bulk: { quantityScale: 1000, quantityUnit: 'l' },
      },
      { productId: 'plain', quantity: 3, requestedQuantity: 3 },
      { productId: 'unknown', quantity: 1, requestedQuantity: 1 },
    ]);
  });

  it('a backorder line keeps its base-unit quantity', () => {
    expect(
      toBotBaseItems(
        [{ productId: 'bulk', quantity: 400, backorderId: 'b-1' }],
        products,
      )[0],
    ).toMatchObject({ quantity: 400, requestedQuantity: 400 });
  });

  it('refuses fractions of ordinary products and malformed bulk amounts', () => {
    expect(
      code(() =>
        toBotBaseItems([{ productId: 'plain', quantity: 1.5 }], products),
      ),
    ).toBe('QUANTITY_INVALID');
    expect(
      code(() =>
        toBotBaseItems([{ productId: 'bulk', quantity: 0.0001 }], products),
      ),
    ).toBe('BULK_QUANTITY_INVALID');
    expect(
      code(() =>
        toBotBaseItems([{ productId: 'bulk', quantity: 0 }], products),
      ),
    ).toBe('BULK_QUANTITY_INVALID');
  });
});
