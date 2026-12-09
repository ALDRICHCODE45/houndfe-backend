import {
  parseTransferCancelInput,
  parseTransferDraftInput,
  parseTransferListQuery,
  parseTransferSettingsInput,
  transferErrorEnvelope,
  TransferContractError,
} from './transfer-contract';

const P = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222';
const D = '33333333-3333-4333-8333-333333333333';
const L = '44444444-4444-4444-8444-444444444444';

const code = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof TransferContractError) return error.code;
    throw error;
  }
  return 'OK';
};

describe('transfer contract parsers (doc 71)', () => {
  it('parses a draft with defaults and string quantities', () => {
    expect(
      parseTransferDraftInput({
        destTenantId: D,
        lines: [{ productId: P, quantity: '3' }],
      }),
    ).toEqual({
      destTenantId: D,
      notes: null,
      lines: [{ productId: P, variantId: null, quantity: 3, lots: null }],
    });
  });

  it.each([
    [{ destTenantId: D, lines: [] }, 'MALFORMED'],
    [
      { destTenantId: D, lines: [{ productId: P, quantity: 1 }], x: 1 },
      'MALFORMED',
    ],
    [
      { destTenantId: D, lines: [{ productId: P, quantity: 0 }] },
      'TRANSFER_QUANTITY_INVALID',
    ],
    [
      { destTenantId: D, lines: [{ productId: P, quantity: 1.5 }] },
      'TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED',
    ],
    [
      {
        destTenantId: D,
        lines: [
          { productId: P, variantId: V, quantity: 1 },
          { productId: P, variantId: V, quantity: 2 },
        ],
      },
      'TRANSFER_LINE_DUPLICATE',
    ],
    [
      {
        destTenantId: D,
        lines: [
          { productId: P, quantity: 2, lots: [{ lotId: L, quantity: 1 }] },
        ],
      },
      'LOTS_QUANTITY_MISMATCH',
    ],
    [
      {
        destTenantId: D,
        lines: [
          {
            productId: P,
            quantity: 2,
            lots: [
              { lotId: L, quantity: 1 },
              { lotId: L, quantity: 1 },
            ],
          },
        ],
      },
      'MALFORMED',
    ],
  ])('rejects %j with %s', (body, expected) => {
    expect(code(() => parseTransferDraftInput(body))).toBe(expected);
  });

  it('allows the same product with two different variants', () => {
    expect(
      code(() =>
        parseTransferDraftInput({
          destTenantId: D,
          lines: [
            { productId: P, variantId: V, quantity: 1 },
            { productId: P, variantId: L, quantity: 1 },
          ],
        }),
      ),
    ).toBe('OK');
  });

  it('cancel reason is optional and trimmed', () => {
    expect(parseTransferCancelInput({ expectedVersion: 2 })).toEqual({
      expectedVersion: 2,
      reason: null,
    });
    expect(
      parseTransferCancelInput({ expectedVersion: 2, reason: '  ya no ' }),
    ).toEqual({ expectedVersion: 2, reason: 'ya no' });
  });

  it('settings: prefix without trailing digit, staleDays 1..365, boolean copyPrices', () => {
    const base = {
      folioPrefix: 'T',
      nextFolioNumber: 1,
      staleDays: 3,
      copyPolicy: 'ASK',
      copyPrices: true,
      costPolicy: 'LAST_COST',
      expectedVersion: 1,
    };
    expect(code(() => parseTransferSettingsInput(base))).toBe('OK');
    for (const patch of [
      { folioPrefix: 'T1' },
      { staleDays: 0 },
      { staleDays: 366 },
      { copyPrices: 'yes' },
      { copyPolicy: 'NEVER' },
      { costPolicy: 'FIFO' },
    ])
      expect(
        code(() => parseTransferSettingsInput({ ...base, ...patch })),
      ).toBe('MALFORMED');
  });

  it('list query: role default all, stale boolean, page/limit bounds', () => {
    expect(parseTransferListQuery({})).toEqual({
      role: 'all',
      page: 1,
      limit: 25,
    });
    expect(
      parseTransferListQuery({
        role: 'incoming',
        stale: 'true',
        status: 'SENT',
      }),
    ).toEqual({
      role: 'incoming',
      stale: true,
      status: 'SENT',
      page: 1,
      limit: 25,
    });
    expect(code(() => parseTransferListQuery({ limit: '101' }))).toBe(
      'MALFORMED',
    );
    expect(code(() => parseTransferListQuery({ role: ['sent'] }))).toBe(
      'MALFORMED',
    );
  });

  it('envelope carries details only for known errors', () => {
    const details = {
      shortages: [
        {
          lineId: L,
          productId: P,
          variantId: null,
          lotId: null,
          required: 2,
          available: 1,
        },
      ],
    };
    expect(
      transferErrorEnvelope(
        new TransferContractError('TRANSFER_INSUFFICIENT_STOCK', details),
      ),
    ).toEqual({
      statusCode: 409,
      error: 'TRANSFER_INSUFFICIENT_STOCK',
      details,
    });
    expect(transferErrorEnvelope(new Error('x'))).toEqual({
      statusCode: 500,
      error: 'INTERNAL_ERROR',
    });
  });
});
