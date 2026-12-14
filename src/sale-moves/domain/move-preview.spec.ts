import {
  customerTarget,
  lineNetCents,
  nextFolioPeek,
  paymentMethodOptions,
  projectStock,
  tillStatus,
} from './move-preview';

describe('lineNetCents', () => {
  it('unit × quantity (unit price is already after a line discount)', () => {
    expect(
      lineNetCents({
        quantity: 2,
        unitPriceCents: 25000,
        discountAmountCents: 5000,
        prePriceCentsBeforeDiscount: 27500,
        promotionId: null,
      }),
    ).toBe(50000);
  });

  it('a buy-X-get-Y reward line subtracts its reward', () => {
    expect(
      lineNetCents({
        quantity: 3,
        unitPriceCents: 1000,
        discountAmountCents: 1000,
        prePriceCentsBeforeDiscount: 1000,
        promotionId: 'promo',
      }),
    ).toBe(2000);
  });
});

describe('projectStock', () => {
  it('stock after, cumulative per target product / variant; negative warns', () => {
    expect(
      projectStock([
        { key: 'p1|', onHand: 1, quantity: 2 },
        { key: 'p2|v1', onHand: 10, quantity: 3 },
        { key: 'p1|', onHand: 1, quantity: 1 },
        { key: null, onHand: null, quantity: 4 },
        { key: 'p3|', onHand: null, quantity: 4 },
      ]),
    ).toEqual([
      { stockOnHand: 1, stockAfter: -1, negativeWarning: true },
      { stockOnHand: 10, stockAfter: 7, negativeWarning: false },
      { stockOnHand: 1, stockAfter: -2, negativeWarning: true },
      null,
      { stockOnHand: null, stockAfter: null, negativeWarning: false },
    ]);
  });

  it('exactly zero after is not a warning', () => {
    expect(projectStock([{ key: 'p|', onHand: 2, quantity: 2 }])).toEqual([
      { stockOnHand: 2, stockAfter: 0, negativeWarning: false },
    ]);
  });
});

describe('paymentMethodOptions (doc 79 §3, S8)', () => {
  const catalog = [
    { id: 'm-clip', name: 'Clip', category: 'CARD_DEBIT' as const },
    { id: 'm-evo', name: 'Terminal EVO', category: 'CARD_DEBIT' as const },
    { id: 'm-spei', name: 'SPEI', category: 'TRANSFER' as const },
    { id: 'm-cc', name: 'Terminal EVO', category: 'CARD_CREDIT' as const },
  ];

  it('cash maps to cash: no options', () => {
    expect(paymentMethodOptions('CASH', null, catalog)).toBeUndefined();
  });

  it('every active method of the same type; suggested by the same name', () => {
    expect(
      paymentMethodOptions('CARD_DEBIT', ' terminal evo ', catalog),
    ).toEqual([
      {
        paymentMethodId: 'm-clip',
        name: 'Clip',
        type: 'CARD_DEBIT',
        suggested: false,
      },
      {
        paymentMethodId: 'm-evo',
        name: 'Terminal EVO',
        type: 'CARD_DEBIT',
        suggested: true,
      },
    ]);
  });

  it('no same name → the first of the same type is suggested', () => {
    expect(
      paymentMethodOptions('CARD_DEBIT', 'Banorte', catalog)?.map(
        (o) => o.suggested,
      ),
    ).toEqual([true, false]);
    expect(
      paymentMethodOptions('TRANSFER', null, catalog)?.map((o) => [
        o.paymentMethodId,
        o.suggested,
      ]),
    ).toEqual([['m-spei', true]]);
  });

  it('no compatible method in the target → empty list', () => {
    expect(paymentMethodOptions('VOUCHER', 'Vales', catalog)).toEqual([]);
  });
});

describe('customerTarget (doc 79 §3: doc 76 link, duplicate-check candidates)', () => {
  const candidate = (over: Record<string, unknown> = {}) => ({
    customerId: 'c-norte-2',
    customerName: 'Roberto P.',
    branchName: 'Norte',
    matchedBy: ['PHONE' as const],
    access: 'EDIT' as const,
    linkable: true,
    decision: null,
    matchToken: 'tok',
    ...over,
  });

  it('NONE without a customer', () => {
    expect(customerTarget(null, null, [])).toEqual({
      status: 'NONE',
      targetCustomerId: null,
      name: null,
      options: [],
      candidates: [],
    });
  });

  it('LINKED → the linked target customer (no candidates)', () => {
    expect(
      customerTarget({ name: 'Roberto Pérez' }, { customerId: 'c-norte' }, [
        candidate(),
      ]),
    ).toEqual({
      status: 'LINKED',
      targetCustomerId: 'c-norte',
      name: 'Roberto Pérez',
      options: ['LINKED', 'NO_CUSTOMER'],
      candidates: [],
    });
  });

  it('NOT_LINKED without candidates → COPY or NO_CUSTOMER', () => {
    expect(customerTarget({ name: 'Ana' }, null, [])).toEqual({
      status: 'NOT_LINKED',
      targetCustomerId: null,
      name: 'Ana',
      options: ['COPY', 'NO_CUSTOMER'],
      candidates: [],
    });
  });

  it('NOT_LINKED with a linkable, readable candidate → LINK_EXISTING first', () => {
    const view = customerTarget({ name: 'Roberto Pérez' }, null, [candidate()]);
    expect(view.options).toEqual(['LINK_EXISTING', 'COPY', 'NO_CUSTOMER']);
    expect(view.candidates).toEqual([candidate()]);
  });

  it('candidates that cannot be linked (no access there, or a group conflict) are shown but offer no LINK_EXISTING', () => {
    const view = customerTarget({ name: 'Roberto Pérez' }, null, [
      candidate({ customerId: null, access: 'NONE' }),
      candidate({ linkable: false, linkReason: 'GROUP_CONFLICT' }),
    ]);
    expect(view.options).toEqual(['COPY', 'NO_CUSTOMER']);
    expect(view.candidates).toHaveLength(2);
  });
});

describe('nextFolioPeek (same format as the sale folio allocation)', () => {
  const now = new Date('2026-12-14T18:00:00Z');
  it('the next number of the current UTC period, without allocating', () => {
    expect(nextFolioPeek(44, now)).toBe('A-202612-000045');
  });
  it('no counter yet → 000001', () => {
    expect(nextFolioPeek(null, now)).toBe('A-202612-000001');
  });
  it('uses the UTC month', () => {
    expect(nextFolioPeek(0, new Date('2027-01-01T05:00:00Z'))).toBe(
      'A-202701-000001',
    );
  });
});

describe('tillStatus', () => {
  it('OPEN only when open and not frozen; anything else is CLOSED', () => {
    expect(tillStatus({ status: 'OPEN', frozenAt: null })).toBe('OPEN');
    expect(tillStatus({ status: 'OPEN', frozenAt: new Date() })).toBe('CLOSED');
    expect(tillStatus({ status: 'COUNTING', frozenAt: new Date() })).toBe(
      'CLOSED',
    );
    expect(tillStatus({ status: 'SUBMITTED', frozenAt: new Date() })).toBe(
      'CLOSED',
    );
    expect(tillStatus({ status: 'CLOSED', frozenAt: new Date() })).toBe(
      'CLOSED',
    );
  });
});
