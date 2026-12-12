/**
 * linked-customers / T14 (S6, doc 76 §9.7) — where each share of the store
 * credit paid for a cancelled sale goes. ONE pure plan for the cancellation
 * (execution) and its previews (the bot's REFUND_DESTINATION_REQUIRED and
 * the 202 refundPreview), so they always agree:
 *
 *   - own part             → the sale's customer (none: stays in the refund);
 *   - part of another sucursal whose customer exists → back to it (SOURCE);
 *   - part of another sucursal whose customer was DELETED → the sale's
 *     customer (OWN_CUSTOMER, no REVERSAL); without a sale customer it stays
 *     in the refund (NONE, the money refund as before);
 *   - the REFUND_CREDIT (STORE_CREDIT destination) needs the sale's customer.
 */
import { planCancellationRestore } from './store-credit-sources';

const own = (paymentId: string, amountCents: number) => ({
  paymentId,
  amountCents,
  source: null,
});
const cross = (paymentId: string, amountCents: number, tenantId = 't-c') => ({
  paymentId,
  amountCents,
  source: { tenantId, customerId: `c-${tenantId}` },
});

const base = {
  deductionsCents: 0,
  destinationIsStoreCredit: false,
  sourceExists: () => true,
};

describe('planCancellationRestore', () => {
  it('own + cross with the sale customer: own → OWN_CUSTOMER, cross → SOURCE; everything store-credited', () => {
    const plan = planCancellationRestore({
      ...base,
      parts: [own('p1', 500), cross('p2', 2500)],
      grossCents: 3000,
      hasCustomer: true,
    });
    expect(
      plan.shares.map((s) => [s.part.paymentId, s.restoreCents, s.target]),
    ).toEqual([
      ['p1', 500, 'OWN_CUSTOMER'],
      ['p2', 2500, 'SOURCE'],
    ]);
    expect(plan.refundCreditCents).toBe(0);
    expect(plan.storeCreditedCents).toBe(3000);
  });

  it('deleted source customer with the sale customer → OWN_CUSTOMER (still store-credited, no money refund)', () => {
    const plan = planCancellationRestore({
      ...base,
      parts: [cross('p2', 2500)],
      grossCents: 3000,
      hasCustomer: true,
      sourceExists: () => false,
    });
    expect(plan.shares.map((s) => s.target)).toEqual(['OWN_CUSTOMER']);
    expect(plan.storeCreditedCents).toBe(2500);
  });

  it('no sale customer: own part and a deleted source stay in the refund (NONE); a live source still goes back', () => {
    const plan = planCancellationRestore({
      ...base,
      parts: [
        own('p1', 500),
        cross('p2', 1000, 't-c'),
        cross('p3', 700, 't-s'),
      ],
      grossCents: 3000,
      hasCustomer: false,
      destinationIsStoreCredit: true,
      sourceExists: (s) => s.tenantId === 't-c',
    });
    expect(
      plan.shares.map((s) => [s.part.paymentId, s.restoreCents, s.target]),
    ).toEqual([
      ['p1', 500, 'NONE'],
      ['p2', 1000, 'SOURCE'],
      ['p3', 700, 'NONE'],
    ]);
    expect(plan.refundCreditCents).toBe(0);
    expect(plan.storeCreditedCents).toBe(1000);
  });

  it('only own parts: same totals as planCancellationStoreCredit (with and without customer)', () => {
    const withCustomer = planCancellationRestore({
      ...base,
      parts: [own('p1', 3000)],
      grossCents: 10000,
      deductionsCents: 8000,
      destinationIsStoreCredit: true,
      hasCustomer: true,
    });
    // deductions: 7000 out of the money part, 1000 out of store credit
    expect(withCustomer.shares[0].restoreCents).toBe(2000);
    expect(withCustomer.refundCreditCents).toBe(0);
    expect(withCustomer.storeCreditedCents).toBe(2000);

    const without = planCancellationRestore({
      ...base,
      parts: [own('p1', 3000)],
      grossCents: 10000,
      hasCustomer: false,
    });
    expect(without.storeCreditedCents).toBe(0);
  });

  it('a STORE_CREDIT destination takes the rest of the net for the sale customer', () => {
    const plan = planCancellationRestore({
      ...base,
      parts: [cross('p2', 1000)],
      grossCents: 3000,
      deductionsCents: 500,
      destinationIsStoreCredit: true,
      hasCustomer: true,
    });
    expect(plan.shares[0]).toMatchObject({
      restoreCents: 1000,
      target: 'SOURCE',
    });
    expect(plan.refundCreditCents).toBe(1500);
    expect(plan.storeCreditedCents).toBe(2500);
  });

  it('a zero share is NONE whatever its source (nothing to write)', () => {
    const plan = planCancellationRestore({
      ...base,
      parts: [cross('p2', 1000)],
      grossCents: 1000,
      deductionsCents: 1000,
      hasCustomer: true,
    });
    expect(plan.shares[0]).toMatchObject({ restoreCents: 0, target: 'NONE' });
    expect(plan.storeCreditedCents).toBe(0);
  });
});
