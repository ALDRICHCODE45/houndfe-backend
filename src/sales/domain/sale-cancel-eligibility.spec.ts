import { botCancelBlockReason } from './sale-cancel-eligibility';

describe('botCancelBlockReason (bot-sale-cancel / T1, S3)', () => {
  const ok = {
    status: 'CONFIRMED',
    deliveryStatus: 'PENDING',
    hasActiveShipment: false,
  };

  it('a confirmed, undelivered sale without a live label is cancellable', () => {
    expect(botCancelBlockReason(ok)).toBeNull();
    expect(
      botCancelBlockReason({ ...ok, deliveryStatus: 'NOT_APPLICABLE' }),
    ).toBeNull();
  });

  it.each([
    [{ status: 'CANCELED', deliveryStatus: 'DELIVERED' }, 'CANCELED'],
    [{ status: 'DRAFT' }, 'NOT_CONFIRMED'],
    [{ deliveryStatus: 'DELIVERED', hasActiveShipment: true }, 'DELIVERED'],
    [{ deliveryStatus: 'SHIPPED', hasActiveShipment: true }, 'SHIPPED'],
    [{ hasActiveShipment: true }, 'SHIPMENT_ACTIVE'],
  ])('%j → %s (first reason wins)', (patch, reason) => {
    expect(botCancelBlockReason({ ...ok, ...patch })).toBe(reason);
  });
});
