import {
  isTrackableShipment,
  planShipmentStatus,
  saleDeliveryFor,
  trackingDedupeHash,
} from './shipment-tracking';

const at = (iso: string) => new Date(iso);
const ev = (
  status: Parameters<typeof planShipmentStatus>[2][number]['status'],
  iso: string,
) => ({ status, occurredAt: at(iso) });

describe('trackingDedupeHash (unique (shipmentId, dedupeHash))', () => {
  const base = {
    occurredAt: at('2026-12-02T10:00:00Z'),
    rawStatus: 'in_transit',
    description: 'En tránsito',
    location: 'CDMX',
  };

  it('same occurredAt + rawStatus + description + location → same hash; any change → another', () => {
    expect(trackingDedupeHash(base)).toBe(trackingDedupeHash({ ...base }));
    for (const change of [
      { occurredAt: at('2026-12-02T10:00:01Z') },
      { rawStatus: 'last_mile' },
      { description: null },
      { location: 'GDL' },
    ]) {
      expect(trackingDedupeHash({ ...base, ...change })).not.toBe(
        trackingDedupeHash(base),
      );
    }
  });

  it('an event without provider timestamp hashes without time (webhook retries collapse)', () => {
    const noTime = { ...base, occurredAt: null };
    expect(trackingDedupeHash(noTime)).toBe(trackingDedupeHash({ ...noTime }));
    expect(trackingDedupeHash(noTime)).not.toBe(trackingDedupeHash(base));
  });
});

describe('planShipmentStatus (monotonic, §4.4)', () => {
  const LAST = at('2026-12-02T10:00:00Z');

  it('moves forward only', () => {
    expect(
      planShipmentStatus('PURCHASED', null, [
        ev('IN_TRANSIT', '2026-12-02T09:00:00Z'),
      ]),
    ).toBe('IN_TRANSIT');
    expect(
      planShipmentStatus('OUT_FOR_DELIVERY', LAST, [
        ev('IN_TRANSIT', '2026-12-02T11:00:00Z'),
      ]),
    ).toBe('OUT_FOR_DELIVERY');
    expect(
      planShipmentStatus('IN_TRANSIT', LAST, [
        ev('PURCHASED', '2026-12-02T11:00:00Z'),
      ]),
    ).toBe('IN_TRANSIT');
  });

  it('applies a batch in time order (out-of-order input)', () => {
    expect(
      planShipmentStatus('PURCHASED', null, [
        ev('OUT_FOR_DELIVERY', '2026-12-02T12:00:00Z'),
        ev('IN_TRANSIT', '2026-12-02T09:00:00Z'),
      ]),
    ).toBe('OUT_FOR_DELIVERY');
  });

  it('a terminal DELIVERED / RETURNED / CANCELLED never moves back', () => {
    for (const terminal of ['DELIVERED', 'RETURNED', 'CANCELLED'] as const) {
      expect(
        planShipmentStatus(terminal, LAST, [
          ev('IN_TRANSIT', '2026-12-03T10:00:00Z'),
          ev('EXCEPTION', '2026-12-03T11:00:00Z'),
          ev('DELIVERED', '2026-12-03T12:00:00Z'),
        ]),
      ).toBe(terminal);
    }
  });

  it('a terminal event wins even if older than the newest known event', () => {
    expect(
      planShipmentStatus('OUT_FOR_DELIVERY', LAST, [
        ev('DELIVERED', '2026-12-02T09:00:00Z'),
      ]),
    ).toBe('DELIVERED');
  });

  it('EXCEPTION applies only when it is the newest; a newer forward event recovers from it', () => {
    expect(
      planShipmentStatus('IN_TRANSIT', LAST, [
        ev('EXCEPTION', '2026-12-02T11:00:00Z'),
      ]),
    ).toBe('EXCEPTION');
    // An old exception arriving late does not override newer progress.
    expect(
      planShipmentStatus('OUT_FOR_DELIVERY', LAST, [
        ev('EXCEPTION', '2026-12-02T08:00:00Z'),
      ]),
    ).toBe('OUT_FOR_DELIVERY');
    // Recovery (also to a lower rank: the carrier resumed the route).
    expect(
      planShipmentStatus('EXCEPTION', LAST, [
        ev('IN_TRANSIT', '2026-12-02T12:00:00Z'),
      ]),
    ).toBe('IN_TRANSIT');
    // …but not with an event older than the exception.
    expect(
      planShipmentStatus('EXCEPTION', LAST, [
        ev('IN_TRANSIT', '2026-12-02T09:00:00Z'),
      ]),
    ).toBe('EXCEPTION');
  });

  it('unknown raw statuses (null) keep the previous status', () => {
    expect(
      planShipmentStatus('IN_TRANSIT', LAST, [
        ev(null, '2026-12-02T12:00:00Z'),
      ]),
    ).toBe('IN_TRANSIT');
  });

  it('T6: CANCEL_REQUESTED moves only to CANCELLED (the provider confirms the cancel)', () => {
    expect(
      planShipmentStatus('CANCEL_REQUESTED', LAST, [
        ev('IN_TRANSIT', '2026-12-02T12:00:00Z'),
        ev('CANCELLED', '2026-12-02T13:00:00Z'),
      ]),
    ).toBe('CANCELLED');
    for (const next of [
      'IN_TRANSIT',
      'DELIVERED',
      'EXCEPTION',
      null,
    ] as const) {
      expect(
        planShipmentStatus('CANCEL_REQUESTED', LAST, [
          ev(next, '2026-12-02T12:00:00Z'),
        ]),
      ).toBe('CANCEL_REQUESTED');
    }
  });

  it('only trackable statuses move (PURCHASING, PURCHASE_UNKNOWN, FAILED stay)', () => {
    for (const status of [
      'PURCHASING',
      'PURCHASE_UNKNOWN',
      'FAILED',
    ] as const) {
      expect(
        planShipmentStatus(status, null, [
          ev('DELIVERED', '2026-12-02T12:00:00Z'),
        ]),
      ).toBe(status);
    }
  });
});

