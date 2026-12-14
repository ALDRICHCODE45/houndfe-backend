/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/**
 * pos-orders-shipping / T6 (S7, S10) — `POST /shipments/:id/cancel` and
 * `POST /shipments/:id/pickup` against REAL PostgreSQL through the real JWT
 * → TenantContext → Permissions chain, the real action store (sale +
 * shipment row locks, `shipment_cancel` / `shipment_pickup` slots) and the
 * label purchase route (buy again after a cancel). The provider is a FAKE:
 * nothing is ever cancelled, scheduled or bought.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import { normalizeTestDatabaseUrl } from '../../../../../test/integration/setup/test-database-url';
import { CaslAbilityFactory } from '../../../../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../../../auth/infrastructure/strategies/jwt.strategy';
import { DomainExceptionFilter } from '../../../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../../../shared/tenant/tenant-context.guard';
import { ProductionPurchaseBlockedError } from '../../../../shipping/pos-quotes/domain/purchase-guard';
import {
  ProviderActionUnknownError,
  ProviderCancelRefusedError,
  SHIPPING_LABEL_MANAGERS,
  SHIPPING_LABEL_PURCHASERS,
  type CancelLabelRequest,
  type CancelLabelResult,
  type PickupLabelRequest,
  type ProviderRate,
  type RequestedPickup,
  type ShippingLabelManager,
  type ShippingLabelPurchaser,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { POS_QUOTE_OPTIONS } from '../../../../shipping/pos-quotes/shipping-pos-quotes.module';
import {
  SaleShipmentsController,
  ShipmentsController,
} from '../pos-shipment.controller';
import {
  PosShipmentService,
  SHIPMENT_CLOCK,
  SHIPMENT_FILE_STORAGE,
} from '../pos-shipment.service';
import { PrismaShipmentStore, SHIPMENT_STORE } from '../shipment.store';
import { ShipmentActionsController } from './shipment-actions.controller';
import {
  SHIPMENT_ACTIONS_CLOCK,
  ShipmentActionsService,
} from './shipment-actions.service';
import {
  PrismaShipmentActionStore,
  SHIPMENT_ACTION_STORE,
} from './shipment-actions.store';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'shipment-actions-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});
const PDF = Buffer.from('%PDF-1.4 integration label');
// Wed 2026-12-02 12:00 CDMX: an Envíos Perros label bought now may be
// picked up on Thu 3 or Fri 4 (Sat/Sun excluded, ≤ 4 days after).
const NOW = new Date('2026-12-02T18:00:00.000Z');

const MANAGER: [string, string][] = [
  ['Shipment', 'read'],
  ['Shipment', 'create'],
  ['Shipment', 'delete'],
];

const OPTION = {
  optionId: 'opt_1',
  provider: 'ENVIOS_PERROS',
  carrier: 'DHL',
  service: 'Económica',
  etaDays: 3,
  costCents: 15000,
  insuranceCostCents: null,
  creditCents: 12000,
  customerChargeCents: 3000,
  pickup: {
    available: true,
    requiredAtPurchase: false,
    earliestDate: '2026-12-03',
    latestDate: '2026-12-06',
    weekdaysOnly: true,
    windows: [{ from: '11:00', to: '19:00' }],
  },
  recommended: true,
  providerRef: {
    courier: 'DHL',
    service: 'Económica',
    neighborhood: 'Providencia 1a Secc',
  },
  validUntil: null,
};

describeDb('POS shipment cancel / pickup routes (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const users: string[] = [];

  const cancel = jest.fn<Promise<CancelLabelResult>, [CancelLabelRequest]>();
  const requestPickup = jest.fn<
    Promise<RequestedPickup>,
    [PickupLabelRequest]
  >();
  const assertPurchaseAllowed = jest.fn<void, []>();
  const manager: ShippingLabelManager = {
    provider: 'ENVIOS_PERROS',
    baseUrl: 'https://staging-app.enviosperros.com/api',
    assertPurchaseAllowed: () => assertPurchaseAllowed(),
    cancel: (r) => cancel(r),
    requestPickup: (r) => requestPickup(r),
  };
  const purchase = jest.fn<
    ReturnType<ShippingLabelPurchaser['purchase']>,
    Parameters<ShippingLabelPurchaser['purchase']>
  >();
  const purchaser: ShippingLabelPurchaser = {
    provider: 'ENVIOS_PERROS',
    baseUrl: 'https://staging-app.enviosperros.com/api',
    labelFormats: { purchase: ['thermal_4x6', 'letter'], reprint: 'any' },
    requiredCartaPorte: [],
    supportsInsurance: true,
    supportsPickupAtPurchase: false,
    assertPurchaseAllowed: () => undefined,
    quoteAll: (): Promise<ProviderRate[]> =>
      Promise.resolve([
        {
          carrier: 'DHL',
          service: 'Económica',
          etaDays: 3,
          costCents: 15000,
          insuranceCostCents: null,
          validUntil: null,
          pickupAvailable: true,
          pickupRequiredAtPurchase: false,
          providerRef: OPTION.providerRef,
        },
      ]),
    purchase: (r) => purchase(r),
    findPurchase: () => Promise.resolve({ kind: 'unknown' }),
    downloadLabel: () => Promise.resolve(PDF),
    downloadPolicy: null,
  };

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[shipment-actions]');
    db = new PrismaClient();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [
        ShipmentActionsController,
        SaleShipmentsController,
        ShipmentsController,
      ],
      providers: [
        ShipmentActionsService,
        { provide: SHIPMENT_ACTION_STORE, useClass: PrismaShipmentActionStore },
        { provide: SHIPMENT_ACTIONS_CLOCK, useValue: () => NOW },
        { provide: SHIPPING_LABEL_MANAGERS, useValue: [manager] },
        PosShipmentService,
        { provide: SHIPMENT_STORE, useClass: PrismaShipmentStore },
        // Same fixed clock as the actions service: the pickup rules of the
        // shipment views are recomputed from it (§10.6), so the real date
        // must not decide whether the 2026-12-02 label can still be picked up.
        { provide: SHIPMENT_CLOCK, useValue: () => NOW },
        { provide: SHIPPING_LABEL_PURCHASERS, useValue: [purchaser] },
        {
          provide: SHIPMENT_FILE_STORAGE,
          useValue: {
            putPrivate: () => Promise.resolve(),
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
        JwtStrategy,
        JwtAuthGuard,
        TenantContextGuard,
        PermissionsGuard,
        CaslAbilityFactory,
        {
          provide: ConfigService,
          useValue: { getOrThrow: () => SECRET, get: () => SECRET },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new PrismaExceptionFilter(),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (db) {
      await db.tenant.deleteMany({ where: { id: { in: tenants } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.$disconnect();
    }
  });

  beforeEach(() => {
    assertPurchaseAllowed.mockReset();
    cancel.mockReset().mockResolvedValue({
      kind: 'cancelled',
      refund: { status: 'PENDING', refundedCents: null },
    });
    requestPickup.mockReset().mockImplementation((r) =>
      Promise.resolve({
        ref: 'PICKUP-IT-1',
        date: r.date,
        windowFrom: '11:00',
        windowTo: '16:00',
      }),
    );
    purchase.mockReset().mockResolvedValue({
      providerShipmentId: `TN-NEW-${randomUUID().slice(0, 6)}`,
      trackingNumber: `TN-NEW-${randomUUID().slice(0, 6)}`,
      trackingUrl: null,
      costCents: 14800,
      insuranceCostCents: null,
      policyNumber: null,
    });
  });

  const server = () => app.getHttpServer() as Server;

  async function seedUser(tenantId: string, grants: [string, string][]) {
    const userId = randomUUID();
    users.push(userId);
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@actions.invalid`,
        name: 'Gerente',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Actions ${userId}` },
    });
    for (const [subject, action] of grants) {
      const permission = await db.permission.upsert({
        where: { subject_action: { subject, action } },
        create: { subject, action },
        update: {},
      });
      await db.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    await db.tenantMembership.create({
      data: { tenantId, userId, roleId: role.id },
    });
    const token = jwt.sign({
      sub: userId,
      email: `${userId}@actions.invalid`,
      tenantId,
      tenantSlug: `act-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, auth: { Authorization: `Bearer ${token}` } };
  }

  /** A paid CONFIRMED CARRIER order with a PURCHASED label. */
  async function seedShipment(
    status: 'PURCHASED' | 'IN_TRANSIT' | 'EXCEPTION' = 'PURCHASED',
  ) {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Croquetas IT', slug: `act-${tenantId}` },
    });
    const manager = await seedUser(tenantId, MANAGER);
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
      },
    });
    const customer = await db.customer.create({
      data: { tenantId, firstName: 'Juan', lastName: 'Cliente' },
    });
    const sale = await db.sale.create({
      data: {
        tenantId,
        userId: manager.userId,
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        customerId: customer.id,
        shippingStreet: 'Calle 12',
        shippingExteriorNumber: '456',
        shippingZipCode: '44630',
        shippingNeighborhood: 'Providencia 1a Secc',
        shippingMunicipality: 'Guadalajara',
        shippingState: 'Jalisco',
        deliveryMethod: 'CARRIER',
        fulfillmentMode: 'DELIVERY',
        deliveryStatus: status === 'PURCHASED' ? 'PENDING' : 'SHIPPED',
        totalCents: 13000,
        paidCents: 13000,
        debtCents: 0,
      },
    });
    const quote = await db.shippingQuote.create({
      data: {
        tenantId,
        source: 'POS',
        saleId: sale.id,
        tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        lines: [],
        destination: {},
        zone: { status: 'CARRIER_ONLY' },
        options: [OPTION] as unknown as Prisma.InputJsonValue,
        package: {
          source: 'BOX',
          boxId: null,
          boxName: null,
          lengthCm: 30,
          widthCm: 20,
          heightCm: 15,
          weightGrams: 2500,
        },
        costCents: 15000,
        creditCents: 12000,
        customerChargeCents: 3000,
        expiresAt: new Date(Date.now() + 30 * 60_000),
      },
    });
    await db.sale.update({
      where: { id: sale.id },
      data: {
        shippingQuoteRecordId: quote.id,
        selectedShippingOptionId: 'opt_1',
        shippingChargeCents: 3000,
        shippingChargeComputedCents: 3000,
      },
    });
    const tn = `TN-IT-${randomUUID().slice(0, 8)}`;
    const shipment = await db.shipment.create({
      data: {
        tenantId,
        saleId: sale.id,
        status,
        provider: 'ENVIOS_PERROS',
        providerShipmentId: tn,
        trackingNumber: tn,
        carrier: 'DHL',
        service: 'Económica',
        quotedCostCents: 15000,
        costCents: 14800,
        labelFormat: 'thermal_4x6',
        cartaPorte: {},
        package: { weightGrams: 2500, lengthCm: 30, widthCm: 20, heightCm: 15 },
        providerRef: OPTION.providerRef,
        purchasedAt: new Date('2026-12-02T17:00:00.000Z'),
        createdByUserId: manager.userId,
      },
    });
    return { tenantId, saleId: sale.id, shipmentId: shipment.id, manager, tn };
  }

  const post = (
    path: string,
    auth: object,
    key: string | null,
    body: object,
  ) => {
    const req = request(server())
      .post(path)
      .set(auth as Record<string, string>);
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  const REASON = { reason: 'El cliente canceló el pedido' };

  it('EP audit: the provider refund daysRemaining is kept on providerRef (rate reference intact) and exposed as refund.daysRemaining', async () => {
    const { shipmentId, manager } = await seedShipment();
    cancel.mockResolvedValueOnce({
      kind: 'cancelled',
      refund: { status: 'PENDING', refundedCents: null, daysRemaining: 7 },
    });
    const res = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'd-1',
      REASON,
    );
    expect(res.status).toBe(200);
    expect(res.body.refund).toEqual({
      status: 'PENDING',
      refundedCents: null,
      daysRemaining: 7,
    });
    const row = await db.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
    });
    expect(row.providerRef).toEqual({
      ...OPTION.providerRef,
      refundDaysRemaining: 7,
    });
    const read = await request(server())
      .get(`/shipments/${shipmentId}`)
      .set(manager.auth as Record<string, string>);
    expect(read.body.refund.daysRemaining).toBeGreaterThanOrEqual(0);
    expect(read.body.refund.daysRemaining).toBeLessThanOrEqual(7);
  });

  it('cancel: 200 CANCELLED with refund pending, audit + events, slot SUCCEEDED; order stays CONFIRMED + PENDING and buys again', async () => {
    const { tenantId, saleId, shipmentId, manager, tn } = await seedShipment();
    const res = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'c-1',
      REASON,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: shipmentId,
      status: 'CANCELLED',
      refund: { status: 'PENDING', refundedCents: null },
      cancellation: {
        reason: 'El cliente canceló el pedido',
        userId: manager.userId,
      },
      labelUrl: null,
    });
    expect(cancel).toHaveBeenCalledWith({
      providerShipmentId: tn,
      trackingNumber: tn,
      reason: 'El cliente canceló el pedido',
    });
    const row = await db.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
    });
    expect(row).toMatchObject({
      status: 'CANCELLED',
      refundStatus: 'PENDING',
      cancelFromStatus: 'PURCHASED',
      cancelledByUserId: manager.userId,
    });
    expect(row.cancelRequestedAt).not.toBeNull();
    expect(row.cancelledAt).not.toBeNull();
    const events = await db.shipmentTrackingEvent.findMany({
      where: { shipmentId },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((e) => e.status)).toEqual([
      'CANCEL_REQUESTED',
      'CANCELLED',
    ]);
    expect(
      await db.saleIdempotency.findUniqueOrThrow({
        where: {
          tenantId_operation_key: {
            tenantId,
            operation: 'shipment_cancel',
            key: 'c-1',
          },
        },
      }),
    ).toMatchObject({ status: 'SUCCEEDED', responseJson: { shipmentId } });
    expect(
      await db.sale.findUniqueOrThrow({ where: { id: saleId } }),
    ).toMatchObject({ status: 'CONFIRMED', deliveryStatus: 'PENDING' });

    // Replay: same answer, no provider call.
    const replay = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'c-1',
      REASON,
    );
    expect(replay.status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);

    // The cashier may buy a new label for the order.
    const bought = await post(
      `/sales/${saleId}/shipments`,
      manager.auth,
      'buy-2',
      {
        labelFormat: 'thermal_4x6',
      },
    );
    expect(bought.status).toBe(201);
    expect(await db.shipment.count({ where: { saleId } })).toBe(2);
  });

  it('cancel of an EXCEPTION label (sale SHIPPED) → CANCELLED and the sale back to PENDING', async () => {
    const { saleId, shipmentId, manager } = await seedShipment('EXCEPTION');
    const res = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'c-exc',
      REASON,
    );
    expect(res.status).toBe(200);
    expect(
      (await db.sale.findUniqueOrThrow({ where: { id: saleId } }))
        .deliveryStatus,
    ).toBe('PENDING');
  });

  it('uncertain cancel → 202 CANCEL_REQUESTED (committed), replay without a call, a later cancel reconciles', async () => {
    const { shipmentId, manager } = await seedShipment();
    cancel.mockRejectedValueOnce(new ProviderActionUnknownError('timeout'));
    const first = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'u-1',
      REASON,
    );
    expect(first.status).toBe(202);
    expect(first.body.status).toBe('CANCEL_REQUESTED');
    expect(
      (await db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }))
        .status,
    ).toBe('CANCEL_REQUESTED');
    expect(
      (
        await post(
          `/shipments/${shipmentId}/cancel`,
          manager.auth,
          'u-1',
          REASON,
        )
      ).status,
    ).toBe(202);
    expect(cancel).toHaveBeenCalledTimes(1);
    const later = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'u-2',
      REASON,
    );
    expect(later.status).toBe(200);
    expect(later.body.status).toBe('CANCELLED');
    expect(
      (await db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }))
        .cancelFromStatus,
    ).toBe('PURCHASED');
  });

  it('refused cancel → 409 SHIPMENT_NOT_CANCELLABLE, status restored, slot FAILED (same key retries)', async () => {
    const { tenantId, shipmentId, manager } = await seedShipment();
    cancel.mockRejectedValueOnce(
      new ProviderCancelRefusedError('PROVIDER_REFUSED', 'Pasados 3 días'),
    );
    const res = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'r-1',
      REASON,
    );
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'SHIPMENT_NOT_CANCELLABLE',
      details: {
        status: 'PURCHASED',
        reason: 'PROVIDER_REFUSED',
        message: 'Pasados 3 días',
      },
    });
    const row = await db.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
    });
    expect(row).toMatchObject({
      status: 'PURCHASED',
      cancelRequestedAt: null,
      cancelReason: null,
    });
    expect(
      (
        await db.saleIdempotency.findUniqueOrThrow({
          where: {
            tenantId_operation_key: {
              tenantId,
              operation: 'shipment_cancel',
              key: 'r-1',
            },
          },
        })
      ).status,
    ).toBe('FAILED');
    expect(
      (
        await post(
          `/shipments/${shipmentId}/cancel`,
          manager.auth,
          'r-1',
          REASON,
        )
      ).status,
    ).toBe(200);
  });

  it('cancel: guard 403 (no write, no call); in transit 409; reason 422; no key 400; non-UUID 404; no delete:Shipment 403', async () => {
    const { tenantId, shipmentId, manager } = await seedShipment();
    assertPurchaseAllowed.mockImplementation(() => {
      throw new ProductionPurchaseBlockedError('ENVIOS_PERROS', 'production');
    });
    const blocked = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'g',
      REASON,
    );
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('PRODUCTION_PURCHASE_BLOCKED');
    expect(
      (await db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }))
        .status,
    ).toBe('PURCHASED');
    expect(
      await db.saleIdempotency.count({
        where: { tenantId, operation: 'shipment_cancel' },
      }),
    ).toBe(0);
    expect(cancel).not.toHaveBeenCalled();
    assertPurchaseAllowed.mockReset();

    const reason = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'x',
      { reason: 'no' },
    );
    expect(reason.status).toBe(422);
    expect(reason.body.code).toBe('CANCEL_REASON_REQUIRED');
    const noKey = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      null,
      REASON,
    );
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(
      (await post('/shipments/not-a-uuid/cancel', manager.auth, 'x', REASON))
        .status,
    ).toBe(404);

    const moving = await seedShipment('IN_TRANSIT');
    const transit = await post(
      `/shipments/${moving.shipmentId}/cancel`,
      moving.manager.auth,
      't',
      REASON,
    );
    expect(transit.status).toBe(409);
    expect(transit.body).toMatchObject({
      code: 'SHIPMENT_NOT_CANCELLABLE',
      details: { status: 'IN_TRANSIT', reason: 'IN_TRANSIT' },
    });

    const cashier = await seedUser(tenantId, [
      ['Shipment', 'read'],
      ['Shipment', 'create'],
    ]);
    expect(
      (await post(`/shipments/${shipmentId}/cancel`, cashier.auth, 'p', REASON))
        .status,
    ).toBe(403);
  });

  it('pickup: 200 PICKUP_REQUESTED with the provider folio + window; a second request → 409 PICKUP_ALREADY_REQUESTED', async () => {
    const { tenantId, shipmentId, manager, tn } = await seedShipment();
    const res = await post(
      `/shipments/${shipmentId}/pickup`,
      manager.auth,
      'p-1',
      {
        date: '2026-12-03',
        windowFrom: '12:00',
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'PICKUP_REQUESTED',
      pickup: {
        status: 'REQUESTED',
        date: '2026-12-03',
        windowFrom: '11:00',
        windowTo: '16:00',
        ref: 'PICKUP-IT-1',
      },
    });
    expect(requestPickup).toHaveBeenCalledWith({
      providerShipmentId: tn,
      trackingNumber: tn,
      date: '2026-12-03',
      windowFrom: '12:00',
      windowTo: null,
      packages: 1,
      totalWeightGrams: 2500,
    });
    const row = await db.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
    });
    expect(row).toMatchObject({
      status: 'PICKUP_REQUESTED',
      pickupStatus: 'REQUESTED',
      pickupRef: 'PICKUP-IT-1',
      pickupWindowFrom: '11:00',
      pickupWindowTo: '16:00',
    });
    expect(row.pickupDate?.toISOString().slice(0, 10)).toBe('2026-12-03');
    expect(
      await db.saleIdempotency.count({
        where: { tenantId, operation: 'shipment_pickup', status: 'SUCCEEDED' },
      }),
    ).toBe(1);
    const again = await post(
      `/shipments/${shipmentId}/pickup`,
      manager.auth,
      'p-2',
      {
        date: '2026-12-04',
      },
    );
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({
      code: 'PICKUP_ALREADY_REQUESTED',
      details: { pickupDate: '2026-12-03' },
    });
    expect(requestPickup).toHaveBeenCalledTimes(1);
  });

  it('§10.6: GET /shipments/:id and the pickup response carry pickup.rules recomputed from the label date', async () => {
    const { shipmentId, manager } = await seedShipment();
    const read = await request(server())
      .get(`/shipments/${shipmentId}`)
      .set(manager.auth as Record<string, string>);
    expect(read.status).toBe(200);
    // Label bought Wed 2026-12-02 → up to Sun 6 and at most 3 days ahead of
    // today (EP audit); the earliest day is the day after the label but
    // never before the clock of this route (pinned to NOW, Wed 2026-12-02).
    expect(read.body.pickup).toEqual({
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
    const earliest = String(read.body.pickup.rules.earliestDate);
    expect(earliest).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(earliest >= '2026-12-03').toBe(true);
    const latest = String(read.body.pickup.rules.latestDate);
    expect(latest).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(latest <= '2026-12-06').toBe(true);
    const res = await post(
      `/shipments/${shipmentId}/pickup`,
      manager.auth,
      'r-1',
      { date: '2026-12-04' },
    );
    expect(res.status).toBe(200);
    expect(res.body.pickup).toMatchObject({
      status: 'REQUESTED',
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

  it('pickup: out of the Envíos Perros rules → 422 PICKUP_DATE_OUT_OF_RANGE, nothing written; bad date → 400', async () => {
    const { tenantId, shipmentId, manager } = await seedShipment();
    const res = await post(
      `/shipments/${shipmentId}/pickup`,
      manager.auth,
      'o-1',
      {
        date: '2026-12-05',
      },
    );
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: 'PICKUP_DATE_OUT_OF_RANGE',
      details: {
        earliestDate: '2026-12-03',
        latestDate: '2026-12-05',
        windows: [
          { from: '11:00', to: '16:00' },
          { from: '12:00', to: '17:00' },
          { from: '13:00', to: '18:00' },
          { from: '14:00', to: '19:00' },
        ],
      },
    });
    expect(
      (await db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }))
        .pickupStatus,
    ).toBeNull();
    expect(
      await db.saleIdempotency.count({
        where: { tenantId, operation: 'shipment_pickup' },
      }),
    ).toBe(0);
    expect(requestPickup).not.toHaveBeenCalled();
    const bad = await post(
      `/shipments/${shipmentId}/pickup`,
      manager.auth,
      'o-2',
      {
        date: '03/12/2026',
      },
    );
    expect(bad.status).toBe(400);
  });

  it('pickup: uncertain → 202 UNKNOWN (committed); later requests → 409', async () => {
    const { shipmentId, manager } = await seedShipment();
    requestPickup.mockRejectedValueOnce(
      new ProviderActionUnknownError('timeout'),
    );
    const res = await post(
      `/shipments/${shipmentId}/pickup`,
      manager.auth,
      'k-1',
      {
        date: '2026-12-04',
      },
    );
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      status: 'PURCHASED',
      pickup: { status: 'UNKNOWN', date: '2026-12-04' },
    });
    expect(
      (
        await post(`/shipments/${shipmentId}/pickup`, manager.auth, 'k-2', {
          date: '2026-12-03',
        })
      ).status,
    ).toBe(409);
    expect(requestPickup).toHaveBeenCalledTimes(1);
  });

  const slot = (
    tenantId: string,
    operation: 'shipment_cancel' | 'shipment_pickup',
    key: string,
  ) =>
    db.saleIdempotency.findUniqueOrThrow({
      where: { tenantId_operation_key: { tenantId, operation, key } },
    });

  it('T6 verify D1: two cancels racing with different keys → exactly one provider call; the other 409 SHIPMENT_CANCEL_IN_PROGRESS (nothing taken)', async () => {
    const { tenantId, shipmentId, manager } = await seedShipment();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Never hang a broken build: the gate opens by itself after 5 s.
    const safety = setTimeout(() => release(), 5000);
    cancel.mockImplementation(async () => {
      await gate;
      return {
        kind: 'cancelled',
        refund: { status: 'PENDING', refundedCents: null },
      };
    });
    const send = (key: string) =>
      post(`/shipments/${shipmentId}/cancel`, manager.auth, key, REASON).then(
        (res) => res,
      );
    const a = send('race-a');
    const b = send('race-b');
    const first = await Promise.race([a, b]);
    release();
    clearTimeout(safety);
    const [ra, rb] = await Promise.all([a, b]);
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({
      code: 'SHIPMENT_CANCEL_IN_PROGRESS',
      details: { shipmentId },
    });
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    expect(cancel).toHaveBeenCalledTimes(1);
    // The refused request took no slot: its key stays free.
    expect(
      await db.saleIdempotency.count({
        where: { tenantId, operation: 'shipment_cancel' },
      }),
    ).toBe(1);
    expect(
      (await db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }))
        .status,
    ).toBe('CANCELLED');
  });

  it('T6 verify D1: a stale IN_FLIGHT cancel slot (crashed request, past the lease) does not block a new key', async () => {
    const { tenantId, saleId, shipmentId, manager } = await seedShipment();
    await db.shipment.update({
      where: { id: shipmentId },
      data: { status: 'CANCEL_REQUESTED', cancelFromStatus: 'PURCHASED' },
    });
    const stale = await db.saleIdempotency.create({
      data: {
        tenantId,
        operation: 'shipment_cancel',
        key: 'crashed',
        requestHash: 'h',
        status: 'IN_FLIGHT',
        saleId,
        responseJson: { shipmentId },
      },
    });
    await db.$executeRaw`
      UPDATE "sale_idempotency" SET "updatedAt" = NOW() - INTERVAL '11 minutes'
      WHERE "id" = ${stale.id}`;
    const res = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'after-crash',
      REASON,
    );
    expect(res.status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('T6 verify D1/D2: a refusal arriving after tracking already cancelled the label answers the current shipment (200), slot SUCCEEDED', async () => {
    const { tenantId, shipmentId, manager } = await seedShipment();
    cancel.mockImplementation(async () => {
      // Tracking confirms the cancel while the provider call is out.
      await db.shipment.update({
        where: { id: shipmentId },
        data: { status: 'CANCELLED' },
      });
      throw new ProviderCancelRefusedError('PROVIDER_REFUSED', 'Ya cancelada');
    });
    const res = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'lost-1',
      REASON,
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
    expect(await slot(tenantId, 'shipment_cancel', 'lost-1')).toMatchObject({
      status: 'SUCCEEDED',
      responseJson: { shipmentId },
    });
    // Replay answers without a call.
    const replay = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'lost-1',
      REASON,
    );
    expect(replay.status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('T6 verify D2: a confirmed cancel / pickup losing its compare-and-set still settles the slot SUCCEEDED', async () => {
    const c = await seedShipment();
    cancel.mockImplementation(async () => {
      await db.shipment.update({
        where: { id: c.shipmentId },
        data: { status: 'CANCELLED' },
      });
      return {
        kind: 'cancelled',
        refund: { status: 'PENDING', refundedCents: null },
      };
    });
    expect(
      (
        await post(
          `/shipments/${c.shipmentId}/cancel`,
          c.manager.auth,
          'cas-c',
          REASON,
        )
      ).status,
    ).toBe(200);
    expect(await slot(c.tenantId, 'shipment_cancel', 'cas-c')).toMatchObject({
      status: 'SUCCEEDED',
      responseJson: { shipmentId: c.shipmentId },
    });

    const p = await seedShipment();
    requestPickup.mockImplementation(async (r) => {
      await db.shipment.update({
        where: { id: p.shipmentId },
        data: { pickupStatus: 'UNKNOWN' },
      });
      return {
        ref: 'PICKUP-IT-2',
        date: r.date,
        windowFrom: null,
        windowTo: null,
      };
    });
    await post(`/shipments/${p.shipmentId}/pickup`, p.manager.auth, 'cas-p', {
      date: '2026-12-03',
    });
    expect(await slot(p.tenantId, 'shipment_pickup', 'cas-p')).toMatchObject({
      status: 'SUCCEEDED',
      responseJson: { shipmentId: p.shipmentId },
    });
  });

  it('T6 verify D4: no pickup while CANCEL_REQUESTED (409 SHIPMENT_NOT_ACTIVE); a refused cancel restores PICKUP_REQUESTED when a pickup is on record', async () => {
    const { shipmentId, manager } = await seedShipment();
    await db.shipment.update({
      where: { id: shipmentId },
      data: { pickupStatus: 'REQUESTING', pickupDate: new Date('2026-12-03') },
    });
    cancel.mockImplementation(async () => {
      // While the cancel is out, the pickup started before it is confirmed.
      await db.shipment.update({
        where: { id: shipmentId },
        data: { pickupStatus: 'REQUESTED', pickupRef: 'PICKUP-RACE' },
      });
      const pickup = await post(
        `/shipments/${shipmentId}/pickup`,
        manager.auth,
        'during-cancel',
        { date: '2026-12-04' },
      );
      expect(pickup.status).toBe(409);
      expect(pickup.body).toMatchObject({
        code: 'SHIPMENT_NOT_ACTIVE',
        details: { status: 'CANCEL_REQUESTED' },
      });
      throw new ProviderCancelRefusedError('PROVIDER_REFUSED', null);
    });
    const res = await post(
      `/shipments/${shipmentId}/cancel`,
      manager.auth,
      'refuse-pk',
      REASON,
    );
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'SHIPMENT_NOT_CANCELLABLE',
      details: { status: 'PICKUP_REQUESTED', reason: 'PROVIDER_REFUSED' },
    });
    expect(
      await db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }),
    ).toMatchObject({ status: 'PICKUP_REQUESTED', pickupStatus: 'REQUESTED' });
    expect(requestPickup).not.toHaveBeenCalled();
  });

  it('another tenant shipment → 404 on both routes', async () => {
    const mine = await seedShipment();
    const other = await seedShipment();
    expect(
      (
        await post(
          `/shipments/${other.shipmentId}/cancel`,
          mine.manager.auth,
          'z',
          REASON,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await post(
          `/shipments/${other.shipmentId}/pickup`,
          mine.manager.auth,
          'z',
          { date: '2026-12-03' },
        )
      ).status,
    ).toBe(404);
  });
});
