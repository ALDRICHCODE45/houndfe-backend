/**
 * shipping-support-policy / T5 (S6; contract §10.2) — exact parser of the bot
 * `SHIPPING_CHARGE` intake body and its canonical identity.
 */
import {
  hashShippingChargeIntake,
  parseShippingChargeIntakeRequest,
} from './shipping-charge-intake.request';

const NOW = new Date('2026-12-03T18:00:00.000Z');
const ID = '0b6f8f9e-2c1d-4a8b-9c3d-1e2f3a4b5c6d';
const P1 = '1b6f8f9e-2c1d-4a8b-9c3d-1e2f3a4b5c6d';
const P2 = '2b6f8f9e-2c1d-4a8b-9c3d-1e2f3a4b5c6d';
const V1 = '3b6f8f9e-2c1d-4a8b-9c3d-1e2f3a4b5c6d';

const body = (overrides: Record<string, unknown> = {}) => ({
  sourceRequestId: ID,
  type: 'SHIPPING_CHARGE',
  phoneCountryCode: '52',
  phone: '5512345678',
  conversationRef: 'wa:conv-1',
  lastCustomerMessageAt: '2026-12-03T17:30:00.000Z',
  items: [
    { productId: P2, quantity: 2 },
    { productId: P1, variantId: V1, quantity: 1 },
  ],
  destination: {
    zipCode: '64000',
    state: 'Nuevo León',
    municipality: 'Monterrey',
    neighborhood: 'Centro',
  },
  expectedTotalCents: 120000,
  ...overrides,
});

describe('parseShippingChargeIntakeRequest', () => {
  it('parses the exact body; lines normalized, variantId null when absent', () => {
    expect(parseShippingChargeIntakeRequest(body(), NOW)).toEqual({
      sourceRequestId: ID,
      originalSourceRequestId: ID,
      type: 'SHIPPING_CHARGE',
      phoneCountryCode: '52',
      phone: '5512345678',
      conversationRef: 'wa:conv-1',
      lastCustomerMessageAt: new Date('2026-12-03T17:30:00.000Z'),
      items: [
        { productId: P1, variantId: V1, quantity: 1 },
        { productId: P2, variantId: null, quantity: 2 },
      ],
      destination: {
        zipCode: '64000',
        state: 'Nuevo León',
        municipality: 'Monterrey',
        neighborhood: 'Centro',
      },
      expectedTotalCents: 120000,
    });
  });

  it('accepts a saved address destination and variantId null', () => {
    const parsed = parseShippingChargeIntakeRequest(
      body({
        destination: { shippingAddressId: P1 },
        items: [{ productId: P1, variantId: null, quantity: 1 }],
      }),
      NOW,
    );
    expect(parsed.destination).toEqual({ shippingAddressId: P1 });
    expect(parsed.items).toEqual([
      { productId: P1, variantId: null, quantity: 1 },
    ]);
  });

  it.each([
    ['extra key', body({ zipCode: '64000' })],
    [
      'missing key',
      (() => {
        const b: Record<string, unknown> = body();
        delete b.expectedTotalCents;
        return b;
      })(),
    ],
    ['wrong type', body({ type: 'DELIVERY_ZONE' })],
    ['bad uuid', body({ sourceRequestId: 'nope' })],
    ['empty items', body({ items: [] })],
    [
      'duplicate line',
      body({
        items: [
          { productId: P1, quantity: 1 },
          { productId: P1, quantity: 2 },
        ],
      }),
    ],
    ['quantity 0', body({ items: [{ productId: P1, quantity: 0 }] })],
    [
      'fractional quantity',
      body({ items: [{ productId: P1, quantity: 1.5 }] }),
    ],
    [
      'extra item key',
      body({ items: [{ productId: P1, quantity: 1, price: 1 }] }),
    ],
    [
      'address mixed with place',
      body({ destination: { shippingAddressId: P1, zipCode: '64000' } }),
    ],
    ['partial place', body({ destination: { zipCode: '64000', state: 'NL' } })],
    [
      'bad zip',
      body({
        destination: {
          zipCode: '6400',
          state: 'a',
          municipality: 'b',
          neighborhood: 'c',
        },
      }),
    ],
    ['negative total', body({ expectedTotalCents: -1 })],
    ['fractional total', body({ expectedTotalCents: 1.5 })],
    [
      'future message',
      body({ lastCustomerMessageAt: '2026-12-03T18:10:00.000Z' }),
    ],
    ['phone with plus', body({ phone: '+5512345678' })],
  ])('rejects %s with one fixed 400 code', (_label, value) => {
    expect(() => parseShippingChargeIntakeRequest(value, NOW)).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }) as Error,
    );
  });
});

describe('hashShippingChargeIntake', () => {
  it('ignores line order and the raw sourceRequestId casing', () => {
    const a = parseShippingChargeIntakeRequest(body(), NOW);
    const b = parseShippingChargeIntakeRequest(
      body({
        sourceRequestId: ID.toUpperCase(),
        items: [
          { productId: P1, variantId: V1, quantity: 1 },
          { productId: P2, quantity: 2 },
        ],
      }),
      NOW,
    );
    expect(hashShippingChargeIntake(a)).toBe(hashShippingChargeIntake(b));
  });

  it('changes with any pin or customer field', () => {
    const base = hashShippingChargeIntake(
      parseShippingChargeIntakeRequest(body(), NOW),
    );
    for (const overrides of [
      { expectedTotalCents: 120001 },
      { phone: '5512345679' },
      { conversationRef: 'wa:conv-2' },
      { destination: { shippingAddressId: P1 } },
    ]) {
      expect(
        hashShippingChargeIntake(
          parseShippingChargeIntakeRequest(body(overrides), NOW),
        ),
      ).not.toBe(base);
    }
  });
});
