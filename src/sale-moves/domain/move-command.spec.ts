/**
 * move-sale / T2 (doc 79 §4) — the pure rules of POST /sales/:id/move:
 * reason, resolutions against what the preview shows now, the till amounts
 * of each payment and the request fingerprint of the idempotency replay.
 */
import {
  MoveRuleError,
  moveRequestHash,
  normalizeMoveReason,
  planMoveResolutions,
  tillAmounts,
  type MoveCurrentState,
  type MoveRequest,
} from './move-command';

const state = (over: Partial<MoveCurrentState> = {}): MoveCurrentState => ({
  lines: [
    {
      lineId: 'l-linked',
      target: { status: 'LINKED', productId: 'p-n', variantId: null },
    },
    { lineId: 'l-free', target: { status: 'NOT_LINKED' } },
  ],
  customer: { status: 'NOT_LINKED', targetCustomerId: null },
  payments: [
    {
      paymentId: 'pay-card',
      method: 'CARD_DEBIT',
      amountCents: 500,
      targetMethodOptions: [
        { paymentMethodId: 'm-evo', name: 'Terminal EVO', type: 'CARD_DEBIT' },
        { paymentMethodId: 'm-clip', name: 'Clip', type: 'CARD_DEBIT' },
      ],
    },
    { paymentId: 'pay-cash', method: 'CASH', amountCents: 300 },
  ],
  ...over,
});

const request = (over: Partial<MoveRequest> = {}): MoveRequest => ({
  targetTenantId: 'norte',
  targetCashSessionId: 'cs-n',
  reason: 'Se registró en Centro por error',
  token: 't',
  productResolutions: [{ lineId: 'l-free', mode: 'COPY' }],
  customerResolution: { mode: 'COPY' },
  paymentMethodResolutions: [
    { paymentId: 'pay-card', targetPaymentMethodId: 'm-clip' },
  ],
  ...over,
});

const failure = (run: () => unknown): MoveRuleError => {
  try {
    run();
  } catch (error) {
    if (error instanceof MoveRuleError) return error;
    throw error;
  }
  throw new Error('expected a MoveRuleError');
};

describe('normalizeMoveReason', () => {
  it('trims and accepts 3–500 characters', () => {
    expect(normalizeMoveReason('  Error de sucursal  ')).toBe(
      'Error de sucursal',
    );
    expect(normalizeMoveReason('abc')).toBe('abc');
    expect(normalizeMoveReason('x'.repeat(500))).toHaveLength(500);
  });

  it.each([['  ab  '], [''], ['x'.repeat(501)], [42 as unknown as string]])(
    'rejects %p with 400 INVALID_ARGUMENT',
    (raw) => {
      const error = failure(() => normalizeMoveReason(raw));
      expect([error.status, error.code]).toEqual([400, 'INVALID_ARGUMENT']);
    },
  );
});

