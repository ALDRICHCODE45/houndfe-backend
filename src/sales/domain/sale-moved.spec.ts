/**
 * move-sale / T2 (doc 79 §7) — a MOVED sale (the origin of a move) is
 * readable but read-only: every guard that refuses a CANCELED sale refuses
 * it too, with its own code `SALE_MOVED`; and it can never be cancelled,
 * charged or paid (those already require CONFIRMED).
 */
import { botCancelBlockReason } from './sale-cancel-eligibility';
import { Sale } from './sale.entity';
import { SaleMovedError } from './sale.errors';

const moved = () =>
  Sale.fromPersistence({
    id: 'sale-moved',
    userId: 'u1',
    status: 'MOVED',
    sellerUserId: 'seller-1',
    confirmedAt: new Date('2026-12-14T18:00:00.000Z'),
    dueDate: null,
    items: [],
    totalCents: 1000,
    paidCents: 1000,
    debtCents: 0,
    paymentStatus: 'PAID',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

const codeOf = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe('a MOVED sale is read-only', () => {
  it('refuses seller changes with SALE_MOVED', () => {
    const sale = moved();
    expect(() => sale.assignSeller('seller-2')).toThrow(SaleMovedError);
    expect(codeOf(() => sale.clearSeller())).toBe('SALE_MOVED');
    expect(sale.sellerUserId).toBe('seller-1');
  });

  it('cannot be cancelled (POS or bot)', () => {
    expect(codeOf(() => moved().cancel('OTHER' as never, {} as never))).toBe(
      'SALE_NOT_CANCELLABLE',
    );
    expect(
      botCancelBlockReason({
        status: 'MOVED',
        deliveryStatus: 'DELIVERED',
        hasActiveShipment: false,
      }),
    ).toBe('NOT_CONFIRMED');
  });
});
