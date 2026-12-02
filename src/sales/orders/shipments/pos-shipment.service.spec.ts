/* eslint-disable @typescript-eslint/require-await */
/**
 * pos-orders-shipping / T4 (S5, S10) — label purchase, reconcile and label
 * downloads against an in-memory store and a FAKE provider (no HTTP).
 */
import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { ReceiptStoragePort } from '../../../receipts/domain/receipt-storage.port';
import { ProductionPurchaseBlockedError } from '../../../shipping/pos-quotes/domain/purchase-guard';
import {
  LabelFormatNotSupportedError,
  ProviderDocumentNotAvailableError,
  ProviderLabelPendingError,
  ProviderPurchaseRejectedError,
  ProviderPurchaseUnknownError,
  ProviderShipmentFailedError,
  PurchaseRequestInvalidError,
  type ProviderRate,
  type PurchaseDraft,
  type PurchasedLabel,
  type PurchaseLookupResult,
  type PurchaseRequest,
  type ShippingLabelPurchaser,
} from '../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { PosShipmentService, type PurchaseInput } from './pos-shipment.service';
import type { ShipmentRecord } from './shipment-view';
import type {
  BeginPurchaseOutcome,
  IdempotencyLookup,
  LockedPurchaseState,
  NewShipment,
  NewShipmentEvent,
  PurchaseFacts,
  ShipmentStore,
  ShipmentUpdate,
  ShipmentWithEvents,
} from './shipment.store';

const NOW = new Date('2026-12-02T18:00:00.000Z');
const PDF = Buffer.from('%PDF-1.4 label');

function facts(partial: Partial<PurchaseFacts> = {}): PurchaseFacts {
  return {
    sale: {
      id: 'sale-1',
      status: 'CONFIRMED',
      deliveryMethod: 'CARRIER',
      openDebtCents: 0,
      customerId: 'cus-1',
      shippingQuoteRecordId: 'q-1',
      selectedShippingOptionId: 'opt_1',
      shippingInsuranceChargedToCustomer: null,
      address: {
        street: 'Calle 12',
        exteriorNumber: '456',
        interiorNumber: null,
        zipCode: '44630',
        neighborhood: 'Providencia 1a Secc',
        municipality: 'Guadalajara',
        city: null,
        state: 'Jalisco',
        visualReferences: 'Portón negro',
        carrierPhone: '3312345678',
        label: null,
        latitude: null,
        longitude: null,
      },
    },
    quote: {
      id: 'q-1',
      declaredValueCents: 150000,
      package: { lengthCm: 30, widthCm: 20, heightCm: 15, weightGrams: 2500 },
      options: [
        {
          optionId: 'opt_1',
          provider: 'ENVIOS_PERROS',
          carrier: 'Estafeta',
          service: 'Económica',
          costCents: 15000,
          insuranceCostCents: 2500,
          pickup: {
            available: false,
            requiredAtPurchase: false,
            earliestDate: null,
            latestDate: null,
            weekdaysOnly: null,
            windows: null,
          },
          providerRef: {
            courier: 'Estafeta',
            service: 'Económica',
            neighborhood: 'Providencia 1a Secc',
          },
        },
      ],
    },
    customer: {
      firstName: 'Juan',
      lastName: 'Cliente',
      email: null,
      phone: '3312345678',
      rfc: null,
    },
    origin: {
      addressLine1: 'Av. Juárez 123',
      addressLine2: null,
      neighborhood: 'Centro',
      municipality: 'Cuauhtémoc',
      state: 'Ciudad de México',
      postalCode: '06000',
      contactPhone: '5512345678',
      contactName: 'Ana',
      contactEmail: 'tienda@example.com',
      rfc: 'GODE561231GR8',
      defaultSatProductCode: '10121800',
      defaultSatUnitCode: 'H87',
      defaultSkydropxPackageType: '4G',
    },
    tenantName: 'Croquetas del Centro',
    itemNames: ['Croquetas 2kg'],
    originalQuotedCostCents: null,
    ...partial,
  };
}

class MemoryStore implements ShipmentStore {
  facts: PurchaseFacts | null = facts();
  shipments: Array<ShipmentRecord & { events: NewShipmentEvent[] }> = [];
  slots = new Map<
    string,
    { hash: string; status: string; shipmentId?: string }
  >();
  begin = jest.fn();

  tenantId() {
    return 't1';
  }
  async loadPurchaseFacts() {
    return this.facts;
  }
  async findActiveShipment() {
    return (
      this.shipments.find((s) => !['CANCELLED', 'FAILED'].includes(s.status)) ??
      null
    );
  }
  async saleExists(saleId: string) {
    return saleId === 'sale-1';
  }
  async lookupIdempotency(
    key: string,
    hash: string,
  ): Promise<IdempotencyLookup> {
    const slot = this.slots.get(key);
    if (!slot) return { kind: 'none' };
    if (slot.hash !== hash) return { kind: 'conflict' };
    if (slot.status === 'SUCCEEDED')
      return { kind: 'replay', shipmentId: slot.shipmentId! };
    if (slot.status === 'FAILED') return { kind: 'none' };
    return { kind: 'in_flight' };
  }
  async beginPurchase(
    saleId: string,
    key: string,
    hash: string,
    check: (state: LockedPurchaseState) => void,
    shipment: NewShipment,
  ): Promise<BeginPurchaseOutcome> {
    this.begin(shipment);
    const prior = await this.lookupIdempotency(key, hash);
    if (prior.kind !== 'none') return prior;
    check({ sale: this.facts!.sale, active: await this.findActiveShipment() });
    const slotShipmentId = `shp-${this.shipments.length + 1}`;
    this.slots.set(key, {
      hash,
      status: 'IN_FLIGHT',
      shipmentId: slotShipmentId,
    });
    const record: ShipmentRecord & { events: NewShipmentEvent[] } = {
      id: `shp-${this.shipments.length + 1}`,
      saleId,
      provider: shipment.provider,
      providerShipmentId: null,
      carrier: shipment.carrier,
      service: shipment.service,
      trackingNumber: null,
      trackingUrl: null,
      status: 'PURCHASING',
      quotedCostCents: shipment.quotedCostCents,
      costCents: null,
      insuranceCostCents: null,
      declaredValueCents: shipment.declaredValueCents,
      policyNumber: null,
      labelFormat: shipment.labelFormat,
      labelStorageKey: null,
      policyStorageKey: null,
      insurance: shipment.insurance,
      providerRef: shipment.providerRef,
      pickupStatus: null,
      pickupDate: null,
      refundStatus: 'NONE',
      refundedCents: null,
      failureCode: null,
      failureMessage: null,
      purchasedAt: null,
      reconcileResolution: null,
      reconcileReason: null,
      reconciledByUserId: null,
      reconciledAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      events: [],
    };
    this.shipments.push(record);
    return { kind: 'started', shipment: record, token: key };
  }
  async finishPurchase(
    id: string,
    token: string,
    update: ShipmentUpdate,
    event: NewShipmentEvent | null,
    idempotency: 'SUCCEEDED' | 'FAILED',
  ) {
    const record = this.shipments.find((s) => s.id === id)!;
    // T4 verify D2 — compare-and-set on PURCHASING.
    if (record.status !== 'PURCHASING') return null;
    Object.assign(record, update);
    if (event) record.events.unshift(event);
    const slot = this.slots.get(token)!;
    slot.status = idempotency;
    slot.shipmentId = id;
    return record;
  }
  async addEvent(id: string, event: NewShipmentEvent) {
    const record = this.shipments.find((s) => s.id === id);
    if (!record) return false;
    record.events.unshift(event);
    return true;
  }
  async findShipment(id: string) {
    return this.shipments.find((s) => s.id === id) ?? null;
  }
  async getShipment(id: string): Promise<ShipmentWithEvents | null> {
    const record = this.shipments.find((s) => s.id === id);
    if (!record) return null;
    return {
      record,
      events: record.events.map((e) => ({ ...e, location: null })),
    };
  }
  async listShipments(): Promise<ShipmentWithEvents[]> {
    return this.shipments.map((record) => ({
      record,
      events: record.events.map((e) => ({ ...e, location: null })),
    }));
  }
  async updateShipment(id: string, update: ShipmentUpdate) {
    Object.assign(this.shipments.find((s) => s.id === id)!, update);
  }
  async resolveShipment(
    id: string,
    expected: string,
    update: ShipmentUpdate,
    event: NewShipmentEvent | null,
  ) {
    const record = this.shipments.find((s) => s.id === id)!;
    if (record.status !== expected) return null;
    Object.assign(record, update);
    if (event) record.events.unshift(event);
    // T4 verify D2 — the IN_FLIGHT slot of this shipment is settled.
    // T6 (L19-2) — FAILED also settles the SUCCEEDED slot of an UNKNOWN.
    for (const slot of this.slots.values()) {
      if (
        slot.shipmentId === id &&
        (slot.status === 'IN_FLIGHT' ||
          (slot.status === 'SUCCEEDED' && record.status === 'FAILED'))
      ) {
        slot.status = record.status === 'PURCHASED' ? 'SUCCEEDED' : 'FAILED';
      }
    }
    return record;
  }
}

