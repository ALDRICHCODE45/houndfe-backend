/**
 * linked-products / T2 (S7, doc 75 §3.3) — the per-branch `stock` block of
 * `GET /products/:id/linked`: doc 70 semantics (`availableToSell` = sellable
 * `quantity`, `stockOnHand` = available + reserved) with the doc 73
 * `*Display` strings; a variant product totals its variants.
 */
import type { ReservedStockIndex } from '../../inventory/infrastructure/backorder-reserved-stock';
import { linkedStock } from './linked-stock';
import type { LinkedProductSnapshot } from './linked-snapshot';

function reservedIndex(
  lines: Record<string, { backorders?: number; deferred?: number }>,
): ReservedStockIndex {
  const key = (p: string, v: string | null) => `${p}:${v ?? ''}`;
  const sum = (p: string, pick: 'backorders' | 'deferred') =>
    Object.entries(lines)
      .filter(([k]) => k.startsWith(`${p}:`))
      .reduce((t, [, l]) => t + (l[pick] ?? 0), 0);
  return {
    forProduct: (p) => sum(p, 'backorders'),
    forLine: (p, v) => lines[key(p, v)]?.backorders ?? 0,
    deferredForProduct: (p) => sum(p, 'deferred'),
    deferredForLine: (p, v) => lines[key(p, v)]?.deferred ?? 0,
  };
}

function snapshot(over: Partial<LinkedProductSnapshot>): LinkedProductSnapshot {
  return {
    tenantId: 't-norte',
    productId: 'p',
    name: 'Croquetas',
    archived: false,
    hasVariants: false,
    quantity: 0,
    unit: 'UNIDAD',
    soldInBulk: false,
    quantityScale: 1,
    fields: {} as LinkedProductSnapshot['fields'],
    priceLists: {},
    variants: [],
    ...over,
  };
}

const variant = (variantId: string, quantity: number, key: string | null) => ({
  variantId,
  variantLinkKey: key,
  quantity,
  fields: {
    name: `Var ${variantId}`,
    sku: `SKU-${variantId}`,
    barcode: variantId === 'v1' ? '7501234567890' : null,
  } as never,
  prices: {},
});

describe('linkedStock (linked-products T2, S7)', () => {
  it('reads a simple product: stockOnHand includes every reservation', () => {
    const stock = linkedStock(
      snapshot({ quantity: 10 }),
      reservedIndex({ 'p:': { backorders: 1, deferred: 1 } }),
    );

    expect(stock).toEqual({
      stockOnHand: 12,
      availableToSell: 10,
      stockOnHandDisplay: '12',
      availableToSellDisplay: '10',
      displayUnit: null,
      variants: [],
    });
  });

  it('totals the variants of a variant product and details each one', () => {
    const stock = linkedStock(
      snapshot({
        hasVariants: true,
        quantity: 0,
        variants: [variant('v1', 4, 'k1'), variant('v2', 6, null)],
      }),
      reservedIndex({ 'p:v2': { backorders: 2 } }),
    );

    expect(stock).toEqual({
      stockOnHand: 12,
      availableToSell: 10,
      stockOnHandDisplay: '12',
      availableToSellDisplay: '10',
      displayUnit: null,
      variants: [
        {
          variantLinkKey: 'k1',
          variantId: 'v1',
          name: 'Var v1',
          sku: 'SKU-v1',
          barcode: '7501234567890',
          stockOnHand: 4,
          availableToSell: 4,
          stockOnHandDisplay: '4',
          availableToSellDisplay: '4',
        },
        {
          variantLinkKey: null,
          variantId: 'v2',
          name: 'Var v2',
          sku: 'SKU-v2',
          barcode: null,
          stockOnHand: 8,
          availableToSell: 6,
          stockOnHandDisplay: '8',
          availableToSellDisplay: '6',
        },
      ],
    });
  });

  it('formats a bulk product in kg with its base units kept as integers', () => {
    const stock = linkedStock(
      snapshot({
        unit: 'KILOGRAMO',
        soldInBulk: true,
        quantityScale: 1000,
        quantity: 2500,
      }),
      reservedIndex({ 'p:': { deferred: 400 } }),
    );

    expect(stock).toMatchObject({
      stockOnHand: 2900,
      availableToSell: 2500,
      stockOnHandDisplay: '2.900',
      availableToSellDisplay: '2.500',
      displayUnit: 'kg',
    });
  });
});
