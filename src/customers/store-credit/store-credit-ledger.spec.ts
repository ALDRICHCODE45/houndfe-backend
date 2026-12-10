/**
 * bot-sale-cancel / T4 (S11; doc 74 §8.1) — the public movement kinds and the
 * insufficient-balance error shape.
 */
import { movementKind, storeCreditInsufficient } from './store-credit-ledger';

describe('store credit ledger', () => {
  it('maps the stored type to the doc 74 kind (manual by sign)', () => {
    expect(movementKind('REFUND_CREDIT', 100)).toBe('REFUND_CREDIT');
    expect(movementKind('SALE_CANCEL_RESTORE', 100)).toBe(
      'SALE_PAYMENT_RETURN',
    );
    expect(movementKind('SALE_DEBIT', -100)).toBe('SALE_PAYMENT');
    expect(movementKind('MANUAL_ADJUST', 100)).toBe('MANUAL_ADD');
    expect(movementKind('MANUAL_ADJUST', -100)).toBe('MANUAL_SUBTRACT');
    expect(movementKind('PAYOUT_TO_TRANSFER', -100)).toBe('PAYOUT');
  });

  it('STORE_CREDIT_INSUFFICIENT carries availableCents at the root and under details', () => {
    const error = storeCreditInsufficient(4200);
    expect(error.code).toBe('STORE_CREDIT_INSUFFICIENT');
    expect(error.details).toEqual({
      availableCents: 4200,
      details: { availableCents: 4200 },
    });
  });
});