function rate(partial: Partial<ProviderRate> = {}): ProviderRate {
  return {
    carrier: 'Estafeta',
    service: 'Económica',
    etaDays: 3,
    costCents: 15000,
    insuranceCostCents: 2500,
    validUntil: null,
    pickupAvailable: false,
    pickupRequiredAtPurchase: false,
    providerRef: {
      courier: 'Estafeta',
      service: 'Económica',
      neighborhood: 'Providencia 1a Secc',
    },
    ...partial,
  };
}

const LABEL: PurchasedLabel = {
  providerShipmentId: 'TN1',
  trackingNumber: 'TN1',
  trackingUrl: null,
  costCents: 14800,
  insuranceCostCents: 2500,
  policyNumber: 'POL-1',
};

interface FakeProvider extends ShippingLabelPurchaser {
  assertPurchaseAllowed: jest.Mock<void, []>;
  quoteAll: jest.Mock<Promise<ProviderRate[]>, [unknown, AbortSignal]>;
  purchase: jest.Mock<Promise<PurchasedLabel>, [PurchaseRequest]>;
  findPurchase: jest.Mock<Promise<PurchaseLookupResult>, [unknown]>;
  downloadLabel: jest.Mock<Promise<Buffer>, [unknown, string]>;
  downloadPolicy: jest.Mock<Promise<Buffer>, [unknown]>;
}

function fakeProvider(partial: Partial<FakeProvider> = {}): FakeProvider {
  return {
    provider: 'ENVIOS_PERROS',
    baseUrl: 'https://staging-app.enviosperros.com/api',
    labelFormats: { purchase: ['thermal_4x6', 'letter'], reprint: 'any' },
    requiredCartaPorte: [],
    supportsInsurance: true,
    supportsPickupAtPurchase: false,
    assertPurchaseAllowed: jest.fn<void, []>(),
    quoteAll: jest
      .fn<Promise<ProviderRate[]>, [unknown, AbortSignal]>()
      .mockResolvedValue([rate()]),
    purchase: jest
      .fn<Promise<PurchasedLabel>, [PurchaseRequest]>()
      .mockResolvedValue(LABEL),
    findPurchase: jest
      .fn<Promise<PurchaseLookupResult>, [unknown]>()
      .mockResolvedValue({ kind: 'unknown' }),
    downloadLabel: jest
      .fn<Promise<Buffer>, [unknown, string]>()
      .mockResolvedValue(PDF),
    downloadPolicy: jest
      .fn<Promise<Buffer>, [unknown]>()
      .mockResolvedValue(PDF),
    ...partial,
  };
}

function fakeFiles() {
  const objects = new Map<string, Buffer>();
  const files = {
    putPrivate: jest.fn(async (input: { key: string; bytes: Buffer }) => {
      objects.set(input.key, input.bytes);
    }),
    getPrivate: jest.fn(async (key: string) => {
      const bytes = objects.get(key);
      return bytes
        ? { body: Readable.from([bytes]), contentLength: bytes.length }
        : null;
    }),
    delete: jest.fn(),
    remove: jest.fn(),
  };
  return {
    files: files as unknown as ReceiptStoragePort & typeof files,
    objects,
  };
}

function setup(provider = fakeProvider(), store = new MemoryStore()) {
  const { files, objects } = fakeFiles();
  const service = new PosShipmentService(
    store,
    [provider],
    { providerTimeoutMs: 1000, nodeEnv: 'test', allowProductionReads: null },
    files,
    () => NOW,
  );
  return { service, store, provider, files, objects };
}

const BODY: PurchaseInput = { labelFormat: 'thermal_4x6' };

async function failure(promise: Promise<unknown>) {
  const error = (await promise.catch((e: unknown) => e)) as HttpException;
  expect(error).toBeInstanceOf(HttpException);
  return {
    status: error.getStatus(),
    body: error.getResponse() as {
      code: string;
      details?: Record<string, unknown>;
    },
  };
}

describe('PosShipmentService.purchase — happy path', () => {
  it('re-quotes, commits PURCHASING, buys, records PURCHASED and stores the label', async () => {
    const { service, store, provider, objects } = setup();
    const result = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(result.status).toBe(HttpStatus.CREATED);
    expect(result.body).toMatchObject({
      status: 'PURCHASED',
      trackingNumber: 'TN1',
      quotedCostCents: 15000,
      costCents: 14800,
      labelAvailable: true,
      labelUrl: '/shipments/shp-1/label',
      lastEvent: { status: 'PURCHASED', description: 'Guía generada' },
    });
    expect(provider.quoteAll).toHaveBeenCalledTimes(1);
    expect(provider.purchase).toHaveBeenCalledTimes(1);
    const request = provider.purchase.mock.calls[0][0];
    expect(request).toMatchObject({
      reference: 'shp-1',
      labelFormat: 'thermal_4x6',
      cartaPorte: {
        satProductCode: '10121800',
        satUnitCode: 'H87',
        packageType: '4G',
      },
      insurance: null,
      origin: {
        email: 'tienda@example.com',
        rfc: 'GODE561231GR8',
        company: 'Croquetas del Centro',
      },
      // Q3: customer without email → the store email.
      destination: {
        email: 'tienda@example.com',
        name: 'Juan Cliente',
        references: 'Portón negro',
      },
      contentDescription: 'Croquetas 2kg',
    });
    expect([...objects.keys()]).toEqual([
      'pos-shipments/t1/shp-1/label-thermal_4x6.pdf',
    ]);
    expect(store.slots.get('k1')).toMatchObject({
      status: 'SUCCEEDED',
      shipmentId: 'shp-1',
    });
  });

  it('recipient email is the customer email when present (§11.2)', async () => {
    const store = new MemoryStore();
    store.facts = facts({
      customer: { ...facts().customer!, email: ' juan@example.com ' },
    });
    const { service, provider } = setup(fakeProvider(), store);
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(provider.purchase.mock.calls[0][0].destination.email).toBe(
      'juan@example.com',
    );
  });

  it('a label download failure never fails the purchase (labelAvailable=false)', async () => {
    const provider = fakeProvider({
      downloadLabel: jest.fn().mockRejectedValue(new Error('boom')),
    });
    const { service } = setup(provider);
    const result = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(result.status).toBe(HttpStatus.CREATED);
    expect(result.body).toMatchObject({
      status: 'PURCHASED',
      labelAvailable: false,
    });
  });

  it('a cheaper current price buys without asking (Q4); real cost recorded', async () => {
    const provider = fakeProvider({
      quoteAll: jest.fn().mockResolvedValue([rate({ costCents: 12000 })]),
    });
    const { service } = setup(provider);
    const result = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(result.body).toMatchObject({
      status: 'PURCHASED',
      quotedCostCents: 15000,
    });
  });
});

describe('PosShipmentService.purchase — guard (S10)', () => {
  it('403 PRODUCTION_PURCHASE_BLOCKED before any row and any provider call', async () => {
    const provider = fakeProvider({
      assertPurchaseAllowed: jest.fn(() => {
        throw new ProductionPurchaseBlockedError('ENVIOS_PERROS', 'production');
      }),
    });
    const { service, store } = setup(provider);
    const { status, body } = await failure(
      service.purchase('sale-1', 'u1', BODY, 'k1'),
    );
    expect(status).toBe(403);
    expect(body).toMatchObject({
      code: 'PRODUCTION_PURCHASE_BLOCKED',
      details: { provider: 'ENVIOS_PERROS', environment: 'production' },
    });
    expect(store.begin).not.toHaveBeenCalled();
    expect(store.shipments).toEqual([]);
    expect(provider.quoteAll).not.toHaveBeenCalled();
    expect(provider.purchase).not.toHaveBeenCalled();
  });
});

