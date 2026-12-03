/**
 * shipping-support-policy / T1 (S2; contract §1, §2, §11.1 + frontend
 * contract) — `PUT /shipping/support-policy` and preview body validation →
 * `400 SUPPORT_POLICY_INVALID {field, rule}`, rule ∈ EMPTY | NONE_NOT_ALONE |
 * DUPLICATE_TYPE | OUT_OF_RANGE | NEGATIVE | REQUIRED. Unknown keys are
 * ignored.
 */
import {
  parsePreviewInput,
  parsePublishInput,
  parseSupportPolicyDraft,
  SupportPolicyInvalidError,
} from './support-policy-validation';

const valid = () => ({
  expectedVersion: 3,
  rules: [
    { type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 },
    { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
  ],
  appliesTo: { carrier: true, ownRouteSurcharge: false },
  maxPerOrderCents: 50000,
  botEscalation: { orderTotalAboveCents: 500000, supportAboveCents: null },
  note: '  Temporada navideña  ',
});

function failure(parse: () => unknown): { field: string; rule: string } {
  try {
    parse();
  } catch (error) {
    expect(error).toBeInstanceOf(SupportPolicyInvalidError);
    const { field, rule } = error as SupportPolicyInvalidError;
    return { field, rule };
  }
  throw new Error('expected SupportPolicyInvalidError');
}

describe('parsePublishInput (PUT body)', () => {
  it('accepts a full body and normalizes it', () => {
    expect(parsePublishInput(valid())).toEqual({
      expectedVersion: 3,
      draft: {
        rules: [
          { type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 },
          { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
        ],
        combine: 'MAX',
        appliesTo: { carrier: true, ownRouteSurcharge: false },
        maxPerOrderCents: 50000,
        botEscalation: {
          orderTotalAboveCents: 500000,
          supportAboveCents: null,
        },
        note: 'Temporada navideña',
      },
    });
  });

  it('defaults: combine MAX, no cap, no escalation, no note', () => {
    expect(
      parsePublishInput({
        expectedVersion: 1,
        rules: [{ type: 'NONE' }],
        appliesTo: { carrier: true, ownRouteSurcharge: true },
      }).draft,
    ).toEqual({
      rules: [{ type: 'NONE' }],
      combine: 'MAX',
      appliesTo: { carrier: true, ownRouteSurcharge: true },
      maxPerOrderCents: null,
      botEscalation: { orderTotalAboveCents: null, supportAboveCents: null },
      note: null,
    });
  });

  it('accepts appliesTo both false (equivalent to no support)', () => {
    expect(
      parsePublishInput({
        ...valid(),
        appliesTo: { carrier: false, ownRouteSurcharge: false },
      }).draft.appliesTo,
    ).toEqual({ carrier: false, ownRouteSurcharge: false });
  });

  it('ignores unknown and server-owned keys (id, version, combine MAX, publishedAt…)', () => {
    const parsed = parsePublishInput({
      ...valid(),
      id: 'x',
      version: 9,
      combine: 'MAX',
      publishedAt: 'now',
      rules: [{ type: 'FIXED_PER_ORDER', amountCents: 1, extra: true }],
    });
    expect(parsed.draft.rules).toEqual([
      { type: 'FIXED_PER_ORDER', amountCents: 1 },
    ]);
  });

  it('accepts every rule type', () => {
    expect(() =>
      parsePublishInput({
        ...valid(),
        rules: [
          { type: 'PER_PIECE', amountCents: 0, minUnitPriceCents: 0 },
          { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 0 },
          { type: 'PERCENT_OF_COST', percent: 1 },
          { type: 'FIXED_PER_ORDER', amountCents: 100 },
        ],
      }),
    ).not.toThrow();
  });

  it.each([
    ['body not an object', null, 'body', 'REQUIRED'],
    ['body an array', [], 'body', 'REQUIRED'],
    [
      'missing expectedVersion',
      { ...valid(), expectedVersion: undefined },
      'expectedVersion',
      'REQUIRED',
    ],
    [
      'string expectedVersion',
      { ...valid(), expectedVersion: '3' },
      'expectedVersion',
      'REQUIRED',
    ],
    [
      'expectedVersion 0',
      { ...valid(), expectedVersion: 0 },
      'expectedVersion',
      'OUT_OF_RANGE',
    ],
    ['missing rules', { ...valid(), rules: undefined }, 'rules', 'REQUIRED'],
    ['rules not array', { ...valid(), rules: {} }, 'rules', 'REQUIRED'],
    ['empty rules', { ...valid(), rules: [] }, 'rules', 'EMPTY'],
    [
      'too many rules',
      {
        ...valid(),
        rules: Array.from({ length: 11 }, () => ({ type: 'NONE' })),
      },
      'rules',
      'OUT_OF_RANGE',
    ],
    ['rule not object', { ...valid(), rules: [5] }, 'rules[0]', 'REQUIRED'],
    [
      'rule without type',
      { ...valid(), rules: [{ amountCents: 1 }] },
      'rules[0].type',
      'REQUIRED',
    ],
    [
      'unknown type',
      { ...valid(), rules: [{ type: 'SUM' }] },
      'rules[0].type',
      'OUT_OF_RANGE',
    ],
    [
      'NONE mixed',
      {
        ...valid(),
        rules: [{ type: 'NONE' }, { type: 'FIXED_PER_ORDER', amountCents: 1 }],
      },
      'rules',
      'NONE_NOT_ALONE',
    ],
    [
      'duplicate type',
      {
        ...valid(),
        rules: [
          { type: 'FIXED_PER_ORDER', amountCents: 1 },
          { type: 'FIXED_PER_ORDER', amountCents: 2 },
        ],
      },
      'rules[1].type',
      'DUPLICATE_TYPE',
    ],
    [
      'negative amount',
      { ...valid(), rules: [{ type: 'FIXED_PER_ORDER', amountCents: -1 }] },
      'rules[0].amountCents',
      'NEGATIVE',
    ],
    [
      'fractional amount',
      { ...valid(), rules: [{ type: 'FIXED_PER_ORDER', amountCents: 1.5 }] },
      'rules[0].amountCents',
      'OUT_OF_RANGE',
    ],
    [
      'string amount',
      { ...valid(), rules: [{ type: 'FIXED_PER_ORDER', amountCents: '100' }] },
      'rules[0].amountCents',
      'REQUIRED',
    ],
    [
      'huge amount',
      {
        ...valid(),
        rules: [{ type: 'FIXED_PER_ORDER', amountCents: 100_000_001 }],
      },
      'rules[0].amountCents',
      'OUT_OF_RANGE',
    ],
    [
      'missing PER_PIECE threshold',
      { ...valid(), rules: [{ type: 'PER_PIECE', amountCents: 1 }] },
      'rules[0].minUnitPriceCents',
      'REQUIRED',
    ],
    [
      'percent 0',
      { ...valid(), rules: [{ type: 'PERCENT_OF_COST', percent: 0 }] },
      'rules[0].percent',
      'OUT_OF_RANGE',
    ],
    [
      'percent 101',
      { ...valid(), rules: [{ type: 'PERCENT_OF_COST', percent: 101 }] },
      'rules[0].percent',
      'OUT_OF_RANGE',
    ],
    [
      'negative percent',
      { ...valid(), rules: [{ type: 'PERCENT_OF_COST', percent: -5 }] },
      'rules[0].percent',
      'NEGATIVE',
    ],
    ['combine SUM', { ...valid(), combine: 'SUM' }, 'combine', 'OUT_OF_RANGE'],
    [
      'missing appliesTo',
      { ...valid(), appliesTo: undefined },
      'appliesTo',
      'REQUIRED',
    ],
    [
      'appliesTo flag not boolean',
      { ...valid(), appliesTo: { carrier: 'yes', ownRouteSurcharge: true } },
      'appliesTo.carrier',
      'REQUIRED',
    ],
    [
      'appliesTo flag missing',
      { ...valid(), appliesTo: { carrier: true } },
      'appliesTo.ownRouteSurcharge',
      'REQUIRED',
    ],
    [
      'negative cap',
      { ...valid(), maxPerOrderCents: -5 },
      'maxPerOrderCents',
      'NEGATIVE',
    ],
    [
      'escalation not object',
      { ...valid(), botEscalation: 5 },
      'botEscalation',
      'REQUIRED',
    ],
    [
      'escalation negative',
      { ...valid(), botEscalation: { supportAboveCents: -1 } },
      'botEscalation.supportAboveCents',
      'NEGATIVE',
    ],
    ['note not string', { ...valid(), note: 5 }, 'note', 'REQUIRED'],
    [
      'note too long',
      { ...valid(), note: 'x'.repeat(501) },
      'note',
      'OUT_OF_RANGE',
    ],
  ])('rejects %s', (_name, body, field, rule) => {
    expect(failure(() => parsePublishInput(body))).toEqual({ field, rule });
  });

  it('a blank note becomes null', () => {
    expect(
      parsePublishInput({ ...valid(), note: '   ' }).draft.note,
    ).toBeNull();
  });
});

describe('parseSupportPolicyDraft (field prefix)', () => {
  it('prefixes the reported field', () => {
    expect(
      failure(() =>
        parseSupportPolicyDraft(
          { rules: [], appliesTo: { carrier: true, ownRouteSurcharge: true } },
          'policy.',
        ),
      ),
    ).toEqual({ field: 'policy.rules', rule: 'EMPTY' });
  });
});

describe('parsePreviewInput', () => {
  const body = () => ({
    lines: [{ netUnitPriceCents: 60000, quantity: 2 }],
    shippingCostCents: 30000,
    zoneType: 'CARRIER_ONLY',
  });

  it('accepts the contract body and derives the merchandise total', () => {
    expect(parsePreviewInput(body())).toEqual({
      input: {
        lines: [{ netUnitPriceCents: 60000, quantity: 2 }],
        merchandiseTotalCents: 120000,
        costCents: 30000,
        zoneType: 'CARRIER',
      },
      policy: null,
    });
  });

  it.each([
    ['SURCHARGE', 'SURCHARGE'],
    ['FREE', 'FREE'],
  ])('maps zoneType %s', (zoneType, expected) => {
    expect(parsePreviewInput({ ...body(), zoneType }).input.zoneType).toBe(
      expected,
    );
  });

  it('accepts an optional draft policy (expectedVersion / note ignored)', () => {
    const parsed = parsePreviewInput({
      ...body(),
      policy: {
        expectedVersion: 4,
        note: 'x',
        rules: [{ type: 'FIXED_PER_ORDER', amountCents: 100 }],
        appliesTo: { carrier: true, ownRouteSurcharge: true },
      },
    });
    expect(parsed.policy?.rules).toEqual([
      { type: 'FIXED_PER_ORDER', amountCents: 100 },
    ]);
  });

  it.each([
    ['no lines', { ...body(), lines: 'x' }, 'lines', 'REQUIRED'],
    [
      'quantity 0',
      { ...body(), lines: [{ netUnitPriceCents: 1, quantity: 0 }] },
      'lines[0].quantity',
      'OUT_OF_RANGE',
    ],
    [
      'negative price',
      { ...body(), lines: [{ netUnitPriceCents: -1, quantity: 1 }] },
      'lines[0].netUnitPriceCents',
      'NEGATIVE',
    ],
    [
      'missing cost',
      { ...body(), shippingCostCents: undefined },
      'shippingCostCents',
      'REQUIRED',
    ],
    [
      'missing zone',
      { ...body(), zoneType: undefined },
      'zoneType',
      'REQUIRED',
    ],
    [
      'unknown zone',
      { ...body(), zoneType: 'DENIED' },
      'zoneType',
      'OUT_OF_RANGE',
    ],
    [
      'invalid draft policy',
      {
        ...body(),
        policy: {
          rules: [],
          appliesTo: { carrier: true, ownRouteSurcharge: true },
        },
      },
      'policy.rules',
      'EMPTY',
    ],
  ])('rejects %s', (_name, input, field, rule) => {
    expect(failure(() => parsePreviewInput(input))).toEqual({ field, rule });
  });
});

describe('parsePreviewInput — hardening (verify D2, D3)', () => {
  const body = () => ({
    lines: [{ netUnitPriceCents: 60000, quantity: 2 }],
    shippingCostCents: 30000,
    zoneType: 'CARRIER_ONLY',
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'rejects the built-in key %s as zoneType',
    (zoneType) => {
      expect(() => parsePreviewInput({ ...body(), zoneType })).toThrow();
    },
  );

  it('ignores policy.note in a preview draft (even invalid)', () => {
    expect(() =>
      parsePreviewInput({
        ...body(),
        policy: {
          rules: [{ type: 'NONE' }],
          appliesTo: { carrier: true, ownRouteSurcharge: true },
          note: 123,
        },
      }),
    ).not.toThrow();
  });
});
