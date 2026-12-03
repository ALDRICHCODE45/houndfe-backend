import {
  orderActions,
  toOrderDetailView,
  toOrderListFacts,
  type OrderDetailFacts,
} from './pos-order-read';

const can = (...grants: string[]) => ({
  can: (action: string, subject: string) =>
    grants.includes(`${action}:${subject}`),
});

describe('orderActions (contract §10.3)', () => {
  const pickup = {
    status: 'CONFIRMED',
    deliveryMethod: 'STORE_PICKUP' as const,
    deliveryStatus: 'PENDING',
    openDebtCents: 700,
  };

  it('pending pickup with balance → handover + collect_balance (update:Sale)', () => {
    expect(orderActions(pickup, can('update:Sale'))).toEqual([
      'handover',
      'collect_balance',
    ]);
  });

  it('no caller, no update:Sale, a counter sale or a non-confirmed sale → none', () => {
    expect(orderActions(pickup, null)).toEqual([]);
    expect(orderActions(pickup, can('read:Sale'))).toEqual([]);
    expect(
      orderActions({ ...pickup, deliveryMethod: null }, can('update:Sale')),
    ).toEqual([]);
    expect(
      orderActions({ ...pickup, status: 'CANCELED' }, can('update:Sale')),
    ).toEqual([]);
  });

  it('delivered pickup without balance → none; own route with balance → collect_balance', () => {
    expect(
      orderActions(
        { ...pickup, deliveryStatus: 'DELIVERED', openDebtCents: 0 },
        can('update:Sale'),
      ),
    ).toEqual([]);
    expect(
      orderActions(
        { ...pickup, deliveryMethod: 'OWN_ROUTE' },
        can('update:Sale'),
      ),
    ).toEqual(['collect_balance']);
  });
});