describe('saleDeliveryFor (§5.1)', () => {
  it('maps every shipment status to the sale deliveryStatus to write (null = leave it)', () => {
    expect(saleDeliveryFor('IN_TRANSIT')).toBe('SHIPPED');
    expect(saleDeliveryFor('OUT_FOR_DELIVERY')).toBe('SHIPPED');
    expect(saleDeliveryFor('EXCEPTION')).toBe('SHIPPED');
    expect(saleDeliveryFor('DELIVERED')).toBe('DELIVERED');
    expect(saleDeliveryFor('RETURNED')).toBe('PENDING');
    expect(saleDeliveryFor('CANCELLED')).toBe('PENDING');
    for (const status of [
      'PURCHASING',
      'PURCHASED',
      'PURCHASE_UNKNOWN',
      'FAILED',
      'PICKUP_REQUESTED',
      'CANCEL_REQUESTED',
    ] as const) {
      expect(saleDeliveryFor(status)).toBeNull();
    }
  });
});

describe('isTrackableShipment', () => {
  it('needs a tracking number and a non-terminal bought status', () => {
    expect(
      isTrackableShipment({ status: 'PURCHASED', trackingNumber: 'T' }),
    ).toBe(true);
    expect(
      isTrackableShipment({ status: 'EXCEPTION', trackingNumber: 'T' }),
    ).toBe(true);
    expect(
      isTrackableShipment({ status: 'PURCHASED', trackingNumber: null }),
    ).toBe(false);
    for (const status of [
      'DELIVERED',
      'RETURNED',
      'CANCELLED',
      'FAILED',
      'PURCHASE_UNKNOWN',
      'PURCHASING',
    ] as const) {
      expect(isTrackableShipment({ status, trackingNumber: 'T' })).toBe(false);
    }
    // T6 — an unconfirmed cancel is polled / refreshable (reconciles it).
    expect(
      isTrackableShipment({ status: 'CANCEL_REQUESTED', trackingNumber: 'T' }),
    ).toBe(true);
  });
});
