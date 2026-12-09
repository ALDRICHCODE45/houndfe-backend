/**
 * restock-backorder / T5b + reserved-stock / T2 (S6) — the advisory add-item
 * warning: deferred-sale holds are explained first (the only reservation a
 * manager approval can release), then backorder holds; `null` when stock
 * covers the request or no single reservation kind would.
 */
import { reservedStockWarning } from './stock-warning';

describe('reservedStockWarning', () => {
  const short = { available: false, currentStock: 2 };

  it('is null when the stock covers the request or stock is not tracked', () => {
    expect(reservedStockWarning({ available: true, currentStock: 5 }, 3)).toBe(
      null,
    );
    expect(
      reservedStockWarning({ available: false, currentStock: null }, 3),
    ).toBe(null);
  });

  it('explains deferred-sale holds when they cover the request', () => {
    expect(
      reservedStockWarning(
        { ...short, reservedForDeferredSales: 3, reservedForBackorders: 9 },
        5,
      ),
    ).toEqual({
      code: 'STOCK_RESERVED_FOR_DEFERRED_SALE',
      available: 2,
      reservedForDeferredSales: 3,
    });
  });

  it('falls back to backorder holds when deferred holds alone do not cover it', () => {
    expect(
      reservedStockWarning(
        { ...short, reservedForDeferredSales: 1, reservedForBackorders: 3 },
        5,
      ),
    ).toEqual({
      code: 'STOCK_RESERVED_FOR_BACKORDER',
      available: 2,
      reserved: 3,
    });
  });

  it('is null when no single reservation kind covers the request', () => {
    expect(
      reservedStockWarning(
        { ...short, reservedForDeferredSales: 2, reservedForBackorders: 2 },
        5,
      ),
    ).toBe(null);
  });
});
