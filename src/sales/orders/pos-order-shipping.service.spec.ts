/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
/**
 * pos-orders-shipping / T2 (S1, S3, S3b, S10) — POS order shipping service
 * with an in-memory store and fake providers (no database, no provider).
 */
import type { HttpException } from '@nestjs/common';
import { InsufficientPermissionsError } from '../../shared/domain/domain-error';
import type { DeliveryZoneRecord } from '../../delivery-zones/domain/delivery-zone.repository';
import { QuoteAbortedError } from '../../shipping/pos-quotes/application/quote-all-providers';
import { EnviosPerrosLabelProvider } from '../../shipping/pos-quotes/infrastructure/envios-perros-label-provider';
import { readPosQuoteOptions } from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import type {
  ProviderRate,
  ShippingLabelProvider,
} from '../../shipping/pos-quotes/domain/shipping-label-provider.port';
import {
  computeShippingCredit,
  DEFAULT_SHIPPING_CREDIT_RULE,
} from '../../shipping/quotes/domain/shipping-credit';
import type { ShippingQuotesConfig } from '../../shipping/quotes/shipping-quotes.config';
import {
  seedPolicyFromCreditRule,
  type ShippingSupportPolicy,
} from '../../shipping/support/domain/shipping-support';
import type { Sale } from '../domain/sale.entity';
import {
  copyShippingAddress,
  type ShippingAddressSnapshot,
} from '../domain/shipping-address-snapshot';
import type {
  AddressRow,
  NewAdjustment,
  NewPosQuote,
  OrderRow,
  OrderUpdate,
  PosOrderStore,
  StoredPosQuote,
} from './pos-order.store';
import { PosOrderShippingService } from './pos-order-shipping.service';

const NOW = new Date('2026-12-01T18:00:00.000Z');
const SALE_ID = '11111111-1111-4111-8111-111111111111';

const ADDRESS: AddressRow = {
  id: 'addr-1',
  street: 'Calle 1',
  exteriorNumber: '10',
  interiorNumber: null,
  zipCode: '44630',
  neighborhood: 'Providencia 1a Secc',
  municipality: 'Guadalajara',
  city: 'Guadalajara',
  state: 'Jalisco',
  visualReferences: null,
  carrierPhone: null,
  label: null,
  latitude: null,
  longitude: null,
};

function baseRow(overrides: Partial<OrderRow> = {}): OrderRow {
  return {
    id: SALE_ID,
    status: 'DRAFT',
    userId: 'u',
    customerId: 'cust-1',
    shippingAddressId: 'addr-1',
    deliveryMethod: 'CARRIER',
    fulfillmentMode: 'DELIVERY',
    pickupBy: null,
    shippingQuoteRecordId: null,
    selectedShippingOptionId: null,
    shippingChargeCents: 0,
    shippingChargeComputedCents: null,
    shippingInsuranceChargedToCustomer: null,
    destination: {
      zipCode: '44630',
      state: 'Jalisco',
      municipality: 'Guadalajara',
      neighborhood: 'Providencia 1a Secc',
    },
    addressSnapshot: snapshotOf(ADDRESS),
    ...overrides,
  };
}

function snapshotOf(address: AddressRow): ShippingAddressSnapshot {
  return copyShippingAddress(address);
}

class MemoryStore implements PosOrderStore {
  row: OrderRow | null = baseRow();
  addresses: AddressRow[] = [ADDRESS];
  origin: Awaited<ReturnType<PosOrderStore['findOrigin']>> = {
    postalCode: '06000',
    state: 'CDMX',
    municipality: 'Cuauhtémoc',
    neighborhood: 'Centro',
    addressLine1: 'Juárez 1',
    addressLine2: null,
    contactPhone: '5512345678',
  };
  quotes: Array<NewPosQuote & { id: string }> = [];
  adjustments: NewAdjustment[] = [];
  /** `createdAt` of each persisted adjustment row (parallel to `adjustments`). */
  adjustmentTimes: Date[] = [];
  /** Tenant member names by user id (unknown ids resolve to null). */
  userNames: Record<string, string> = {
    mgr: 'Gerente Uno',
    'cashier-2': 'Cajera Dos',
  };
  /** Every `updateSale` payload, in order. */
  updates: OrderUpdate[] = [];
  /** L18 — the active (not CANCELLED / FAILED) shipment of the sale. */
  activeShipment: { id: string; status: string } | null = null;

  tenantId() {
    return 'tenant-1';
  }
  findSale() {
    return Promise.resolve(this.row ? { ...this.row } : null);
  }
  findCustomerAddress(_customerId: string, addressId: string | null) {
    return Promise.resolve(
      (addressId
        ? this.addresses.find((a) => a.id === addressId)
        : this.addresses[0]) ?? null,
    );
  }
  findOrigin() {
    return Promise.resolve(this.origin);
  }
  findActiveShipment() {
    return Promise.resolve(this.activeShipment);
  }
  private stored(q: NewPosQuote & { id: string }): StoredPosQuote {
    return JSON.parse(
      JSON.stringify({
        id: q.id,
        lines: q.lines,
        destination: q.destination,
        zone: q.zone,
        options: q.options,
        ownRoute: q.ownRoute,
        declaredValueCents: q.declaredValueCents,
        package: q.package,
      }),
    ) as StoredPosQuote & { expiresAt: Date };
  }
  findQuote(_saleId: string, tokenHash: string) {
    const q = this.quotes.find((x) => x.tokenHash === tokenHash);
    return Promise.resolve(
      q ? { ...this.stored(q), expiresAt: q.expiresAt } : null,
    );
  }
  findQuoteById(_saleId: string, id: string) {
    const q = this.quotes.find((x) => x.id === id);
    return Promise.resolve(
      q ? { ...this.stored(q), expiresAt: q.expiresAt } : null,
    );
  }
  withLockedDraft<T>(
    _saleId: string,
    work: Parameters<PosOrderStore['withLockedDraft']>[1],
  ): Promise<T> {
    return work(this.row ? { ...this.row } : null, {
      updateSale: (_id: string, data: OrderUpdate) => {
        this.updates.push(data);
        const { shippingAddress, ...columns } = data;
        Object.assign(this.row!, columns);
        if (shippingAddress) {
          this.row!.shippingAddressId = shippingAddress.id;
          this.row!.destination = {
            zipCode: shippingAddress.snapshot.zipCode,
            state: shippingAddress.snapshot.state,
            municipality: shippingAddress.snapshot.municipality,
            neighborhood: shippingAddress.snapshot.neighborhood,
          };
          this.row!.addressSnapshot = copyShippingAddress(
            shippingAddress.snapshot,
          );
        }
        return Promise.resolve();
      },
      insertQuote: (_id: string, quote: NewPosQuote) => {
        const id = `quote-${this.quotes.length + 1}`;
        this.quotes.push({ ...quote, id });
        return Promise.resolve(id);
      },
      addAdjustment: (_id: string, adjustment: NewAdjustment) => {
        this.adjustments.push(adjustment);
        const createdAt = new Date(
          Date.UTC(2026, 0, 1, 12, 0, this.adjustmentTimes.length),
        );
        this.adjustmentTimes.push(createdAt);
        return Promise.resolve({
          createdAt,
          userName: this.userNames[adjustment.userId] ?? null,
        });
      },
      findLatestChargeAdjustment: () => {
        const last = this.adjustments.filter((a) => a.kind === 'CHARGE').at(-1);
        return Promise.resolve(
          last
            ? {
                newCents: last.newCents,
                computedCents: last.computedCents,
                reason: last.reason,
                details: last.details ?? null,
              }
            : null,
        );
      },
    }) as Promise<T>;
  }
}

interface FakeLine {
  productId: string;
  quantity: number;
  unitPriceCents: number;
}

function fakeSale(lines: FakeLine[], orderDiscountCents = 0): Sale {
  const items = lines.map((l) => ({
    productId: l.productId,
    variantId: null,
    productName: `Producto ${l.productId}`,
    variantName: null,
    quantity: l.quantity,
    subtotalCents: l.unitPriceCents * l.quantity,
    discountAmountCents: null,
    isBuyXGetYReward: () => false,
  }));
  const merchandise =
    items.reduce((sum, i) => sum + i.subtotalCents, 0) - orderDiscountCents;
  return {
    id: SALE_ID,
    items,
    appliedOrderPromotion: orderDiscountCents
      ? { discountAmountCents: orderDiscountCents }
      : null,
    previewTotals: () => ({
      subtotalCents: merchandise,
      discountCents: 0,
      totalCents: merchandise,
    }),
  } as unknown as Sale;
}

function rate(partial: Partial<ProviderRate> = {}): ProviderRate {
  return {
    carrier: 'Estafeta',
    service: 'Económica',
    etaDays: 3,
    costCents: 15000,
    insuranceCostCents: 2500,
    validUntil: null,
    pickupAvailable: true,
    pickupRequiredAtPurchase: false,
    providerRef: { courier: 'Estafeta', service: 'Económica' },
    ...partial,
  };
}

const zone = (
  type: DeliveryZoneRecord['type'],
  surchargeCents: number | null = null,
) =>
  ({
    id: 'z1',
    zipCode: '44630',
    type,
    surchargeCents,
    etaDays: 1,
    isActive: true,
  }) as DeliveryZoneRecord;

const CONFIG: ShippingQuotesConfig = {
  ttlMinutes: 30,
  carrierTimeoutMs: 1000,
  credit: DEFAULT_SHIPPING_CREDIT_RULE,
  fakeCarrierEnabled: false,
  isProduction: false,
};

/** shipping-support-policy / T1 — the seeded v1 (former env rule). */
const SEEDED_V1: ShippingSupportPolicy = {
  ...seedPolicyFromCreditRule(DEFAULT_SHIPPING_CREDIT_RULE),
  id: 'policy-1',
  version: 1,
  active: true,
  createdByUserId: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
};

function setup(
  opts: {
    policy?: ShippingSupportPolicy;
    providers?: ShippingLabelProvider[];
    zone?: DeliveryZoneRecord | null;
    lines?: FakeLine[];
    packaged?: boolean;
    nodeEnv?: string;
    providerTimeoutMs?: number;
  } = {},
) {
  const store = new MemoryStore();
  let sale = fakeSale(
    opts.lines ?? [{ productId: 'p1', quantity: 2, unitPriceCents: 60000 }],
  );
  const sales = { findById: jest.fn(() => Promise.resolve(sale)) };
  const zones = {
    findByZipCode: jest
      .fn()
      .mockResolvedValue(opts.zone ?? zone('CARRIER_ONLY')),
  };
  const packaging = {
    resolvePackageItems: jest.fn(
      (
        _t: string,
        lines: Array<{
          productId: string;
          variantId: string | null;
          quantity: number;
        }>,
      ) =>
        Promise.resolve(
          lines.map((l) => ({
            ...l,
            packageWeightG: opts.packaged === false ? null : 500,
            dims:
              opts.packaged === false
                ? null
                : { lengthCm: 10, widthCm: 10, heightCm: 10 },
          })),
        ),
    ),
  };
  const settings = {
    listActiveBoxes: jest.fn().mockResolvedValue([
      {
        id: 'box1',
        name: 'Caja M',
        innerLengthCm: 30,
        innerWidthCm: 20,
        innerHeightCm: 15,
        weightG: 300,
        maxContentWeightG: 20000,
      },
    ]),
  };
  const epQuote = jest.fn().mockResolvedValue([
    rate(),
    rate({
      carrier: 'DHL',
      service: 'Express',
      costCents: 25000,
      etaDays: 1,
      insuranceCostCents: null,
    }),
  ]);
  const providers = opts.providers ?? [
    {
      provider: 'ENVIOS_PERROS' as const,
      baseUrl: 'https://staging-app.enviosperros.com/api',
      quoteAll: epQuote,
    },
  ];
  const events = { emit: jest.fn() };
  const supportPolicies = {
    getActive: jest.fn((tenantId: string) => {
      void tenantId;
      return Promise.resolve(opts.policy ?? SEEDED_V1);
    }),
  };
  const service = new PosOrderShippingService(
    store,
    sales as never,
    zones as never,
    packaging as never,
    settings as never,
    CONFIG,
    providers,
    {
      providerTimeoutMs: opts.providerTimeoutMs ?? 1000,
      nodeEnv: opts.nodeEnv ?? 'test',
      allowProductionReads: null,
    },
    () => NOW,
    events as never,
    supportPolicies as never,
  );
  return {
    service,
    supportPolicies,
    events,
    store,
    zones,
    epQuote,
    settings,
    setSale: (next: Sale) => (sale = next),
  };
}

