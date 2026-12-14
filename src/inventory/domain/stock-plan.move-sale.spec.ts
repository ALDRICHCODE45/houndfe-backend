/**
 * move-sale / T2 (doc 79 §5; S6) — the destination of a moved sale may go
 * negative, and ONLY there: `charge(item, { allowNegative: true })`. Every
 * other charge keeps refusing (InsufficientStockError).
 */
import { InsufficientStockError } from './stock-journal.errors';
import { StockPlan } from './stock-plan';
import type { ProductStockState } from './stock-journal.types';

const TODAY = '2026-12-14';
const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

function product(over: Partial<ProductStockState> = {}): ProductStockState {
  return {
    id: 'p1',
    name: 'Croquetas',
    quantity: 1,
    stockVersion: 0,
    useStock: true,
    hasVariants: false,
    lots: [],
    variants: [],
    ...over,
  };
}

describe('StockPlan.charge — allowNegative (moved sale only)', () => {
  it('a normal charge still refuses to go negative (product and variant)', () => {
    const plan = new StockPlan([product()], TODAY);
    expect(() => plan.charge({ productId: 'p1', quantity: 2 })).toThrow(
      InsufficientStockError,
    );
    const variants = new StockPlan(
      [
        product({
          hasVariants: true,
          quantity: 0,
          variants: [{ id: 'v1', name: 'M', quantity: 0, stockVersion: 0 }],
        }),
      ],
      TODAY,
    );
    expect(() =>
      variants.charge({ productId: 'p1', variantId: 'v1', quantity: 1 }),
    ).toThrow(InsufficientStockError);
    expect(plan.movements).toEqual([]);
  });

  it('takes the untracked portion below zero', () => {
    const plan = new StockPlan([product()], TODAY);
    plan.charge({ productId: 'p1', quantity: 3 }, { allowNegative: true });
    expect(plan.movements).toEqual([
      expect.objectContaining({
        bucketKind: 'PRODUCT_UNTRACKED',
        delta: -3,
        balanceAfter: -2,
        productBalanceAfter: -2,
      }),
    ]);
    expect(plan.touchedProducts.get('p1')).toEqual({
      quantity: -2,
      bumpVersion: true,
    });
  });

  it('takes a variant below zero', () => {
    const plan = new StockPlan(
      [
        product({
          hasVariants: true,
          quantity: 0,
          variants: [{ id: 'v1', name: 'M', quantity: 1, stockVersion: 2 }],
        }),
      ],
      TODAY,
    );
    plan.charge(
      { productId: 'p1', variantId: 'v1', quantity: 4 },
      { allowNegative: true },
    );
    expect(plan.movements).toEqual([
      expect.objectContaining({
        bucketKind: 'VARIANT',
        delta: -4,
        balanceAfter: -3,
      }),
    ]);
  });

  it('never takes a lot below zero: valid lots first (FEFO), the rest from the untracked portion', () => {
    const plan = new StockPlan(
      [
        product({
          quantity: 2,
          lots: [
            {
              id: 'l1',
              lotNumber: 'L1',
              quantity: 2,
              stockVersion: 0,
              expirationDate: d('2027-01-01'),
            },
          ],
        }),
      ],
      TODAY,
    );
    plan.charge({ productId: 'p1', quantity: 5 }, { allowNegative: true });
    expect(plan.movements).toEqual([
      expect.objectContaining({
        bucketKind: 'LOT',
        delta: -2,
        balanceAfter: 0,
      }),
      expect.objectContaining({
        bucketKind: 'PRODUCT_UNTRACKED',
        delta: -3,
        balanceAfter: -3,
      }),
    ]);
  });

  it('a product without stock tracking writes nothing', () => {
    const plan = new StockPlan([product({ useStock: false })], TODAY);
    plan.charge({ productId: 'p1', quantity: 5 }, { allowNegative: true });
    expect(plan.movements).toEqual([]);
  });

  it('a negative bucket recovers with any increase, even one that stays below zero', () => {
    const plan = new StockPlan(
      [
        product({ quantity: -2 }),
        product({
          id: 'p2',
          hasVariants: true,
          quantity: 0,
          variants: [{ id: 'v1', name: 'M', quantity: -5, stockVersion: 0 }],
        }),
      ],
      TODAY,
    );
    plan.apply({
      bucket: { kind: 'PRODUCT_UNTRACKED', productId: 'p1' },
      delta: 1,
    });
    plan.apply({
      bucket: { kind: 'VARIANT', productId: 'p2', variantId: 'v1' },
      delta: 2,
    });
    expect(plan.movements.map((m) => m.balanceAfter)).toEqual([-1, -3]);
    // A further decrease is still refused.
    expect(() =>
      plan.apply({
        bucket: { kind: 'PRODUCT_UNTRACKED', productId: 'p1' },
        delta: -1,
      }),
    ).toThrow(InsufficientStockError);
  });

  it('a stocked sibling variant sells while another variant is negative', () => {
    const plan = new StockPlan(
      [
        product({
          hasVariants: true,
          quantity: 0,
          variants: [
            { id: 'm', name: 'M', quantity: -5, stockVersion: 0 },
            { id: 'l', name: 'L', quantity: 1, stockVersion: 0 },
          ],
        }),
      ],
      TODAY,
    );
    plan.charge({ productId: 'p1', variantId: 'l', quantity: 1 });
    expect(plan.movements).toEqual([
      expect.objectContaining({ balanceAfter: 0, productBalanceAfter: -5 }),
    ]);
    expect(plan.sellable('p1', 'm')).toBe(0);
  });
});
