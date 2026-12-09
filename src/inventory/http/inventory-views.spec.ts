import { buildStockSnapshot, type StockRows } from './inventory-views';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const base: StockRows = {
  product: {
    id: 'p',
    name: 'Leche',
    type: 'PRODUCT',
    useStock: true,
    hasVariants: false,
    quantity: 70,
    stockVersion: 4,
  },
  lots: [
    {
      id: 'b',
      lotNumber: 'B',
      quantity: 7,
      stockVersion: 1,
      expirationDate: day('2026-12-10'),
    },
    {
      id: 'x',
      lotNumber: 'X',
      quantity: 50,
      stockVersion: 2,
      expirationDate: day('2026-11-01'),
    },
    {
      id: 'a',
      lotNumber: 'A',
      quantity: 8,
      stockVersion: 0,
      expirationDate: day('2026-11-04'),
    },
  ],
  variants: [],
};

describe('stock snapshot projection', () => {
  it('splits untracked from lots, flags expired lots and excludes them from sellable', () => {
    const snapshot = buildStockSnapshot(base, '2026-11-04');
    expect(snapshot.product).toEqual({
      id: 'p',
      name: 'Leche',
      useStock: true,
      // bulk-selling / T1 (S6) — integer product (rows without the columns).
      soldInBulk: false,
      quantityScale: 1,
      displayUnit: null,
      quantity: 70,
      untracked: { quantity: 5, version: 4, quantityDisplay: '5' },
      sellable: 20,
      // reserved-stock / T1 — nothing reserved: physical = quantity.
      stockOnHand: 70,
      reserved: { total: 0, backorders: 0, deferredSales: 0 },
      quantityDisplay: '70',
      sellableDisplay: '20',
      stockOnHandDisplay: '70',
      reservedTotalDisplay: '0',
    });
    expect(
      snapshot.lots.map((l) => [l.id, l.expired, l.expirationDate, l.version]),
    ).toEqual([
      ['x', true, '2026-11-01', 2],
      ['a', false, '2026-11-04', 0],
      ['b', false, '2026-12-10', 1],
    ]);
    expect(snapshot.variants).toEqual([]);
  });

  it('reports a variant product total as the variants sum with no untracked portion', () => {
    const snapshot = buildStockSnapshot(
      {
        ...base,
        product: { ...base.product, hasVariants: true, quantity: 0 },
        lots: [],
        variants: [
          { id: 'v1', name: 'Rojo', quantity: 3, stockVersion: 1 },
          { id: 'v2', name: 'Azul', quantity: 4, stockVersion: 0 },
        ],
      },
      '2026-11-04',
    );
    expect(snapshot.product.quantity).toBe(7);
    expect(snapshot.product.sellable).toBe(7);
    expect(snapshot.product.untracked).toEqual({
      quantity: 0,
      version: 4,
      quantityDisplay: '0',
    });
    const none = { total: 0, backorders: 0, deferredSales: 0 };
    expect(snapshot.variants).toEqual([
      {
        id: 'v1',
        label: 'Rojo',
        quantity: 3,
        version: 1,
        stockOnHand: 3,
        reserved: none,
        quantityDisplay: '3',
        stockOnHandDisplay: '3',
        reservedTotalDisplay: '0',
      },
      {
        id: 'v2',
        label: 'Azul',
        quantity: 4,
        version: 0,
        stockOnHand: 4,
        reserved: none,
        quantityDisplay: '4',
        stockOnHandDisplay: '4',
        reservedTotalDisplay: '0',
      },
    ]);
  });

  it('bulk-selling T1 (S6): a bulk product renders every quantity with 3 decimals', () => {
    const snapshot = buildStockSnapshot(
      {
        ...base,
        product: {
          ...base.product,
          unit: 'KILOGRAMO',
          soldInBulk: true,
          quantityScale: 1000,
          quantity: 1400,
        },
        lots: [
          {
            id: 'a',
            lotNumber: 'A',
            quantity: 1000,
            stockVersion: 0,
            expirationDate: day('2026-12-01'),
          },
        ],
      },
      '2026-11-04',
    );
    expect(snapshot.product).toMatchObject({
      soldInBulk: true,
      quantityScale: 1000,
      displayUnit: 'kg',
      quantity: 1400,
      quantityDisplay: '1.400',
      sellableDisplay: '1.400',
      untracked: { quantity: 400, quantityDisplay: '0.400' },
    });
    expect(snapshot.lots[0].quantityDisplay).toBe('1.000');
  });

  it('has no sellable figure when the product does not track stock', () => {
    expect(
      buildStockSnapshot(
        { ...base, product: { ...base.product, useStock: false } },
        '2026-11-04',
      ).product.sellable,
    ).toBeNull();
    expect(
      buildStockSnapshot(
        { ...base, product: { ...base.product, type: 'SERVICE' } },
        '2026-11-04',
      ).product.sellable,
    ).toBeNull();
  });

  it('reserved-stock T1: stockOnHand adds backorder and deferred-sale holds (product and variants)', () => {
    const reserved = {
      forProduct: () => 2,
      forLine: (_p: string, v: string | null) => (v === 'v1' ? 2 : 0),
      deferredForProduct: () => 5,
      deferredForLine: (_p: string, v: string | null) => (v === 'v2' ? 5 : 0),
    };
    const snapshot = buildStockSnapshot(
      {
        ...base,
        product: { ...base.product, hasVariants: true, quantity: 0 },
        lots: [],
        variants: [
          { id: 'v1', name: 'Rojo', quantity: 3, stockVersion: 1 },
          { id: 'v2', name: 'Azul', quantity: 4, stockVersion: 0 },
        ],
      },
      '2026-11-04',
      reserved,
    );
    expect(snapshot.product).toMatchObject({
      quantity: 7,
      stockOnHand: 14,
      reserved: { total: 7, backorders: 2, deferredSales: 5 },
    });
    expect(snapshot.variants.map((v) => [v.stockOnHand, v.reserved])).toEqual([
      [5, { total: 2, backorders: 2, deferredSales: 0 }],
      [9, { total: 5, backorders: 0, deferredSales: 5 }],
    ]);
  });
});