describe('orderActions — shipments (T4, §10.3)', () => {
  const NOW = new Date('2026-12-02T18:00:00.000Z');
  const carrier = {
    status: 'CONFIRMED',
    deliveryMethod: 'CARRIER' as const,
    deliveryStatus: 'PENDING',
    openDebtCents: 0,
    shipment: null,
    now: NOW,
  };
  const active = (status: string, createdAt = NOW) => ({
    ...carrier,
    shipment: { status: status as never, createdAt },
  });

  it('paid carrier order without an active shipment → buy_label (create:Shipment)', () => {
    expect(orderActions(carrier, can('create:Shipment'))).toEqual([
      'buy_label',
    ]);
    expect(orderActions(carrier, can('update:Sale'))).toEqual([]);
  });

  it('balance due → no buy_label (D2), collect_balance with update:Sale', () => {
    expect(
      orderActions(
        { ...carrier, openDebtCents: 100 },
        can('create:Shipment', 'update:Sale'),
      ),
    ).toEqual(['collect_balance']);
  });

  it('a cancelled / failed last shipment does not block buy_label', () => {
    for (const status of ['CANCELLED', 'FAILED']) {
      expect(orderActions(active(status), can('create:Shipment'))).toEqual([
        'buy_label',
      ]);
    }
  });

  it('purchased label → reprint_label + refresh_tracking (read:Shipment), never buy_label', () => {
    expect(
      orderActions(
        active('PURCHASED'),
        can('create:Shipment', 'read:Shipment'),
      ),
      // T6 — plus request_pickup (create:Shipment, no pickup yet).
    ).toEqual(['reprint_label', 'refresh_tracking', 'request_pickup']);
    expect(orderActions(active('IN_TRANSIT'), can('read:Shipment'))).toEqual([
      'reprint_label',
      'refresh_tracking',
    ]);
    expect(orderActions(active('IN_TRANSIT'), can('create:Shipment'))).toEqual(
      [],
    );
  });

  it('T5: refresh_tracking only while the shipment is trackable (non-terminal)', () => {
    const read = can('read:Shipment');
    for (const status of [
      'PURCHASED',
      'PICKUP_REQUESTED',
      'IN_TRANSIT',
      'OUT_FOR_DELIVERY',
      'EXCEPTION',
      // T6 — an unconfirmed cancel can be refreshed (reconciles it).
      'CANCEL_REQUESTED',
    ]) {
      expect(orderActions(active(status), read)).toContain('refresh_tracking');
    }
    for (const status of [
      'DELIVERED',
      'RETURNED',
      'PURCHASE_UNKNOWN',
      'PURCHASING',
      'CANCELLED',
      'FAILED',
    ]) {
      expect(orderActions(active(status), read)).not.toContain(
        'refresh_tracking',
      );
    }
  });

  it('T6: cancel_label (delete:Shipment) while cancellable; request_pickup (create:Shipment) on a purchased label without pickup', () => {
    const del = can('delete:Shipment');
    for (const status of ['PURCHASED', 'PICKUP_REQUESTED', 'EXCEPTION']) {
      expect(orderActions(active(status), del)).toEqual(['cancel_label']);
    }
    for (const status of [
      // T6 verify D1: a cancel already out is not offered again.
      'CANCEL_REQUESTED',
      'PURCHASING',
      'PURCHASE_UNKNOWN',
      'IN_TRANSIT',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'RETURNED',
    ]) {
      expect(orderActions(active(status), del)).not.toContain('cancel_label');
    }
    expect(orderActions(active('PURCHASED'), can('create:Shipment'))).toEqual([
      'request_pickup',
    ]);
    expect(
      orderActions(
        {
          ...carrier,
          shipment: {
            status: 'PURCHASED' as never,
            createdAt: NOW,
            pickupStatus: 'UNKNOWN',
          },
        },
        can('create:Shipment'),
      ),
    ).toEqual([]);
    expect(
      orderActions(active('PICKUP_REQUESTED'), can('create:Shipment')),
    ).toEqual([]);
    // Order in the array.
    expect(
      orderActions(
        active('PURCHASED'),
        can('create:Shipment', 'read:Shipment', 'delete:Shipment'),
      ),
    ).toEqual([
      'reprint_label',
      'refresh_tracking',
      'request_pickup',
      'cancel_label',
    ]);
  });

  it('PURCHASE_UNKNOWN → reconcile (manage:Shipment) only', () => {
    expect(
      orderActions(
        active('PURCHASE_UNKNOWN'),
        can('create:Shipment', 'read:Shipment', 'manage:Shipment'),
      ),
    ).toEqual(['reconcile']);
    expect(
      orderActions(active('PURCHASE_UNKNOWN'), can('create:Shipment')),
    ).toEqual([]);
  });

  it('PURCHASING: nothing while in flight; reconcile after the lease', () => {
    const all = can('create:Shipment', 'read:Shipment', 'manage:Shipment');
    expect(orderActions(active('PURCHASING'), all)).toEqual([]);
    expect(
      orderActions(
        active('PURCHASING', new Date(NOW.getTime() - 11 * 60 * 1000)),
        all,
      ),
    ).toEqual(['reconcile']);
  });

  it('no shipment actions on a non-carrier or canceled order', () => {
    const all = can('create:Shipment', 'read:Shipment', 'manage:Shipment');
    expect(
      orderActions({ ...carrier, deliveryMethod: 'OWN_ROUTE' }, all),
    ).toEqual([]);
    expect(orderActions({ ...carrier, status: 'CANCELED' }, all)).toEqual([]);
  });
});

describe('toOrderListFacts', () => {
  it('null for a counter sale; ISO date for pickupBy', () => {
    expect(
      toOrderListFacts({
        deliveryMethod: null,
        pickupBy: null,
        openDebtCents: 0,
      }),
    ).toBeNull();
    expect(
      toOrderListFacts({
        deliveryMethod: 'STORE_PICKUP',
        pickupBy: new Date('2026-12-10T00:00:00.000Z'),
        openDebtCents: 5,
      }),
    ).toEqual({
      deliveryMethod: 'STORE_PICKUP',
      pickupBy: '2026-12-10',
      openDebtCents: 5,
    });
  });

  it('T6: the row shipment carries lastTrackedAt; its state carries pickupStatus for the actions', () => {
    const at = new Date('2026-12-02T18:00:00.000Z');
    const facts = toOrderListFacts({
      deliveryMethod: 'CARRIER',
      pickupBy: null,
      openDebtCents: 0,
      shipments: [
        {
          id: 'shp-1',
          status: 'PURCHASED',
          provider: 'ENVIOS_PERROS',
          carrier: 'DHL',
          trackingNumber: 'TN1',
          createdAt: at,
          pickupStatus: 'REQUESTED',
          lastTrackedAt: at,
          events: [],
        },
      ],
    });
    expect(facts?.shipment).toMatchObject({
      id: 'shp-1',
      lastTrackedAt: at.toISOString(),
    });
    expect(facts?.shipmentState).toEqual({
      status: 'PURCHASED',
      createdAt: at,
      pickupStatus: 'REQUESTED',
    });
  });
});