describe('PosShipmentService.purchase — preconditions (§10.5)', () => {
  const cases: Array<[string, Partial<PurchaseFacts['sale']>, number, string]> =
    [
      ['draft', { status: 'DRAFT' }, 409, 'SALE_NOT_CONFIRMED'],
      ['own route', { deliveryMethod: 'OWN_ROUTE' }, 422, 'ORDER_NOT_CARRIER'],
      ['balance due', { openDebtCents: 500 }, 422, 'ORDER_BALANCE_DUE'],
      [
        'no selection',
        { selectedShippingOptionId: null },
        422,
        'SHIPPING_SELECTION_REQUIRED',
      ],
    ];
  it.each(cases)(
    '%s → %s %s, nothing stored or called',
    async (_n, sale, status, code) => {
      const store = new MemoryStore();
      store.facts = facts({ sale: { ...facts().sale, ...sale } });
      const { service, provider } = setup(fakeProvider(), store);
      const result = await failure(
        service.purchase('sale-1', 'u1', BODY, 'k1'),
      );
      expect(result.status).toBe(status);
      expect(result.body.code).toBe(code);
      expect(provider.purchase).not.toHaveBeenCalled();
      expect(store.shipments).toEqual([]);
    },
  );

  it('404 SALE_NOT_FOUND', async () => {
    const store = new MemoryStore();
    store.facts = null;
    const { service } = setup(fakeProvider(), store);
    expect(
      (await failure(service.purchase('x', 'u1', BODY, 'k1'))).body.code,
    ).toBe('SALE_NOT_FOUND');
  });

  it.each(['PURCHASING', 'PURCHASE_UNKNOWN', 'PURCHASED'] as const)(
    'active %s shipment → 409 SHIPMENT_ALREADY_ACTIVE',
    async (status) => {
      const { service, store, provider } = setup();
      await service.purchase('sale-1', 'u1', BODY, 'k1');
      store.shipments[0].status = status;
      const result = await failure(
        service.purchase('sale-1', 'u1', BODY, 'k2'),
      );
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({
        code: 'SHIPMENT_ALREADY_ACTIVE',
        details: { shipmentId: 'shp-1', status },
      });
      expect(provider.purchase).toHaveBeenCalledTimes(1);
    },
  );

  it('provider not connected → 503 PROVIDER_NOT_CONNECTED', async () => {
    const store = new MemoryStore();
    const { service } = setup(
      fakeProvider({ provider: 'SKYDROPX' as never }),
      store,
    );
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 503,
      body: {
        code: 'PROVIDER_NOT_CONNECTED',
        details: { provider: 'ENVIOS_PERROS' },
      },
    });
  });

  it('format the provider cannot buy → 422 LABEL_FORMAT_NOT_SUPPORTED', async () => {
    const provider = fakeProvider({
      labelFormats: { purchase: ['letter'], reprint: 'purchased_only' },
    });
    const { service } = setup(provider);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result.body).toMatchObject({
      code: 'LABEL_FORMAT_NOT_SUPPORTED',
      details: { provider: 'ENVIOS_PERROS', supported: ['letter'] },
    });
  });

  it('no store email → 422 CONTACT_EMAIL_REQUIRED {party: sender}', async () => {
    const store = new MemoryStore();
    store.facts = facts({ origin: { ...facts().origin!, contactEmail: '  ' } });
    const { service } = setup(fakeProvider(), store);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result.body).toMatchObject({
      code: 'CONTACT_EMAIL_REQUIRED',
      details: { party: 'sender' },
    });
  });

  it('EP audit: provider field limits fail BEFORE the price check, the PURCHASING row and the label call (422 CONTACT_PHONE_INVALID {party})', async () => {
    const validatePurchase = jest.fn<void, [PurchaseDraft]>(() => {
      throw new PurchaseRequestInvalidError(
        'CONTACT_PHONE_INVALID',
        'The recipient phone must have 10 digits',
        { party: 'recipient', field: 'phone' },
      );
    });
    const provider = fakeProvider({ validatePurchase });
    const { service, store } = setup(provider);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 422,
      body: {
        code: 'CONTACT_PHONE_INVALID',
        details: { party: 'recipient', field: 'phone' },
      },
    });
    // The draft is exactly what would be bought (stored option reference).
    expect(validatePurchase.mock.calls[0][0]).toMatchObject({
      rateRef: { courier: 'Estafeta', neighborhood: 'Providencia 1a Secc' },
      destination: { phone: '3312345678', postalCode: '44630' },
      origin: { email: 'tienda@example.com' },
      contentDescription: 'Croquetas 2kg',
    });
    expect(validatePurchase.mock.calls[0][0]).not.toHaveProperty('reference');
    expect(provider.quoteAll).not.toHaveBeenCalled();
    expect(store.begin).not.toHaveBeenCalled();
    expect(store.shipments).toEqual([]);
    expect(provider.purchase).not.toHaveBeenCalled();
  });

  it('EP audit: LABEL_FIELD_INVALID keeps {party, field, rule, limit}', async () => {
    const provider = fakeProvider({
      validatePurchase: jest.fn(() => {
        throw new PurchaseRequestInvalidError(
          'LABEL_FIELD_INVALID',
          'exteriorNumber is too long',
          {
            party: 'recipient',
            field: 'exteriorNumber',
            rule: 'MAX_LENGTH',
            limit: 16,
          },
        );
      }),
    });
    const { service } = setup(provider);
    expect(
      await failure(service.purchase('sale-1', 'u1', BODY, 'k1')),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'LABEL_FIELD_INVALID',
        details: {
          party: 'recipient',
          field: 'exteriorNumber',
          rule: 'MAX_LENGTH',
          limit: 16,
        },
      },
    });
  });

  it('verify D1: the RE-QUOTED reference is validated too — a failing colonia/option → typed 422, nothing written', async () => {
    const requotedRef = {
      courier: 'Estafeta',
      service: 'Económica',
      neighborhood: 'Colonia Re-cotizada',
    };
    const validatePurchase = jest.fn<void, [PurchaseDraft]>((draft) => {
      const ref = draft.rateRef as { neighborhood?: string };
      if (ref.neighborhood === requotedRef.neighborhood) {
        throw new PurchaseRequestInvalidError(
          'LABEL_FIELD_INVALID',
          'neighborhood is too long',
          {
            party: 'recipient',
            field: 'neighborhood',
            rule: 'MAX_LENGTH',
            limit: 35,
          },
        );
      }
    });
    const provider = fakeProvider({ validatePurchase });
    provider.quoteAll.mockResolvedValue([rate({ providerRef: requotedRef })]);
    const { service, store } = setup(provider);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 422,
      body: {
        code: 'LABEL_FIELD_INVALID',
        details: { party: 'recipient', field: 'neighborhood' },
      },
    });
    expect(validatePurchase).toHaveBeenCalledTimes(2);
    expect(validatePurchase.mock.calls[1][0]).toMatchObject({
      rateRef: requotedRef,
    });
    expect(provider.quoteAll).toHaveBeenCalled();
    expect(store.begin).not.toHaveBeenCalled();
    expect(store.shipments).toEqual([]);
    expect(store.slots.size).toBe(0);
    expect(provider.purchase).not.toHaveBeenCalled();
  });

  it('Carta Porte required by the provider and missing → 422 CARTA_PORTE_REQUIRED (never guessed)', async () => {
    const store = new MemoryStore();
    store.facts = facts({
      origin: {
        ...facts().origin!,
        defaultSatProductCode: null,
        defaultSkydropxPackageType: null,
      },
    });
    const provider = fakeProvider({
      requiredCartaPorte: ['satProductCode', 'packageType'],
    });
    const { service } = setup(provider, store);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result.body).toMatchObject({
      code: 'CARTA_PORTE_REQUIRED',
      details: { missing: ['satProductCode', 'packageType'] },
    });
    // The request override fills them.
    const ok = await service.purchase(
      'sale-1',
      'u1',
      {
        ...BODY,
        cartaPorte: { satProductCode: '53102400', packageType: '4G' },
      },
      'k2',
    );
    expect(ok.status).toBe(201);
    expect(provider.purchase.mock.calls[0][0].cartaPorte).toEqual({
      satProductCode: '53102400',
      satUnitCode: 'H87',
      packageType: '4G',
    });
  });

  it('pickup required at purchase, not supported in the label call → 422 PICKUP_REQUIRED_AT_PURCHASE', async () => {
    const store = new MemoryStore();
    const base = facts();
    const options = base.quote!.options as Array<Record<string, unknown>>;
    store.facts = facts({
      quote: {
        ...base.quote!,
        options: [
          {
            ...options[0],
            service: 'Económica con Recolección',
            pickup: {
              available: true,
              requiredAtPurchase: true,
              earliestDate: '2026-12-03',
              latestDate: '2026-12-06',
              weekdaysOnly: true,
              windows: [{ from: '11:00', to: '19:00' }],
            },
          },
        ],
      },
    });
    const { service, provider } = setup(fakeProvider(), store);
    const result = await failure(
      service.purchase(
        'sale-1',
        'u1',
        { ...BODY, pickup: { date: '2026-12-03' } },
        'k1',
      ),
    );
    expect(result.body).toMatchObject({
      code: 'PICKUP_REQUIRED_AT_PURCHASE',
      details: {
        earliestDate: '2026-12-03',
        latestDate: '2026-12-06',
        windows: [{ from: '11:00', to: '19:00' }],
        supportedAtPurchase: false,
      },
    });
    expect(provider.purchase).not.toHaveBeenCalled();
  });
});

describe('PosShipmentService.purchase — insurance from the selection (§11.3)', () => {
  const insured = () => {
    const store = new MemoryStore();
    store.facts = facts({
      sale: { ...facts().sale, shippingInsuranceChargedToCustomer: false },
    });
    return store;
  };
  const insurance = {
    commodityId: 1669,
    commodityDescription: 'Alimento para perro',
    beneficiary: 'sender' as const,
  };

  it('passes the declared value of the quote and the provider data of the body', async () => {
    const { service, provider } = setup(fakeProvider(), insured());
    const result = await service.purchase(
      'sale-1',
      'u1',
      { ...BODY, insurance },
      'k1',
    );
    expect(provider.purchase.mock.calls[0][0].insurance).toEqual({
      declaredValueCents: 150000,
      commodityId: 1669,
      commodityDescription: 'Alimento para perro',
      beneficiary: 'sender',
      condition: 'new',
      nationality: null,
    });
    // quoted = shipping + insurance when insured.
    expect(result.body).toMatchObject({
      quotedCostCents: 17500,
      insurance: {
        declaredValueCents: 150000,
        costCents: 2500,
        policyNumber: 'POL-1',
        policyAvailable: true,
      },
    });
  });

  it('missing provider data → 422 INSURANCE_DETAILS_REQUIRED', async () => {
    const { service } = setup(fakeProvider(), insured());
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result.body).toMatchObject({
      code: 'INSURANCE_DETAILS_REQUIRED',
      details: {
        missing: ['commodityId', 'commodityDescription', 'beneficiary'],
      },
    });
  });

  it('beneficiary without RFC → 422 INSURANCE_RFC_REQUIRED', async () => {
    const { service } = setup(fakeProvider(), insured());
    const result = await failure(
      service.purchase(
        'sale-1',
        'u1',
        { ...BODY, insurance: { ...insurance, beneficiary: 'recipient' } },
        'k1',
      ),
    );
    expect(result.body).toMatchObject({
      code: 'INSURANCE_RFC_REQUIRED',
      details: { beneficiary: 'recipient' },
    });
  });

  it('provider without insurance → 422 INSURANCE_NOT_AVAILABLE', async () => {
    const { service } = setup(
      fakeProvider({ supportsInsurance: false }),
      insured(),
    );
    const result = await failure(
      service.purchase('sale-1', 'u1', { ...BODY, insurance }, 'k1'),
    );
    expect(result.body).toMatchObject({
      code: 'INSURANCE_NOT_AVAILABLE',
      details: { provider: 'ENVIOS_PERROS' },
    });
  });
});

