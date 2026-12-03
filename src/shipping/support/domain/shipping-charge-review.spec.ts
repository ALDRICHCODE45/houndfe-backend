/**
 * shipping-support-policy / T5 (S6; contract §10.1, §10.3, §11.1 Q4) — bot
 * escalation limits, the quote pins an approval is bound to, the approved
 * charge and the approval window.
 */
import {
  approvedShippingCharge,
  botEscalationReason,
  isApprovalLive,
  SHIPPING_CHARGE_APPROVAL_WINDOW_MS,
  shippingChargePinsHash,
  type ShippingChargePins,
} from './shipping-charge-review';

const NO_LIMITS = { orderTotalAboveCents: null, supportAboveCents: null };

describe('botEscalationReason', () => {
  it('limits null → never escalates (owner Q4 default), whatever the amounts', () => {
    expect(botEscalationReason(NO_LIMITS, 99_999_999, 99_999_999)).toBeNull();
  });

  it('ORDER_OVER_LIMIT only strictly above orderTotalAboveCents', () => {
    const limits = { orderTotalAboveCents: 500000, supportAboveCents: null };
    expect(botEscalationReason(limits, 500000, 0)).toBeNull();
    expect(botEscalationReason(limits, 500001, 0)).toBe('ORDER_OVER_LIMIT');
  });

  it('SUPPORT_OVER_LIMIT only strictly above supportAboveCents', () => {
    const limits = { orderTotalAboveCents: null, supportAboveCents: 30000 };
    expect(botEscalationReason(limits, 10, 30000)).toBeNull();
    expect(botEscalationReason(limits, 10, 30001)).toBe('SUPPORT_OVER_LIMIT');
  });

  it('the order limit is checked first when both are crossed', () => {
    expect(
      botEscalationReason(
        { orderTotalAboveCents: 100, supportAboveCents: 100 },
        101,
        101,
      ),
    ).toBe('ORDER_OVER_LIMIT');
  });

  it('a limit of 0 escalates any positive amount, never 0', () => {
    const limits = { orderTotalAboveCents: null, supportAboveCents: 0 };
    expect(botEscalationReason(limits, 1, 0)).toBeNull();
    expect(botEscalationReason(limits, 1, 1)).toBe('SUPPORT_OVER_LIMIT');
  });
});

describe('shippingChargePinsHash', () => {
  const pins: ShippingChargePins = {
    phoneCountryCode: '52',
    phone: '5512345678',
    items: [
      { productId: 'b', variantId: null, quantity: 2 },
      { productId: 'a', variantId: 'v1', quantity: 1 },
    ],
    destination: {
      zipCode: '64000',
      state: 'Nuevo León',
      municipality: 'Monterrey',
      neighborhood: 'Centro',
    },
    expectedTotalCents: 120000,
  };
  const hash = shippingChargePinsHash(pins);

  it('is a stable sha-256 hex', () => {
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(shippingChargePinsHash({ ...pins })).toBe(hash);
  });

  it('ignores line order, label accents/case/spacing and absent variantId', () => {
    expect(
      shippingChargePinsHash({
        ...pins,
        items: [
          { productId: 'a', variantId: 'v1', quantity: 1 },
          { productId: 'b', quantity: 2 },
        ],
        destination: {
          zipCode: '64000',
          state: ' nuevo  leon ',
          municipality: 'MONTERREY',
          neighborhood: 'centro',
        },
      }),
    ).toBe(hash);
  });

  it('changes with the phone, any line, the destination or the total', () => {
    const variants: ShippingChargePins[] = [
      { ...pins, phone: '5512345679' },
      { ...pins, phoneCountryCode: '1' },
      {
        ...pins,
        items: [{ productId: 'a', variantId: 'v1', quantity: 1 }],
      },
      {
        ...pins,
        items: [
          { productId: 'b', variantId: null, quantity: 3 },
          { productId: 'a', variantId: 'v1', quantity: 1 },
        ],
      },
      { ...pins, destination: { ...pins.destination, zipCode: '64001' } },
      { ...pins, destination: { shippingAddressId: 'addr-1' } },
      { ...pins, expectedTotalCents: 120001 },
    ];
    for (const other of variants) {
      expect(shippingChargePinsHash(other)).not.toBe(hash);
    }
  });

  it('a saved address pins by its id', () => {
    const a = shippingChargePinsHash({
      ...pins,
      destination: { shippingAddressId: 'addr-1' },
    });
    expect(
      shippingChargePinsHash({
        ...pins,
        destination: { shippingAddressId: 'addr-1' },
      }),
    ).toBe(a);
    expect(
      shippingChargePinsHash({
        ...pins,
        destination: { shippingAddressId: 'addr-2' },
      }),
    ).not.toBe(a);
  });
});

describe('approvedShippingCharge', () => {
  it('keeps the approved customer charge; the support is the rest of the cost', () => {
    expect(approvedShippingCharge(30000, 5000)).toEqual({
      costCents: 30000,
      creditCents: 25000,
      customerChargeCents: 5000,
    });
  });

  it('never charges more than the cost (a cheaper fresh carrier rate)', () => {
    expect(approvedShippingCharge(4000, 5000)).toEqual({
      costCents: 4000,
      creditCents: 0,
      customerChargeCents: 4000,
    });
  });

  it('free shipping approval: charge 0', () => {
    expect(approvedShippingCharge(30000, 0)).toEqual({
      costCents: 30000,
      creditCents: 30000,
      customerChargeCents: 0,
    });
  });
});

describe('isApprovalLive', () => {
  const resolvedAt = new Date('2026-12-03T10:00:00.000Z');

  it('lives in [resolvedAt, resolvedAt + 24 h)', () => {
    expect(SHIPPING_CHARGE_APPROVAL_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    expect(isApprovalLive(resolvedAt, resolvedAt)).toBe(true);
    expect(
      isApprovalLive(
        resolvedAt,
        new Date(resolvedAt.getTime() + SHIPPING_CHARGE_APPROVAL_WINDOW_MS - 1),
      ),
    ).toBe(true);
    expect(
      isApprovalLive(
        resolvedAt,
        new Date(resolvedAt.getTime() + SHIPPING_CHARGE_APPROVAL_WINDOW_MS),
      ),
    ).toBe(false);
  });
});
