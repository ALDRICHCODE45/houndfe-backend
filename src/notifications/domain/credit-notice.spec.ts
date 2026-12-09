import {
  CREDIT_BOT_OVER_LIMIT_NOTICE,
  CREDIT_NOTICE_GRANTS,
  CREDIT_OVERDUE_NOTICE,
  asCreditNotice,
  creditBotOverLimitDedupKey,
  creditNoticeText,
  creditOverdueDedupKey,
  isCreditNoticeType,
} from './credit-notice';

describe('customer credit notices (customer-credit T2, S6/S7)', () => {
  const overdue = {
    type: 'credit.overdue',
    customerId: 'c-1',
    customerName: 'Ana López',
    day: '2026-12-10',
    openDebtCents: 125000,
    overdueDebtCents: 30000,
    overdueCount: 2,
    dedupKey: 'credit-overdue:c-1:2026-12-10',
  };
  const bot = {
    type: 'credit.bot_over_limit',
    customerId: 'c-1',
    customerName: 'Ana López',
    saleId: 's-1',
    saleFolio: 'A-2612-000003',
    reasons: ['OVER_LIMIT', 'OVERDUE'],
    limitCents: 100000,
    openDebtCents: 125000,
    requestedCents: 45000,
    overdueDebtCents: 30000,
    dedupKey: 'credit-bot-over-limit:s-1',
  };

  it('uses the contracted string types', () => {
    expect(CREDIT_OVERDUE_NOTICE).toBe('credit.overdue');
    expect(CREDIT_BOT_OVER_LIMIT_NOTICE).toBe('credit.bot_over_limit');
    expect(isCreditNoticeType('credit.overdue')).toBe(true);
    expect(isCreditNoticeType('TRANSFER_SENT')).toBe(false);
  });

  it('recognises its own payloads and ignores other notices', () => {
    expect(asCreditNotice(overdue)).toEqual(overdue);
    expect(asCreditNotice(bot)).toEqual(bot);
    expect(asCreditNotice({ type: 'TRANSFER_SENT' })).toBeNull();
    expect(asCreditNotice(null)).toBeNull();
  });

  it('rejects a malformed credit payload (poison row)', () => {
    expect(() =>
      asCreditNotice({ ...overdue, overdueDebtCents: '300' }),
    ).toThrow('malformed credit notice payload');
    expect(() => asCreditNotice({ ...bot, reasons: ['NOPE'] })).toThrow(
      'malformed credit notice payload',
    );
  });

  it('both go to read:CustomerCredit holders', () => {
    expect(CREDIT_NOTICE_GRANTS).toEqual([['read', 'CustomerCredit']]);
  });

  it('one overdue notice per customer and local day; one bot notice per sale', () => {
    expect(creditOverdueDedupKey('c-1', '2026-12-10')).toBe(
      'credit-overdue:c-1:2026-12-10',
    );
    expect(creditBotOverLimitDedupKey('s-1')).toBe('credit-bot-over-limit:s-1');
  });

  it('title / body of each notice; odd payloads read as empty parts', () => {
    expect(creditNoticeText(CREDIT_OVERDUE_NOTICE, overdue)).toEqual({
      title: 'Cliente con deuda vencida',
      body: 'Ana López · Vencido $300.00 · Debe $1,250.00',
    });
    expect(creditNoticeText(CREDIT_BOT_OVER_LIMIT_NOTICE, bot)).toEqual({
      title: 'Venta del bot fuera del crédito del cliente',
      body: 'Ana López · Venta A-2612-000003 · Sobre el límite ($1,000.00), deuda vencida',
    });
    expect(
      creditNoticeText(CREDIT_BOT_OVER_LIMIT_NOTICE, {
        ...bot,
        reasons: ['CREDIT_DISABLED'],
      }).body,
    ).toBe('Ana López · Venta A-2612-000003 · Cliente sin crédito');
    expect(creditNoticeText(CREDIT_OVERDUE_NOTICE, {})).toEqual({
      title: 'Cliente con deuda vencida',
      body: '',
    });
  });
});