describe('PosShipmentService.purchase — price check (Q4)', () => {
  const higher = () =>
    fakeProvider({
      quoteAll: jest.fn().mockResolvedValue([rate({ costCents: 16200 })]),
    });

  it('any increase → 409 SHIPPING_COST_CHANGED and nothing bought', async () => {
    const { service, provider, store } = setup(higher());
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPPING_COST_CHANGED',
        details: { quotedCostCents: 15000, currentCostCents: 16200 },
      },
    });
    expect(provider.purchase).not.toHaveBeenCalled();
    expect(store.shipments).toEqual([]);
  });

  it('acceptCostCents equal to the current cost buys; any other value does not', async () => {
    const { service, provider } = setup(higher());
    await failure(
      service.purchase(
        'sale-1',
        'u1',
        { ...BODY, acceptCostCents: 16000 },
        'k1',
      ),
    );
    const ok = await service.purchase(
      'sale-1',
      'u1',
      { ...BODY, acceptCostCents: 16200 },
      'k2',
    );
    expect(ok.status).toBe(201);
    expect(provider.purchase).toHaveBeenCalledTimes(1);
  });

  it('L18: after an option change the check compares with the ORIGINAL quoted cost (selection at charge time)', async () => {
    const store = new MemoryStore();
    // Charged with a 12000 option; re-selected later to a 15000 one.
    store.facts = facts({ originalQuotedCostCents: 12000 });
    const { service, provider } = setup(fakeProvider(), store);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPPING_COST_CHANGED',
        details: { quotedCostCents: 12000, currentCostCents: 15000 },
      },
    });
    expect(provider.purchase).not.toHaveBeenCalled();
    const ok = await service.purchase(
      'sale-1',
      'u1',
      { ...BODY, acceptCostCents: 15000 },
      'k2',
    );
    expect(ok.status).toBe(201);
    expect(ok.body.quotedCostCents).toBe(12000);
    // Without an option change the current selection is the original.
    const plain = setup();
    expect(
      (await plain.service.purchase('sale-1', 'u1', BODY, 'k3')).status,
    ).toBe(201);
  });

  it('T6 (L19-1): dropping store-paid insurance cannot hide a shipping increase (shipping compared with shipping)', async () => {
    const store = new MemoryStore();
    // Charged with 10000 shipping + 5000 insurance absorbed by the store;
    // re-selected to a 14000 option without insurance.
    store.facts = facts({
      originalQuotedCostCents: 15000,
      originalSelection: {
        costCents: 10000,
        insuranceCostCents: 5000,
        insured: true,
      },
    });
    const provider = fakeProvider();
    provider.quoteAll.mockResolvedValue([rate({ costCents: 14000 })]);
    const { service } = setup(provider, store);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPPING_COST_CHANGED',
        details: {
          quotedCostCents: 10000,
          currentCostCents: 14000,
          shipping: { quotedCents: 10000, currentCents: 14000 },
          insurance: null,
        },
      },
    });
    expect(provider.purchase).not.toHaveBeenCalled();
    const ok = await service.purchase(
      'sale-1',
      'u1',
      { ...BODY, acceptCostCents: 14000 },
      'k2',
    );
    expect(ok.status).toBe(201);
    expect(ok.body.quotedCostCents).toBe(10000);
  });

  it('T6 (L19-1): insurance is compared separately (an insurance increase asks even when shipping went down)', async () => {
    const store = new MemoryStore();
    store.facts = facts({
      sale: { ...facts().sale, shippingInsuranceChargedToCustomer: false },
      customer: { ...facts().customer!, rfc: null },
      originalQuotedCostCents: 17500,
      originalSelection: {
        costCents: 15000,
        insuranceCostCents: 2500,
        insured: true,
      },
    });
    const provider = fakeProvider();
    provider.quoteAll.mockResolvedValue([
      rate({ costCents: 14000, insuranceCostCents: 3000 }),
    ]);
    const { service } = setup(provider, store);
    const insured = {
      ...BODY,
      insurance: {
        commodityId: 1669,
        commodityDescription: 'Alimento para perro',
        beneficiary: 'sender' as const,
      },
    };
    const result = await failure(
      service.purchase('sale-1', 'u1', insured, 'k1'),
    );
    expect(result).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPPING_COST_CHANGED',
        details: {
          quotedCostCents: 17500,
          currentCostCents: 17000,
          shipping: { quotedCents: 15000, currentCents: 14000 },
          insurance: { quotedCents: 2500, currentCents: 3000 },
        },
      },
    });
    expect(provider.purchase).not.toHaveBeenCalled();
    // Both parts equal or lower → buys without asking.
    provider.quoteAll.mockResolvedValue([
      rate({ costCents: 14000, insuranceCostCents: 2500 }),
    ]);
    const ok = await service.purchase('sale-1', 'u1', insured, 'k2');
    expect(ok.status).toBe(201);
  });

  it('L18: a selection changed between the price check and the lock → 409 SHIPPING_SELECTION_CHANGED, nothing bought', async () => {
    const store = new MemoryStore();
    const { service, provider } = setup(fakeProvider(), store);
    const begin: ShipmentStore['beginPurchase'] = (...args) =>
      MemoryStore.prototype.beginPurchase.call(
        store,
        ...args,
      ) as Promise<BeginPurchaseOutcome>;
    store.beginPurchase = (...args) => {
      store.facts = facts({
        sale: { ...facts().sale, selectedShippingOptionId: 'opt_2' },
      });
      return begin(...args);
    };
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 409,
      body: { code: 'SHIPPING_SELECTION_CHANGED' },
    });
    expect(provider.purchase).not.toHaveBeenCalled();
  });

  it('service no longer offered → 409 SHIPPING_OPTION_UNAVAILABLE', async () => {
    const provider = fakeProvider({
      quoteAll: jest.fn().mockResolvedValue([rate({ service: 'Express' })]),
    });
    const { service } = setup(provider);
    expect(
      (await failure(service.purchase('sale-1', 'u1', BODY, 'k1'))).body.code,
    ).toBe('SHIPPING_OPTION_UNAVAILABLE');
  });

  it('price check timeout → 502 PROVIDER_ERROR, nothing bought', async () => {
    const provider = fakeProvider({
      quoteAll: jest.fn().mockRejectedValue(new Error('timeout')),
    });
    const { service, store } = setup(provider);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 502,
      body: { code: 'PROVIDER_ERROR' },
    });
    expect(store.shipments).toEqual([]);
  });
});

