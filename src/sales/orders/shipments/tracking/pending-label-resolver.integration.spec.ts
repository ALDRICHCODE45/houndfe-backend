/**
 * pos-orders-shipping / T4 follow-up (S5, Log L45) — the Skydropx
 * pending-label resolver against REAL PostgreSQL, end to end through the
 * shared tracking tick: cross-tenant candidate query, the `lastTrackedAt`
 * compare-and-set claim, the shipment's own tenant, the status
 * compare-and-set + idempotency slot settlement and the label storage.
 * The provider is a FAKE (`findPurchase` / `downloadLabel` only): nothing is
 * ever called and nothing is ever bought.
 */
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { ClsModule } from 'nestjs-cls';
import { normalizeTestDatabaseUrl } from '../../../../../test/integration/setup/test-database-url';
import { DatabaseModule } from '../../../../shared/prisma/prisma.module';
import { TenantRunnerService } from '../../../../shared/tenant/tenant-runner.service';
import {
  ProviderShipmentFailedError,
  SHIPPING_LABEL_PURCHASERS,
  SHIPPING_TRACKERS,
  type ProviderRate,
  type PurchaseLookupResult,
  type ShipmentLookup,
  type ShippingLabelPurchaser,
  type ShippingTrackingProvider,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { POS_QUOTE_OPTIONS } from '../../../../shipping/pos-quotes/shipping-pos-quotes.module';
import {
  PosShipmentService,
  SHIPMENT_CLOCK,
  SHIPMENT_FILE_STORAGE,
} from '../pos-shipment.service';
import {
  PrismaShipmentStore,
  SHIPMENT_PURCHASE_OPERATION,
  SHIPMENT_STORE,
} from '../shipment.store';
import {
  LABEL_RESOLVE_EVERY_MS,
  REFUND_CHECK_EVERY_MS,
  ShipmentTrackingScheduler,
  TRACKING_POLL_OPTIONS,
} from './shipment-tracking.scheduler';
import { ShipmentTrackingService } from './shipment-tracking.service';
import {
  PrismaShipmentTrackingStore,
  SHIPMENT_TRACKING_STORE,
} from './shipment-tracking.store';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const PDF = Buffer.from('%PDF-1.7 skydropx label');

describeDb('Skydropx pending-label resolver (PostgreSQL)', () => {
  let db: PrismaClient;
  let scheduler: ShipmentTrackingScheduler;
  let service: PosShipmentService;
  let tenantRunner: TenantRunnerService;
  const tenants: string[] = [];
  const users: string[] = [];
  const stored = new Map<string, Buffer>();
  /** providerShipmentId → what the fake provider answers. */
  const answers = new Map<string, PurchaseLookupResult>();
  const findPurchase = jest.fn(
    async (lookup: ShipmentLookup): Promise<PurchaseLookupResult> => {
      // Slow enough for two concurrent ticks to overlap.
      await new Promise((resolve) => setTimeout(resolve, 30));
      return (
        (lookup.providerShipmentId &&
          answers.get(lookup.providerShipmentId)) || { kind: 'unknown' }
      );
    },
  );
  const purchase = jest.fn();
  /** L51 — the price re-check of a real purchase (Sendex, as sale #2). */
  const SENDEX_RATE: ProviderRate = {
    carrier: 'Sendex by Coordi',
    service: 'Sin recolección',
    etaDays: 3,
    costCents: 8425,
    insuranceCostCents: null,
    validUntil: null,
    pickupAvailable: false,
    pickupRequiredAtPurchase: false,
    providerRef: { rateId: 'rate-1', quotationId: 'q-1' },
  };
  const purchaser: ShippingLabelPurchaser = {
    provider: 'SKYDROPX',
    baseUrl: 'https://sb-pro.skydropx.com',
    labelFormats: {
      purchase: ['thermal_4x6', 'letter'],
      reprint: 'purchased_only',
    },
    requiredCartaPorte: ['satProductCode', 'packageType'],
    supportsInsurance: false,
    supportsPickupAtPurchase: false,
    assertPurchaseAllowed: () => undefined,
    quoteAll: () => Promise.resolve([SENDEX_RATE]),
    purchase: (r) => purchase(r) as never,
    findPurchase: (lookup) => findPurchase(lookup),
    downloadLabel: () => Promise.resolve(PDF),
    downloadPolicy: null,
  };
  const tracker: ShippingTrackingProvider = {
    provider: 'SKYDROPX',
    baseUrl: 'https://sb-pro.skydropx.com',
    assertReadAllowed: () => undefined,
    track: () => Promise.resolve({ events: [], estimatedDeliveryAt: null }),
  };

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[pending-labels]');
    db = new PrismaClient();
    const moduleRef = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true }), DatabaseModule],
      providers: [
        ShipmentTrackingScheduler,
        ShipmentTrackingService,
        TenantRunnerService,
        PosShipmentService,
        {
          provide: SHIPMENT_TRACKING_STORE,
          useClass: PrismaShipmentTrackingStore,
        },
        { provide: SHIPMENT_STORE, useClass: PrismaShipmentStore },
        { provide: SHIPMENT_CLOCK, useValue: () => new Date() },
        { provide: SHIPPING_LABEL_PURCHASERS, useValue: [purchaser] },
        { provide: SHIPPING_TRACKERS, useValue: [tracker] },
        {
          provide: SHIPMENT_FILE_STORAGE,
          useValue: {
            putPrivate: (input: { key: string; bytes: Buffer }) => {
              stored.set(input.key, input.bytes);
              return Promise.resolve();
            },
            getPrivate: () => Promise.resolve(null),
            delete: () => Promise.resolve(),
            remove: () => Promise.resolve(),
          },
        },
        {
          provide: POS_QUOTE_OPTIONS,
          useValue: {
            providerTimeoutMs: 2000,
            nodeEnv: 'test',
            allowProductionReads: null,
          },
        },
        {
          provide: TRACKING_POLL_OPTIONS,
          useValue: {
            batchSize: 50,
            maxBatches: 4,
            spacingMs: { SKYDROPX: 0, ENVIOS_PERROS: 0 },
            sleep: () => Promise.resolve(),
          },
        },
      ],
    }).compile();
    scheduler = moduleRef.get(ShipmentTrackingScheduler);
    service = moduleRef.get(PosShipmentService);
    tenantRunner = moduleRef.get(TenantRunnerService);
  });

  afterAll(async () => {
    if (db) {
      await db.shipmentTrackingEvent.deleteMany({
        where: { tenantId: { in: tenants } },
      });
      await db.saleIdempotency.deleteMany({
        where: { tenantId: { in: tenants } },
      });
      await db.shipment.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.tenant.deleteMany({ where: { id: { in: tenants } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.$disconnect();
    }
  });

  beforeEach(() => {
    findPurchase.mockClear();
    purchase.mockClear();
    answers.clear();
    stored.clear();
  });

  /**
   * A CONFIRMED, paid CARRIER order whose Skydropx purchase ended
   * PURCHASE_UNKNOWN with the label pending (as live sale #2, L45), plus
   * its SUCCEEDED `shipment_purchase` slot.
   */
  async function seedPending(
    options: { provider?: 'SKYDROPX' | 'ENVIOS_PERROS' } = {},
  ) {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Croquetas IT', slug: `pl-${tenantId}` },
    });
    const userId = randomUUID();
    users.push(userId);
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@pending-labels.invalid`,
        name: 'Cajero',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const sale = await db.sale.create({
      data: {
        tenantId,
        userId,
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        deliveryMethod: 'CARRIER',
        fulfillmentMode: 'DELIVERY',
        deliveryStatus: 'PENDING',
        totalCents: 18425,
        paidCents: 18425,
        debtCents: 0,
      },
    });
    const providerShipmentId = `01afda5b-${randomUUID()}`;
    const shipment = await db.shipment.create({
      data: {
        tenantId,
        saleId: sale.id,
        provider: options.provider ?? 'SKYDROPX',
        providerShipmentId,
        carrier: 'Sendex by Coordi',
        service: 'Sin recolección',
        status: 'PURCHASE_UNKNOWN',
        quotedCostCents: 8425,
        labelFormat: 'thermal_4x6',
        cartaPorte: {
          satProductCode: '10121800',
          satUnitCode: 'H87',
          packageType: '4G',
        },
        package: {},
        providerRef: {
          rateId: 'rate-1',
          labelPending: true,
          providerWorkflowStatus: 'in_progress',
        },
        createdByUserId: userId,
        createdAt: new Date(Date.now() - 6 * 60_000),
      },
    });
    const key = `key-${randomUUID()}`;
    await db.saleIdempotency.create({
      data: {
        tenantId,
        operation: SHIPMENT_PURCHASE_OPERATION,
        key,
        requestHash: 'h',
        status: 'SUCCEEDED',
        saleId: sale.id,
        responseJson: { shipmentId: shipment.id },
      },
    });
    return { tenantId, sale, shipment, providerShipmentId, key };
  }

  const slotOf = (tenantId: string, key: string) =>
    db.saleIdempotency.findUniqueOrThrow({
      where: {
        tenantId_operation_key: {
          tenantId,
          operation: SHIPMENT_PURCHASE_OPERATION,
          key,
        },
      },
    });

  const callsFor = (providerShipmentId: string) =>
    findPurchase.mock.calls.filter(
      ([lookup]) => lookup.providerShipmentId === providerShipmentId,
    ).length;

  it('label ready → PURCHASED (provider_found, real cost from total, label stored, slot SUCCEEDED, SYSTEM event); never buys', async () => {
    const s = await seedPending();
    answers.set(s.providerShipmentId, {
      kind: 'purchased',
      label: {
        providerShipmentId: s.providerShipmentId,
        trackingNumber: 'SDX-IT-123456',
        trackingUrl: 'https://track.example.test/SDX-IT-123456',
        costCents: 8300,
        insuranceCostCents: null,
        policyNumber: null,
      },
    });
    const result = await scheduler.tick(new Date());
    expect(result.labels.purchased).toBeGreaterThanOrEqual(1);
    expect(callsFor(s.providerShipmentId)).toBe(1);
    const shipment = await db.shipment.findUniqueOrThrow({
      where: { id: s.shipment.id },
    });
    expect(shipment).toMatchObject({
      status: 'PURCHASED',
      trackingNumber: 'SDX-IT-123456',
      trackingUrl: 'https://track.example.test/SDX-IT-123456',
      costCents: 8300,
      reconcileResolution: 'provider_found',
      reconciledByUserId: null,
      labelStorageKey: `pos-shipments/${s.tenantId}/${s.shipment.id}/label-thermal_4x6.pdf`,
    });
    expect(shipment.purchasedAt).not.toBeNull();
    expect(shipment.lastTrackedAt).not.toBeNull();
    expect(stored.get(shipment.labelStorageKey!)?.equals(PDF)).toBe(true);
    expect((await slotOf(s.tenantId, s.key)).status).toBe('SUCCEEDED');
    const events = await db.shipmentTrackingEvent.findMany({
      where: { shipmentId: s.shipment.id },
    });
    expect(events).toEqual([
      expect.objectContaining({
        status: 'PURCHASED',
        description: 'Guía generada por Skydropx',
        source: 'SYSTEM',
      }),
    ]);
    expect(purchase).not.toHaveBeenCalled();
  });

  it('definite failure → FAILED (provider_absent) and the slot FAILED (the same key may buy again)', async () => {
    const s = await seedPending();
    answers.set(s.providerShipmentId, {
      kind: 'not_purchased',
      message: 'La dirección de destino no es válida',
    });
    await scheduler.tick(new Date());
    expect(
      await db.shipment.findUniqueOrThrow({ where: { id: s.shipment.id } }),
    ).toMatchObject({
      status: 'FAILED',
      failureCode: 'RECONCILED_NOT_PURCHASED',
      failureMessage: 'La dirección de destino no es válida',
      reconcileResolution: 'provider_absent',
      trackingNumber: null,
    });
    expect((await slotOf(s.tenantId, s.key)).status).toBe('FAILED');
  });

  it('still pending → left PURCHASE_UNKNOWN (markers refreshed); not asked again before the claim gap, asked again after it', async () => {
    const s = await seedPending();
    answers.set(s.providerShipmentId, {
      kind: 'label_pending',
      providerShipmentId: s.providerShipmentId,
      workflowStatus: 'pending',
    });
    const now = new Date();
    await scheduler.tick(now);
    const after = await db.shipment.findUniqueOrThrow({
      where: { id: s.shipment.id },
    });
    expect(after).toMatchObject({
      status: 'PURCHASE_UNKNOWN',
      providerRef: {
        rateId: 'rate-1',
        labelPending: true,
        providerWorkflowStatus: 'pending',
      },
    });
    expect(after.lastTrackedAt?.getTime()).toBe(now.getTime());
    expect((await slotOf(s.tenantId, s.key)).status).toBe('SUCCEEDED');
    expect(callsFor(s.providerShipmentId)).toBe(1);
    await scheduler.tick(new Date(now.getTime() + 30_000));
    expect(callsFor(s.providerShipmentId)).toBe(1);
    await scheduler.tick(new Date(now.getTime() + LABEL_RESOLVE_EVERY_MS));
    expect(callsFor(s.providerShipmentId)).toBe(2);
  });

  it('two concurrent ticks (two replicas) ask the provider once per shipment', async () => {
    const s = await seedPending();
    answers.set(s.providerShipmentId, {
      kind: 'label_pending',
      providerShipmentId: s.providerShipmentId,
      workflowStatus: 'in_progress',
    });
    const now = new Date();
    await Promise.all([scheduler.tick(now), scheduler.tick(now)]);
    expect(callsFor(s.providerShipmentId)).toBe(1);
  });

  it('FE — failed while charged (paid) → FAILED with providerPaymentStatus paid; refund follow-up every ~10 min flips it to refunded once (status + slot untouched), then stops', async () => {
    const s = await seedPending();
    const failedAnswer = (
      providerPaymentStatus: 'paid' | 'refunded',
    ): PurchaseLookupResult => ({
      kind: 'not_purchased',
      message: 'No hay servicios disponibles',
      providerPaymentStatus,
    });
    answers.set(s.providerShipmentId, failedAnswer('paid'));
    const now = new Date();
    await scheduler.tick(now);
    const failed = await db.shipment.findUniqueOrThrow({
      where: { id: s.shipment.id },
    });
    expect(failed).toMatchObject({
      status: 'FAILED',
      failureCode: 'RECONCILED_NOT_PURCHASED',
      providerRef: expect.objectContaining({
        rateId: 'rate-1',
        providerPaymentStatus: 'paid',
      }) as unknown,
    });
    expect((await slotOf(s.tenantId, s.key)).status).toBe('FAILED');
    expect(callsFor(s.providerShipmentId)).toBe(1);

    // Before the 10-min gap: not asked again.
    await scheduler.tick(new Date(now.getTime() + LABEL_RESOLVE_EVERY_MS));
    expect(callsFor(s.providerShipmentId)).toBe(1);

    // Still paid after the gap: asked, nothing written.
    const second = new Date(now.getTime() + REFUND_CHECK_EVERY_MS);
    const paidTick = await scheduler.tick(second);
    expect(callsFor(s.providerShipmentId)).toBe(2);
    expect(paidTick.refunds.paid).toBeGreaterThanOrEqual(1);

    // Refunded: providerRef flipped + one SYSTEM event.
    answers.set(s.providerShipmentId, failedAnswer('refunded'));
    const third = new Date(second.getTime() + REFUND_CHECK_EVERY_MS);
    const refundTick = await scheduler.tick(third);
    expect(callsFor(s.providerShipmentId)).toBe(3);
    expect(refundTick.refunds.refunded).toBeGreaterThanOrEqual(1);
    const refunded = await db.shipment.findUniqueOrThrow({
      where: { id: s.shipment.id },
    });
    expect(refunded).toMatchObject({
      status: 'FAILED',
      failureCode: 'RECONCILED_NOT_PURCHASED',
      failureMessage: 'No hay servicios disponibles',
      reconcileResolution: 'provider_absent',
      trackingNumber: null,
      providerRef: expect.objectContaining({
        rateId: 'rate-1',
        providerPaymentStatus: 'refunded',
      }) as unknown,
    });
    expect((await slotOf(s.tenantId, s.key)).status).toBe('FAILED');
    const events = await db.shipmentTrackingEvent.findMany({
      where: { shipmentId: s.shipment.id },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events.map((e) => [e.status, e.description, e.source])).toEqual([
      ['FAILED', 'Skydropx no generó la guía', 'SYSTEM'],
      ['FAILED', 'Skydropx reembolsó el cobro', 'SYSTEM'],
    ]);

    // Stops: refunded is never asked again.
    await scheduler.tick(new Date(third.getTime() + REFUND_CHECK_EVERY_MS));
    expect(callsFor(s.providerShipmentId)).toBe(3);
    expect(purchase).not.toHaveBeenCalled();
  });

  it('FE — failed without a charge (refunded / unknown) is never re-checked', async () => {
    const refunded = await seedPending();
    answers.set(refunded.providerShipmentId, {
      kind: 'not_purchased',
      providerPaymentStatus: 'refunded',
    });
    const unknown = await seedPending();
    answers.set(unknown.providerShipmentId, { kind: 'not_purchased' });
    const now = new Date();
    await scheduler.tick(now);
    expect(
      await db.shipment.findUniqueOrThrow({
        where: { id: unknown.shipment.id },
      }),
    ).toMatchObject({
      status: 'FAILED',
      providerRef: expect.objectContaining({
        providerPaymentStatus: null,
      }) as unknown,
    });
    await scheduler.tick(new Date(now.getTime() + REFUND_CHECK_EVERY_MS));
    expect(callsFor(refunded.providerShipmentId)).toBe(1);
    expect(callsFor(unknown.providerShipmentId)).toBe(1);
  });

  /**
   * L51 — a CONFIRMED, paid CARRIER order with its Skydropx option selected
   * (Sendex, as live sale #2), ready for a REAL `PosShipmentService.purchase`
   * against the fake purchaser.
   */
  async function seedOrder() {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Croquetas IT', slug: `pl-${tenantId}` },
    });
    const userId = randomUUID();
    users.push(userId);
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@pending-labels.invalid`,
        name: 'Cajero',
        hashedPassword: 'not-a-login-hash',
      },
    });
    await db.shippingOrigin.create({
      data: {
        tenantId,
        addressLine1: 'Av. Juárez 123',
        neighborhood: 'Centro',
        municipality: 'Cuauhtémoc',
        state: 'Ciudad de México',
        postalCode: '06000',
        contactPhone: '5512345678',
        contactEmail: 'tienda@example.com',
        defaultSatProductCode: '10121800',
        defaultSatUnitCode: 'H87',
        defaultSkydropxPackageType: '4G',
      },
    });
    const customer = await db.customer.create({
      data: { tenantId, firstName: 'Juan', lastName: 'Cliente' },
    });
    const address = await db.customerAddress.create({
      data: {
        tenantId,
        customerId: customer.id,
        street: 'Calle 12',
        exteriorNumber: '456',
        zipCode: '44630',
        neighborhood: 'Providencia 1a Secc',
        municipality: 'Guadalajara',
        state: 'Jalisco',
      },
    });
    const sale = await db.sale.create({
      data: {
        tenantId,
        userId,
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        customerId: customer.id,
        shippingAddressId: address.id,
        shippingStreet: 'Calle 12',
        shippingExteriorNumber: '456',
        shippingZipCode: '44630',
        shippingNeighborhood: 'Providencia 1a Secc',
        shippingMunicipality: 'Guadalajara',
        shippingState: 'Jalisco',
        deliveryMethod: 'CARRIER',
        fulfillmentMode: 'DELIVERY',
        deliveryStatus: 'PENDING',
        totalCents: 18425,
        paidCents: 18425,
        debtCents: 0,
      },
    });
    const option = {
      optionId: 'opt_sky',
      provider: 'SKYDROPX',
      carrier: 'Sendex by Coordi',
      service: 'Sin recolección',
      etaDays: 3,
      costCents: 8425,
      insuranceCostCents: null,
      creditCents: 8425,
      customerChargeCents: 0,
      pickup: {
        available: false,
        requiredAtPurchase: false,
        earliestDate: null,
        latestDate: null,
        weekdaysOnly: null,
        windows: null,
      },
      recommended: true,
      providerRef: { rateId: 'rate-1', quotationId: 'q-1' },
      validUntil: null,
    };
    const quote = await db.shippingQuote.create({
      data: {
        tenantId,
        source: 'POS',
        saleId: sale.id,
        tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        lines: [],
        destination: {},
        zone: { status: 'CARRIER_ONLY' },
        options: [option] as unknown as Prisma.InputJsonValue,
        package: {
          source: 'BOX',
          boxId: null,
          boxName: null,
          lengthCm: 30,
          widthCm: 20,
          heightCm: 15,
          weightGrams: 2500,
        },
        costCents: 8425,
        creditCents: 8425,
        customerChargeCents: 0,
        expiresAt: new Date(Date.now() + 30 * 60_000),
      },
    });
    await db.sale.update({
      where: { id: sale.id },
      data: {
        shippingQuoteRecordId: quote.id,
        selectedShippingOptionId: 'opt_sky',
        shippingChargeCents: 0,
        shippingChargeComputedCents: 0,
      },
    });
    return { tenantId, saleId: sale.id, userId };
  }

  it('L51 — created then failed during the purchase poll while charged (paid) → FAILED with providerShipmentId + paid; the refund follow-up picks it up and flips it to refunded (slot FAILED, bought once)', async () => {
    const order = await seedOrder();
    const providerShipmentId = `01afda5b-${randomUUID()}`;
    purchase.mockRejectedValueOnce(
      new ProviderShipmentFailedError(
        'PROVIDER_VALIDATION',
        'Skydropx could not create the shipment',
        { fields: {}, message: 'No hay servicios disponibles' },
        providerShipmentId,
        'paid',
      ),
    );
    const key = `key-${randomUUID()}`;
    const rejected = (await tenantRunner
      .runWithTenant(order.tenantId, () =>
        service.purchase(
          order.saleId,
          order.userId,
          { labelFormat: 'thermal_4x6' },
          key,
        ),
      )
      .catch((e: unknown) => e)) as { getStatus?: () => number };
    expect(rejected.getStatus?.()).toBe(422);
    expect(purchase).toHaveBeenCalledTimes(1);
    const failed = await db.shipment.findFirstOrThrow({
      where: { tenantId: order.tenantId, saleId: order.saleId },
    });
    expect(failed).toMatchObject({
      status: 'FAILED',
      provider: 'SKYDROPX',
      failureCode: 'PROVIDER_VALIDATION',
      failureMessage: 'No hay servicios disponibles',
      providerShipmentId,
      providerRef: expect.objectContaining({
        rateId: 'rate-1',
        providerPaymentStatus: 'paid',
      }) as unknown,
    });
    // The slot settles FAILED: the order may buy again.
    expect((await slotOf(order.tenantId, key)).status).toBe('FAILED');

    // Refund follow-up: candidate found and asked; still paid → untouched.
    answers.set(providerShipmentId, {
      kind: 'not_purchased',
      message: 'No hay servicios disponibles',
      providerPaymentStatus: 'paid',
    });
    const now = new Date();
    const paidTick = await scheduler.tick(now);
    expect(callsFor(providerShipmentId)).toBe(1);
    expect(paidTick.refunds.paid).toBeGreaterThanOrEqual(1);

    answers.set(providerShipmentId, {
      kind: 'not_purchased',
      message: 'No hay servicios disponibles',
      providerPaymentStatus: 'refunded',
    });
    const later = new Date(now.getTime() + REFUND_CHECK_EVERY_MS);
    const refundTick = await scheduler.tick(later);
    expect(callsFor(providerShipmentId)).toBe(2);
    expect(refundTick.refunds.refunded).toBeGreaterThanOrEqual(1);
    expect(
      await db.shipment.findUniqueOrThrow({ where: { id: failed.id } }),
    ).toMatchObject({
      status: 'FAILED',
      failureCode: 'PROVIDER_VALIDATION',
      failureMessage: 'No hay servicios disponibles',
      providerShipmentId,
      providerRef: expect.objectContaining({
        providerPaymentStatus: 'refunded',
      }) as unknown,
    });
    expect((await slotOf(order.tenantId, key)).status).toBe('FAILED');
    const events = await db.shipmentTrackingEvent.findMany({
      where: { shipmentId: failed.id },
    });
    expect(events.map((e) => [e.status, e.description, e.source])).toEqual([
      ['FAILED', 'Skydropx reembolsó el cobro', 'SYSTEM'],
    ]);
    // Stops; never bought again by the follow-up.
    await scheduler.tick(new Date(later.getTime() + REFUND_CHECK_EVERY_MS));
    expect(callsFor(providerShipmentId)).toBe(2);
    expect(purchase).toHaveBeenCalledTimes(1);
  });

  it('Envíos Perros uncertain purchases are never looked up (no lookup endpoint)', async () => {
    const s = await seedPending({ provider: 'ENVIOS_PERROS' });
    await scheduler.tick(new Date());
    expect(callsFor(s.providerShipmentId)).toBe(0);
    expect(
      await db.shipment.findUniqueOrThrow({ where: { id: s.shipment.id } }),
    ).toMatchObject({ status: 'PURCHASE_UNKNOWN', lastTrackedAt: null });
  });
});
