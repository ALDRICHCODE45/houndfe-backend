/**
 * bulk-selling / T1 (S2) — `StockPlan.rescale`: a product converted to / from
 * bulk multiplies / divides every bucket by the scale. One movement per
 * non-zero bucket (delta = new − old, balanceAfter in the new scale), each
 * stamped with the NEW `quantityScale`; every later movement carries it too.
 */
import { rescaleDelta } from './sale-reversal';
import { StockPlan } from './stock-plan';
import type { ProductStockState } from './stock-journal.types';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const TODAY = '2026-12-08';

function product(over: Partial<ProductStockState> = {}): ProductStockState {
  return {
    id: 'p1',
    name: 'Croqueta a granel',
    quantity: 0,
    stockVersion: 2,
    useStock: true,
    hasVariants: false,
    quantityScale: 1,
    lots: [],
    variants: [],
    ...over,
  };
}

describe('StockPlan.rescale', () => {
  it('multiplies lots and the untracked portion by 1000 (product total kept consistent)', () => {
    const plan = new StockPlan(
      [
        product({
          quantity: 12, // untracked 5 + lot 7
          lots: [
            {
              id: 'lot-a',
              lotNumber: 'L-A',
              quantity: 7,
              stockVersion: 0,
              expirationDate: d('2027-01-01'),
            },
          ],
        }),
      ],
      TODAY,
    );

    plan.rescale('p1', 1000);

    expect(plan.touchedLots.get('lot-a')).toBe(7000);
    expect(plan.touchedProducts.get('p1')).toEqual({
      quantity: 12000,
      bumpVersion: true,
    });
    expect(
      plan.movements.map((m) => ({
        bucketKind: m.bucketKind,
        delta: m.delta,
        balanceAfter: m.balanceAfter,
        productBalanceAfter: m.productBalanceAfter,
        quantityScale: m.quantityScale,
      })),
    ).toEqual([
      {
        bucketKind: 'LOT',
        delta: 6993,
        balanceAfter: 7000,
        productBalanceAfter: 7005,
        quantityScale: 1000,
      },
      {
        bucketKind: 'PRODUCT_UNTRACKED',
        delta: 4995,
        balanceAfter: 5000,
        productBalanceAfter: 12000,
        quantityScale: 1000,
      },
    ]);
    expect(plan.quantityScale('p1')).toBe(1000);
  });

  it('divides variants by 1000 and skips zero buckets', () => {
    const plan = new StockPlan(
      [
        product({
          hasVariants: true,
          quantityScale: 1000,
          variants: [
            { id: 'v1', name: 'Res', quantity: 3000, stockVersion: 1 },
            { id: 'v2', name: 'Pollo', quantity: 0, stockVersion: 0 },
          ],
        }),
      ],
      TODAY,
    );

    plan.rescale('p1', 1);

    expect(plan.touchedVariants.get('v1')).toBe(3);
    expect(plan.touchedVariants.has('v2')).toBe(false);
    expect(plan.movements).toHaveLength(1);
    expect(plan.movements[0]).toMatchObject({
      bucketKind: 'VARIANT',
      variantId: 'v1',
      delta: -2997,
      balanceAfter: 3,
      productBalanceAfter: 3,
      quantityScale: 1,
    });
  });

  it('refuses a division that is not whole (callers check first)', () => {
    const plan = new StockPlan(
      [product({ quantity: 1500, quantityScale: 1000 })],
      TODAY,
    );
    expect(() => plan.rescale('p1', 1)).toThrow(RangeError);
  });

  it('is a no-op for the same scale and stamps later movements with the scale', () => {
    const plan = new StockPlan(
      [product({ quantity: 4000, quantityScale: 1000 })],
      TODAY,
    );
    plan.rescale('p1', 1000);
    expect(plan.movements).toHaveLength(0);
    plan.apply({
      bucket: { kind: 'PRODUCT_UNTRACKED', productId: 'p1' },
      delta: -400,
    });
    expect(plan.movements[0]).toMatchObject({
      delta: -400,
      balanceAfter: 3600,
      quantityScale: 1000,
    });
  });

  it('scales a product without stock tracking silently (no movement)', () => {
    const plan = new StockPlan(
      [product({ useStock: false, quantity: 2 })],
      TODAY,
    );
    plan.rescale('p1', 1000);
    expect(plan.movements).toHaveLength(0);
    expect(plan.touchedProducts.get('p1')).toEqual({
      quantity: 2000,
      bumpVersion: true,
    });
  });

  it('defaults rows without a scale to 1', () => {
    const state = product({ quantity: 1 });
    delete (state as { quantityScale?: number }).quantityScale;
    const plan = new StockPlan([state], TODAY);
    plan.apply({
      bucket: { kind: 'PRODUCT_UNTRACKED', productId: 'p1' },
      delta: 1,
    });
    expect(plan.movements[0].quantityScale).toBe(1);
    expect(plan.quantityScale('p1')).toBe(1);
  });
});

describe('rescaleDelta (sale reversal across a conversion)', () => {
  it('keeps the delta when the scale did not change', () => {
    expect(rescaleDelta(-3, 1, 1)).toBe(-3);
    expect(rescaleDelta(-400, 1000, 1000)).toBe(-400);
  });

  it('multiplies a pre-conversion unit delta into grams', () => {
    expect(rescaleDelta(-2, 1, 1000)).toBe(-2000);
  });

  it('divides a gram delta back into units, rounding half away from zero', () => {
    expect(rescaleDelta(-2000, 1000, 1)).toBe(-2);
    expect(rescaleDelta(-1500, 1000, 1)).toBe(-2);
    expect(rescaleDelta(-400, 1000, 1)).toBe(0);
    expect(rescaleDelta(1500, 1000, 1)).toBe(2);
  });
});