describe('toOrderDetailView (contract §10.4)', () => {
  const base: OrderDetailFacts = {
    deliveryMethod: 'CARRIER',
    pickupBy: null,
    shippingAddressId: 'addr-1',
    customerEmail: null,
    storeEmailConfigured: true,
    pickupLocation: null,
    selectedShippingOptionId: 'opt_2',
    shippingChargeCents: 1000,
    shippingChargeComputedCents: 1500,
    shippingInsuranceChargedToCustomer: false,
    quote: {
      id: 'quote-row',
      expiresAt: new Date('2026-12-01T19:30:00.000Z'),
      options: [
        { optionId: 'opt_1', provider: 'X', carrier: 'A', service: 'a' },
        {
          optionId: 'opt_2',
          provider: 'SKYDROPX',
          carrier: 'FedEx',
          service: 'Express',
          etaDays: 1,
          costCents: 30000,
          creditCents: 24000,
          insuranceCostCents: null,
        },
      ],
      ownRoute: null,
    },
    adjustments: [],
  };
  const state = {
    status: 'CONFIRMED',
    deliveryStatus: 'PENDING',
    openDebtCents: 0,
  };

  it('reads the selected option of the quote; shipments empty until slice 4', () => {
    expect(toOrderDetailView(base, state, can('update:Sale'))).toEqual({
      deliveryMethod: 'CARRIER',
      pickupBy: null,
      shippingAddressId: 'addr-1',
      contact: {
        customerEmail: null,
        usesStoreEmail: true,
        storeEmailConfigured: true,
      },
      pickupLocation: null,
      shipping: {
        quoteId: 'quote-row',
        quoteExpiresAt: '2026-12-01T19:30:00.000Z',
        selectedOptionId: 'opt_2',
        provider: 'SKYDROPX',
        carrier: 'FedEx',
        service: 'Express',
        etaDays: 1,
        costCents: 30000,
        creditCents: 24000,
        insuranceCostCents: null,
        insuranceChargedToCustomer: false,
        declaredValueCents: null,
        computedChargeCents: 1500,
        chargeCents: 1000,
        adjustments: [],
        pickup: null,
        // shipping-support-policy / T2 — a quote without a policy snapshot.
        support: null,
        freeShippingRemainingCents: null,
      },
      shipments: [],
      actions: [],
    });
  });

  describe('shipping-support-policy T2: order.shipping.support = the selected option snapshot', () => {
    const snapshot = (freeShippingRemainingCents: number | null) => ({
      supportPolicyId: 'policy-1',
      supportPolicyVersion: 3,
      supportBreakdown: {
        breakdown: [
          { type: 'PER_PIECE', amountCents: 24000, applies: true },
          { type: 'FREE_FROM_TOTAL', amountCents: 0, applies: true },
        ],
        winningRule: 'PER_PIECE',
        cappedBy: null,
        freeShippingRemainingCents,
      },
    });
    const support = (freeShippingRemainingCents: number | null) => ({
      policyVersion: 3,
      breakdown: [
        { type: 'PER_PIECE', amountCents: 24000, applies: true },
        { type: 'FREE_FROM_TOTAL', amountCents: 0, applies: true },
      ],
      winningRule: 'PER_PIECE',
      cappedBy: null,
      freeShippingRemainingCents,
    });
    const shippingOf = (facts: OrderDetailFacts) =>
      toOrderDetailView(facts, state, null).shipping;

    it('carrier selection → that option snapshot, freeShippingRemainingCents mirrored', () => {
      const options = base.quote!.options as Array<Record<string, unknown>>;
      const facts: OrderDetailFacts = {
        ...base,
        quote: {
          ...base.quote!,
          options: [
            { ...options[0], ...snapshot(99) },
            { ...options[1], ...snapshot(30000) },
          ],
        },
      };
      expect(shippingOf(facts)).toMatchObject({
        support: support(30000),
        freeShippingRemainingCents: 30000,
      });
    });

    it('own-route selection → the own-route snapshot; no selection → null', () => {
      const ownRoute: OrderDetailFacts = {
        ...base,
        deliveryMethod: 'OWN_ROUTE',
        selectedShippingOptionId: 'own_route',
        quote: {
          ...base.quote!,
          ownRoute: {
            costCents: 9000,
            creditCents: 9000,
            customerChargeCents: 0,
            ...snapshot(null),
          },
        },
      };
      expect(shippingOf(ownRoute)).toMatchObject({
        support: support(null),
        freeShippingRemainingCents: null,
      });
      const options = base.quote!.options as Array<Record<string, unknown>>;
      const unselected: OrderDetailFacts = {
        ...base,
        selectedShippingOptionId: null,
        quote: {
          ...base.quote!,
          options: options.map((o) => ({ ...o, ...snapshot(500) })),
        },
      };
      expect(shippingOf(unselected)).toMatchObject({
        support: null,
        freeShippingRemainingCents: null,
      });
    });

    it('L16: order.shipping.support rows carry the stored rule; a pre-L16 snapshot → rule null', () => {
      const options = base.quote!.options as Array<Record<string, unknown>>;
      const withRule = snapshot(null);
      withRule.supportBreakdown.breakdown = [
        {
          type: 'PER_PIECE',
          amountCents: 24000,
          applies: true,
          rule: {
            amountCents: 12000,
            minUnitPriceCents: 50000,
            qualifyingUnits: 2,
          },
        } as (typeof withRule.supportBreakdown.breakdown)[number],
      ];
      const read = (stored: object) =>
        shippingOf({
          ...base,
          quote: {
            ...base.quote!,
            // The selected option is the second one (see above).
            options: [options[0], { ...options[1], ...stored }],
          },
        })?.support?.breakdown;
      expect(read(withRule)).toEqual([
        {
          type: 'PER_PIECE',
          amountCents: 24000,
          applies: true,
          rule: {
            amountCents: 12000,
            minUnitPriceCents: 50000,
            qualifyingUnits: 2,
          },
        },
      ]);
      expect(read(snapshot(null))).toEqual([
        { type: 'PER_PIECE', amountCents: 24000, applies: true, rule: null },
        { type: 'FREE_FROM_TOTAL', amountCents: 0, applies: true, rule: null },
      ]);
    });
  });

  describe('T6 (§10.6): order.shipping.pickup = the selected option rules', () => {
    const EP_PICKUP = {
      available: true,
      requiredAtPurchase: false,
      earliestDate: '2026-12-02',
      latestDate: '2026-12-05',
      weekdaysOnly: true,
      windows: [{ from: '11:00', to: '19:00' }],
    };
    const withOptions = (
      options: unknown[],
      partial: Partial<OrderDetailFacts> = {},
    ): OrderDetailFacts => ({
      ...base,
      selectedShippingOptionId: 'opt_1',
      quote: { ...base.quote!, options },
      ...partial,
    });
    const option = (pickup: unknown, extra: Record<string, unknown> = {}) => ({
      optionId: 'opt_1',
      provider: 'ENVIOS_PERROS',
      carrier: 'DHL',
      service: 'Económica',
      etaDays: 2,
      costCents: 15000,
      creditCents: 0,
      insuranceCostCents: null,
      pickup,
      ...extra,
    });
    const pickupOf = (facts: OrderDetailFacts) =>
      toOrderDetailView(facts, state, null).shipping?.pickup;

    it('Envíos Perros option with pickup → the stored §10.6 object', () => {
      expect(pickupOf(withOptions([option(EP_PICKUP)]))).toEqual(EP_PICKUP);
    });

    it('Estafeta → available false; «con Recolección» → requiredAtPurchase', () => {
      const none = {
        available: false,
        requiredAtPurchase: false,
        earliestDate: null,
        latestDate: null,
        weekdaysOnly: null,
        windows: null,
      };
      expect(
        pickupOf(withOptions([option(none, { carrier: 'Estafeta' })])),
      ).toEqual(none);
      expect(
        pickupOf(
          withOptions([option({ ...EP_PICKUP, requiredAtPurchase: true })]),
        ),
      ).toMatchObject({ available: true, requiredAtPurchase: true });
    });

    it('Skydropx → availability with null dates / windows', () => {
      const sky = {
        available: true,
        requiredAtPurchase: false,
        earliestDate: null,
        latestDate: null,
        weekdaysOnly: null,
        windows: null,
      };
      expect(
        pickupOf(withOptions([option(sky, { provider: 'SKYDROPX' })])),
      ).toEqual(sky);
    });

    it('no selection / own route / store pickup → null', () => {
      expect(
        pickupOf(
          withOptions([option(EP_PICKUP)], { selectedShippingOptionId: null }),
        ),
      ).toBeNull();
      expect(
        pickupOf(
          withOptions([option(EP_PICKUP)], {
            deliveryMethod: 'OWN_ROUTE',
            selectedShippingOptionId: null,
            quote: {
              ...base.quote!,
              options: [option(EP_PICKUP)],
              ownRoute: { costCents: 5000, creditCents: 0 },
            },
          }),
        ),
      ).toBeNull();
      expect(
        toOrderDetailView(
          { ...base, deliveryMethod: 'STORE_PICKUP', quote: null },
          state,
          null,
        ).shipping,
      ).toBeNull();
    });

    it('order.shipments[] carry pickup.rules from the selected option and the label date', () => {
      const facts = withOptions([option(EP_PICKUP)], {
        shipments: [
          {
            record: {
              id: 'shp-1',
              saleId: 'sale-1',
              provider: 'ENVIOS_PERROS',
              providerShipmentId: 'TN1',
              carrier: 'DHL',
              service: 'Económica',
              trackingNumber: 'TN1',
              trackingUrl: null,
              status: 'PURCHASED',
              quotedCostCents: 15000,
              costCents: 15000,
              insuranceCostCents: null,
              declaredValueCents: null,
              policyNumber: null,
              labelFormat: 'thermal_4x6',
              labelStorageKey: 'k',
              policyStorageKey: null,
              insurance: null,
              pickupStatus: null,
              pickupDate: null,
              refundStatus: 'NONE',
              refundedCents: null,
              failureCode: null,
              failureMessage: null,
              purchasedAt: new Date('2026-12-04T23:00:00.000Z'),
              reconcileResolution: null,
              reconcileReason: null,
              reconciledByUserId: null,
              reconciledAt: null,
              createdAt: new Date('2026-12-04T23:00:00.000Z'),
              updatedAt: new Date('2026-12-04T23:00:00.000Z'),
            },
            events: [],
          },
        ],
      });
      expect(
        toOrderDetailView(
          facts,
          { ...state, now: new Date('2026-12-05T18:00:00.000Z') },
          null,
        ).shipments[0].pickup,
      ).toMatchObject({
        status: null,
        rules: {
          available: true,
          earliestDate: '2026-12-05',
          latestDate: '2026-12-08',
          weekdaysOnly: true,
        },
      });
    });
  });

  it('T6 (L21): exposes the declared value of the selected quote', () => {
    expect(
      toOrderDetailView(
        { ...base, quote: { ...base.quote!, declaredValueCents: 120000 } },
        state,
        null,
      ).shipping,
    ).toMatchObject({ declaredValueCents: 120000 });
  });

  it('no selection (no quote) → shipping null', () => {
    expect(
      toOrderDetailView(
        { ...base, deliveryMethod: 'STORE_PICKUP', quote: null },
        state,
        null,
      ).shipping,
    ).toBeNull();
  });
});