describe('planMoveResolutions', () => {
  it('maps every line, the customer and every payment', () => {
    expect(planMoveResolutions(state(), request())).toEqual({
      lines: [
        {
          lineId: 'l-linked',
          mode: 'LINKED',
          productId: 'p-n',
          variantId: null,
        },
        { lineId: 'l-free', mode: 'COPY' },
      ],
      customer: { mode: 'COPY' },
      payments: [
        {
          paymentId: 'pay-card',
          targetMethod: {
            paymentMethodId: 'm-clip',
            name: 'Clip',
            type: 'CARD_DEBIT',
          },
        },
        { paymentId: 'pay-cash', targetMethod: null },
      ],
    });
  });

  it('LINK_EXISTING products need a target product id', () => {
    expect(
      planMoveResolutions(
        state(),
        request({
          productResolutions: [
            { lineId: 'l-free', mode: 'LINK_EXISTING', targetProductId: 'p-x' },
          ],
        }),
      ).lines[1],
    ).toEqual({
      lineId: 'l-free',
      mode: 'LINK_EXISTING',
      targetProductId: 'p-x',
    });
    const error = failure(() =>
      planMoveResolutions(
        state(),
        request({
          productResolutions: [{ lineId: 'l-free', mode: 'LINK_EXISTING' }],
        }),
      ),
    );
    expect([error.status, error.code]).toEqual([400, 'RESOLUTION_INVALID']);
  });

  // move-sale / T4 (FE ask) — an explicit target variant for LINK_EXISTING.
  describe('LINK_EXISTING targetVariantId (T4)', () => {
    const withVariantLine = state({
      lines: [
        { lineId: 'l-free', target: { status: 'NOT_LINKED' } },
        {
          lineId: 'l-var',
          variantLine: true,
          target: { status: 'NOT_LINKED' },
        },
      ],
    });
    const refusal = (resolution: Record<string, unknown>) => {
      const error = failure(() =>
        planMoveResolutions(
          withVariantLine,
          request({
            productResolutions: [
              { lineId: 'l-free', mode: 'COPY' },
              resolution as never,
            ],
          }),
        ),
      );
      return [error.status, error.code, error.details];
    };

    it('a variant line carries the chosen target variant', () => {
      const plan = planMoveResolutions(
        withVariantLine,
        request({
          productResolutions: [
            { lineId: 'l-free', mode: 'COPY' },
            {
              lineId: 'l-var',
              mode: 'LINK_EXISTING',
              targetProductId: 'p-x',
              targetVariantId: 'v-m',
            },
          ],
        }),
      );
      expect(plan.lines[1]).toEqual({
        lineId: 'l-var',
        mode: 'LINK_EXISTING',
        targetProductId: 'p-x',
        targetVariantId: 'v-m',
      });
    });

    it('omitted → the previous plan (no key)', () => {
      const plan = planMoveResolutions(
        withVariantLine,
        request({
          productResolutions: [
            { lineId: 'l-free', mode: 'COPY' },
            { lineId: 'l-var', mode: 'LINK_EXISTING', targetProductId: 'p-x' },
          ],
        }),
      );
      expect(plan.lines[1]).not.toHaveProperty('targetVariantId');
    });

    it('a plain line → 400 RESOLUTION_INVALID (field targetVariantId)', () => {
      const error = failure(() =>
        planMoveResolutions(
          withVariantLine,
          request({
            productResolutions: [
              {
                lineId: 'l-free',
                mode: 'LINK_EXISTING',
                targetProductId: 'p-x',
                targetVariantId: 'v-m',
              },
              { lineId: 'l-var', mode: 'COPY' },
            ],
          }),
        ),
      );
      expect([error.status, error.code, error.details]).toEqual([
        400,
        'RESOLUTION_INVALID',
        { field: 'targetVariantId', reason: 'NOT_A_VARIANT_LINE' },
      ]);
    });

    it('with COPY → 400 RESOLUTION_INVALID (only LINK_EXISTING takes it)', () => {
      expect(
        refusal({ lineId: 'l-var', mode: 'COPY', targetVariantId: 'v-m' }),
      ).toEqual([
        400,
        'RESOLUTION_INVALID',
        { field: 'targetVariantId', reason: 'ONLY_WITH_LINK_EXISTING' },
      ]);
    });

    it('an empty value → 400 RESOLUTION_INVALID', () => {
      expect(
        refusal({
          lineId: 'l-var',
          mode: 'LINK_EXISTING',
          targetProductId: 'p-x',
          targetVariantId: ' ',
        }),
      ).toEqual([
        400,
        'RESOLUTION_INVALID',
        { field: 'targetVariantId', reason: 'INVALID' },
      ]);
    });
  });

  it('400 RESOLUTION_REQUIRED lists every missing line, the customer and every missing method', () => {
    const error = failure(() =>
      planMoveResolutions(
        state(),
        request({
          productResolutions: [],
          customerResolution: undefined,
          paymentMethodResolutions: [],
        }),
      ),
    );
    expect([error.status, error.code]).toEqual([400, 'RESOLUTION_REQUIRED']);
    expect(error.details).toEqual({
      missing: {
        lines: ['l-free'],
        customer: true,
        payments: ['pay-card'],
      },
    });
  });

  it('a non-cash payment without any target method of its type is RESOLUTION_REQUIRED', () => {
    const s = state();
    s.payments[0].targetMethodOptions = [];
    const error = failure(() => planMoveResolutions(s, request()));
    expect(error.code).toBe('RESOLUTION_REQUIRED');
    expect(error.details).toEqual({
      missing: { lines: [], customer: false, payments: ['pay-card'] },
    });
  });

  it.each([
    [
      'a resolution for a linked line',
      { productResolutions: [{ lineId: 'l-linked', mode: 'COPY' as const }] },
    ],
    [
      'an unknown line',
      {
        productResolutions: [
          { lineId: 'l-free', mode: 'COPY' as const },
          { lineId: 'l-nope', mode: 'COPY' as const },
        ],
      },
    ],
    [
      'a line twice',
      {
        productResolutions: [
          { lineId: 'l-free', mode: 'COPY' as const },
          { lineId: 'l-free', mode: 'COPY' as const },
        ],
      },
    ],
    [
      'a method that is not offered',
      {
        paymentMethodResolutions: [
          { paymentId: 'pay-card', targetPaymentMethodId: 'm-spei' },
        ],
      },
    ],
    [
      'a method for a cash payment',
      {
        paymentMethodResolutions: [
          { paymentId: 'pay-card', targetPaymentMethodId: 'm-clip' },
          { paymentId: 'pay-cash', targetPaymentMethodId: 'm-clip' },
        ],
      },
    ],
    [
      'LINKED for a customer that is not linked',
      { customerResolution: { mode: 'LINKED' as const } },
    ],
    [
      'LINK_EXISTING without a customer or match token',
      { customerResolution: { mode: 'LINK_EXISTING' as const } },
    ],
  ])('400 RESOLUTION_INVALID: %s', (_case, over) => {
    const error = failure(() => planMoveResolutions(state(), request(over)));
    expect([error.status, error.code]).toEqual([400, 'RESOLUTION_INVALID']);
  });

  it('customer LINKED: LINKED (default) or NO_CUSTOMER; NONE: nothing or NO_CUSTOMER', () => {
    const linked = state({
      customer: { status: 'LINKED', targetCustomerId: 'c-n' },
    });
    expect(
      planMoveResolutions(linked, request({ customerResolution: undefined }))
        .customer,
    ).toEqual({ mode: 'LINKED', customerId: 'c-n' });
    expect(
      planMoveResolutions(
        linked,
        request({ customerResolution: { mode: 'NO_CUSTOMER' } }),
      ).customer,
    ).toEqual({ mode: 'NO_CUSTOMER' });
    expect(
      failure(() =>
        planMoveResolutions(
          linked,
          request({ customerResolution: { mode: 'COPY' } }),
        ),
      ).code,
    ).toBe('RESOLUTION_INVALID');
    const none = state({
      customer: { status: 'NONE', targetCustomerId: null },
    });
    expect(
      planMoveResolutions(none, request({ customerResolution: undefined }))
        .customer,
    ).toEqual({ mode: 'NO_CUSTOMER' });
    expect(
      failure(() =>
        planMoveResolutions(
          none,
          request({ customerResolution: { mode: 'COPY' } }),
        ),
      ).code,
    ).toBe('RESOLUTION_INVALID');
  });

  it('customer LINK_EXISTING carries the chosen customer or the match token', () => {
    expect(
      planMoveResolutions(
        state(),
        request({
          customerResolution: { mode: 'LINK_EXISTING', matchToken: 'm1.x' },
        }),
      ).customer,
    ).toEqual({
      mode: 'LINK_EXISTING',
      targetCustomerId: null,
      matchToken: 'm1.x',
    });
  });
});

