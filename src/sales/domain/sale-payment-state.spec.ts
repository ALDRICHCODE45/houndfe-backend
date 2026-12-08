/**
 * payment-reminders / T1 (S5) — `paymentState` of the bot reads (checkout
 * status, order history). Precedence: CANCELED > PAID > PARTIALLY_PAID >
 * RECEIPT_PENDING > PENDING.
 */
import { salePaymentState, type SalePaymentFacts } from './sale-payment-state';

const facts = (
  overrides: Partial<SalePaymentFacts> = {},
): SalePaymentFacts => ({
  status: 'CONFIRMED',
  paymentStatus: 'CREDIT',
  paidCents: 0,
  pendingReceipt: false,
  ...overrides,
});

describe('salePaymentState (S5)', () => {
  it('PENDING: confirmed, unpaid, no pending receipt', () => {
    expect(salePaymentState(facts())).toBe('PENDING');
  });

  it('RECEIPT_PENDING: unpaid with a PENDING receipt', () => {
    expect(salePaymentState(facts({ pendingReceipt: true }))).toBe(
      'RECEIPT_PENDING',
    );
  });

  it('PARTIALLY_PAID beats RECEIPT_PENDING', () => {
    expect(
      salePaymentState(
        facts({
          paymentStatus: 'PARTIAL',
          paidCents: 10,
          pendingReceipt: true,
        }),
      ),
    ).toBe('PARTIALLY_PAID');
    // Paid cents without a PARTIAL status still count as a partial payment.
    expect(salePaymentState(facts({ paidCents: 1 }))).toBe('PARTIALLY_PAID');
  });

  it('PAID beats PARTIALLY_PAID and RECEIPT_PENDING', () => {
    expect(
      salePaymentState(
        facts({ paymentStatus: 'PAID', paidCents: 100, pendingReceipt: true }),
      ),
    ).toBe('PAID');
  });

  it('CANCELED beats everything', () => {
    expect(
      salePaymentState(
        facts({
          status: 'CANCELED',
          paymentStatus: 'PAID',
          paidCents: 100,
          pendingReceipt: true,
        }),
      ),
    ).toBe('CANCELED');
    expect(salePaymentState(facts({ status: 'CANCELED' }))).toBe('CANCELED');
  });
});