describe('PosShipmentService.purchase — never buy twice (§4.3)', () => {
  it('definite rejection → FAILED, error mapped, the order may buy again (same key retries)', async () => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(
      new ProviderPurchaseRejectedError('PROVIDER_INSUFFICIENT_BALANCE', 'x', {
        message: 'Saldo insuficiente (20 MXN)',
      }),
    );
    const { service, store } = setup(provider);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result).toMatchObject({
      status: 422,
      body: {
        code: 'PROVIDER_INSUFFICIENT_BALANCE',
        details: {
          provider: 'ENVIOS_PERROS',
          message: 'Saldo insuficiente (20 MXN)',
          shipmentId: 'shp-1',
        },
      },
    });
    expect(store.shipments[0]).toMatchObject({
      status: 'FAILED',
      failureCode: 'PROVIDER_INSUFFICIENT_BALANCE',
      failureMessage: 'Saldo insuficiente (20 MXN)',
    });
    expect(store.slots.get('k1')?.status).toBe('FAILED');
    // FE — a synchronous definite rejection charged nothing.
    expect((await service.get('shp-1')).failure).toEqual({
      code: 'PROVIDER_INSUFFICIENT_BALANCE',
      message: 'Saldo insuficiente (20 MXN)',
      providerPaymentStatus: null,
    });
    const again = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(again.status).toBe(201);
    expect(provider.purchase).toHaveBeenCalledTimes(2);
  });

  it.each(['paid', 'refunded', null] as const)(
    'created then failed (L51, payment %p) → FAILED with providerShipmentId + providerPaymentStatus; slot FAILED, may buy again',
    async (payment) => {
      const provider = fakeProvider();
      provider.purchase.mockRejectedValueOnce(
        new ProviderShipmentFailedError(
          'PROVIDER_VALIDATION',
          'Skydropx could not create the shipment',
          { fields: {}, message: 'No hay servicios disponibles' },
          'sky-created-1',
          payment,
        ),
      );
      const { service, store } = setup(provider);
      const result = await failure(
        service.purchase('sale-1', 'u1', BODY, 'k1'),
      );
      expect(result).toMatchObject({
        status: 422,
        body: {
          code: 'PROVIDER_VALIDATION',
          details: {
            message: 'No hay servicios disponibles',
            shipmentId: 'shp-1',
          },
        },
      });
      expect(store.shipments[0]).toMatchObject({
        status: 'FAILED',
        failureCode: 'PROVIDER_VALIDATION',
        failureMessage: 'No hay servicios disponibles',
        providerShipmentId: 'sky-created-1',
        providerRef: { courier: 'Estafeta', providerPaymentStatus: payment },
      });
      expect((await service.get('shp-1')).failure).toEqual({
        code: 'PROVIDER_VALIDATION',
        message: 'No hay servicios disponibles',
        providerPaymentStatus: payment,
      });
      expect(store.slots.get('k1')?.status).toBe('FAILED');
      const again = await service.purchase('sale-1', 'u1', BODY, 'k1');
      expect(again.status).toBe(201);
      expect(provider.purchase).toHaveBeenCalledTimes(2);
    },
  );

  it('plain rejection (nothing created) stores no provider id nor payment status', async () => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(
      new ProviderPurchaseRejectedError('PROVIDER_VALIDATION', 'x', {
        message: 'm',
      }),
    );
    const { service, store } = setup(provider);
    await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(store.shipments[0].providerShipmentId).toBeNull();
    expect(store.shipments[0].providerRef).not.toHaveProperty(
      'providerPaymentStatus',
    );
  });

  it.each([
    ['PROVIDER_VALIDATION', 422],
    ['INSURANCE_RFC_REQUIRED', 422],
    ['PROVIDER_AUTH_FAILED', 503],
    ['PROVIDER_ERROR', 502],
  ] as const)('rejection %s → HTTP %s', async (code, status) => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(
      new ProviderPurchaseRejectedError(code, 'x', {
        fields: { 'destination.name': ['obligatorio'] },
        message: 'm',
      }),
    );
    const { service } = setup(provider);
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result.status).toBe(status);
    expect(result.body.code).toBe(code);
  });

  it('uncertain outcome → 202 PURCHASE_UNKNOWN, never retried, blocks a new purchase', async () => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(
      new ProviderPurchaseUnknownError('timeout', 'sky-1'),
    );
    const { service, store } = setup(provider);
    const result = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(result.status).toBe(HttpStatus.ACCEPTED);
    expect(result.body).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      labelUrl: null,
    });
    expect(store.shipments[0].providerShipmentId).toBe('sky-1');
    expect(provider.purchase).toHaveBeenCalledTimes(1);
    const blocked = await failure(service.purchase('sale-1', 'u1', BODY, 'k2'));
    expect(blocked.body).toMatchObject({
      code: 'SHIPMENT_ALREADY_ACTIVE',
      details: { status: 'PURCHASE_UNKNOWN' },
    });
    // Same key: the stored shipment (202), no new provider call.
    const replay = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(replay.status).toBe(HttpStatus.ACCEPTED);
    expect(provider.purchase).toHaveBeenCalledTimes(1);
  });

  it('an unexpected error during the call is treated as UNKNOWN (safe side)', async () => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(new TypeError('bug'));
    const { service } = setup(provider);
    expect((await service.purchase('sale-1', 'u1', BODY, 'k1')).status).toBe(
      202,
    );
  });

  it('replay of a purchased key returns the shipment without any provider call', async () => {
    const { service, provider } = setup();
    const first = await service.purchase('sale-1', 'u1', BODY, 'k1');
    const replay = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(replay).toEqual({ status: 201, body: first.body });
    expect(provider.quoteAll).toHaveBeenCalledTimes(1);
    expect(provider.purchase).toHaveBeenCalledTimes(1);
  });

  it('same key, different body → 409 IDEMPOTENCY_KEY_CONFLICT; in flight → 409 IDEMPOTENCY_KEY_IN_FLIGHT', async () => {
    const { service, store } = setup();
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(
      (
        await failure(
          service.purchase('sale-1', 'u1', { labelFormat: 'letter' }, 'k1'),
        )
      ).body.code,
    ).toBe('IDEMPOTENCY_KEY_CONFLICT');
    store.slots.set('k9', { hash: 'whatever', status: 'IN_FLIGHT' });
    store.slots.get('k9')!.hash = (
      await import('./pos-shipment.service')
    ).purchaseRequestHash('sale-1', BODY);
    expect(
      (await failure(service.purchase('sale-1', 'u1', BODY, 'k9'))).body.code,
    ).toBe('IDEMPOTENCY_KEY_IN_FLIGHT');
  });

  it('the locked re-check runs inside beginPurchase (a concurrent payment / purchase wins)', async () => {
    const store = new MemoryStore();
    const { service, provider } = setup(fakeProvider(), store);
    const original: ShipmentStore['beginPurchase'] = (...args) =>
      MemoryStore.prototype.beginPurchase.call(
        store,
        ...args,
      ) as Promise<BeginPurchaseOutcome>;
    const concurrent = new MemoryStore();
    store.beginPurchase = async (...args) => {
      // Another purchase committed between the read pass and the lock.
      const other = await concurrent.beginPurchase(...args);
      if (other.kind === 'started') {
        store.shipments.push({ ...other.shipment, events: [] });
      }
      return original(...args);
    };
    const result = await failure(service.purchase('sale-1', 'u1', BODY, 'k1'));
    expect(result.body.code).toBe('SHIPMENT_ALREADY_ACTIVE');
    expect(provider.purchase).not.toHaveBeenCalled();
  });
});

describe('PosShipmentService.purchase — outcome write (T4 verify D2)', () => {
  afterEach(() => jest.restoreAllMocks());

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function stuckPurchase(provider = fakeProvider()) {
    const answer = deferred<PurchasedLabel>();
    provider.purchase.mockReturnValueOnce(answer.promise);
    const ctx = setup(provider);
    const pending = ctx.service.purchase('sale-1', 'u1', BODY, 'k1').then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    await new Promise((r) => setImmediate(r));
    expect(provider.purchase).toHaveBeenCalledTimes(1);
    // The request looks dead: a manager may reconcile it (> 10 min).
    ctx.store.shipments[0].createdAt = new Date(NOW.getTime() - 11 * 60_000);
    return { ...ctx, answer, pending };
  }

  it('a late provider answer after reconcile never overwrites it: error log with provider id + tracking, SYSTEM event', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service, store, answer, pending } = await stuckPurchase();
    await service.reconcile('shp-1', 'u-mgr', {
      resolution: 'not_purchased',
      reason: 'No aparece en el panel',
    });
    expect(store.slots.get('k1')?.status).toBe('FAILED');
    answer.resolve({
      ...LABEL,
      providerShipmentId: 'EP-77',
      trackingNumber: 'TN-LATE',
    });
    const outcome = await pending;
    expect(outcome.ok).toBe(true);
    expect(store.shipments[0]).toMatchObject({
      status: 'FAILED',
      reconcileResolution: 'not_purchased',
      trackingNumber: null,
    });
    expect(store.shipments[0].events[0].source).toBe('SYSTEM');
    expect(store.shipments[0].events[0].description).toContain('TN-LATE');
    const logged = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('EP-77');
    expect(logged).toContain('TN-LATE');
    // The reconcile decision stands; the slot stays as reconcile left it.
    expect(store.slots.get('k1')?.status).toBe('FAILED');
  });

  it('a late UNKNOWN / rejection after reconcile does not overwrite it either', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { service, store, answer, pending } = await stuckPurchase();
    await service.reconcile('shp-1', 'u-mgr', {
      resolution: 'purchased',
      trackingNumber: 'TN-PANEL',
      reason: 'Visto en el panel',
    });
    expect(store.slots.get('k1')).toMatchObject({ status: 'SUCCEEDED' });
    answer.reject(new ProviderPurchaseUnknownError('timeout', 'sky-9'));
    await pending;
    expect(store.shipments[0]).toMatchObject({
      status: 'PURCHASED',
      trackingNumber: 'TN-PANEL',
    });
  });

  it('logs provider shipment id + tracking BEFORE the DB write; a failing write logs them at error level', async () => {
    const order: string[] = [];
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((message: unknown) => {
        order.push(`log:${String(message)}`);
      });
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((message: unknown) => {
        order.push(`error:${String(message)}`);
      });
    const store = new MemoryStore();
    store.finishPurchase = jest.fn(async () => {
      order.push('write');
      throw new Error('connection lost');
    });
    const { service } = setup(fakeProvider(), store);
    await expect(service.purchase('sale-1', 'u1', BODY, 'k1')).rejects.toThrow(
      'connection lost',
    );
    const first = order.findIndex(
      (e) => e.startsWith('log:') && e.includes('TN1'),
    );
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(order.indexOf('write'));
    const failed = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(failed).toContain('TN1');
    expect(failed).toContain('shp-1');
    expect(log).toHaveBeenCalled();
  });
});