describe('tillAmounts', () => {
  it('cash payments give back the change in order; others keep their amount', () => {
    expect(
      tillAmounts(
        [
          { paymentId: 'card', method: 'CARD_DEBIT', amountCents: 500 },
          { paymentId: 'cash-1', method: 'CASH', amountCents: 100 },
          { paymentId: 'cash-2', method: 'CASH', amountCents: 400 },
        ],
        250,
      ),
    ).toEqual(
      new Map([
        ['card', 500],
        ['cash-1', 0],
        ['cash-2', 250],
      ]),
    );
  });

  it('refuses a change larger than the cash tendered', () => {
    expect(() =>
      tillAmounts([{ paymentId: 'c', method: 'CASH', amountCents: 1 }], 2),
    ).toThrow();
  });
});

describe('moveRequestHash', () => {
  it('ignores the token and the order of the resolutions; anything else changes it', () => {
    const a = request({
      productResolutions: [
        { lineId: 'a', mode: 'COPY' },
        { lineId: 'b', mode: 'COPY' },
      ],
    });
    const b = request({
      token: 'other',
      productResolutions: [
        { lineId: 'b', mode: 'COPY' },
        { lineId: 'a', mode: 'COPY' },
      ],
    });
    expect(moveRequestHash('sale-1', a)).toBe(moveRequestHash('sale-1', b));
    expect(moveRequestHash('sale-2', a)).not.toBe(moveRequestHash('sale-1', a));
    expect(moveRequestHash('sale-1', { ...a, reason: 'Otro motivo' })).not.toBe(
      moveRequestHash('sale-1', a),
    );
  });

  it('T4b — only targetVariantId differs → another fingerprint (IDEMPOTENCY_KEY_REUSED on replay)', () => {
    const pick = (targetVariantId?: string) =>
      request({
        productResolutions: [
          {
            lineId: 'l-var',
            mode: 'LINK_EXISTING',
            targetProductId: 'p-n',
            ...(targetVariantId ? { targetVariantId } : {}),
          },
        ],
      });
    expect(moveRequestHash('sale-1', pick('v-m'))).toBe(
      moveRequestHash('sale-1', pick('v-m')),
    );
    expect(moveRequestHash('sale-1', pick('v-m'))).not.toBe(
      moveRequestHash('sale-1', pick('v-l')),
    );
    expect(moveRequestHash('sale-1', pick('v-m'))).not.toBe(
      moveRequestHash('sale-1', pick()),
    );
  });
});
