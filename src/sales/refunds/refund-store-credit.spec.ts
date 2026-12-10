/**
 * bot-sale-cancel / T4 (S11; doc 74 §5.1, §13-11) — how a cancellation splits
 * the refund between store credit and the destination.
 */
import { planCancellationStoreCredit } from './refund-store-credit';

const plan = (
  over: Partial<Parameters<typeof planCancellationStoreCredit>[0]>,
) =>
  planCancellationStoreCredit({
    grossCents: 10000,
    storeCreditPaidCents: 0,
    deductionsCents: 0,
    destinationIsStoreCredit: false,
    hasCustomer: true,
    ...over,
  });

describe('planCancellationStoreCredit', () => {
  it('no store credit paid, bank destination: nothing to store credit', () => {
    expect(plan({})).toEqual({ restoreCents: 0, refundCreditCents: 0 });
  });

  it('the store credit part always comes back; a STORE_CREDIT destination takes the rest of the net', () => {
    expect(plan({ storeCreditPaidCents: 3000 })).toEqual({
      restoreCents: 3000,
      refundCreditCents: 0,
    });
    expect(
      plan({ storeCreditPaidCents: 3000, destinationIsStoreCredit: true }),
    ).toEqual({ restoreCents: 3000, refundCreditCents: 7000 });
  });

  it('deductions come out of the non-store-credit part first, then out of the store credit part', () => {
    expect(plan({ storeCreditPaidCents: 3000, deductionsCents: 7000 })).toEqual(
      { restoreCents: 3000, refundCreditCents: 0 },
    );
    expect(plan({ storeCreditPaidCents: 3000, deductionsCents: 8000 })).toEqual(
      { restoreCents: 2000, refundCreditCents: 0 },
    );
    expect(
      plan({
        storeCreditPaidCents: 10000,
        deductionsCents: 10000,
        destinationIsStoreCredit: true,
      }),
    ).toEqual({ restoreCents: 0, refundCreditCents: 0 });
  });

  it('without a customer nothing goes to store credit; inputs are clamped', () => {
    expect(
      plan({
        storeCreditPaidCents: 3000,
        destinationIsStoreCredit: true,
        hasCustomer: false,
      }),
    ).toEqual({ restoreCents: 0, refundCreditCents: 0 });
    expect(plan({ storeCreditPaidCents: 99999 })).toEqual({
      restoreCents: 10000,
      refundCreditCents: 0,
    });
  });
});