describe('PosShipmentService.reconcile (§4.3 step 5)', () => {
  async function unknownShipment(provider = fakeProvider()) {
    provider.purchase.mockRejectedValueOnce(
      new ProviderPurchaseUnknownError('timeout'),
    );
    const ctx = setup(provider);
    await ctx.service.purchase('sale-1', 'u1', BODY, 'k1');
    return ctx;
  }

  it('provider finds it → PURCHASED (provider_found), audited, label stored', async () => {
    const provider = fakeProvider({
      findPurchase: jest
        .fn()
        .mockResolvedValue({ kind: 'purchased', label: LABEL }),
    });
    const { service, store } = await unknownShipment(provider);
    const view = await service.reconcile('shp-1', 'u-mgr', {});
    expect(view).toMatchObject({
      status: 'PURCHASED',
      trackingNumber: 'TN1',
      labelAvailable: true,
      reconciliation: {
        resolution: 'provider_found',
        userId: 'u-mgr',
        at: NOW.toISOString(),
      },
    });
    expect(store.shipments[0].events[0]).toMatchObject({
      status: 'PURCHASED',
      source: 'SYSTEM',
    });
  });

  it('provider confirms absence → FAILED (provider_absent): the order may buy again', async () => {
    const provider = fakeProvider({
      findPurchase: jest.fn().mockResolvedValue({ kind: 'not_purchased' }),
    });
    const { service } = await unknownShipment(provider);
    expect(await service.reconcile('shp-1', 'u-mgr', {})).toMatchObject({
      status: 'FAILED',
      reconciliation: { resolution: 'provider_absent' },
    });
    expect((await service.purchase('sale-1', 'u1', BODY, 'k2')).status).toBe(
      201,
    );
  });

  it('provider cannot tell → 409 RECONCILE_RESOLUTION_REQUIRED; manual purchased with tracking + reason', async () => {
    const { service } = await unknownShipment();
    const auto = await failure(service.reconcile('shp-1', 'u-mgr', {}));
    expect(auto.body).toMatchObject({
      code: 'RECONCILE_RESOLUTION_REQUIRED',
      details: { provider: 'ENVIOS_PERROS' },
    });
    expect(
      (
        await failure(
          service.reconcile('shp-1', 'u-mgr', {
            resolution: 'purchased',
            reason: 'Visto en panel',
          }),
        )
      ).body.code,
    ).toBe('TRACKING_NUMBER_REQUIRED');
    expect(
      (
        await failure(
          service.reconcile('shp-1', 'u-mgr', {
            resolution: 'purchased',
            trackingNumber: 'TN77',
          }),
        )
      ).body.code,
    ).toBe('RECONCILE_REASON_REQUIRED');
    const view = await service.reconcile('shp-1', 'u-mgr', {
      resolution: 'purchased',
      trackingNumber: 'TN77',
      reason: 'Visto en el panel de Envíos Perros',
    });
    expect(view).toMatchObject({
      status: 'PURCHASED',
      trackingNumber: 'TN77',
      reconciliation: {
        resolution: 'purchased',
        reason: 'Visto en el panel de Envíos Perros',
        userId: 'u-mgr',
      },
    });
  });

  it('manual not_purchased → FAILED with the reason', async () => {
    const { service } = await unknownShipment();
    expect(
      await service.reconcile('shp-1', 'u-mgr', {
        resolution: 'not_purchased',
        reason: 'No aparece en el panel',
      }),
    ).toMatchObject({
      status: 'FAILED',
      failure: { code: 'RECONCILED_NOT_PURCHASED' },
      reconciliation: {
        resolution: 'not_purchased',
        reason: 'No aparece en el panel',
      },
    });
  });

  it('a purchased shipment → 409 SHIPMENT_NOT_UNKNOWN; unknown id → 404', async () => {
    const { service } = setup();
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(
      (await failure(service.reconcile('shp-1', 'u', {}))).body,
    ).toMatchObject({
      code: 'SHIPMENT_NOT_UNKNOWN',
      details: { status: 'PURCHASED' },
    });
    expect((await failure(service.reconcile('nope', 'u', {}))).status).toBe(
      404,
    );
  });

  it('reconcile never buys (no purchase call)', async () => {
    const { service, provider } = await unknownShipment();
    await service.reconcile('shp-1', 'u', {
      resolution: 'not_purchased',
      reason: 'nada',
    });
    expect(provider.purchase).toHaveBeenCalledTimes(1);
  });
});

describe('PosShipmentService.label / policy', () => {
  it('streams the stored copy without calling the provider', async () => {
    const { service, provider } = setup();
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    provider.downloadLabel.mockClear();
    const file = await service.label('shp-1', null);
    expect(file.bytes.equals(PDF)).toBe(true);
    expect(file.filename).toBe('guia-TN1-thermal_4x6.pdf');
    expect(provider.downloadLabel).not.toHaveBeenCalled();
  });

  it('retries the provider download when no copy was stored, then stores it', async () => {
    const provider = fakeProvider();
    provider.downloadLabel.mockRejectedValueOnce(new Error('later'));
    const { service, store } = setup(provider);
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(store.shipments[0].labelStorageKey).toBeNull();
    await service.label('shp-1', 'thermal_4x6');
    expect(store.shipments[0].labelStorageKey).toBe(
      'pos-shipments/t1/shp-1/label-thermal_4x6.pdf',
    );
  });

  it('another format: fetched on demand (EP) or 422 LABEL_FORMAT_NOT_SUPPORTED (Skydropx)', async () => {
    const { service, provider, store } = setup();
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    await service.label('shp-1', 'letter');
    expect(provider.downloadLabel).toHaveBeenLastCalledWith(
      expect.anything(),
      'letter',
    );
    expect(store.shipments[0].labelStorageKey).toContain('label-thermal_4x6');
    provider.downloadLabel.mockRejectedValueOnce(
      new LabelFormatNotSupportedError(['thermal_4x6']),
    );
    expect(
      (await failure(service.label('shp-1', 'letter'))).body,
    ).toMatchObject({
      code: 'LABEL_FORMAT_NOT_SUPPORTED',
      details: { provider: 'ENVIOS_PERROS', supported: ['thermal_4x6'] },
    });
  });

  it('no label before PURCHASED → 404 LABEL_NOT_AVAILABLE; provider without document → 404', async () => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(
      new ProviderPurchaseUnknownError('t'),
    );
    const { service, store } = setup(provider);
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect((await failure(service.label('shp-1', null))).body.code).toBe(
      'LABEL_NOT_AVAILABLE',
    );
    Object.assign(store.shipments[0], {
      status: 'PURCHASED',
      trackingNumber: 'TN1',
    });
    provider.downloadLabel.mockRejectedValueOnce(
      new ProviderDocumentNotAvailableError('x'),
    );
    expect((await failure(service.label('shp-1', null))).body.code).toBe(
      'LABEL_NOT_AVAILABLE',
    );
  });

  it('policy: stored after purchase; no policy → 404 POLICY_NOT_AVAILABLE', async () => {
    const store = new MemoryStore();
    store.facts = facts({
      sale: { ...facts().sale, shippingInsuranceChargedToCustomer: true },
    });
    const { service } = setup(fakeProvider(), store);
    await service.purchase(
      'sale-1',
      'u1',
      {
        ...BODY,
        insurance: {
          commodityId: 1,
          commodityDescription: 'x',
          beneficiary: 'sender',
        },
      },
      'k1',
    );
    expect((await service.policy('shp-1')).filename).toBe('poliza-POL-1.pdf');
    store.shipments[0].policyNumber = null;
    expect((await failure(service.policy('shp-1'))).body.code).toBe(
      'POLICY_NOT_AVAILABLE',
    );
  });
});

describe('PosShipmentService download filenames (T4 verify D3)', () => {
  it('provider strings are reduced to [A-Za-z0-9_-] (quotes, CR/LF, spaces, slashes dropped)', async () => {
    const store = new MemoryStore();
    store.facts = facts({
      sale: { ...facts().sale, shippingInsuranceChargedToCustomer: true },
    });
    const provider = fakeProvider({
      purchase: jest.fn().mockResolvedValue({
        ...LABEL,
        trackingNumber: 'TN"1\r\nSet-Cookie: x=1',
        policyNumber: 'POL/1"\r\n;x',
      }),
    });
    const { service } = setup(provider, store);
    await service.purchase(
      'sale-1',
      'u1',
      {
        ...BODY,
        insurance: {
          commodityId: 1,
          commodityDescription: 'x',
          beneficiary: 'sender',
        },
      },
      'k1',
    );
    expect((await service.label('shp-1', null)).filename).toBe(
      'guia-TN1Set-Cookiex1-thermal_4x6.pdf',
    );
    expect((await service.policy('shp-1')).filename).toBe('poliza-POL1x.pdf');
  });
});

describe('PosShipmentService reads', () => {
  it('lists the sale shipments; unknown sale → 404 SALE_NOT_FOUND', async () => {
    const { service } = setup();
    await service.purchase('sale-1', 'u1', BODY, 'k1');
    const { shipments } = await service.listForSale('sale-1');
    expect(shipments.map((s) => s.id)).toEqual(['shp-1']);
    expect((await failure(service.listForSale('nope'))).body.code).toBe(
      'SALE_NOT_FOUND',
    );
    expect((await failure(service.get('nope'))).body.code).toBe(
      'SHIPMENT_NOT_FOUND',
    );
  });
});

// ── S5 async labels (Log L45) — label pending, reconcile, resolver ─────────

