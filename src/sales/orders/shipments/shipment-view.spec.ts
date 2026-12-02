/**
 * pos-orders-shipping / T4 (S5; contract §4.4, §10.3, §10.4) — pure shipment
 * response, list summary, list filter mapping and reconcile eligibility.
 */
import {
  isActiveShipmentStatus,
  isReconcilable,
  PURCHASING_LEASE_MS,
  SHIPMENT_STATUS_FILTER,
  toShipmentSummary,
  toShipmentView,
  type ShipmentEventRecord,
  type ShipmentRecord,
} from './shipment-view';

const NOW = new Date('2026-12-02T18:00:00.000Z');

function shipmentRecord(partial: Partial<ShipmentRecord> = {}): ShipmentRecord {
  return {
    id: 'shp-1',
    saleId: 'sale-1',
    provider: 'ENVIOS_PERROS',
    providerShipmentId: 'TN1',
    carrier: 'Estafeta',
    service: 'Económica',
    trackingNumber: 'TN1',
    trackingUrl: null,
    status: 'PURCHASED',
    quotedCostCents: 17500,
    costCents: 15000,
    insuranceCostCents: 2500,
    declaredValueCents: 150000,
    policyNumber: 'POL-1',
    labelFormat: 'thermal_4x6',
    labelStorageKey: 'pos-shipments/t/shp-1/label-thermal_4x6.pdf',
    policyStorageKey: null,
    insurance: { commodityId: 1669 },
    pickupStatus: null,
    pickupDate: null,
    refundStatus: 'NONE',
    refundedCents: null,
    failureCode: null,
    failureMessage: null,
    purchasedAt: new Date('2026-12-02T17:00:00.000Z'),
    reconcileResolution: null,
    reconcileReason: null,
    reconciledByUserId: null,
    reconciledAt: null,
    createdAt: new Date('2026-12-02T16:59:00.000Z'),
    updatedAt: new Date('2026-12-02T17:00:00.000Z'),
    ...partial,
  };
}

const EVENT: ShipmentEventRecord = {
  status: 'PURCHASED',
  description: 'Guía generada',
  location: null,
  occurredAt: new Date('2026-12-02T17:00:00.000Z'),
  source: 'SYSTEM',
};

