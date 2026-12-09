import {
  hashReceivingBody,
  parseGoodsReceiptListQuery,
  parseCloseOrderInput,
  parsePaymentInput,
  parseReceiptInput,
  parseReceivingSettingsInput,
  parseReverseReceiptInput,
  receivingErrorEnvelope,
  ReceivingContractError,
} from './receiving-contract';

const supplierId = '9047b853-5591-4a30-baeb-b8f91e8b8dae';
const productId = '50000000-0000-4000-8000-000000000001';
const line = (extra: Record<string, unknown> = {}) => ({
  productId,
  quantity: 2,
  unitCost: { amount: '125.50', taxBasis: 'EXCLUDES_TAX' },
  ...extra,
});
const body = (extra: Record<string, unknown> = {}) => ({
  supplierId,
  payment: { status: 'PAID' },
  lines: [line()],
  ...extra,
});
const code = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return receivingErrorEnvelope(error).error;
  }
  return null;
};

describe('receiving contract parsers (doc 69 §3)', () => {
  it('fills optional members with null and normalizes text', () => {
    expect(
      parseReceiptInput(
        body({
          note: '  ',
          supplierInvoiceNumber: ' FAC-1 ',
          receivedAt: '2026-12-09T10:00:00-06:00',
        }),
      ),
    ).toEqual({
      orderId: null,
      supplierId,
      supplierInvoiceNumber: 'FAC-1',
      receivedAt: '2026-12-09T16:00:00.000Z',
      note: null,
      costPolicy: null,
      payment: { status: 'PAID', dueDate: null },
      lines: [
        {
          orderLineId: null,
          productId,
          variantId: null,
          quantity: 2,
          unitCost: { amount: '125.50', taxBasis: 'EXCLUDES_TAX' },
          costPolicy: null,
          overReceiptNote: null,
          lots: null,
        },
      ],
    });
  });

  it('requires a supplier, payment status and at least one line', () => {
    const noSupplier: Record<string, unknown> = body();
    delete noSupplier.supplierId;
    expect(code(() => parseReceiptInput(noSupplier))).toBe('MALFORMED');
    expect(code(() => parseReceiptInput(body({ payment: {} })))).toBe(
      'MALFORMED',
    );
    expect(code(() => parseReceiptInput(body({ lines: [] })))).toBe(
      'MALFORMED',
    );
    expect(code(() => parseReceiptInput(body({ extra: 1 })))).toBe('MALFORMED');
  });

  it.each([
    // bulk-selling / T3: up to 3 decimals parse (bulk products, decided by
    // the command); a 4th decimal never does.
    [1.2345, 'RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED'],
    ['2.2501', 'RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED'],
    [0, 'RECEIPT_QUANTITY_INVALID'],
    [-3, 'RECEIPT_QUANTITY_INVALID'],
    ['abc', 'MALFORMED'],
    [null, 'MALFORMED'],
  ])('quantity %p → %s', (quantity, error) => {
    expect(
      code(() => parseReceiptInput(body({ lines: [line({ quantity })] }))),
    ).toBe(error);
  });

  it('accepts whole quantities as numbers or strings', () => {
    expect(
      parseReceiptInput(body({ lines: [line({ quantity: '6' })] })).lines[0]
        .quantity,
    ).toBe(6);
  });

  it('bulk-selling / T3 — parses up to 3 decimals (the command decides per product)', () => {
    for (const [quantity, parsed] of [
      [1.5, 1.5],
      ['2.25', 2.25],
      ['1.250', 1.25],
      [0.001, 0.001],
    ] as const)
      expect(
        parseReceiptInput(body({ lines: [line({ quantity })] })).lines[0]
          .quantity,
      ).toBe(parsed);
  });

  it('validates lots: dates, duplicates and decimal quantities', () => {
    const lot = (extra: Record<string, unknown> = {}) => ({
      lotNumber: 'L1',
      expirationDate: '2027-06-30',
      quantity: 2,
      ...extra,
    });
    const parsed = parseReceiptInput(
      body({ lines: [line({ lots: [lot({ lotNumber: ' L1 ' })] })] }),
    );
    expect(parsed.lines[0].lots).toEqual([
      {
        lotNumber: 'L1',
        expirationDate: '2027-06-30',
        manufactureDate: null,
        quantity: 2,
      },
    ]);
    expect(
      code(() =>
        parseReceiptInput(
          body({
            lines: [line({ lots: [lot({ expirationDate: '2027-02-30' })] })],
          }),
        ),
      ),
    ).toBe('MALFORMED');
    expect(
      code(() =>
        parseReceiptInput(
          body({
            lines: [line({ lots: [lot({ expirationDate: undefined })] })],
          }),
        ),
      ),
    ).toBe('MALFORMED');
    expect(
      code(() =>
        parseReceiptInput(body({ lines: [line({ lots: [lot(), lot()] })] })),
      ),
    ).toBe('MALFORMED');
    expect(
      code(() =>
        parseReceiptInput(
          body({ lines: [line({ lots: [lot({ quantity: 0.5001 })] })] }),
        ),
      ),
    ).toBe('RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED');
  });

  it('drops dueDate unless OWED; rejects repeated order lines', () => {
    expect(
      parseReceiptInput(
        body({ payment: { status: 'PAID', dueDate: '2026-12-24' } }),
      ).payment,
    ).toEqual({ status: 'PAID', dueDate: null });
    const orderLineId = '50000000-0000-4000-8000-000000000009';
    expect(
      code(() =>
        parseReceiptInput(
          body({ lines: [line({ orderLineId }), line({ orderLineId })] }),
        ),
      ),
    ).toBe('MALFORMED');
  });

  it('parses payment, close and settings bodies strictly', () => {
    expect(
      parsePaymentInput({
        expectedVersion: 2,
        status: 'OWED',
        dueDate: '2027-01-15',
      }),
    ).toEqual({ expectedVersion: 2, status: 'OWED', dueDate: '2027-01-15' });
    // Omitted keeps the current date (undefined), null clears, PAID clears.
    expect(
      parsePaymentInput({ expectedVersion: 2, status: 'OWED' }).dueDate,
    ).toBeUndefined();
    expect(
      parsePaymentInput({ expectedVersion: 2, status: 'OWED', dueDate: null })
        .dueDate,
    ).toBeNull();
    expect(
      parsePaymentInput({
        expectedVersion: 2,
        status: 'PAID',
        dueDate: '2027-01-15',
      }).dueDate,
    ).toBeNull();
    expect(
      code(() =>
        parseReceivingSettingsInput({
          folioPrefix: 'C',
          nextFolioNumber: 1,
          overReceiptPolicy: 'BLOCK',
          overReceiptTolerancePercent: 0,
          defaultCostPolicy: 'KEEP',
          version: 1,
        }),
      ),
    ).toBe('MALFORMED');
    expect(parseCloseOrderInput({ expectedVersion: 3, reason: ' x ' })).toEqual(
      {
        expectedVersion: 3,
        reason: 'x',
        lineIds: null,
      },
    );
    expect(
      code(() => parseCloseOrderInput({ expectedVersion: 3, reason: ' ' })),
    ).toBe('MALFORMED');
    const settings = {
      folioPrefix: 'C',
      nextFolioNumber: 3036,
      overReceiptPolicy: 'ALLOW_WITH_TOLERANCE',
      overReceiptTolerancePercent: 10,
      defaultCostPolicy: 'WEIGHTED_AVERAGE',
      expectedVersion: 1,
    };
    expect(parseReceivingSettingsInput(settings)).toEqual(settings);
    expect(
      code(() =>
        parseReceivingSettingsInput({ ...settings, nextFolioNumber: 0 }),
      ),
    ).toBe('MALFORMED');
    expect(
      code(() =>
        parseReceivingSettingsInput({ ...settings, folioPrefix: 'C 1' }),
      ),
    ).toBe('MALFORMED');
    // folio = prefix + number: a trailing digit would make folios ambiguous
    // ("C3" + 1 = "C" + 31).
    for (const folioPrefix of ['C3', '3', 'A-0', 'C3 '])
      expect(
        code(() => parseReceivingSettingsInput({ ...settings, folioPrefix })),
      ).toBe('MALFORMED');
    for (const folioPrefix of ['', 'C', 'C3-', 'A1B'])
      expect(
        parseReceivingSettingsInput({ ...settings, folioPrefix }).folioPrefix,
      ).toBe(folioPrefix);
  });

  it('parses the reverse body strictly (doc 69 §3.2)', () => {
    expect(
      parseReverseReceiptInput({ expectedVersion: 3, reason: '  Devolución ' }),
    ).toEqual({ expectedVersion: 3, reason: 'Devolución' });
    for (const bad of [
      undefined,
      null,
      [],
      {},
      { expectedVersion: 3 },
      { reason: 'x' },
      { expectedVersion: 0, reason: 'x' },
      { expectedVersion: 1.5, reason: 'x' },
      { expectedVersion: '3', reason: 'x' },
      { expectedVersion: 3, reason: '   ' },
      { expectedVersion: 3, reason: 'x'.repeat(501) },
      { expectedVersion: 3, reason: 7 },
      { expectedVersion: 3, reason: 'x', lineIds: [] },
    ])
      expect(code(() => parseReverseReceiptInput(bad))).toBe('MALFORMED');
    expect(
      parseReverseReceiptInput({ expectedVersion: 3, reason: 'x'.repeat(500) })
        .reason,
    ).toHaveLength(500);
  });

  it('hashes the parsed body so key reuse with another body is detected', () => {
    expect(hashReceivingBody(parseReceiptInput(body()))).toBe(
      hashReceivingBody(parseReceiptInput(body())),
    );
    expect(hashReceivingBody(parseReceiptInput(body()))).not.toBe(
      hashReceivingBody(parseReceiptInput(body({ note: 'x' }))),
    );
  });

  it('maps unknown failures to INTERNAL_ERROR and keeps doc 69 status codes', () => {
    expect(receivingErrorEnvelope(new Error('x'))).toEqual({
      statusCode: 500,
      error: 'INTERNAL_ERROR',
    });
    expect(
      receivingErrorEnvelope(
        new ReceivingContractError('LOT_EXPIRATION_MISMATCH'),
      ),
    ).toEqual({ statusCode: 409, error: 'LOT_EXPIRATION_MISMATCH' });
    expect(
      receivingErrorEnvelope(
        new ReceivingContractError('ORDER_SUPPLIER_MISMATCH'),
      ),
    ).toEqual({ statusCode: 400, error: 'ORDER_SUPPLIER_MISMATCH' });
  });

  it('carries details.shortages for RECEIPT_STOCK_CONSUMED (T2)', () => {
    const shortages = [
      {
        productId: 'p',
        variantId: null,
        lotId: 'l',
        required: 4,
        available: 1,
        quantityScale: 1,
        displayUnit: null,
        requiredDisplay: '4',
        availableDisplay: '1',
      },
    ];
    expect(
      receivingErrorEnvelope(
        new ReceivingContractError('RECEIPT_STOCK_CONSUMED', { shortages }),
      ),
    ).toEqual({
      statusCode: 409,
      error: 'RECEIPT_STOCK_CONSUMED',
      details: { shortages },
    });
  });

  it('parses the list query: defaults, bounds and date order', () => {
    expect(parseGoodsReceiptListQuery({})).toEqual({ page: 1, limit: 25 });
    expect(
      parseGoodsReceiptListQuery({
        page: '2',
        limit: '100',
        paymentStatus: 'OWED',
        from: '2026-12-01',
        to: '2026-12-31',
      }),
    ).toEqual({
      page: 2,
      limit: 100,
      paymentStatus: 'OWED',
      from: '2026-12-01',
      to: '2026-12-31',
    });
    // VOID (a reversed OWED receipt) is a list filter, never a command value.
    expect(parseGoodsReceiptListQuery({ paymentStatus: 'VOID' })).toEqual({
      page: 1,
      limit: 25,
      paymentStatus: 'VOID',
    });
    expect(
      code(() => parsePaymentInput({ expectedVersion: 2, status: 'VOID' })),
    ).toBe('MALFORMED');
    expect(
      code(() => parseReceiptInput(body({ payment: { status: 'VOID' } }))),
    ).toBe('MALFORMED');
    for (const query of [
      { paymentStatus: 'void' },
      { limit: '101' },
      { page: '0' },
      { from: '2026-12-31', to: '2026-12-01' },
      { status: 'OTHER' },
      { limit: ['1', '2'] },
    ])
      expect(code(() => parseGoodsReceiptListQuery(query))).toBe('MALFORMED');
  });
});
