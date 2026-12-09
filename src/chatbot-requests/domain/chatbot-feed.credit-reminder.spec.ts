/**
 * customer-credit / T2 (S8) — the `customer.credit_reminder` feed item: a
 * CUSTOMER-level item (no request, sale or backorder subject), its payload and
 * the ACK rules (never deferred, like the sale-level reminders).
 */
import {
  buildCreditReminderPayload,
  classifyOutcome,
  FEED_TYPE,
  hashFeedOutcome,
  isCustomerFeedType,
  isSaleFeedType,
  parseFeedOutcome,
} from './chatbot-feed';

const ATTEMPT = '0b8f5c0e-6d7a-4c1e-9a52-3f1d2b6a7c10';
const AT = '2026-12-10T16:20:00.000Z';

describe('customer.credit_reminder feed item (S8)', () => {
  it('is a customer-level type, not a sale one', () => {
    expect(FEED_TYPE.creditReminder).toBe('customer.credit_reminder');
    expect(isCustomerFeedType('customer.credit_reminder')).toBe(true);
    expect(isSaleFeedType('customer.credit_reminder')).toBe(false);
    expect(isCustomerFeedType('sale.payment_reminder')).toBe(false);
  });

  it('payload: customer, phone, chat, branch, stages, every open sale and totals', () => {
    expect(
      buildCreditReminderPayload({
        customerId: 'c-1',
        customerFirstName: 'Ana',
        customerName: 'Ana López',
        phoneCountryCode: '52',
        phone: '5512345678',
        conversationRef: null,
        branchName: 'CEDIS',
        reminderKey: '2026-12-12:-3',
        asOf: '2026-12-09',
        stages: [{ dueDate: '2026-12-12', offsetDays: -3 }],
        sales: [
          {
            saleId: 's-1',
            folio: 'A-1',
            openDebtCents: 1000,
            dueDate: '2026-12-12',
            overdue: false,
          },
        ],
        totalOpenDebtCents: 1000,
        overdueDebtCents: 0,
      }),
    ).toStrictEqual({
      customerId: 'c-1',
      customerFirstName: 'Ana',
      customerName: 'Ana López',
      phoneCountryCode: '52',
      phone: '5512345678',
      conversationRef: null,
      branchName: 'CEDIS',
      reminderKey: '2026-12-12:-3',
      asOf: '2026-12-09',
      stages: [{ dueDate: '2026-12-12', offsetDays: -3 }],
      sales: [
        {
          saleId: 's-1',
          folio: 'A-1',
          openDebtCents: 1000,
          dueDate: '2026-12-12',
          overdue: false,
        },
      ],
      salesCount: 1,
      totalOpenDebtCents: 1000,
      overdueDebtCents: 0,
    });
  });

  describe('outcomes', () => {
    const fresh = {
      type: FEED_TYPE.creditReminder,
      attemptId: null,
      evidenceHash: null,
      ackedAt: null,
    };
    const body = (outcome: string) =>
      parseFeedOutcome({
        attemptId: ATTEMPT,
        outcome,
        ...(outcome === 'PROVIDER_ACCEPTED'
          ? { providerMessageId: 'wamid.1', attemptedAt: AT }
          : outcome === 'STALE'
            ? {}
            : { attemptedAt: AT }),
      });

    it.each(['PROVIDER_ACCEPTED', 'DELIVERY_UNKNOWN', 'STALE'])(
      'accepts %s',
      (outcome) => {
        const input = body(outcome);
        expect(classifyOutcome(fresh, input, hashFeedOutcome(input))).toBe(
          'APPLY',
        );
      },
    );

    it.each(['DEFERRED_WINDOW_CLOSED', 'DEFERRED_HUMAN_SESSION'])(
      'refuses %s (a late reminder is useless; it goes by template)',
      (outcome) => {
        const input = body(outcome);
        expect(classifyOutcome(fresh, input, hashFeedOutcome(input))).toBe(
          'OUTCOME_NOT_ALLOWED',
        );
      },
    );
  });
});