describe('toShipmentView (§4.4 + §10.4)', () => {
  it('renders a purchased, insured Envíos Perros label', () => {
    expect(toShipmentView(shipmentRecord(), [EVENT])).toEqual({
      id: 'shp-1',
      saleId: 'sale-1',
      provider: 'ENVIOS_PERROS',
      carrier: 'Estafeta',
      service: 'Económica',
      trackingNumber: 'TN1',
      trackingUrl: null,
      status: 'PURCHASED',
      labelFormat: 'thermal_4x6',
      labelAvailable: true,
      quotedCostCents: 17500,
      costCents: 15000,
      insurance: {
        declaredValueCents: 150000,
        costCents: 2500,
        policyNumber: 'POL-1',
        policyAvailable: false,
      },
      pickup: null,
      refund: null,
      cancellation: null,
      failure: null,
      reconciliation: null,
      lastEvent: {
        status: 'PURCHASED',
        description: 'Guía generada',
        occurredAt: '2026-12-02T17:00:00.000Z',
      },
      labelUrl: '/shipments/shp-1/label',
      insurancePolicyUrl: '/shipments/shp-1/insurance-policy',
      events: [
        {
          status: 'PURCHASED',
          description: 'Guía generada',
          location: null,
          occurredAt: '2026-12-02T17:00:00.000Z',
          source: 'SYSTEM',
        },
      ],
      purchasedAt: '2026-12-02T17:00:00.000Z',
      pendingReason: null,
      lastTrackedAt: null,
      createdAt: '2026-12-02T16:59:00.000Z',
      updatedAt: '2026-12-02T17:00:00.000Z',
    });
  });

  it.each<[string, Partial<ShipmentRecord>, 'LABEL_PENDING' | null]>([
    [
      'PURCHASE_UNKNOWN with labelPending',
      { status: 'PURCHASE_UNKNOWN', providerRef: { labelPending: true } },
      'LABEL_PENDING',
    ],
    [
      'PURCHASING with labelPending',
      { status: 'PURCHASING', providerRef: { labelPending: true } },
      'LABEL_PENDING',
    ],
    [
      'PURCHASE_UNKNOWN without the marker',
      { status: 'PURCHASE_UNKNOWN', providerRef: { rateId: 'r' } },
      null,
    ],
    [
      'PURCHASED keeps no pending reason even with a stale marker',
      { status: 'PURCHASED', providerRef: { labelPending: true } },
      null,
    ],
    ['no providerRef', { status: 'PURCHASE_UNKNOWN' }, null],
  ])('S5 (L45) pendingReason: %s', (_name, partial, reason) => {
    expect(toShipmentView(shipmentRecord(partial), []).pendingReason).toBe(
      reason,
    );
  });

  it('T6 (FE): lastTrackedAt = the last provider pull (poll / refresh), even without new events', () => {
    expect(
      toShipmentView(shipmentRecord({ lastTrackedAt: NOW }), []).lastTrackedAt,
    ).toBe(NOW.toISOString());
  });

  it('no label / policy URLs before the purchase; failure and reconciliation shown', () => {
    const view = toShipmentView(
      shipmentRecord({
        status: 'FAILED',
        trackingNumber: null,
        labelStorageKey: null,
        policyNumber: null,
        insurance: null,
        declaredValueCents: null,
        failureCode: 'RECONCILED_NOT_PURCHASED',
        failureMessage: null,
        reconcileResolution: 'not_purchased',
        reconcileReason: 'Verificado en el panel',
        reconciledByUserId: 'u-mgr',
        reconciledAt: NOW,
      }),
      [],
    );
    expect(view).toMatchObject({
      labelAvailable: false,
      labelUrl: null,
      insurancePolicyUrl: null,
      insurance: null,
      lastEvent: null,
      failure: {
        code: 'RECONCILED_NOT_PURCHASED',
        message: null,
        providerPaymentStatus: null,
      },
      reconciliation: {
        resolution: 'not_purchased',
        reason: 'Verificado en el panel',
        userId: 'u-mgr',
        at: NOW.toISOString(),
      },
    });
  });

  it.each<[unknown, 'paid' | 'refunded' | null]>([
    [{ rateId: 'r', providerPaymentStatus: 'paid' }, 'paid'],
    [{ rateId: 'r', providerPaymentStatus: 'refunded' }, 'refunded'],
    [{ rateId: 'r', providerPaymentStatus: null }, null],
    [{ rateId: 'r', providerPaymentStatus: 'pending' }, null],
    [{ rateId: 'r' }, null],
    [null, null],
    [undefined, null],
  ])(
    'FE: FAILED providerRef %p → failure.providerPaymentStatus %p (key always present)',
    (providerRef, expected) => {
      const view = toShipmentView(
        shipmentRecord({
          status: 'FAILED',
          trackingNumber: null,
          labelStorageKey: null,
          failureCode: 'RECONCILED_NOT_PURCHASED',
          failureMessage: 'No hay servicios disponibles',
          providerRef,
        }),
        [],
      );
      expect(view.failure).toStrictEqual({
        code: 'RECONCILED_NOT_PURCHASED',
        message: 'No hay servicios disponibles',
        providerPaymentStatus: expected,
      });
    },
  );

  it('T6: pickup (window + folio), cancellation and refund blocks', () => {
    const view = toShipmentView(
      shipmentRecord({
        status: 'CANCELLED',
        pickupStatus: 'REQUESTED',
        pickupDate: new Date('2026-12-03T00:00:00.000Z'),
        pickupRef: 'PICKUP-1',
        pickupWindowFrom: '11:00',
        pickupWindowTo: '16:00',
        refundStatus: 'PENDING',
        refundedCents: null,
        cancelReason: 'El cliente canceló',
        cancelledByUserId: 'u-mgr',
        cancelRequestedAt: NOW,
        cancelledAt: NOW,
      }),
      [],
    );
    expect(view).toMatchObject({
      pickup: {
        status: 'REQUESTED',
        date: '2026-12-03',
        windowFrom: '11:00',
        windowTo: '16:00',
        ref: 'PICKUP-1',
      },
      refund: { status: 'PENDING', refundedCents: null },
      cancellation: {
        reason: 'El cliente canceló',
        userId: 'u-mgr',
        requestedAt: NOW.toISOString(),
        cancelledAt: NOW.toISOString(),
      },
      // A cancelled label cannot be reprinted.
      labelUrl: null,
    });
    expect(view.refund).toEqual({
      status: 'PENDING',
      refundedCents: null,
      daysRemaining: null,
    });
  });

  it('EP audit: refund.daysRemaining counts down from the provider answer at cancel time', () => {
    const cancelled = shipmentRecord({
      status: 'CANCELLED',
      refundStatus: 'PENDING',
      cancelRequestedAt: new Date('2026-11-30T18:00:00.000Z'),
      cancelledAt: new Date('2026-11-30T18:00:00.000Z'),
      providerRef: { courier: 'DHL', refundDaysRemaining: 7 },
    });
    // Without a clock: the provider value as reported.
    expect(toShipmentView(cancelled, []).refund?.daysRemaining).toBe(7);
    // Two whole days later: 5 left.
    expect(
      toShipmentView(cancelled, [], { option: null, now: NOW }).refund
        ?.daysRemaining,
    ).toBe(5);
    // Never negative; a refunded label has nothing pending.
    expect(
      toShipmentView(cancelled, [], {
        option: null,
        now: new Date('2026-12-30T18:00:00.000Z'),
      }).refund?.daysRemaining,
    ).toBe(0);
    expect(
      toShipmentView({ ...cancelled, refundStatus: 'REFUNDED' }, [], {
        option: null,
        now: NOW,
      }).refund?.daysRemaining,
    ).toBeNull();
  });

  describe('T6 (§10.6): pickup.rules recomputed from the label date', () => {
    const EP_OPTION = {
      carrier: 'DHL',
      service: 'Económica',
      pickup: {
        available: true,
        requiredAtPurchase: false,
        earliestDate: '2026-11-28',
        latestDate: '2026-12-01',
        weekdaysOnly: true,
        windows: [{ from: '11:00', to: '19:00' }],
      },
    };
    const dhl = (partial: Partial<ShipmentRecord> = {}) =>
      shipmentRecord({ carrier: 'DHL', ...partial });

    it('Envíos Perros with pickup, none asked yet → pickup {status null, rules}', () => {
      expect(
        toShipmentView(dhl(), [], { option: EP_OPTION, now: NOW }).pickup,
      ).toEqual({
        status: null,
        date: null,
        windowFrom: null,
        windowTo: null,
        ref: null,
        rules: {
          available: true,
          requiredAtPurchase: false,
          earliestDate: '2026-12-03',
          latestDate: '2026-12-05',
          weekdaysOnly: true,
          windows: [
            { from: '11:00', to: '16:00' },
            { from: '12:00', to: '17:00' },
            { from: '13:00', to: '18:00' },
            { from: '14:00', to: '19:00' },
          ],
        },
      });
    });

    it('the label purchase date shifts the window (not the quote dates)', () => {
      const labelAt = new Date('2026-12-04T23:00:00.000Z'); // Fri 17:00 CDMX
      expect(
        toShipmentView(dhl({ purchasedAt: labelAt }), [], {
          option: EP_OPTION,
          now: labelAt,
        }).pickup?.rules,
      ).toMatchObject({ earliestDate: '2026-12-05', latestDate: '2026-12-07' });
    });

    it('a requested pickup keeps its fields and carries the rules', () => {
      expect(
        toShipmentView(
          dhl({
            status: 'PICKUP_REQUESTED',
            pickupStatus: 'REQUESTED',
            pickupDate: new Date('2026-12-03T00:00:00.000Z'),
          }),
          [],
          { option: EP_OPTION, now: NOW },
        ).pickup,
      ).toMatchObject({
        status: 'REQUESTED',
        date: '2026-12-03',
        rules: { available: true, earliestDate: '2026-12-03' },
      });
    });

    it('Estafeta (no pickup) → rules available false; option without pickup info / unknown option → pickup null', () => {
      expect(
        toShipmentView(shipmentRecord(), [], {
          option: {
            carrier: 'Estafeta',
            service: 'Económica',
            pickup: {
              available: false,
              requiredAtPurchase: false,
              earliestDate: null,
              latestDate: null,
              weekdaysOnly: null,
              windows: null,
            },
          },
          now: NOW,
        }).pickup?.rules,
      ).toEqual({
        available: false,
        requiredAtPurchase: false,
        earliestDate: null,
        latestDate: null,
        weekdaysOnly: null,
        windows: null,
      });
      expect(
        toShipmentView(dhl(), [], {
          option: { ...EP_OPTION, pickup: null },
          now: NOW,
        }).pickup,
      ).toBeNull();
      expect(
        toShipmentView(dhl(), [], { option: null, now: NOW }).pickup,
      ).toBeNull();
    });

    it('requiredAtPurchase service → not available after the label', () => {
      expect(
        toShipmentView(dhl(), [], {
          option: {
            ...EP_OPTION,
            pickup: { ...EP_OPTION.pickup, requiredAtPurchase: true },
          },
          now: NOW,
        }).pickup?.rules,
      ).toMatchObject({
        available: false,
        requiredAtPurchase: true,
        earliestDate: null,
      });
    });

    it('Skydropx: only today as earliest day; latest / weekdays / windows null', () => {
      expect(
        toShipmentView(dhl({ provider: 'SKYDROPX' }), [], {
          option: {
            ...EP_OPTION,
            pickup: {
              available: true,
              requiredAtPurchase: false,
              earliestDate: null,
              latestDate: null,
              weekdaysOnly: null,
              windows: null,
            },
          },
          now: NOW,
        }).pickup?.rules,
      ).toEqual({
        available: true,
        requiredAtPurchase: false,
        earliestDate: '2026-12-02',
        latestDate: null,
        weekdaysOnly: null,
        windows: null,
      });
    });

    it('a requested pickup without context → rules null', () => {
      expect(
        toShipmentView(
          shipmentRecord({ pickupStatus: 'UNKNOWN', pickupDate: null }),
          [],
        ).pickup,
      ).toMatchObject({ status: 'UNKNOWN', rules: null });
    });
  });

  it('lastEvent is the newest of the given events (newest first)', () => {
    const later = {
      ...EVENT,
      status: 'IN_TRANSIT',
      description: 'En tránsito',
      occurredAt: NOW,
    };
    expect(toShipmentView(shipmentRecord(), [later, EVENT]).lastEvent).toEqual({
      status: 'IN_TRANSIT',
      description: 'En tránsito',
      occurredAt: NOW.toISOString(),
    });
  });
});

