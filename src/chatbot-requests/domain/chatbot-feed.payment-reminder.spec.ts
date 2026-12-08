/**
 * payment-reminders / T1 (S4) — the `sale.payment_reminder` feed item: type,
 * payload (exact v0.3 wire contract) and the ACK rules (never deferred, like
 * every sale item).
 */
import {
  buildPaymentReminderPayload,
  classifyOutcome,
  FEED_TYPE,
  hashFeedOutcome,
  isSaleFeedType,
  parseFeedOutcome,
} from './chatbot-feed';

const ATTEMPT = '0b8f5c0e-6d7a-4c1e-9a52-3f1d2b6a7c10';
const AT = '2026-12-10T16:20:00.000Z';
const DUE = new Date('2026-12-12T15:00:00.000Z');

describe('sale.payment_reminder feed item (S4)', () => {
  it('is a sale-level type', () => {
    expect(FEED_TYPE.paymentReminder).toBe('sale.payment_reminder');
    expect(isSaleFeedType('sale.payment_reminder')).toBe(true);
  });

  it('payload is exactly {saleId, folio, totalCents, dueAt, conversationRef, kind}', () => {
    expect(
      buildPaymentReminderPayload({
        saleId: 's1',
        folio: 'A-2612-000001',
        totalCents: 45000,
        dueAt: DUE,
        conversationRef: 'wa:5215512340000',
        kind: 'AFTER_ORDER',
      }),
    ).toStrictEqual({
      saleId: 's1',
      folio: 'A-2612-000001',
      totalCents: 45000,
      dueAt: '2026-12-12T15:00:00.000Z',
      conversationRef: 'wa:5215512340000',
      kind: 'AFTER_ORDER',
    });
  });

  it('a missing folio or chat is an explicit null; BEFORE_DUE kind', () => {
    expect(
      buildPaymentReminderPayload({
        saleId: 's1',
        folio: null,
        totalCents: 1,
        dueAt: DUE,
        conversationRef: null,
        kind: 'BEFORE_DUE',
      }),
    ).toStrictEqual({
      saleId: 's1',
      folio: null,
      totalCents: 1,
      dueAt: '2026-12-12T15:00:00.000Z',
      conversationRef: null,
      kind: 'BEFORE_DUE',
    });
  });

  describe('outcomes', () => {
    const fresh = {
      type: FEED_TYPE.paymentReminder,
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
      'refuses %s like every sale item',
      (outcome) => {
        const input = body(outcome);
        expect(classifyOutcome(fresh, input, hashFeedOutcome(input))).toBe(
          'OUTCOME_NOT_ALLOWED',
        );
      },
    );
  });
});