/** The draft owner, a cashier (no update:ShippingCharge). */
const CASHIER = { userId: 'u', canManageShippingCharge: false };
const ctx = CASHIER;

async function failure(promise: Promise<unknown>) {
  const error = (await promise.catch((e: unknown) => e)) as HttpException;
  expect(typeof error?.getStatus).toBe('function');
  return {
    status: error.getStatus(),
    body: error.getResponse() as Record<string, unknown>,
  };
}

describe('PosOrderShippingService', () => {
  describe('setFulfillment (contract §2.1, §11.1)', () => {
    it('404 SALE_NOT_FOUND / 409 SALE_NOT_DRAFT {status}', async () => {
      const a = setup();
      a.store.row = null;
      expect(
        await failure(
          a.service.setFulfillment(SALE_ID, CASHIER, { method: 'CARRIER' }),
        ),
      ).toMatchObject({
        status: 404,
        body: { code: 'SALE_NOT_FOUND' },
      });
      const b = setup();
      b.store.row!.status = 'CONFIRMED';
      expect(
        await failure(
          b.service.setFulfillment(SALE_ID, CASHIER, { method: 'CARRIER' }),
        ),
      ).toMatchObject({
        status: 409,
        body: { code: 'SALE_NOT_DRAFT', details: { status: 'CONFIRMED' } },
      });
    });

    it('422 CUSTOMER_REQUIRED_FOR_ORDER for every method', async () => {
      const { service, store } = setup();
      store.row!.customerId = null;
      expect(
        await failure(
          service.setFulfillment(SALE_ID, CASHIER, { method: 'STORE_PICKUP' }),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'CUSTOMER_REQUIRED_FOR_ORDER' },
      });
    });

    it('OWN_ROUTE only in FREE / SURCHARGE: 422 DELIVERY_METHOD_NOT_ALLOWED {method, zoneStatus}', async () => {
      for (const type of ['CARRIER_ONLY', 'DENIED'] as const) {
        const { service } = setup({ zone: zone(type) });
        expect(
          await failure(
            service.setFulfillment(SALE_ID, CASHIER, { method: 'OWN_ROUTE' }),
          ),
        ).toMatchObject({
          status: 422,
          body: {
            code: 'DELIVERY_METHOD_NOT_ALLOWED',
            details: { method: 'OWN_ROUTE', zoneStatus: type },
          },
        });
      }
      const ok = setup({ zone: zone('SURCHARGE', 5000) });
      const view = await ok.service.setFulfillment(SALE_ID, CASHIER, {
        method: 'OWN_ROUTE',
      });
      expect(view).toMatchObject({
        deliveryMethod: 'OWN_ROUTE',
        fulfillmentMode: 'DELIVERY',
        zoneStatus: 'SURCHARGE',
        allowedMethods: ['CARRIER', 'OWN_ROUTE', 'STORE_PICKUP'],
      });
    });

    it('CARRIER is allowed in DENIED zones (owner Q1)', async () => {
      const { service } = setup({ zone: zone('DENIED') });
      await expect(
        service.setFulfillment(SALE_ID, CASHIER, { method: 'CARRIER' }),
      ).resolves.toMatchObject({
        deliveryMethod: 'CARRIER',
        zoneStatus: 'DENIED',
      });
    });

    it('defaults to the customer default address; 404 / 422 address codes', async () => {
      const a = setup();
      a.store.row!.shippingAddressId = null;
      a.store.row!.destination = {
        zipCode: null,
        state: null,
        municipality: null,
        neighborhood: null,
      };
      const view = await a.service.setFulfillment(SALE_ID, CASHIER, {
        method: 'CARRIER',
      });
      expect(view).toMatchObject({
        shippingAddressId: 'addr-1',
        destination: { zipCode: '44630' },
      });

      const b = setup();
      expect(
        await failure(
          b.service.setFulfillment(SALE_ID, CASHIER, {
            method: 'CARRIER',
            shippingAddressId: 'nope',
          }),
        ),
      ).toMatchObject({
        status: 404,
        body: { code: 'CUSTOMER_ADDRESS_NOT_FOUND' },
      });

      const c = setup();
      c.store.addresses = [];
      expect(
        await failure(
          c.service.setFulfillment(SALE_ID, CASHIER, { method: 'CARRIER' }),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'SHIPPING_ADDRESS_REQUIRED' },
      });
    });

    it('STORE_PICKUP needs no address, keeps pickupBy and maps to PICKUP', async () => {
      const { service, store, zones } = setup();
      store.addresses = [];
      const view = await service.setFulfillment(SALE_ID, CASHIER, {
        method: 'STORE_PICKUP',
        pickupBy: '2026-12-10',
      });
      expect(view).toMatchObject({
        deliveryMethod: 'STORE_PICKUP',
        fulfillmentMode: 'PICKUP',
        pickupBy: '2026-12-10',
        destination: null,
      });
      expect(zones.findByZipCode).not.toHaveBeenCalled();
    });

    it('clears the previous selection and logs a reset of an adjusted charge', async () => {
      const { service, store } = setup();
      // A real change (OWN_ROUTE → CARRIER); the same method and address is
      // a no-op (T3, covered below).
      Object.assign(store.row!, {
        deliveryMethod: 'OWN_ROUTE',
        shippingQuoteRecordId: 'q',
        selectedShippingOptionId: 'opt_1',
        shippingChargeComputedCents: 3000,
        shippingChargeCents: 1000,
      });
      await service.setFulfillment(SALE_ID, CASHIER, { method: 'CARRIER' });
      expect(store.row).toMatchObject({
        shippingQuoteRecordId: null,
        selectedShippingOptionId: null,
        shippingChargeCents: 0,
        shippingChargeComputedCents: null,
      });
      expect(store.adjustments).toEqual([
        expect.objectContaining({
          kind: 'CHARGE',
          previousCents: 1000,
          newCents: 0,
        }),
      ]);
    });

    // pos-orders-shipping / T3 — idempotent when nothing changes.
    it('same method + same resolved address → no write, selection kept, shipping returned', async () => {
      const { service, store } = setup();
      Object.assign(store.row!, {
        shippingQuoteRecordId: 'q',
        selectedShippingOptionId: 'opt_1',
        shippingChargeComputedCents: 3000,
        shippingChargeCents: 1000,
      });
      const before = { ...store.row! };
      Object.assign(store, {
        findOrderFacts: jest.fn().mockResolvedValue({
          deliveryMethod: 'CARRIER',
          quote: {
            id: 'q',
            expiresAt: new Date('2026-12-01T19:30:00.000Z'),
            options: [{ optionId: 'opt_1', provider: 'ENVIOS_PERROS' }],
            ownRoute: null,
          },
          selectedShippingOptionId: 'opt_1',
          shippingChargeCents: 1000,
          shippingChargeComputedCents: 3000,
          shippingInsuranceChargedToCustomer: null,
          adjustments: [],
        }),
      });

      const view = await service.setFulfillment(SALE_ID, CASHIER, {
        method: 'CARRIER',
      });

      expect(store.row).toEqual(before);
      expect(store.adjustments).toEqual([]);
      expect(view.shipping).toMatchObject({
        quoteId: 'q',
        selectedOptionId: 'opt_1',
        provider: 'ENVIOS_PERROS',
        chargeCents: 1000,
        computedChargeCents: 3000,
      });
    });

    // T3 verify D1 — same address id but the CustomerAddress was corrected:
    // a real change (snapshot refreshed, selection cleared, event emitted).
    it('same method + same address id but a corrected address → snapshot refreshed, selection cleared', async () => {
      const { service, store, events } = setup();
      Object.assign(store.row!, {
        shippingQuoteRecordId: 'q',
        selectedShippingOptionId: 'opt_1',
        shippingChargeComputedCents: 3000,
        shippingChargeCents: 3000,
      });
      store.addresses = [{ ...ADDRESS, neighborhood: 'Providencia 2a Secc' }];

      const view = await service.setFulfillment(SALE_ID, CASHIER, {
        method: 'CARRIER',
      });

      expect(store.row).toMatchObject({
        shippingAddressId: 'addr-1',
        destination: { neighborhood: 'Providencia 2a Secc' },
        addressSnapshot: { neighborhood: 'Providencia 2a Secc' },
        shippingQuoteRecordId: null,
        selectedShippingOptionId: null,
        shippingChargeCents: 0,
      });
      expect(view.shipping).toBeNull();
      expect(events.emit.mock.calls).toEqual([
        [
          'sale.shipping-address.set',
          expect.objectContaining({
            previousShippingAddressId: 'addr-1',
            shippingAddressId: 'addr-1',
          }),
        ],
      ]);
    });

    it('DELETE clears method, selection and charge', async () => {
      const { service, store } = setup();
      Object.assign(store.row!, {
        shippingQuoteRecordId: 'q',
        selectedShippingOptionId: 'opt_1',
        shippingChargeCents: 3000,
        shippingChargeComputedCents: 3000,
      });
      await service.clearFulfillment(SALE_ID, CASHIER);
      expect(store.row).toMatchObject({
        deliveryMethod: null,
        fulfillmentMode: null,
        shippingQuoteRecordId: null,
        shippingChargeCents: 0,
      });
      expect(store.adjustments).toEqual([]);
    });
  });

  describe('draft owner rule and address event', () => {
    const INTRUDER = { userId: 'other', canManageShippingCharge: false };
    const MANAGER = { userId: 'mgr', canManageShippingCharge: true };

    it('another user without update:ShippingCharge gets 403 SALE_UPDATE_FORBIDDEN and nothing is written', async () => {
      const { service, store, epQuote } = setup();
      const before = { ...store.row! };
      for (const call of [
        () => service.setFulfillment(SALE_ID, INTRUDER, { method: 'CARRIER' }),
        () => service.clearFulfillment(SALE_ID, INTRUDER),
        () => service.quote(SALE_ID, {}, INTRUDER),
        () =>
          service.select(SALE_ID, INTRUDER, {
            quoteId: 'shq_x',
            optionId: 'opt_1',
          }),
      ]) {
        expect(await failure(call())).toMatchObject({
          status: 403,
          body: { code: 'SALE_UPDATE_FORBIDDEN' },
        });
      }
      expect(store.row).toEqual(before);
      expect(store.quotes).toEqual([]);
      expect(epQuote).not.toHaveBeenCalled();
    });

    it('404/409 come before the owner check', async () => {
      const gone = setup();
      gone.store.row = null;
      expect(
        await failure(gone.service.quote(SALE_ID, {}, INTRUDER)),
      ).toMatchObject({ status: 404, body: { code: 'SALE_NOT_FOUND' } });
      const confirmed = setup();
      confirmed.store.row!.status = 'CONFIRMED';
      expect(
        await failure(confirmed.service.clearFulfillment(SALE_ID, INTRUDER)),
      ).toMatchObject({ status: 409, body: { code: 'SALE_NOT_DRAFT' } });
    });

    it("update:ShippingCharge edits another user's draft", async () => {
      const { service, store } = setup();
      const quote = await service.quote(SALE_ID, {}, MANAGER);
      await service.select(SALE_ID, MANAGER, {
        quoteId: quote.quoteId,
        optionId: 'opt_1',
      });
      expect(store.row!.selectedShippingOptionId).toBe('opt_1');
      await service.setFulfillment(SALE_ID, MANAGER, {
        method: 'STORE_PICKUP',
      });
      await service.clearFulfillment(SALE_ID, MANAGER);
      expect(store.row!.deliveryMethod).toBeNull();
    });

    it('emits sale.shipping-address.set only when the address is set or changes', async () => {
      const { service, store, events } = setup();
      store.row!.shippingAddressId = null;
      store.addresses.push({ ...ADDRESS, id: 'addr-2' });
      await service.setFulfillment(SALE_ID, CASHIER, { method: 'CARRIER' });
      await service.setFulfillment(SALE_ID, CASHIER, { method: 'CARRIER' });
      await service.setFulfillment(SALE_ID, CASHIER, {
        method: 'CARRIER',
        shippingAddressId: 'addr-2',
      });
      await service.setFulfillment(SALE_ID, CASHIER, {
        method: 'STORE_PICKUP',
      });
      expect(events.emit.mock.calls).toEqual([
        [
          'sale.shipping-address.set',
          {
            saleId: SALE_ID,
            tenantId: 'tenant-1',
            userId: 'u',
            previousShippingAddressId: null,
            shippingAddressId: 'addr-1',
          },
        ],
        [
          'sale.shipping-address.set',
          expect.objectContaining({
            previousShippingAddressId: 'addr-1',
            shippingAddressId: 'addr-2',
          }),
        ],
      ]);
    });
  });

  describe('quote (contract §2.2, §10.5, §10.6, §10.8)', () => {
    it('quotes every option, sorted, cheapest recommended, own route by zone, credit as the bot', async () => {
      const { service, store } = setup({ zone: zone('SURCHARGE', 9000) });
      const result = await service.quote(
        SALE_ID,
        { declaredValueCents: 150000 },
        ctx,
      );
      // 2 units at $600 > $500 → 2 × 12000 credit (bot engine).
      const credit = computeShippingCredit(
        [{ quantity: 2, finalPriceCents: 120000 }],
        DEFAULT_SHIPPING_CREDIT_RULE,
      );
      expect(credit).toBe(24000);
      expect(result).toMatchObject({
        quoteId: expect.stringMatching(/^shq_/),
        zoneStatus: 'SURCHARGE',
        package: {
          source: 'BOX',
          boxId: 'box1',
          boxName: 'Caja M',
          lengthCm: 30,
          widthCm: 20,
          heightCm: 15,
          weightGrams: 1300,
        },
        ownRoute: {
          costCents: 9000,
          creditCents: 9000,
          customerChargeCents: 0,
        },
        unavailableProviders: [
          { provider: 'SKYDROPX', reason: 'PROVIDER_NOT_CONNECTED' },
        ],
      });
      expect(
        result.options.map((o) => [
          o.optionId,
          o.carrier,
          o.customerChargeCents,
          o.recommended,
        ]),
      ).toEqual([
        ['opt_1', 'Estafeta', 0, true],
        ['opt_2', 'DHL', 1000, false],
      ]);
      expect(result.options[0]).toMatchObject({
        creditCents: 15000,
        insuranceCostCents: 2500,
      });
      expect(result.options[0]).not.toHaveProperty('providerRef');
      expect(result.expiresAt).toBe('2026-12-01T18:30:00.000Z');
      expect(store.quotes[0]).toMatchObject({
        declaredValueCents: 150000,
        costCents: 15000,
        creditCents: 15000,
      });
    });

    it('422 FULFILLMENT_REQUIRED without a carrier / own-route fulfillment', async () => {
      for (const method of [null, 'STORE_PICKUP'] as const) {
        const { service, store } = setup();
        store.row!.deliveryMethod = method;
        expect(await failure(service.quote(SALE_ID, {}, ctx))).toMatchObject({
          status: 422,
          body: { code: 'FULFILLMENT_REQUIRED' },
        });
      }
    });

    it('422 SHIPPING_ADDRESS_INCOMPLETE lists what is missing', async () => {
      const { service, store } = setup();
      // The quote refreshes the draft copy from the live address (D1).
      store.addresses = [
        {
          ...ADDRESS,
          zipCode: '446',
          state: 'Jalisco',
          municipality: ' ',
          neighborhood: null,
        },
      ];
      expect(await failure(service.quote(SALE_ID, {}, ctx))).toMatchObject({
        status: 422,
        body: {
          code: 'SHIPPING_ADDRESS_INCOMPLETE',
          details: { missing: ['zipCode', 'municipality', 'neighborhood'] },
        },
      });
    });

    it('422 PACKAGING_DATA_MISSING names each item and what it lacks', async () => {
      const { service } = setup({ packaged: false });
      expect(await failure(service.quote(SALE_ID, {}, ctx))).toMatchObject({
        status: 422,
        body: {
          code: 'PACKAGING_DATA_MISSING',
          details: {
            items: [
              {
                productId: 'p1',
                variantId: null,
                name: 'Producto p1',
                missing: ['weight', 'length', 'width', 'height'],
              },
            ],
          },
        },
      });
    });

    describe('ENVIOS-02 / ENVIOS-18 — own route does not depend on the package or the carriers', () => {
      it('Given a FREE zone and products without packaging, when quoting, then the own route is priced (carriers marked blocked) instead of 422 PACKAGING_DATA_MISSING', async () => {
        const { service, store, epQuote } = setup({
          zone: zone('FREE'),
          packaged: false,
        });
        store.row!.deliveryMethod = 'OWN_ROUTE';

        const result = await service.quote(SALE_ID, {}, ctx);

        expect(result).toMatchObject({
          zoneStatus: 'FREE',
          ownRoute: { costCents: 0, customerChargeCents: 0 },
          options: [],
          package: { source: 'NONE', boxId: null },
          carrierBlocked: {
            code: 'PACKAGING_DATA_MISSING',
            details: {
              items: [
                expect.objectContaining({
                  productId: 'p1',
                  missing: ['weight', 'length', 'width', 'height'],
                }),
              ],
            },
          },
        });
        // No parcel ⇒ no carrier can be asked.
        expect(epQuote).not.toHaveBeenCalled();
      });

      it('Given that blocked-carrier quote, when the own route is selected, then the draft takes the zone charge', async () => {
        const { service, store } = setup({
          zone: zone('SURCHARGE', 4500),
          packaged: false,
        });
        store.row!.deliveryMethod = 'OWN_ROUTE';
        const quote = await service.quote(SALE_ID, {}, ctx);

        const view = await service.select(SALE_ID, CASHIER, {
          quoteId: quote.quoteId,
          ownRoute: true,
        });

        expect(view).toMatchObject({
          deliveryMethod: 'OWN_ROUTE',
          selectedOptionId: 'own_route',
        });
      });

      it('Given a SURCHARGE zone, when quoting with ownRouteOnly, then the fixed zone charge returns without packaging, origin or any provider call', async () => {
        const { service, store, epQuote } = setup({
          zone: zone('SURCHARGE', 4500),
        });
        store.row!.deliveryMethod = 'OWN_ROUTE';
        store.origin = null;

        const result = await service.quote(
          SALE_ID,
          { ownRouteOnly: true },
          ctx,
        );

        expect(epQuote).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          zoneStatus: 'SURCHARGE',
          ownRoute: { costCents: 4500 },
          options: [],
          unavailableProviders: [],
          package: { source: 'NONE' },
          carrierBlocked: null,
        });
      });

      it('Given a CARRIER_ONLY zone, when quoting with ownRouteOnly, then 422 DELIVERY_METHOD_NOT_ALLOWED', async () => {
        const { service, epQuote } = setup({ zone: zone('CARRIER_ONLY') });
        expect(
          await failure(service.quote(SALE_ID, { ownRouteOnly: true }, ctx)),
        ).toMatchObject({
          status: 422,
          body: { code: 'DELIVERY_METHOD_NOT_ALLOWED' },
        });
        expect(epQuote).not.toHaveBeenCalled();
      });
    });

    it('422 SHIPPING_ORIGIN_NOT_CONFIGURED', async () => {
      const { service, store } = setup();
      store.origin = null;
      expect(await failure(service.quote(SALE_ID, {}, ctx))).toMatchObject({
        status: 422,
        body: { code: 'SHIPPING_ORIGIN_NOT_CONFIGURED' },
      });
    });

    it('503 SHIPPING_QUOTE_UNAVAILABLE when every provider fails and no own route', async () => {
      const { service, store } = setup({
        providers: [
          {
            provider: 'ENVIOS_PERROS',
            baseUrl: 'https://staging-app.enviosperros.com/api',
            quoteAll: () => Promise.reject(new Error('x')),
          },
        ],
      });
      expect(await failure(service.quote(SALE_ID, {}, ctx))).toMatchObject({
        status: 503,
        body: {
          code: 'SHIPPING_QUOTE_UNAVAILABLE',
          details: {
            unavailableProviders: [
              { provider: 'SKYDROPX', reason: 'PROVIDER_NOT_CONNECTED' },
              { provider: 'ENVIOS_PERROS', reason: 'PROVIDER_ERROR' },
            ],
          },
        },
      });
      expect(store.quotes).toEqual([]);
    });

    it('live staging 2026-12-01: EP 200 with every rate unavailable → NO_RATES with its rejections', async () => {
      const ep = new EnviosPerrosLabelProvider(
        {
          locations: () =>
            Promise.resolve([
              {
                zipCode: '44630',
                neighborhood: 'Providencia 1a Secc',
                municipality: 'Guadalajara',
                state: 'Jalisco',
              },
            ]),
          rates: () =>
            Promise.resolve([
              {
                summary: 'PaqueteExpress Económica',
                available: false,
                details: null,
                comment:
                  'Tu cuenta no está verificada, verifica tu identidad para seguir enviando.',
              },
              {
                summary: 'DHL Express',
                available: false,
                details: null,
                comment:
                  'Tu cuenta alcanzo el limite de envíos, verifica tu identidad para seguir enviando.',
              },
              {
                summary: 'Estafeta Express',
                available: false,
                details: null,
                comment: 'El peso declarado excede el valor permitido',
              },
            ]),
        },
        'https://staging-app.enviosperros.com/api',
      );
      const { service, store } = setup({ providers: [ep] });
      expect(await failure(service.quote(SALE_ID, {}, ctx))).toMatchObject({
        status: 503,
        body: {
          code: 'SHIPPING_QUOTE_UNAVAILABLE',
          details: {
            unavailableProviders: [
              { provider: 'SKYDROPX', reason: 'PROVIDER_NOT_CONNECTED' },
              {
                provider: 'ENVIOS_PERROS',
                reason: 'NO_RATES',
                details: {
                  rejections: [
                    {
                      service: 'PaqueteExpress Económica',
                      message:
                        'Tu cuenta no está verificada, verifica tu identidad para seguir enviando.',
                    },
                    {
                      service: 'DHL Express',
                      message:
                        'Tu cuenta alcanzo el limite de envíos, verifica tu identidad para seguir enviando.',
                    },
                    {
                      service: 'Estafeta Express',
                      message: 'El peso declarado excede el valor permitido',
                    },
                  ],
                },
              },
            ],
          },
        },
      });
      expect(store.quotes).toEqual([]);
    });

    it('every provider failing still quotes the own route in FREE zones', async () => {
      const { service } = setup({
        zone: zone('FREE'),
        providers: [
          {
            provider: 'ENVIOS_PERROS',
            baseUrl: 'https://staging-app.enviosperros.com/api',
            quoteAll: () => Promise.reject(new Error('x')),
          },
        ],
      });
      const result = await service.quote(SALE_ID, {}, ctx);
      expect(result.options).toEqual([]);
      expect(result.ownRoute).toEqual({
        costCents: 0,
        creditCents: 0,
        customerChargeCents: 0,
        // shipping-support-policy / T2 — FREE zone: cost 0 caps any support.
        support: {
          policyVersion: 1,
          breakdown: [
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
          ],
          winningRule: null,
          cappedBy: 'COST',
          freeShippingRemainingCents: null,
        },
      });
    });

    it('shipping-support-policy T1: prices with the active policy and snapshots it on the row and every stored option', async () => {
      const policy: ShippingSupportPolicy = {
        ...SEEDED_V1,
        id: 'policy-9',
        version: 9,
        rules: [{ type: 'FIXED_PER_ORDER', amountCents: 5000 }],
      };
      const { service, store, supportPolicies } = setup({
        policy,
        zone: zone('SURCHARGE', 9000),
      });
      const result = await service.quote(SALE_ID, {}, ctx);
      expect(supportPolicies.getActive).toHaveBeenCalledWith(store.tenantId());
      expect(result.options.map((o) => o.creditCents)).toEqual([5000, 5000]);
      // T2 — the public shapes only gain the `support` block.
      const publicSupport = {
        policyVersion: 9,
        breakdown: [
          {
            type: 'FIXED_PER_ORDER',
            amountCents: 5000,
            applies: true,
            rule: { amountCents: 5000 },
          },
        ],
        winningRule: 'FIXED_PER_ORDER',
        cappedBy: null,
        freeShippingRemainingCents: null,
      };
      expect(result.ownRoute).toEqual({
        costCents: 9000,
        creditCents: 5000,
        customerChargeCents: 4000,
        support: publicSupport,
      });
      for (const option of result.options) {
        expect(option).not.toHaveProperty('supportPolicyId');
        expect(option).not.toHaveProperty('supportPolicyVersion');
        expect(option).not.toHaveProperty('supportBreakdown');
        expect(option.support).toEqual(publicSupport);
      }
      const breakdown = {
        breakdown: [
          {
            type: 'FIXED_PER_ORDER',
            amountCents: 5000,
            applies: true,
            rule: { amountCents: 5000 },
          },
        ],
        winningRule: 'FIXED_PER_ORDER',
        cappedBy: null,
        freeShippingRemainingCents: null,
      };
      expect(store.quotes[0]).toMatchObject({
        creditCents: 5000,
        supportPolicyId: 'policy-9',
        supportPolicyVersion: 9,
        supportBreakdown: breakdown,
      });
      for (const option of store.quotes[0].options as unknown[]) {
        expect(option).toMatchObject({
          supportPolicyId: 'policy-9',
          supportPolicyVersion: 9,
          supportBreakdown: breakdown,
        });
      }
      expect(store.quotes[0].ownRoute).toMatchObject({
        creditCents: 5000,
        supportPolicyId: 'policy-9',
        supportPolicyVersion: 9,
      });
    });

    it('shipping-support-policy T2: every option carries its own support block; existing keys unchanged', async () => {
      const { service } = setup();
      const result = await service.quote(SALE_ID, {}, ctx);
      expect(result.options.map((o) => Object.keys(o))).toEqual([
        [
          'optionId',
          'provider',
          'carrier',
          'service',
          'etaDays',
          'costCents',
          'insuranceCostCents',
          'creditCents',
          'customerChargeCents',
          'pickup',
          'recommended',
          'support',
        ],
        expect.any(Array),
      ]);
      // opt_1 Estafeta 15000: 2 × 12000 = 24000 capped by the cost.
      expect(result.options[0]).toMatchObject({
        costCents: 15000,
        creditCents: 15000,
        support: {
          policyVersion: 1,
          breakdown: [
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
          ],
          winningRule: 'PER_PIECE',
          cappedBy: 'COST',
          freeShippingRemainingCents: null,
        },
      });
      // opt_2 DHL 25000: 24000, no cap.
      expect(result.options[1]).toMatchObject({
        costCents: 25000,
        creditCents: 24000,
        support: {
          policyVersion: 1,
          breakdown: [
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
          ],
          winningRule: 'PER_PIECE',
          cappedBy: null,
          freeShippingRemainingCents: null,
        },
      });
      expect(result.ownRoute).toBeNull();
    });

    it('shipping-support-policy T2: freeShippingRemainingCents for an unmet FREE_FROM_TOTAL rule; applies false out of scope', async () => {
      const { service } = setup({
        zone: zone('SURCHARGE', 9000),
        policy: {
          ...SEEDED_V1,
          version: 4,
          rules: [{ type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 }],
          appliesTo: { carrier: true, ownRouteSurcharge: false },
        },
      });
      const result = await service.quote(SALE_ID, {}, ctx);
      for (const option of result.options) {
        expect(option.support).toEqual({
          policyVersion: 4,
          breakdown: [
            {
              type: 'FREE_FROM_TOTAL',
              amountCents: 0,
              applies: true,
              rule: { minOrderTotalCents: 150000 },
            },
          ],
          winningRule: null,
          cappedBy: null,
          freeShippingRemainingCents: 30000,
        });
      }
      expect(result.ownRoute).toEqual({
        costCents: 9000,
        creditCents: 0,
        customerChargeCents: 9000,
        support: {
          policyVersion: 4,
          breakdown: [
            {
              type: 'FREE_FROM_TOTAL',
              amountCents: 0,
              applies: false,
              rule: { minOrderTotalCents: 150000 },
            },
          ],
          winningRule: null,
          cappedBy: null,
          freeShippingRemainingCents: null,
        },
      });
    });

    it('shipping-support-policy T1: carrier options follow appliesTo.carrier', async () => {
      const { service } = setup({
        policy: {
          ...SEEDED_V1,
          appliesTo: { carrier: false, ownRouteSurcharge: true },
        },
      });
      const result = await service.quote(SALE_ID, {}, ctx);
      for (const option of result.options) {
        expect(option.creditCents).toBe(0);
        expect(option.customerChargeCents).toBe(option.costCents);
      }
    });

    it('production guard: a production provider is skipped in non-production (S10)', async () => {
      const quoteAll = jest.fn();
      const { service } = setup({
        zone: zone('FREE'),
        providers: [
          {
            provider: 'SKYDROPX',
            baseUrl: 'https://api-pro.skydropx.com',
            quoteAll,
          },
        ],
      });
      const result = await service.quote(SALE_ID, {}, ctx);
      expect(quoteAll).not.toHaveBeenCalled();
      expect(result.unavailableProviders).toContainEqual({
        provider: 'SKYDROPX',
        reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
      });
    });

    it('client abort: rejects with QuoteAbortedError and stores nothing (S3b)', async () => {
      const controller = new AbortController();
      const { service, store } = setup({
        providers: [
          {
            provider: 'ENVIOS_PERROS',
            baseUrl: 'https://staging-app.enviosperros.com/api',
            quoteAll: (_r, signal) =>
              new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () =>
                  reject(new Error('aborted')),
                );
                setTimeout(() => controller.abort(), 5);
              }),
          },
        ],
      });
      await expect(
        service.quote(SALE_ID, {}, { ...ctx, signal: controller.signal }),
      ).rejects.toBeInstanceOf(QuoteAbortedError);
      expect(store.quotes).toEqual([]);
    });

    /**
     * Live 2026-12-02 (Log L41) — Envíos Perros `POST /v3/rates` takes
     * ~7–7.6 s; the POS fan-out bound is POS_SHIPPING_PROVIDER_TIMEOUT_MS
     * (default 30 s), not the bot's SHIPPING_CARRIER_TIMEOUT_MS (15 s).
     */
    describe('POS provider timeout (POS_SHIPPING_PROVIDER_TIMEOUT_MS)', () => {
      const posTimeoutMs = readPosQuoteOptions({
        get: (key: string) =>
          ({ SHIPPING_CARRIER_TIMEOUT_MS: '15000' })[key] as never,
      } as never).providerTimeoutMs;
      const slowEp = (answerAfterMs: number) => {
        const quoteAll = jest.fn(
          (_r: unknown, signal: AbortSignal) =>
            new Promise<ProviderRate[]>((resolve, reject) => {
              const timer = setTimeout(() => resolve([rate()]), answerAfterMs);
              signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new Error('aborted'));
              });
            }),
        );
        return {
          quoteAll,
          provider: {
            provider: 'ENVIOS_PERROS' as const,
            baseUrl: 'https://staging-app.enviosperros.com/api',
            quoteAll,
          },
        };
      };

      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      it('defaults to 30 s even when SHIPPING_CARRIER_TIMEOUT_MS is 15 s', () => {
        expect(posTimeoutMs).toBe(30_000);
      });

      it('waits for a provider answering after 20 s (past the bot 15 s bound)', async () => {
        const ep = slowEp(20_000);
        const { service } = setup({
          zone: zone('FREE'),
          providers: [ep.provider],
          providerTimeoutMs: posTimeoutMs,
        });
        const pending = service.quote(SALE_ID, {}, ctx);
        await jest.advanceTimersByTimeAsync(20_000);
        const result = await pending;
        expect(result.options.map((o) => o.carrier)).toEqual(['Estafeta']);
        expect(result.unavailableProviders).not.toContainEqual(
          expect.objectContaining({ provider: 'ENVIOS_PERROS' }),
        );
      });

      it('a provider still silent at 30 s is PROVIDER_TIMEOUT (and aborted)', async () => {
        const ep = slowEp(120_000);
        const { service } = setup({
          zone: zone('FREE'),
          providers: [ep.provider],
          providerTimeoutMs: posTimeoutMs,
        });
        let settled = false;
        const pending = service.quote(SALE_ID, {}, ctx).finally(() => {
          settled = true;
        });
        await jest.advanceTimersByTimeAsync(29_999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        const result = await pending;
        expect(result.unavailableProviders).toContainEqual({
          provider: 'ENVIOS_PERROS',
          reason: 'PROVIDER_TIMEOUT',
        });
        const signal = ep.quoteAll.mock.calls[0][1];
        expect(signal.aborted).toBe(true);
      });

      it('a client abort still cancels at once, long before the 30 s bound (S3b)', async () => {
        const ep = slowEp(120_000);
        const controller = new AbortController();
        const { service, store } = setup({
          providers: [ep.provider],
          providerTimeoutMs: posTimeoutMs,
        });
        const pending = service
          .quote(SALE_ID, {}, { ...ctx, signal: controller.signal })
          .catch((e: unknown) => e);
        await jest.advanceTimersByTimeAsync(1_000);
        controller.abort();
        await jest.advanceTimersByTimeAsync(0);
        expect(await pending).toBeInstanceOf(QuoteAbortedError);
        expect(ep.quoteAll.mock.calls[0][1].aborted).toBe(true);
        expect(store.quotes).toEqual([]);
      });
    });

    it('packageOverride needs update:ShippingCharge (403) and a reason (422), and is audited', async () => {
      const override = {
        lengthCm: 50,
        widthCm: 40,
        heightCm: 30,
        weightGrams: 4000,
      };
      const a = setup();
      expect(
        await failure(
          a.service.quote(
            SALE_ID,
            { packageOverride: override, packageOverrideReason: 'Caja rara' },
            ctx,
          ),
        ),
      ).toMatchObject({
        status: 403,
      });
      const b = setup();
      expect(
        await failure(
          b.service.quote(
            SALE_ID,
            { packageOverride: override, packageOverrideReason: 'no' },
            { ...ctx, canManageShippingCharge: true },
          ),
        ),
      ).toMatchObject({
        status: 422,
        body: {
          code: 'ADJUSTMENT_REASON_REQUIRED',
          details: { minLength: 3, maxLength: 200 },
        },
      });
      const c = setup();
      const result = await c.service.quote(
        SALE_ID,
        {
          packageOverride: override,
          packageOverrideReason: '  Bulto irregular  ',
        },
        { ...ctx, canManageShippingCharge: true },
      );
      expect(result.package).toEqual({
        source: 'OVERRIDE',
        boxId: null,
        boxName: null,
        ...override,
      });
      expect(c.store.adjustments).toEqual([
        {
          kind: 'PACKAGE_OVERRIDE',
          previousCents: null,
          newCents: null,
          computedCents: null,
          reason: 'Bulto irregular',
          userId: 'u',
          details: { packageOverride: override, shippingQuoteId: 'quote-1' },
        },
      ]);
      expect(c.epQuote.mock.calls[0][0].parcel).toEqual({
        weightG: 4000,
        lengthCm: 50,
        widthCm: 40,
        heightCm: 30,
      });
    });

    // T3 verify D1 — the L13 colonia correction: the cashier fixes the
    // CustomerAddress and re-quotes; the quote must use (and copy) it.
    it('refreshes the draft address copy from the live CustomerAddress before quoting', async () => {
      const { service, store, events, epQuote } = setup();
      store.addresses = [{ ...ADDRESS, neighborhood: 'Providencia 2a Secc' }];

      await service.quote(SALE_ID, {}, ctx);

      expect(store.row).toMatchObject({
        shippingAddressId: 'addr-1',
        destination: { neighborhood: 'Providencia 2a Secc' },
        addressSnapshot: { neighborhood: 'Providencia 2a Secc' },
      });
      expect(store.quotes[0].destination).toMatchObject({
        neighborhood: 'Providencia 2a Secc',
        shippingAddressId: 'addr-1',
      });
      expect(epQuote.mock.calls[0][0]).toMatchObject({
        destination: { neighborhood: 'Providencia 2a Secc' },
      });
      expect(events.emit.mock.calls).toEqual([
        [
          'sale.shipping-address.set',
          {
            saleId: SALE_ID,
            tenantId: 'tenant-1',
            userId: 'u',
            previousShippingAddressId: 'addr-1',
            shippingAddressId: 'addr-1',
          },
        ],
      ]);

      // Unchanged address: no write, no event.
      events.emit.mockClear();
      await service.quote(SALE_ID, {}, ctx);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('no live address: 422 SHIPPING_ADDRESS_REQUIRED / 404 CUSTOMER_ADDRESS_NOT_FOUND, nothing quoted', async () => {
      const a = setup();
      a.store.row!.shippingAddressId = null;
      expect(await failure(a.service.quote(SALE_ID, {}, ctx))).toMatchObject({
        status: 422,
        body: { code: 'SHIPPING_ADDRESS_REQUIRED' },
      });
      const b = setup();
      b.store.addresses = [];
      expect(await failure(b.service.quote(SALE_ID, {}, ctx))).toMatchObject({
        status: 404,
        body: { code: 'CUSTOMER_ADDRESS_NOT_FOUND' },
      });
      for (const env of [a, b]) {
        expect(env.epQuote).not.toHaveBeenCalled();
        expect(env.store.quotes).toEqual([]);
        expect(env.events.emit).not.toHaveBeenCalled();
      }
    });

    it('a new quote resets a manual adjustment and logs it', async () => {
      const { service, store } = setup();
      Object.assign(store.row!, {
        shippingQuoteRecordId: 'q0',
        selectedShippingOptionId: 'opt_1',
        shippingChargeComputedCents: 3000,
        shippingChargeCents: 500,
      });
      await service.quote(SALE_ID, {}, ctx);
      expect(store.row!.shippingChargeCents).toBe(3000);
      expect(store.adjustments).toEqual([
        expect.objectContaining({
          kind: 'CHARGE',
          previousCents: 500,
          newCents: 3000,
          reason: 'Reset: new quote',
        }),
      ]);
    });
  });

  describe('select (contract §2.4, §11.3)', () => {
    async function quoted(
      declaredValueCents: number | null = 150000,
      z = zone('SURCHARGE', 9000),
    ) {
      const env = setup({ zone: z });
      const quote = await env.service.quote(
        SALE_ID,
        { declaredValueCents },
        ctx,
      );
      return { ...env, quote };
    }

    it('writes the option charge on the draft and answers the totals', async () => {
      const { service, store, quote } = await quoted();
      const view = await service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_2',
      });
      expect(view).toMatchObject({
        deliveryMethod: 'CARRIER',
        selectedOptionId: 'opt_2',
        merchandiseTotalCents: 120000,
        shippingChargeComputedCents: 1000,
        shippingChargeCents: 1000,
        totalCents: 121000,
        insurance: null,
      });
      expect(store.row).toMatchObject({
        shippingQuoteRecordId: 'quote-1',
        selectedShippingOptionId: 'opt_2',
        shippingChargeCents: 1000,
        shippingChargeComputedCents: 1000,
        shippingInsuranceChargedToCustomer: null,
      });
    });

    it('insurance charged to the customer adds its cost; absorbed does not (Q5)', async () => {
      const a = await quoted();
      await a.service.select(SALE_ID, CASHIER, {
        quoteId: a.quote.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: true },
      });
      expect(a.store.row).toMatchObject({
        shippingChargeCents: 2500,
        shippingInsuranceChargedToCustomer: true,
      });
      const b = await quoted();
      await b.service.select(SALE_ID, CASHIER, {
        quoteId: b.quote.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: false },
      });
      expect(b.store.row).toMatchObject({
        shippingChargeCents: 0,
        shippingInsuranceChargedToCustomer: false,
      });
    });

    it('422 DECLARED_VALUE_REQUIRED / INSURANCE_NOT_AVAILABLE', async () => {
      const a = await quoted(null);
      expect(
        await failure(
          a.service.select(SALE_ID, CASHIER, {
            quoteId: a.quote.quoteId,
            optionId: 'opt_1',
            insurance: { enabled: true, chargeToCustomer: true },
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'DECLARED_VALUE_REQUIRED' },
      });
      const b = await quoted();
      expect(
        await failure(
          b.service.select(SALE_ID, CASHIER, {
            quoteId: b.quote.quoteId,
            optionId: 'opt_2',
            insurance: { enabled: true, chargeToCustomer: true },
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: {
          code: 'INSURANCE_NOT_AVAILABLE',
          details: { provider: 'ENVIOS_PERROS' },
        },
      });
    });

    it('own route selection switches the method to OWN_ROUTE', async () => {
      const { service, store, quote } = await quoted();
      await service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        ownRoute: true,
      });
      expect(store.row).toMatchObject({
        deliveryMethod: 'OWN_ROUTE',
        selectedShippingOptionId: 'own_route',
        shippingChargeCents: 0,
      });
    });

    it('404 SHIPPING_QUOTE_NOT_FOUND / 422 SHIPPING_OPTION_NOT_FOUND', async () => {
      const { service, quote } = await quoted(150000, zone('CARRIER_ONLY'));
      expect(
        await failure(
          service.select(SALE_ID, CASHIER, {
            quoteId: 'shq_nope',
            optionId: 'opt_1',
          }),
        ),
      ).toMatchObject({
        status: 404,
        body: { code: 'SHIPPING_QUOTE_NOT_FOUND' },
      });
      expect(
        await failure(
          service.select(SALE_ID, CASHIER, {
            quoteId: quote.quoteId,
            optionId: 'opt_9',
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'SHIPPING_OPTION_NOT_FOUND' },
      });
      expect(
        await failure(
          service.select(SALE_ID, CASHIER, {
            quoteId: quote.quoteId,
            ownRoute: true,
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'SHIPPING_OPTION_NOT_FOUND' },
      });
    });

    it('409 SHIPPING_QUOTE_EXPIRED {expiredAt}', async () => {
      const { service, store, quote } = await quoted();
      store.quotes[0].expiresAt = new Date(NOW.getTime() - 1);
      expect(
        await failure(
          service.select(SALE_ID, CASHIER, {
            quoteId: quote.quoteId,
            optionId: 'opt_1',
          }),
        ),
      ).toMatchObject({
        status: 409,
        body: {
          code: 'SHIPPING_QUOTE_EXPIRED',
          details: { expiredAt: '2026-12-01T17:59:59.999Z' },
        },
      });
    });

    it('409 SHIPPING_QUOTE_STALE {changed} after a draft edit', async () => {
      const { service, store, quote, setSale } = await quoted();
      setSale(
        fakeSale([{ productId: 'p1', quantity: 3, unitPriceCents: 60000 }]),
      );
      store.row!.destination = { ...store.row!.destination, zipCode: '44600' };
      expect(
        await failure(
          service.select(SALE_ID, CASHIER, {
            quoteId: quote.quoteId,
            optionId: 'opt_1',
          }),
        ),
      ).toMatchObject({
        status: 409,
        body: {
          code: 'SHIPPING_QUOTE_STALE',
          details: { changed: ['LINES', 'DESTINATION'] },
        },
      });
    });
  });

  describe('package binding', () => {
    it('409 SHIPPING_QUOTE_STALE {changed:[PACKAGE]} when the box catalog changed', async () => {
      const env = setup();
      const quote = await env.service.quote(SALE_ID, {}, ctx);
      env.settings.listActiveBoxes.mockResolvedValue([
        {
          id: 'box2',
          name: 'Caja L',
          innerLengthCm: 40,
          innerWidthCm: 30,
          innerHeightCm: 20,
          weightG: 400,
          maxContentWeightG: 20000,
        },
      ]);
      expect(
        await failure(
          env.service.select(SALE_ID, CASHIER, {
            quoteId: quote.quoteId,
            optionId: 'opt_1',
          }),
        ),
      ).toMatchObject({
        status: 409,
        body: {
          code: 'SHIPPING_QUOTE_STALE',
          details: { changed: ['PACKAGE'] },
        },
      });
    });
  });

  describe('adjustCharge (contract §2.5)', () => {
    async function selected() {
      const env = setup();
      const quote = await env.service.quote(SALE_ID, {}, ctx);
      await env.service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_2',
      });
      return env;
    }

    it('sets the charge and appends the audit row', async () => {
      const { service, store } = await selected();
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: ' Cliente frecuente ',
      });
      expect(view).toMatchObject({
        shippingChargeCents: 400,
        shippingChargeComputedCents: 1000,
        totalCents: 120400,
      });
      expect(store.adjustments).toEqual([
        {
          kind: 'CHARGE',
          previousCents: 1000,
          newCents: 400,
          computedCents: 1000,
          reason: 'Cliente frecuente',
          userId: 'mgr',
          // S7 (L13) — the structured manager marker (not exposed).
          details: { system: false },
        },
      ]);
    });

    it('422 SHIPPING_CHARGE_INVALID {min} / ADJUSTMENT_REASON_REQUIRED', async () => {
      const { service } = await selected();
      for (const chargeCents of [-1, 1.5, '100', null]) {
        expect(
          await failure(
            service.adjustCharge(SALE_ID, 'mgr', {
              chargeCents,
              reason: 'Motivo',
            }),
          ),
        ).toMatchObject({
          status: 422,
          body: { code: 'SHIPPING_CHARGE_INVALID', details: { min: 0 } },
        });
      }
      for (const reason of ['ab', 'x'.repeat(201), undefined]) {
        expect(
          await failure(
            service.adjustCharge(SALE_ID, 'mgr', { chargeCents: 0, reason }),
          ),
        ).toMatchObject({
          status: 422,
          body: { code: 'ADJUSTMENT_REASON_REQUIRED' },
        });
      }
    });

    it('422 SHIPPING_SELECTION_REQUIRED without a selection', async () => {
      const { service } = setup();
      expect(
        await failure(
          service.adjustCharge(SALE_ID, 'mgr', {
            chargeCents: 0,
            reason: 'Motivo',
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'SHIPPING_SELECTION_REQUIRED' },
      });
    });

    it('409 SHIPPING_QUOTE_STALE when the draft changed after the selection', async () => {
      const { service, setSale } = await selected();
      setSale(
        fakeSale([{ productId: 'p2', quantity: 1, unitPriceCents: 100 }]),
      );
      expect(
        await failure(
          service.adjustCharge(SALE_ID, 'mgr', {
            chargeCents: 0,
            reason: 'Motivo',
          }),
        ),
      ).toMatchObject({
        status: 409,
        body: { code: 'SHIPPING_QUOTE_STALE', details: { changed: ['LINES'] } },
      });
    });

    it('a new selection resets the adjustment and logs it', async () => {
      const { service, store } = await selected();
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 0,
        reason: 'Cortesía',
      });
      const quote = await service.quote(SALE_ID, {}, ctx);
      // The quote already reset it; select again logs nothing new.
      expect(store.row!.shippingChargeCents).toBe(1000);
      await service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_1',
      });
      expect(store.adjustments.map((a) => a.reason)).toEqual([
        'Cortesía',
        'Reset: new quote',
      ]);
    });
  });
  describe('shipping-support-policy T2 — charge presets (contract §5.2, Q6)', () => {
    async function selected() {
      const env = setup();
      const quote = await env.service.quote(SALE_ID, {}, ctx);
      await env.service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_2',
      });
      return env;
    }
    const preset = (
      service: PosOrderShippingService,
      body: Record<string, unknown>,
    ) =>
      service.adjustCharge(SALE_ID, 'mgr', {
        reason: 'Apoyo del gerente',
        ...body,
      } as never);

    it('FREE → 0; PERCENT absorbs value % of the cost; AMOUNT subtracts value cents (floor 0); DEFAULT → computed', async () => {
      // opt_2 DHL: cost 25000, computed 1000, no insurance.
      const { service, store } = await selected();
      const cases: Array<[Record<string, unknown>, number]> = [
        [{ preset: 'FREE' }, 0],
        [{ preset: 'PERCENT', value: 50 }, 12500],
        [{ preset: 'PERCENT', value: 100 }, 0],
        [{ preset: 'PERCENT', value: 1 }, 24750],
        [{ preset: 'AMOUNT', value: 10000 }, 15000],
        [{ preset: 'AMOUNT', value: 0 }, 25000],
        [{ preset: 'AMOUNT', value: 30000 }, 0],
        [{ preset: 'DEFAULT' }, 1000],
      ];
      for (const [body, expected] of cases) {
        const view = await preset(service, body);
        expect(view).toMatchObject({
          shippingChargeComputedCents: 1000,
          shippingChargeCents: expected,
          totalCents: 120000 + expected,
          adjustment: {
            newCents: expected,
            computedCents: 1000,
            preset: body.preset,
            value: body.value ?? null,
          },
        });
        expect(store.row!.shippingChargeCents).toBe(expected);
      }
      expect(store.adjustments).toHaveLength(cases.length);
      expect(store.adjustments[1]).toEqual({
        kind: 'CHARGE',
        previousCents: 0,
        newCents: 12500,
        computedCents: 1000,
        reason: 'Apoyo del gerente',
        userId: 'mgr',
        details: { preset: 'PERCENT', value: 50 },
      });
      expect(store.adjustments[0].details).toEqual({
        preset: 'FREE',
        value: null,
      });
      expect(store.adjustments.at(-1)).toMatchObject({
        previousCents: 0,
        newCents: 1000,
        details: { preset: 'DEFAULT', value: null },
      });
    });

    it('PERCENT rounds half up on odd costs', async () => {
      const env = setup({
        providers: [
          {
            provider: 'ENVIOS_PERROS',
            baseUrl: 'https://staging-app.enviosperros.com/api',
            quoteAll: () =>
              Promise.resolve([
                rate({ costCents: 333, insuranceCostCents: null }),
              ]),
          },
        ],
      });
      const quote = await env.service.quote(SALE_ID, {}, ctx);
      await env.service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_1',
      });
      // 333 × 50 / 100 = 166.5 → 167; 333 × 99 / 100 = 329.67 → 330.
      expect(
        (await preset(env.service, { preset: 'PERCENT', value: 50 }))
          .shippingChargeCents,
      ).toBe(167);
      expect(
        (await preset(env.service, { preset: 'PERCENT', value: 1 }))
          .shippingChargeCents,
      ).toBe(330);
    });

    it('owner L8 «B: solo sobre el envío»: presets apply to the shipping cost only; insurance charged to the customer is kept on top', async () => {
      for (const [
        chargeToCustomer,
        computed,
        half,
        minus1000,
        free,
        minusAll,
      ] of [
        // Estafeta 15000 shipping; + 2500 insurance only when charged to the customer.
        [true, 2500, 10000, 16500, 2500, 2500],
        [false, 0, 7500, 14000, 0, 0],
      ] as const) {
        const env = setup();
        const quote = await env.service.quote(
          SALE_ID,
          { declaredValueCents: 120000 },
          ctx,
        );
        await env.service.select(SALE_ID, CASHIER, {
          quoteId: quote.quoteId,
          optionId: 'opt_1',
          insurance: { enabled: true, chargeToCustomer },
        });
        expect(env.store.row!.shippingChargeComputedCents).toBe(computed);
        expect(
          (await preset(env.service, { preset: 'FREE' })).shippingChargeCents,
        ).toBe(free);
        expect(
          (await preset(env.service, { preset: 'AMOUNT', value: 20000 }))
            .shippingChargeCents,
        ).toBe(minusAll);
        expect(
          (await preset(env.service, { preset: 'PERCENT', value: 50 }))
            .shippingChargeCents,
        ).toBe(half);
        expect(
          (await preset(env.service, { preset: 'AMOUNT', value: 1000 }))
            .shippingChargeCents,
        ).toBe(minus1000);
        expect(
          (await preset(env.service, { preset: 'DEFAULT' }))
            .shippingChargeCents,
        ).toBe(computed);
      }
    });

    it('own route: the cost is the zone surcharge', async () => {
      const env = setup({ zone: zone('SURCHARGE', 9000) });
      const quote = await env.service.quote(SALE_ID, {}, ctx);
      await env.service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        ownRoute: true,
      });
      expect(env.store.row!.shippingChargeComputedCents).toBe(0);
      expect(
        (await preset(env.service, { preset: 'PERCENT', value: 50 }))
          .shippingChargeCents,
      ).toBe(4500);
      expect(
        (await preset(env.service, { preset: 'AMOUNT', value: 2000 }))
          .shippingChargeCents,
      ).toBe(7000);
    });

    it('400 SHIPPING_CHARGE_PRESET_INVALID {field, rule}: exclusivity, unknown preset and value bounds; nothing written', async () => {
      const { service, store } = await selected();
      const before = store.row!.shippingChargeCents;
      const cases: Array<[Record<string, unknown>, string, string]> = [
        [{}, 'body', 'REQUIRED'],
        [{ preset: null }, 'body', 'REQUIRED'],
        [{ chargeCents: 0, preset: 'FREE' }, 'body', 'EXCLUSIVE'],
        [{ chargeCents: null, preset: 'FREE' }, 'body', 'EXCLUSIVE'],
        [{ preset: 'HALF' }, 'preset', 'OUT_OF_RANGE'],
        [{ preset: 'free' }, 'preset', 'OUT_OF_RANGE'],
        [{ preset: 7 }, 'preset', 'REQUIRED'],
        [{ preset: 'PERCENT' }, 'value', 'REQUIRED'],
        [{ preset: 'PERCENT', value: null }, 'value', 'REQUIRED'],
        [{ preset: 'PERCENT', value: '50' }, 'value', 'REQUIRED'],
        [{ preset: 'PERCENT', value: 0 }, 'value', 'OUT_OF_RANGE'],
        [{ preset: 'PERCENT', value: 101 }, 'value', 'OUT_OF_RANGE'],
        [{ preset: 'PERCENT', value: 50.5 }, 'value', 'OUT_OF_RANGE'],
        [{ preset: 'PERCENT', value: -5 }, 'value', 'NEGATIVE'],
        [{ preset: 'AMOUNT' }, 'value', 'REQUIRED'],
        [{ preset: 'AMOUNT', value: -1 }, 'value', 'NEGATIVE'],
        [{ preset: 'AMOUNT', value: 1.5 }, 'value', 'OUT_OF_RANGE'],
        [{ preset: 'AMOUNT', value: 100_000_001 }, 'value', 'OUT_OF_RANGE'],
        [{ preset: 'FREE', value: 10 }, 'value', 'NOT_ALLOWED'],
        [{ preset: 'DEFAULT', value: 0 }, 'value', 'NOT_ALLOWED'],
      ];
      for (const [body, field, rule] of cases) {
        expect(await failure(preset(service, body))).toMatchObject({
          status: 400,
          body: {
            statusCode: 400,
            code: 'SHIPPING_CHARGE_PRESET_INVALID',
            details: { field, rule },
          },
        });
      }
      expect(store.adjustments).toEqual([]);
      expect(store.row!.shippingChargeCents).toBe(before);
    });

    it('reason, selection and draft rules are those of chargeCents', async () => {
      const { service } = await selected();
      expect(
        await failure(
          service.adjustCharge(SALE_ID, 'mgr', {
            preset: 'FREE',
            reason: 'ab',
          } as never),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'ADJUSTMENT_REASON_REQUIRED' },
      });
      const none = setup();
      expect(
        await failure(preset(none.service, { preset: 'DEFAULT' })),
      ).toMatchObject({
        status: 422,
        body: { code: 'SHIPPING_SELECTION_REQUIRED' },
      });
      const confirmed = await selected();
      confirmed.store.row!.status = 'CONFIRMED';
      expect(
        await failure(preset(confirmed.service, { preset: 'FREE' })),
      ).toMatchObject({
        status: 409,
        body: { code: 'SALE_NOT_DRAFT' },
      });
    });

    it('chargeCents keeps its exact behaviour (no preset keys; stored details only carry the S7 manager marker)', async () => {
      const { service, store } = await selected();
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      expect(view.adjustment).not.toHaveProperty('preset');
      expect(view.adjustment).not.toHaveProperty('details');
      expect(store.adjustments[0].details).toEqual({ system: false });
    });

    it('the adjustment carries the actor name and the persisted row createdAt (ISO), like the draft adjustments[]', async () => {
      const { service, store } = await selected();
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      expect(view.adjustment).toMatchObject({
        userId: 'mgr',
        userName: 'Gerente Uno',
        createdAt: store.adjustmentTimes.at(-1)!.toISOString(),
      });
      const presetView = await preset(service, { preset: 'FREE' });
      expect(presetView.adjustment).toMatchObject({
        userId: 'mgr',
        userName: 'Gerente Uno',
        createdAt: store.adjustmentTimes.at(-1)!.toISOString(),
        preset: 'FREE',
      });
    });

    it('an actor outside the tenant gets userName null in the adjustment', async () => {
      const { service } = await selected();
      const view = await service.adjustCharge(SALE_ID, 'outsider', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      expect(view.adjustment).toMatchObject({
        userId: 'outsider',
        userName: null,
      });
      expect(view.adjustment).toHaveProperty('createdAt');
    });
  });

  describe('PUT /sales/:id/shipping-charge — unchanged (no-op) charge', () => {
    async function selected() {
      const env = setup();
      const quote = await env.service.quote(SALE_ID, {}, ctx);
      await env.service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_2',
      });
      env.store.updates.length = 0;
      return env;
    }

    it('chargeCents equal to the current charge → unchanged: true, no audit row, no update', async () => {
      // opt_2 DHL: computed = charged = 1000.
      const { service, store } = await selected();
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 1000,
        reason: 'Sin cambio',
      });
      expect(view).toMatchObject({
        shippingChargeCents: 1000,
        shippingChargeComputedCents: 1000,
        totalCents: 121000,
        unchanged: true,
      });
      expect(view).not.toHaveProperty('adjustment');
      expect(store.adjustments).toEqual([]);
      expect(store.updates).toEqual([]);
    });

    it('a preset resolving to the current charge (DEFAULT on the computed; FREE twice) → unchanged: true', async () => {
      const { service, store } = await selected();
      const same = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Sin cambio',
      } as never);
      expect(same).toMatchObject({
        shippingChargeCents: 1000,
        unchanged: true,
      });
      expect(store.adjustments).toEqual([]);
      expect(store.updates).toEqual([]);

      const free = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'FREE',
        reason: 'Cortesía',
      } as never);
      expect(free).toMatchObject({ shippingChargeCents: 0, unchanged: false });
      expect(free).toHaveProperty('adjustment');
      expect(store.adjustments).toHaveLength(1);
      expect(store.updates).toEqual([{ shippingChargeCents: 0 }]);

      const again = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'FREE',
        reason: 'Cortesía',
      } as never);
      expect(again).toMatchObject({
        shippingChargeCents: 0,
        totalCents: 120000,
        unchanged: true,
      });
      expect(store.adjustments).toHaveLength(1);
      expect(store.updates).toHaveLength(1);
    });

    it('a different charge → unchanged: false with the audit row', async () => {
      const { service, store } = await selected();
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      expect(view).toMatchObject({
        shippingChargeCents: 400,
        unchanged: false,
      });
      expect(store.adjustments).toHaveLength(1);
    });

    it('S7: DEFAULT clears an active adjustment whose amount equals the computed charge → unchanged: false, no adjustment key, reset audit row', async () => {
      const { service, store } = await selected();
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      // A manual save back to the computed amount: charged = computed, but
      // the newest CHARGE row is still a manager adjustment.
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 1000,
        reason: 'Mismo monto que la política',
      });
      expect(store.adjustments).toHaveLength(2);
      store.updates.length = 0;

      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Volver al predeterminado',
      } as never);
      expect(view).toMatchObject({
        shippingChargeCents: 1000,
        shippingChargeComputedCents: 1000,
        totalCents: 121000,
        unchanged: false,
      });
      expect(view).not.toHaveProperty('adjustment');
      expect(store.adjustments).toHaveLength(3);
      expect(store.adjustments[2]).toEqual({
        kind: 'CHARGE',
        previousCents: 1000,
        newCents: 1000,
        computedCents: 1000,
        reason: 'Volver al predeterminado',
        userId: 'mgr',
        details: { preset: 'DEFAULT', value: null },
      });
      expect(store.updates).toEqual([]);

      // Cleared: a second DEFAULT is the plain no-op.
      const again = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Volver al predeterminado',
      } as never);
      expect(again).toMatchObject({ unchanged: true });
      expect(again).not.toHaveProperty('adjustment');
      expect(store.adjustments).toHaveLength(3);
    });

    it('S7: an equal chargeCents save stays a no-op even with an active adjustment', async () => {
      const { service, store } = await selected();
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 1000,
        reason: 'Mismo monto que la política',
      });
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 1000,
        reason: 'Sin cambio',
      });
      expect(view).toMatchObject({ unchanged: true });
      expect(store.adjustments).toHaveLength(2);
    });

    it('S7: a system reset row is not an active adjustment (DEFAULT after a new quote stays a no-op)', async () => {
      const { service, store } = await selected();
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      await service.quote(SALE_ID, {}, ctx);
      expect(store.adjustments.at(-1)).toMatchObject({
        kind: 'CHARGE',
        reason: 'Reset: new quote',
      });
      expect(store.row!.shippingChargeCents).toBe(1000);
      const count = store.adjustments.length;
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Volver al predeterminado',
      } as never);
      expect(view).toMatchObject({ unchanged: true });
      expect(store.adjustments).toHaveLength(count);
    });

    it('S7 (L13): a new quote resets a manager adjustment equal to the computed charge (system row) → DEFAULT is a no-op', async () => {
      const { service, store } = await selected();
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 1000,
        reason: 'Mismo monto que la política',
      });
      store.updates.length = 0;
      await service.quote(SALE_ID, {}, ctx);
      expect(store.adjustments).toHaveLength(3);
      expect(store.adjustments[2]).toEqual({
        kind: 'CHARGE',
        previousCents: 1000,
        newCents: 1000,
        computedCents: 1000,
        reason: 'Reset: new quote',
        userId: ctx.userId,
        details: { system: true },
      });
      // The charge does not move: no sale update.
      expect(store.updates).toEqual([]);
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Volver al predeterminado',
      } as never);
      expect(view).toMatchObject({
        shippingChargeCents: 1000,
        unchanged: true,
      });
      expect(store.adjustments).toHaveLength(3);
    });

    it('S7 (L13): a new selection resets a manager adjustment equal to the computed charge (system row)', async () => {
      const { service, store } = await selected();
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      const quote = await service.quote(SALE_ID, {}, ctx);
      await service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_2',
      });
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 1000,
        reason: 'Mismo monto que la política',
      });
      const count = store.adjustments.length;
      await service.select(SALE_ID, CASHIER, {
        quoteId: quote.quoteId,
        optionId: 'opt_2',
      });
      expect(store.adjustments).toHaveLength(count + 1);
      expect(store.adjustments.at(-1)).toMatchObject({
        kind: 'CHARGE',
        previousCents: 1000,
        newCents: 1000,
        reason: 'Reset: new selection',
        details: { system: true },
      });
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Volver al predeterminado',
      } as never);
      expect(view).toMatchObject({ unchanged: true });
      expect(store.adjustments).toHaveLength(count + 1);
    });

    it('S7 (L13): a manager reason equal to a reset text still counts as an active adjustment', async () => {
      const { service, store } = await selected();
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 400,
        reason: 'Cliente frecuente',
      });
      await service.adjustCharge(SALE_ID, 'mgr', {
        chargeCents: 1000,
        reason: 'Reset: new quote',
      });
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Volver al predeterminado',
      } as never);
      expect(view).toMatchObject({ unchanged: false });
      expect(store.adjustments).toHaveLength(3);
    });

    it('S7 (L13): a legacy reset row (reset reason, no details) is still not an active adjustment', async () => {
      const { service, store } = await selected();
      store.adjustments.push({
        kind: 'CHARGE',
        previousCents: 400,
        newCents: 1000,
        computedCents: 1000,
        reason: 'Reset: new quote',
        userId: 'cashier',
      });
      const view = await service.adjustCharge(SALE_ID, 'mgr', {
        preset: 'DEFAULT',
        reason: 'Volver al predeterminado',
      } as never);
      expect(view).toMatchObject({ unchanged: true });
      expect(store.adjustments).toHaveLength(1);
    });

    it('validation still runs first on a no-op (reason, selection, draft)', async () => {
      const { service, store } = await selected();
      expect(
        await failure(
          service.adjustCharge(SALE_ID, 'mgr', {
            chargeCents: 1000,
            reason: 'x',
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: { code: 'ADJUSTMENT_REASON_REQUIRED' },
      });
      store.row!.status = 'CONFIRMED';
      expect(
        await failure(
          service.adjustCharge(SALE_ID, 'mgr', {
            chargeCents: 1000,
            reason: 'Sin cambio',
          }),
        ),
      ).toMatchObject({ status: 409, body: { code: 'SALE_NOT_DRAFT' } });
    });
  });

  describe('L18 — re-selection on a CONFIRMED carrier order without an active shipment', () => {
    /** Another cashier holding create:Shipment (the draft-owner rule does not apply). */
    const SHIPPER = {
      userId: 'cashier-2',
      canManageShippingCharge: false,
      canCreateShipment: true,
    };

    /** Draft quote + selection of opt_1 (Estafeta 15000), then charged. */
    async function confirmedOrder(
      insurance: { enabled: boolean; chargeToCustomer: boolean } | null = null,
    ) {
      const ctxSetup = setup();
      const { service, store, epQuote } = ctxSetup;
      const q = await service.quote(
        SALE_ID,
        insurance ? { declaredValueCents: 120000 } : {},
        ctx,
      );
      await service.select(SALE_ID, ctx, {
        quoteId: q.quoteId,
        optionId: 'opt_1',
        ...(insurance ? { insurance } : {}),
      });
      store.row!.status = 'CONFIRMED';
      const charge = store.row!.shippingChargeCents;
      const computed = store.row!.shippingChargeComputedCents;
      const firstQuoteId = store.row!.shippingQuoteRecordId;
      store.adjustments = [];
      // The chosen service is gone; DHL Express is offered (cost 25000).
      epQuote.mockResolvedValue([
        rate({
          carrier: 'DHL',
          service: 'Express',
          costCents: 25000,
          etaDays: 1,
          insuranceCostCents: 3000,
        }),
      ]);
      return { ...ctxSetup, charge, computed, firstQuoteId };
    }

    it('re-quotes with the address snapshot saved at charge (no refresh), binds the confirmed lines, never touches the charge', async () => {
      const { service, store, epQuote, charge, computed } =
        await confirmedOrder();
      // The customer corrected the address after the charge: ignored.
      store.addresses = [{ ...ADDRESS, zipCode: '06000', state: 'CDMX' }];
      const q = await service.quote(SALE_ID, {}, SHIPPER);
      expect(epQuote.mock.calls.at(-1)![0]).toMatchObject({
        destination: { postalCode: '44630', state: 'Jalisco' },
      });
      expect(q.ownRoute).toBeNull();
      expect(q.options).toEqual([
        expect.objectContaining({ optionId: 'opt_1', carrier: 'DHL' }),
      ]);
      expect(store.row!).toMatchObject({
        status: 'CONFIRMED',
        shippingChargeCents: charge,
        shippingChargeComputedCents: computed,
        destination: { zipCode: '44630' },
      });
      expect(store.adjustments).toEqual([]);
    });

    it('re-selects another option: charge and totals unchanged, OPTION_CHANGE audited with reason + previous/new option and quote ids', async () => {
      const { service, store, charge, computed, firstQuoteId } =
        await confirmedOrder();
      const q = await service.quote(SALE_ID, {}, SHIPPER);
      const view = await service.select(SALE_ID, SHIPPER, {
        quoteId: q.quoteId,
        optionId: 'opt_1',
        reason: 'Estafeta ya no ofrece el servicio',
      });
      const newQuoteId = store.quotes.at(-1)!.id;
      expect(store.row!).toMatchObject({
        status: 'CONFIRMED',
        deliveryMethod: 'CARRIER',
        shippingQuoteRecordId: newQuoteId,
        selectedShippingOptionId: 'opt_1',
        shippingChargeCents: charge,
        shippingChargeComputedCents: computed,
        shippingInsuranceChargedToCustomer: null,
      });
      expect(view).toMatchObject({
        selectedOptionId: 'opt_1',
        shippingChargeCents: charge,
        shippingChargeComputedCents: computed,
        totalCents: 120000 + charge,
        adjustment: {
          kind: 'OPTION_CHANGE',
          userId: 'cashier-2',
          userName: 'Cajera Dos',
          createdAt: store.adjustmentTimes.at(-1)!.toISOString(),
        },
      });
      expect(store.adjustments).toEqual([
        {
          kind: 'OPTION_CHANGE',
          previousCents: charge,
          newCents: charge,
          computedCents: computed,
          reason: 'Estafeta ya no ofrece el servicio',
          userId: 'cashier-2',
          details: {
            previous: expect.objectContaining({
              shippingQuoteId: firstQuoteId,
              optionId: 'opt_1',
              provider: 'ENVIOS_PERROS',
              carrier: 'Estafeta',
              service: 'Económica',
              costCents: 15000,
              insured: false,
              quotedCostCents: 15000,
            }),
            new: expect.objectContaining({
              shippingQuoteId: newQuoteId,
              optionId: 'opt_1',
              carrier: 'DHL',
              service: 'Express',
              costCents: 25000,
              insured: false,
              quotedCostCents: 25000,
            }),
          },
        },
      ]);
    });

    it('T6 (L21): a re-quote without declaredValueCents reuses the declared value of the order quote', async () => {
      const { service, store, epQuote } = await confirmedOrder({
        enabled: true,
        chargeToCustomer: true,
      });
      await service.quote(SALE_ID, {}, SHIPPER);
      expect(epQuote.mock.calls.at(-1)![0]).toMatchObject({
        declaredValueCents: 120000,
      });
      expect(store.quotes.at(-1)!.declaredValueCents).toBe(120000);
      // The re-selection keeps the paid insurance without re-typing it.
      const q = await service.quote(SALE_ID, {}, SHIPPER);
      const view = await service.select(SALE_ID, SHIPPER, {
        quoteId: q.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: true },
        reason: 'Estafeta ya no ofrece el servicio',
      });
      expect(view).toMatchObject({ selectedOptionId: 'opt_1' });
    });

    it('T6 (L21): an explicit declaredValueCents (or null) still wins on a confirmed order', async () => {
      const { service, store, epQuote } = await confirmedOrder({
        enabled: true,
        chargeToCustomer: false,
      });
      await service.quote(SALE_ID, { declaredValueCents: 50000 }, SHIPPER);
      expect(epQuote.mock.calls.at(-1)![0]).toMatchObject({
        declaredValueCents: 50000,
      });
      await service.quote(SALE_ID, { declaredValueCents: null }, SHIPPER);
      expect(epQuote.mock.calls.at(-1)![0]).toMatchObject({
        declaredValueCents: null,
      });
      expect(store.quotes.at(-1)!.declaredValueCents).toBeNull();
    });

    it('T6 (L21): a confirmed order quoted without declared value stays without it; drafts never default', async () => {
      const { service, epQuote } = await confirmedOrder();
      await service.quote(SALE_ID, {}, SHIPPER);
      expect(epQuote.mock.calls.at(-1)![0]).toMatchObject({
        declaredValueCents: null,
      });
      const draft = setup();
      await draft.service.quote(SALE_ID, { declaredValueCents: 90000 }, ctx);
      await draft.service.quote(SALE_ID, {}, ctx);
      expect(draft.epQuote.mock.calls.at(-1)![0]).toMatchObject({
        declaredValueCents: null,
      });
    });

    it('reason required (3–200) → 422 ADJUSTMENT_REASON_REQUIRED, nothing written', async () => {
      const { service, store } = await confirmedOrder();
      const q = await service.quote(SALE_ID, {}, SHIPPER);
      for (const reason of [undefined, 'no', 'x'.repeat(201)]) {
        expect(
          await failure(
            service.select(SALE_ID, SHIPPER, {
              quoteId: q.quoteId,
              optionId: 'opt_1',
              reason,
            }),
          ),
        ).toMatchObject({
          status: 422,
          body: { code: 'ADJUSTMENT_REASON_REQUIRED' },
        });
      }
      expect(store.adjustments).toEqual([]);
    });

    it('without create:Shipment → 403 INSUFFICIENT_PERMISSIONS (quote and selection)', async () => {
      const { service, store } = await confirmedOrder();
      const q = await service.quote(SALE_ID, {}, SHIPPER);
      const before = store.quotes.length;
      await expect(
        service.quote(SALE_ID, {}, { ...SHIPPER, canCreateShipment: false }),
      ).rejects.toBeInstanceOf(InsufficientPermissionsError);
      await expect(
        service.select(SALE_ID, ctx, {
          quoteId: q.quoteId,
          optionId: 'opt_1',
          reason: 'Cambio de servicio',
        }),
      ).rejects.toBeInstanceOf(InsufficientPermissionsError);
      expect(store.quotes).toHaveLength(before);
    });

    it('an active shipment → 409 SHIPMENT_ALREADY_ACTIVE {shipmentId, status}', async () => {
      const { service, store } = await confirmedOrder();
      const q = await service.quote(SALE_ID, {}, SHIPPER);
      store.activeShipment = { id: 'shp-1', status: 'PURCHASE_UNKNOWN' };
      for (const call of [
        () => service.quote(SALE_ID, {}, SHIPPER),
        () =>
          service.select(SALE_ID, SHIPPER, {
            quoteId: q.quoteId,
            optionId: 'opt_1',
            reason: 'Cambio de servicio',
          }),
      ]) {
        expect(await failure(call())).toMatchObject({
          status: 409,
          body: {
            code: 'SHIPMENT_ALREADY_ACTIVE',
            details: { shipmentId: 'shp-1', status: 'PURCHASE_UNKNOWN' },
          },
        });
      }
    });

    it('own route cannot be chosen on a confirmed order → 422 DELIVERY_METHOD_LOCKED', async () => {
      const { service } = await confirmedOrder();
      const q = await service.quote(SALE_ID, {}, SHIPPER);
      expect(
        await failure(
          service.select(SALE_ID, SHIPPER, {
            quoteId: q.quoteId,
            ownRoute: true,
            reason: 'Cambio de servicio',
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: {
          code: 'DELIVERY_METHOD_LOCKED',
          details: { deliveryMethod: 'CARRIER' },
        },
      });
    });

    it('insurance: absorbed by the store is allowed; charging it to the customer when it was not charged → 422 INSURANCE_CHARGE_LOCKED', async () => {
      const { service, store, charge } = await confirmedOrder();
      const q = await service.quote(
        SALE_ID,
        { declaredValueCents: 120000 },
        SHIPPER,
      );
      expect(
        await failure(
          service.select(SALE_ID, SHIPPER, {
            quoteId: q.quoteId,
            optionId: 'opt_1',
            insurance: { enabled: true, chargeToCustomer: true },
            reason: 'Cambio de servicio',
          }),
        ),
      ).toMatchObject({
        status: 422,
        body: {
          code: 'INSURANCE_CHARGE_LOCKED',
          details: { insuranceChargedToCustomer: null },
        },
      });
      await service.select(SALE_ID, SHIPPER, {
        quoteId: q.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: false },
        reason: 'Cambio de servicio con seguro absorbido',
      });
      expect(store.row!).toMatchObject({
        shippingInsuranceChargedToCustomer: false,
        shippingChargeCents: charge,
      });
      expect(store.adjustments.at(-1)!.details).toMatchObject({
        new: {
          insured: true,
          insuranceCostCents: 3000,
          quotedCostCents: 28000,
        },
      });
    });

    it('insurance the customer already paid must stay charged to the customer', async () => {
      const { service, store, charge } = await confirmedOrder({
        enabled: true,
        chargeToCustomer: true,
      });
      const q = await service.quote(
        SALE_ID,
        { declaredValueCents: 120000 },
        SHIPPER,
      );
      for (const insurance of [
        null,
        { enabled: true, chargeToCustomer: false },
      ]) {
        expect(
          await failure(
            service.select(SALE_ID, SHIPPER, {
              quoteId: q.quoteId,
              optionId: 'opt_1',
              insurance,
              reason: 'Cambio de servicio',
            }),
          ),
        ).toMatchObject({
          status: 422,
          body: { code: 'INSURANCE_CHARGE_LOCKED' },
        });
      }
      await service.select(SALE_ID, SHIPPER, {
        quoteId: q.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: true },
        reason: 'Cambio de servicio',
      });
      expect(store.row!).toMatchObject({
        shippingInsuranceChargedToCustomer: true,
        shippingChargeCents: charge,
      });
      expect(store.adjustments.at(-1)!.details).toMatchObject({
        previous: { insured: true, quotedCostCents: 17500 },
      });
    });

    it('a confirmed order that is not CARRIER keeps 409 SALE_NOT_DRAFT', async () => {
      const { service, store } = setup();
      store.row!.status = 'CONFIRMED';
      store.row!.deliveryMethod = 'OWN_ROUTE';
      expect(await failure(service.quote(SALE_ID, {}, SHIPPER))).toMatchObject({
        status: 409,
        body: { code: 'SALE_NOT_DRAFT', details: { status: 'CONFIRMED' } },
      });
    });
  });
});
