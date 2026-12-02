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
        computedChargeCents: 1500,
        chargeCents: 1000,
        adjustments: [],
      },
      shipments: [],
      actions: [],
    });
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