describe('PosShipmentService.purchase — label pending (S5, L45)', () => {
  it('bought but not ready → 202 PURCHASE_UNKNOWN with pendingReason LABEL_PENDING; never FAILED, never bought again', async () => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(
      new ProviderLabelPendingError('sky-1', 'in_progress'),
    );
    const { service, store } = setup(provider);
    const result = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(result.status).toBe(HttpStatus.ACCEPTED);
    expect(result.body).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      pendingReason: 'LABEL_PENDING',
      failure: null,
      labelUrl: null,
    });
    expect(store.shipments[0]).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      providerShipmentId: 'sky-1',
      providerRef: {
        courier: 'Estafeta',
        labelPending: true,
        providerWorkflowStatus: 'in_progress',
      },
    });
    expect(store.shipments[0].events[0]).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      source: 'SYSTEM',
    });
    expect(store.shipments[0].events[0].description).toContain('Generando');
    // The key replays the shipment; another key is blocked; one provider call.
    expect(store.slots.get('k1')?.status).toBe('SUCCEEDED');
    const replay = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(replay.status).toBe(HttpStatus.ACCEPTED);
    expect(replay.body.pendingReason).toBe('LABEL_PENDING');
    const blocked = await failure(service.purchase('sale-1', 'u1', BODY, 'k2'));
    expect(blocked.body).toMatchObject({
      code: 'SHIPMENT_ALREADY_ACTIVE',
      details: { status: 'PURCHASE_UNKNOWN' },
    });
    expect(provider.purchase).toHaveBeenCalledTimes(1);
  });

  it('a plain uncertain outcome has no pendingReason', async () => {
    const provider = fakeProvider();
    provider.purchase.mockRejectedValueOnce(
      new ProviderPurchaseUnknownError('timeout', 'sky-1'),
    );
    const { service } = setup(provider);
    const result = await service.purchase('sale-1', 'u1', BODY, 'k1');
    expect(result.body).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      pendingReason: null,
    });
  });
});

/** A Skydropx PURCHASE_UNKNOWN shipment with its SUCCEEDED slot. */
function seedSkydropxUnknown(
  store: MemoryStore,
  partial: Partial<ShipmentRecord> = {},
) {
  const record: ShipmentRecord & { events: NewShipmentEvent[] } = {
    id: 'shp-sky',
    saleId: 'sale-1',
    provider: 'SKYDROPX',
    providerShipmentId: '01afda5b-sky',
    carrier: 'Sendex by Coordi',
    service: 'Sin recolección',
    trackingNumber: null,
    trackingUrl: null,
    status: 'PURCHASE_UNKNOWN',
    quotedCostCents: 8425,
    costCents: null,
    insuranceCostCents: null,
    declaredValueCents: null,
    policyNumber: null,
    labelFormat: 'thermal_4x6',
    labelStorageKey: null,
    policyStorageKey: null,
    insurance: null,
    providerRef: {
      rateId: 'rate-1',
      labelPending: true,
      providerWorkflowStatus: 'in_progress',
    },
    pickupStatus: null,
    pickupDate: null,
    refundStatus: 'NONE',
    refundedCents: null,
    failureCode: null,
    failureMessage: null,
    purchasedAt: null,
    reconcileResolution: null,
    reconcileReason: null,
    reconciledByUserId: null,
    reconciledAt: null,
    createdAt: new Date(NOW.getTime() - 5 * 60_000),
    updatedAt: NOW,
    events: [],
    ...partial,
  };
  store.shipments.push(record);
  store.slots.set('k-sky', {
    hash: 'h',
    status: 'SUCCEEDED',
    shipmentId: record.id,
  });
  return record;
}

const SKY_LABEL: PurchasedLabel = {
  providerShipmentId: '01afda5b-sky',
  trackingNumber: 'SDX123456',
  trackingUrl: 'https://track.example.test/SDX123456',
  costCents: 8300,
  insuranceCostCents: null,
  policyNumber: null,
};

function skydropx(found: PurchaseLookupResult | Error) {
  return fakeProvider({
    provider: 'SKYDROPX',
    baseUrl: 'https://sb-pro.skydropx.com',
    labelFormats: {
      purchase: ['thermal_4x6', 'letter'],
      reprint: 'purchased_only',
    },
    findPurchase:
      found instanceof Error
        ? jest.fn().mockRejectedValue(found)
        : jest.fn().mockResolvedValue(found),
  });
}

describe('PosShipmentService.reconcile — Skydropx label pending (S5, L45)', () => {
  it('empty body while the label is still being generated → 409 SHIPMENT_LABEL_PENDING, shipment untouched', async () => {
    const provider = skydropx({
      kind: 'label_pending',
      providerShipmentId: '01afda5b-sky',
      workflowStatus: 'in_progress',
    });
    const store = new MemoryStore();
    seedSkydropxUnknown(store, { providerRef: { rateId: 'rate-1' } });
    const { service } = setup(provider, store);
    const result = await failure(service.reconcile('shp-sky', 'u-mgr', {}));
    expect(result.status).toBe(HttpStatus.CONFLICT);
    expect(result.body).toMatchObject({
      code: 'SHIPMENT_LABEL_PENDING',
      details: {
        providerShipmentId: '01afda5b-sky',
        workflowStatus: 'in_progress',
      },
    });
    expect(store.shipments[0]).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      reconcileResolution: null,
      providerRef: { rateId: 'rate-1', labelPending: true },
    });
    expect(store.slots.get('k-sky')?.status).toBe('SUCCEEDED');
    expect(provider.purchase).not.toHaveBeenCalled();
  });

  it('empty body with the label ready → PURCHASED (provider_found), label stored', async () => {
    const provider = skydropx({ kind: 'purchased', label: SKY_LABEL });
    const store = new MemoryStore();
    seedSkydropxUnknown(store);
    const { service, objects } = setup(provider, store);
    const view = await service.reconcile('shp-sky', 'u-mgr', {});
    expect(view).toMatchObject({
      status: 'PURCHASED',
      trackingNumber: 'SDX123456',
      costCents: 8300,
      pendingReason: null,
      reconciliation: { resolution: 'provider_found', userId: 'u-mgr' },
    });
    expect([...objects.keys()]).toEqual([
      'pos-shipments/t1/shp-sky/label-thermal_4x6.pdf',
    ]);
  });
});

describe('PosShipmentService.resolvePendingLabel — automatic resolver (S5, L45)', () => {
  it('label ready → PURCHASED like a provider_found reconcile: real cost, label stored, slot SUCCEEDED, SYSTEM event', async () => {
    const provider = skydropx({ kind: 'purchased', label: SKY_LABEL });
    const store = new MemoryStore();
    seedSkydropxUnknown(store);
    const { service, objects } = setup(provider, store);
    await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
      'purchased',
    );
    expect(store.shipments[0]).toMatchObject({
      status: 'PURCHASED',
      trackingNumber: 'SDX123456',
      trackingUrl: 'https://track.example.test/SDX123456',
      costCents: 8300,
      purchasedAt: NOW,
      reconcileResolution: 'provider_found',
      reconciledByUserId: null,
      reconciledAt: NOW,
    });
    expect(store.shipments[0].events[0]).toMatchObject({
      status: 'PURCHASED',
      description: 'Guía generada por Skydropx',
      source: 'SYSTEM',
    });
    expect(store.slots.get('k-sky')).toMatchObject({
      status: 'SUCCEEDED',
      shipmentId: 'shp-sky',
    });
    expect([...objects.keys()]).toEqual([
      'pos-shipments/t1/shp-sky/label-thermal_4x6.pdf',
    ]);
    expect(provider.purchase).not.toHaveBeenCalled();
  });

  it('definite failure → FAILED + slot FAILED + SYSTEM event; the order may buy again', async () => {
    const provider = skydropx({
      kind: 'not_purchased',
      message: 'La dirección de destino no es válida',
    });
    const store = new MemoryStore();
    seedSkydropxUnknown(store);
    const { service } = setup(provider, store);
    await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
      'failed',
    );
    expect(store.shipments[0]).toMatchObject({
      status: 'FAILED',
      failureCode: 'RECONCILED_NOT_PURCHASED',
      failureMessage: 'La dirección de destino no es válida',
      reconcileResolution: 'provider_absent',
    });
    expect(store.shipments[0].events[0]).toMatchObject({
      status: 'FAILED',
      source: 'SYSTEM',
    });
    expect(store.shipments[0].events[0].description).toContain('Skydropx');
    expect(store.slots.get('k-sky')?.status).toBe('FAILED');
  });

  it('still pending → left as is (marker + workflow refreshed), no event', async () => {
    const provider = skydropx({
      kind: 'label_pending',
      providerShipmentId: '01afda5b-sky',
      workflowStatus: 'pending',
    });
    const store = new MemoryStore();
    seedSkydropxUnknown(store);
    const { service } = setup(provider, store);
    await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
      'pending',
    );
    expect(store.shipments[0]).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      providerRef: {
        rateId: 'rate-1',
        labelPending: true,
        providerWorkflowStatus: 'pending',
      },
    });
    expect(store.shipments[0].events).toEqual([]);
    expect(store.slots.get('k-sky')?.status).toBe('SUCCEEDED');
  });

  it('provider cannot tell / lookup error → unknown, nothing written', async () => {
    for (const found of [{ kind: 'unknown' } as const, new Error('503')]) {
      const store = new MemoryStore();
      seedSkydropxUnknown(store);
      const { service } = setup(skydropx(found), store);
      await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
        'unknown',
      );
      expect(store.shipments[0].status).toBe('PURCHASE_UNKNOWN');
    }
  });

  it('claim race: the shipment moved meanwhile (reconciled) → skipped, nothing overwritten, no documents', async () => {
    const provider = skydropx({ kind: 'purchased', label: SKY_LABEL });
    const store = new MemoryStore();
    const record = seedSkydropxUnknown(store);
    provider.findPurchase.mockImplementationOnce(async () => {
      // A manager reconciled it while the provider was being asked.
      record.status = 'FAILED';
      record.reconcileResolution = 'not_purchased';
      return { kind: 'purchased', label: SKY_LABEL };
    });
    const { service, objects } = setup(provider, store);
    await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
      'skipped',
    );
    expect(record).toMatchObject({
      status: 'FAILED',
      reconcileResolution: 'not_purchased',
      trackingNumber: null,
    });
    expect(objects.size).toBe(0);
  });

  it.each<[string, Partial<ShipmentRecord>]>([
    ['Envíos Perros (no lookup endpoint)', { provider: 'ENVIOS_PERROS' }],
    ['no provider shipment id', { providerShipmentId: null }],
    ['already PURCHASED', { status: 'PURCHASED', trackingNumber: 'X1' }],
    [
      'a fresh PURCHASING (request still running)',
      { status: 'PURCHASING', createdAt: NOW },
    ],
  ])('%s → skipped without any provider call', async (_name, partial) => {
    const provider = skydropx({ kind: 'purchased', label: SKY_LABEL });
    const store = new MemoryStore();
    seedSkydropxUnknown(store, partial);
    const { service } = setup(provider, store);
    await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
      'skipped',
    );
    expect(provider.findPurchase).not.toHaveBeenCalled();
  });

  it('a stale PURCHASING (request died) with a provider id is resolved too', async () => {
    const provider = skydropx({ kind: 'purchased', label: SKY_LABEL });
    const store = new MemoryStore();
    seedSkydropxUnknown(store, {
      status: 'PURCHASING',
      createdAt: new Date(NOW.getTime() - 11 * 60_000),
    });
    store.slots.get('k-sky')!.status = 'IN_FLIGHT';
    const { service } = setup(provider, store);
    await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
      'purchased',
    );
    expect(store.slots.get('k-sky')?.status).toBe('SUCCEEDED');
  });
});