describe('toShipmentSummary (§10.3 list row)', () => {
  it('keeps id, status, provider, carrier, tracking and the last event', () => {
    expect(toShipmentSummary(shipmentRecord(), EVENT)).toEqual({
      id: 'shp-1',
      status: 'PURCHASED',
      provider: 'ENVIOS_PERROS',
      carrier: 'Estafeta',
      trackingNumber: 'TN1',
      lastEvent: {
        status: 'PURCHASED',
        description: 'Guía generada',
        occurredAt: '2026-12-02T17:00:00.000Z',
      },
      lastTrackedAt: null,
    });
    expect(
      toShipmentSummary(shipmentRecord({ lastTrackedAt: NOW }), EVENT)
        .lastTrackedAt,
    ).toBe(NOW.toISOString());
  });
});

describe('active / reconcilable', () => {
  it('only CANCELLED and FAILED are not active', () => {
    expect(isActiveShipmentStatus('PURCHASING')).toBe(true);
    expect(isActiveShipmentStatus('PURCHASE_UNKNOWN')).toBe(true);
    expect(isActiveShipmentStatus('DELIVERED')).toBe(true);
    expect(isActiveShipmentStatus('FAILED')).toBe(false);
    expect(isActiveShipmentStatus('CANCELLED')).toBe(false);
  });

  it('PURCHASE_UNKNOWN always; PURCHASING only after the lease (crashed request)', () => {
    expect(
      isReconcilable({ status: 'PURCHASE_UNKNOWN', createdAt: NOW }, NOW),
    ).toBe(true);
    expect(isReconcilable({ status: 'PURCHASING', createdAt: NOW }, NOW)).toBe(
      false,
    );
    expect(
      isReconcilable(
        {
          status: 'PURCHASING',
          createdAt: new Date(NOW.getTime() - PURCHASING_LEASE_MS),
        },
        NOW,
      ),
    ).toBe(true);
    expect(isReconcilable({ status: 'PURCHASED', createdAt: NOW }, NOW)).toBe(
      false,
    );
  });
});

describe('SHIPMENT_STATUS_FILTER (§10.3)', () => {
  it('maps the list filter values onto shipment statuses', () => {
    expect(SHIPMENT_STATUS_FILTER).toEqual({
      PURCHASING: ['PURCHASING'],
      PURCHASE_UNKNOWN: ['PURCHASE_UNKNOWN'],
      ACTIVE: [
        'PURCHASED',
        'PICKUP_REQUESTED',
        'IN_TRANSIT',
        'OUT_FOR_DELIVERY',
        'EXCEPTION',
        'RETURNED',
        'CANCEL_REQUESTED',
      ],
      DELIVERED: ['DELIVERED'],
    });
  });
});
