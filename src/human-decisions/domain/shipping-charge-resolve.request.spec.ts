/**
 * shipping-support-policy / T5 (S6) — exact parser of the staff resolve body.
 */
import {
  hashShippingChargeResolve,
  parseShippingChargeResolveRequest,
} from './shipping-charge-resolve.request';

const RID = '0b6f8f9e-2c1d-4a8b-9c3d-1e2f3a4b5c6d';

describe('parseShippingChargeResolveRequest', () => {
  it('APPROVE with a customer charge', () => {
    expect(
      parseShippingChargeResolveRequest({
        expectedVersion: 1,
        resolutionRequestId: RID,
        action: 'APPROVE_SHIPPING_CHARGE',
        customerChargeCents: 5000,
      }),
    ).toEqual({
      expectedVersion: 1,
      resolutionRequestId: RID,
      action: 'APPROVE_SHIPPING_CHARGE',
      approval: { customerChargeCents: 5000 },
    });
  });

  it('APPROVE with a support amount', () => {
    expect(
      parseShippingChargeResolveRequest({
        expectedVersion: 1,
        resolutionRequestId: RID,
        action: 'APPROVE_SHIPPING_CHARGE',
        supportCents: 0,
      }),
    ).toMatchObject({ approval: { supportCents: 0 } });
  });

  it('REJECT', () => {
    expect(
      parseShippingChargeResolveRequest({
        expectedVersion: 1,
        resolutionRequestId: RID,
        action: 'REJECT_SHIPPING_CHARGE',
      }),
    ).toEqual({
      expectedVersion: 1,
      resolutionRequestId: RID,
      action: 'REJECT_SHIPPING_CHARGE',
    });
  });

  it.each([
    ['both amounts', { customerChargeCents: 1, supportCents: 1 }],
    ['no amount', {}],
    ['negative', { customerChargeCents: -1 }],
    ['fraction', { supportCents: 1.5 }],
    ['string', { customerChargeCents: '100' }],
    ['unknown key', { customerChargeCents: 1, note: 'x' }],
  ])('rejects APPROVE with %s', (_label, extra) => {
    expect(() =>
      parseShippingChargeResolveRequest({
        expectedVersion: 1,
        resolutionRequestId: RID,
        action: 'APPROVE_SHIPPING_CHARGE',
        ...extra,
      }),
    ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }) as Error);
  });

  it.each([
    ['amount on REJECT', { action: 'REJECT_SHIPPING_CHARGE', supportCents: 1 }],
    ['unknown action', { action: 'APPROVE_DELIVERY_ZONE' }],
    ['bad version', { action: 'REJECT_SHIPPING_CHARGE', expectedVersion: 0 }],
    ['bad id', { action: 'REJECT_SHIPPING_CHARGE', resolutionRequestId: 'x' }],
  ])('rejects %s', (_label, overrides) => {
    expect(() =>
      parseShippingChargeResolveRequest({
        expectedVersion: 1,
        resolutionRequestId: RID,
        ...overrides,
      }),
    ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }) as Error);
  });
});

describe('hashShippingChargeResolve (T5 verify: replay only of the same decision)', () => {
  const parse = (body: Record<string, unknown>) =>
    parseShippingChargeResolveRequest({
      expectedVersion: 1,
      resolutionRequestId: RID,
      ...body,
    });
  const charge5000 = parse({
    action: 'APPROVE_SHIPPING_CHARGE',
    customerChargeCents: 5000,
  });

  it('same decision and amount → same hash (version and request id excluded)', () => {
    expect(hashShippingChargeResolve(charge5000)).toMatch(/^[0-9a-f]{64}$/);
    expect(
      hashShippingChargeResolve({
        ...charge5000,
        expectedVersion: 2,
        resolutionRequestId: '1b6f8f9e-2c1d-4a8b-9c3d-1e2f3a4b5c6d',
      }),
    ).toBe(hashShippingChargeResolve(charge5000));
  });

  it('another amount, another amount kind or another action → another hash', () => {
    const others = [
      parse({ action: 'APPROVE_SHIPPING_CHARGE', customerChargeCents: 5001 }),
      parse({ action: 'APPROVE_SHIPPING_CHARGE', supportCents: 5000 }),
      parse({ action: 'REJECT_SHIPPING_CHARGE' }),
    ];
    const hashes = new Set(others.map(hashShippingChargeResolve));
    hashes.add(hashShippingChargeResolve(charge5000));
    expect(hashes.size).toBe(4);
  });
});