describe('PosShipmentService — failure.providerPaymentStatus (FE, Skydropx async failures)', () => {
  it.each<['paid' | 'refunded' | null | undefined, 'paid' | 'refunded' | null]>(
    [
      ['refunded', 'refunded'],
      ['paid', 'paid'],
      [null, null],
      [undefined, null],
    ],
  )(
    'resolver FAILED with provider payment %p → providerRef + view %p',
    async (payment, expected) => {
      const provider = skydropx({
        kind: 'not_purchased',
        message: 'No hay servicios disponibles',
        ...(payment === undefined ? {} : { providerPaymentStatus: payment }),
      });
      const store = new MemoryStore();
      seedSkydropxUnknown(store);
      const { service } = setup(provider, store);
      await expect(service.resolvePendingLabel('shp-sky')).resolves.toBe(
        'failed',
      );
      expect(store.shipments[0].providerRef).toEqual({
        rateId: 'rate-1',
        labelPending: true,
        providerWorkflowStatus: 'in_progress',
        providerPaymentStatus: expected,
      });
      expect((await service.get('shp-sky')).failure).toEqual({
        code: 'RECONCILED_NOT_PURCHASED',
        message: 'No hay servicios disponibles',
        providerPaymentStatus: expected,
      });
    },
  );

  it('empty-body reconcile FAILED stores the provider payment status too', async () => {
    const provider = skydropx({
      kind: 'not_purchased',
      message: null,
      providerPaymentStatus: 'paid',
    });
    const store = new MemoryStore();
    seedSkydropxUnknown(store);
    const { service } = setup(provider, store);
    const view = await service.reconcile('shp-sky', 'u-mgr', {});
    expect(view.failure).toEqual({
      code: 'RECONCILED_NOT_PURCHASED',
      message: null,
      providerPaymentStatus: 'paid',
    });
    expect(store.shipments[0].providerRef).toMatchObject({
      providerPaymentStatus: 'paid',
    });
  });

  it('manual not_purchased reconcile → providerPaymentStatus null (unknown)', async () => {
    const store = new MemoryStore();
    seedSkydropxUnknown(store);
    const { service } = setup(skydropx({ kind: 'unknown' }), store);
    const view = await service.reconcile('shp-sky', 'u-mgr', {
      resolution: 'not_purchased',
      reason: 'No aparece en el panel',
    });
    expect(view.failure).toEqual({
      code: 'RECONCILED_NOT_PURCHASED',
      message: null,
      providerPaymentStatus: null,
    });
  });
});

describe('PosShipmentService.checkProviderRefund — refund follow-up (FE)', () => {
  function seedPaidFailure(
    store: MemoryStore,
    partial: Partial<ShipmentRecord> = {},
  ) {
    const record = seedSkydropxUnknown(store, {
      status: 'FAILED',
      failureCode: 'RECONCILED_NOT_PURCHASED',
      failureMessage: 'No hay servicios disponibles',
      reconcileResolution: 'provider_absent',
      reconciledAt: NOW,
      providerRef: {
        rateId: 'rate-1',
        labelPending: true,
        providerWorkflowStatus: 'in_progress',
        providerPaymentStatus: 'paid',
      },
      ...partial,
    });
    store.slots.get('k-sky')!.status = 'FAILED';
    return record;
  }

  it('Skydropx now reports refunded → providerRef flipped + SYSTEM event; status and slot untouched', async () => {
    const provider = skydropx({
      kind: 'not_purchased',
      message: 'No hay servicios disponibles',
      providerPaymentStatus: 'refunded',
    });
    const store = new MemoryStore();
    seedPaidFailure(store);
    const { service } = setup(provider, store);
    await expect(service.checkProviderRefund('shp-sky')).resolves.toBe(
      'refunded',
    );
    expect(store.shipments[0]).toMatchObject({
      status: 'FAILED',
      failureCode: 'RECONCILED_NOT_PURCHASED',
      reconcileResolution: 'provider_absent',
      providerRef: {
        rateId: 'rate-1',
        providerPaymentStatus: 'refunded',
      },
    });
    expect(store.shipments[0].events).toEqual([
      expect.objectContaining({
        status: 'FAILED',
        description: 'Skydropx reembolsó el cobro',
        source: 'SYSTEM',
      }),
    ]);
    expect(store.slots.get('k-sky')?.status).toBe('FAILED');
    expect((await service.get('shp-sky')).failure?.providerPaymentStatus).toBe(
      'refunded',
    );
    // Stops: refunded is no longer a candidate.
    provider.findPurchase.mockClear();
    await expect(service.checkProviderRefund('shp-sky')).resolves.toBe(
      'skipped',
    );
    expect(provider.findPurchase).not.toHaveBeenCalled();
    expect(provider.purchase).not.toHaveBeenCalled();
  });

  it('still paid → nothing written (asked again later)', async () => {
    const provider = skydropx({
      kind: 'not_purchased',
      message: 'x',
      providerPaymentStatus: 'paid',
    });
    const store = new MemoryStore();
    seedPaidFailure(store);
    const { service } = setup(provider, store);
    await expect(service.checkProviderRefund('shp-sky')).resolves.toBe('paid');
    expect(store.shipments[0].providerRef).toMatchObject({
      providerPaymentStatus: 'paid',
    });
    expect(store.shipments[0].events).toEqual([]);
  });

  it('provider cannot tell / other answers / lookup error → unknown, nothing written', async () => {
    for (const found of [
      { kind: 'unknown' } as const,
      { kind: 'not_purchased', providerPaymentStatus: null } as const,
      new Error('503'),
    ]) {
      const store = new MemoryStore();
      seedPaidFailure(store);
      const { service } = setup(skydropx(found), store);
      await expect(service.checkProviderRefund('shp-sky')).resolves.toBe(
        'unknown',
      );
      expect(store.shipments[0].providerRef).toMatchObject({
        providerPaymentStatus: 'paid',
      });
      expect(store.shipments[0].events).toEqual([]);
    }
  });

  it.each<[string, Partial<ShipmentRecord>]>([
    ['not FAILED', { status: 'PURCHASE_UNKNOWN' }],
    ['Envíos Perros', { provider: 'ENVIOS_PERROS' }],
    ['no provider shipment id', { providerShipmentId: null }],
    [
      'not charged (null)',
      { providerRef: { rateId: 'rate-1', providerPaymentStatus: null } },
    ],
    [
      'already refunded',
      { providerRef: { rateId: 'rate-1', providerPaymentStatus: 'refunded' } },
    ],
  ])('%s → skipped without any provider call', async (_name, partial) => {
    const provider = skydropx({
      kind: 'not_purchased',
      providerPaymentStatus: 'refunded',
    });
    const store = new MemoryStore();
    seedPaidFailure(store, partial);
    const { service } = setup(provider, store);
    await expect(service.checkProviderRefund('shp-sky')).resolves.toBe(
      'skipped',
    );
    expect(provider.findPurchase).not.toHaveBeenCalled();
  });
});
