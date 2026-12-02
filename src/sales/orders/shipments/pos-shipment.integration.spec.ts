/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment */
/**
 * pos-orders-shipping / T4 (S5, S10) — carrier label routes against REAL
 * PostgreSQL through the real JWT → TenantContext → Permissions chain, the
 * real shipment store, migration (partial unique index, composite FKs) and
 * the shared idempotency table. The provider is a FAKE: nothing is ever
 * bought.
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
import { normalizeTestDatabaseUrl } from '../../../../test/integration/setup/test-database-url';
import { CaslAbilityFactory } from '../../../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../../auth/infrastructure/strategies/jwt.strategy';
import { DomainExceptionFilter } from '../../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { ProductionPurchaseBlockedError } from '../../../shipping/pos-quotes/domain/purchase-guard';
import {
  SHIPPING_LABEL_PURCHASERS,
  type ProviderRate,
  type PurchasedLabel,
  type PurchaseRequest,
  type ShippingLabelPurchaser,
} from '../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { POS_QUOTE_OPTIONS } from '../../../shipping/pos-quotes/shipping-pos-quotes.module';
import {
  SaleShipmentsController,
  ShipmentsController,
} from './pos-shipment.controller';
import {
  PosShipmentService,
  SHIPMENT_CLOCK,
  SHIPMENT_FILE_STORAGE,
} from './pos-shipment.service';
import { PrismaShipmentStore, SHIPMENT_STORE } from './shipment.store';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'pos-shipment-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});
const PDF = Buffer.from('%PDF-1.4 integration label');

const MANAGER: [string, string][] = [
  ['Shipment', 'read'],
  ['Shipment', 'create'],
  ['Shipment', 'manage'],
];

const OPTION = {
  optionId: 'opt_1',
  provider: 'ENVIOS_PERROS',
  carrier: 'Estafeta',
  service: 'Económica',
  etaDays: 3,
  costCents: 15000,
  insuranceCostCents: null,
  creditCents: 12000,
  customerChargeCents: 3000,
  pickup: {
    available: false,
    requiredAtPurchase: false,
    earliestDate: null,
    latestDate: null,
    weekdaysOnly: null,
    windows: null,
  },
  recommended: true,
  providerRef: {
    courier: 'Estafeta',
    service: 'Económica',
    neighborhood: 'Providencia 1a Secc',
  },
  validUntil: null,
};

function rate(costCents = 15000): ProviderRate {
  return {
    carrier: 'Estafeta',
    service: 'Económica',
    etaDays: 3,
    costCents,
    insuranceCostCents: null,
    validUntil: null,
    pickupAvailable: false,
    pickupRequiredAtPurchase: false,
    providerRef: OPTION.providerRef,
  };
}

describeDb('POS shipment routes (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const users: string[] = [];
  let tracking = 0;

  const purchase = jest.fn<Promise<PurchasedLabel>, [PurchaseRequest]>();
  const quoteAll = jest.fn<Promise<ProviderRate[]>, [unknown, AbortSignal]>();
  const assertPurchaseAllowed = jest.fn<void, []>();
  const stored = new Map<string, Buffer>();
  const provider: ShippingLabelPurchaser = {
    provider: 'ENVIOS_PERROS',
    baseUrl: 'https://staging-app.enviosperros.com/api',
    labelFormats: { purchase: ['thermal_4x6', 'letter'], reprint: 'any' },
    requiredCartaPorte: [],
    supportsInsurance: true,
    supportsPickupAtPurchase: false,
    assertPurchaseAllowed: () => assertPurchaseAllowed(),
    quoteAll: (r, s) => quoteAll(r, s),
    purchase: (r) => purchase(r),
    findPurchase: () => Promise.resolve({ kind: 'unknown' }),
    downloadLabel: () => Promise.resolve(PDF),
    downloadPolicy: null,
  };

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[pos-shipments]');
    db = new PrismaClient();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [SaleShipmentsController, ShipmentsController],
      providers: [
        PosShipmentService,
        { provide: SHIPMENT_STORE, useClass: PrismaShipmentStore },
        { provide: SHIPMENT_CLOCK, useValue: () => new Date() },
        { provide: SHIPPING_LABEL_PURCHASERS, useValue: [provider] },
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
    quoteAll.mockReset().mockResolvedValue([rate()]);
    purchase.mockReset().mockImplementation(async () => {
      // Slow enough for parallel requests to overlap.
      await new Promise((resolve) => setTimeout(resolve, 150));
      tracking += 1;
      const tn = `TN-IT-${Date.now()}-${tracking}`;
      return {
        providerShipmentId: tn,
        trackingNumber: tn,
        trackingUrl: null,
        costCents: 14800,
        insuranceCostCents: null,
        policyNumber: null,
      };
    });
  });

  const server = () => app.getHttpServer() as Server;

  async function seedUser(tenantId: string, grants: [string, string][]) {
    const userId = randomUUID();
    users.push(userId);
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@shipments.invalid`,
        name: 'Gerente',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Shipments ${userId}` },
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
      email: `${userId}@shipments.invalid`,
      tenantId,
      tenantSlug: `shp-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, auth: { Authorization: `Bearer ${token}` } };
  }

  /** A CONFIRMED, fully paid CARRIER order with its POS quote selected. */
  async function seedOrder(options: { debtCents?: number } = {}) {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Croquetas IT', slug: `shp-${tenantId}` },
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
    const debt = options.debtCents ?? 0;
    const sale = await db.sale.create({
      data: {
        tenantId,
        userId: manager.userId,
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
        totalCents: 13000,
        paidCents: 13000 - debt,
        debtCents: debt,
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
    return { tenantId, saleId: sale.id, manager };
  }

  const buy = (
    saleId: string,
    auth: object,
    key: string,
    body: object = { labelFormat: 'thermal_4x6' },
  ) =>
    request(server())
      .post(`/sales/${saleId}/shipments`)
      .set(auth as Record<string, string>)
      .set('Idempotency-Key', key)
      .send(body);

  it('buys the label: 201, PURCHASED row, event, idempotency slot, stored PDF', async () => {
    const { saleId, manager, tenantId } = await seedOrder();
    const res = await buy(saleId, manager.auth, 'key-1');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      saleId,
      provider: 'ENVIOS_PERROS',
      status: 'PURCHASED',
      quotedCostCents: 15000,
      costCents: 14800,
      labelAvailable: true,
      labelFormat: 'thermal_4x6',
    });
    const row = await db.shipment.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    expect(row).toMatchObject({
      tenantId,
      status: 'PURCHASED',
      createdByUserId: manager.userId,
    });
    expect(
      await db.shipmentTrackingEvent.count({ where: { shipmentId: row.id } }),
    ).toBe(1);
    const slot = await db.saleIdempotency.findUniqueOrThrow({
      where: {
        tenantId_operation_key: {
          tenantId,
          operation: 'shipment_purchase',
          key: 'key-1',
        },
      },
    });
    expect(slot).toMatchObject({
      status: 'SUCCEEDED',
      responseJson: { shipmentId: row.id },
    });
    expect(
      stored.has(`pos-shipments/${tenantId}/${row.id}/label-thermal_4x6.pdf`),
    ).toBe(true);
    // The sale stays PENDING (tracking is slice 5).
    expect(
      (await db.sale.findUniqueOrThrow({ where: { id: saleId } }))
        .deliveryStatus,
    ).toBe('PENDING');

    const replay = await buy(saleId, manager.auth, 'key-1');
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(row.id);
    expect(purchase).toHaveBeenCalledTimes(1);
  });

  it('two parallel purchases of the same sale (different keys) → exactly ONE provider call', async () => {
    const { saleId, manager } = await seedOrder();
    const [a, b] = await Promise.all([
      buy(saleId, manager.auth, 'par-a'),
      buy(saleId, manager.auth, 'par-b'),
    ]);
    expect(purchase).toHaveBeenCalledTimes(1);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body).toMatchObject({ code: 'SHIPMENT_ALREADY_ACTIVE' });
    expect(await db.shipment.count({ where: { saleId } })).toBe(1);
  });

  it('two parallel purchases with the SAME key → exactly ONE provider call', async () => {
    const { saleId, manager } = await seedOrder();
    const [a, b] = await Promise.all([
      buy(saleId, manager.auth, 'same'),
      buy(saleId, manager.auth, 'same'),
    ]);
    expect(purchase).toHaveBeenCalledTimes(1);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(201);
    expect([201, 409]).toContain(statuses[1]);
    expect(await db.shipment.count({ where: { saleId } })).toBe(1);
  });

  it('purchase guard: 403 PRODUCTION_PURCHASE_BLOCKED, no row, no slot, no call', async () => {
    const { saleId, manager, tenantId } = await seedOrder();
    assertPurchaseAllowed.mockImplementation(() => {
      throw new ProductionPurchaseBlockedError('ENVIOS_PERROS', 'production');
    });
    const res = await buy(saleId, manager.auth, 'blocked');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: 'PRODUCTION_PURCHASE_BLOCKED',
      details: { provider: 'ENVIOS_PERROS', environment: 'production' },
    });
    expect(await db.shipment.count({ where: { saleId } })).toBe(0);
    expect(
      await db.saleIdempotency.count({
        where: { tenantId, operation: 'shipment_purchase' },
      }),
    ).toBe(0);
    expect(quoteAll).not.toHaveBeenCalled();
    expect(purchase).not.toHaveBeenCalled();
  });

  it('balance due → 422 ORDER_BALANCE_DUE; missing key → 400; non-UUID → 404', async () => {
    const { saleId, manager } = await seedOrder({ debtCents: 500 });
    const res = await buy(saleId, manager.auth, 'debt');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: 'ORDER_BALANCE_DUE',
      details: { openDebtCents: 500 },
    });
    const noKey = await request(server())
      .post(`/sales/${saleId}/shipments`)
      .set(manager.auth)
      .send({ labelFormat: 'thermal_4x6' });
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await buy('not-a-uuid', manager.auth, 'x')).status).toBe(404);
    const badFormat = await buy(saleId, manager.auth, 'fmt', {
      labelFormat: 'a4',
    });
    expect(badFormat.status).toBe(400);
  });

  it('uncertain outcome → 202 PURCHASE_UNKNOWN; blocked until reconciled; reconcile audited', async () => {
    const { saleId, manager } = await seedOrder();
    purchase.mockRejectedValueOnce(
      new (
        await import('../../../shipping/pos-quotes/domain/shipping-label-provider.port')
      ).ProviderPurchaseUnknownError('timeout'),
    );
    const res = await buy(saleId, manager.auth, 'unk');
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('PURCHASE_UNKNOWN');
    const again = await buy(saleId, manager.auth, 'unk-2');
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({
      code: 'SHIPMENT_ALREADY_ACTIVE',
      details: { status: 'PURCHASE_UNKNOWN' },
    });

    const auto = await request(server())
      .post(`/shipments/${res.body.id}/reconcile`)
      .set(manager.auth)
      .send({});
    expect(auto.status).toBe(409);
    expect(auto.body.code).toBe('RECONCILE_RESOLUTION_REQUIRED');

    const manual = await request(server())
      .post(`/shipments/${res.body.id}/reconcile`)
      .set(manager.auth)
      .send({ resolution: 'not_purchased', reason: 'No aparece en el panel' });
    expect(manual.status).toBe(200);
    expect(manual.body).toMatchObject({
      status: 'FAILED',
      reconciliation: {
        resolution: 'not_purchased',
        reason: 'No aparece en el panel',
        userId: manager.userId,
      },
    });
    expect((await buy(saleId, manager.auth, 'unk-3')).status).toBe(201);
    expect(purchase).toHaveBeenCalledTimes(2);
  });

  it('T6 (L19-2): PURCHASE_UNKNOWN reconciled as not purchased settles its SUCCEEDED slot, so the SAME key buys again', async () => {
    const { saleId, manager, tenantId } = await seedOrder();
    purchase.mockRejectedValueOnce(
      new (
        await import('../../../shipping/pos-quotes/domain/shipping-label-provider.port')
      ).ProviderPurchaseUnknownError('timeout'),
    );
    const first = await buy(saleId, manager.auth, 'unk-same');
    expect(first.status).toBe(202);
    const slotWhere = {
      tenantId_operation_key: {
        tenantId,
        operation: 'shipment_purchase',
        key: 'unk-same',
      },
    };
    expect(
      (await db.saleIdempotency.findUniqueOrThrow({ where: slotWhere })).status,
    ).toBe('SUCCEEDED');
    // Replay before reconcile: the uncertain shipment, no provider call.
    const replay = await buy(saleId, manager.auth, 'unk-same');
    expect(replay.status).toBe(202);
    expect(purchase).toHaveBeenCalledTimes(1);

    const manual = await request(server())
      .post(`/shipments/${first.body.id}/reconcile`)
      .set(manager.auth)
      .send({ resolution: 'not_purchased', reason: 'No aparece en el panel' });
    expect(manual.status).toBe(200);
    expect(
      (await db.saleIdempotency.findUniqueOrThrow({ where: slotWhere })).status,
    ).toBe('FAILED');
    const again = await buy(saleId, manager.auth, 'unk-same');
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(first.body.id);
    expect(purchase).toHaveBeenCalledTimes(2);
  });

  it('T6 (L19-2): PURCHASE_UNKNOWN reconciled as purchased keeps the slot replaying that shipment', async () => {
    const { saleId, manager } = await seedOrder();
    purchase.mockRejectedValueOnce(
      new (
        await import('../../../shipping/pos-quotes/domain/shipping-label-provider.port')
      ).ProviderPurchaseUnknownError('timeout'),
    );
    const first = await buy(saleId, manager.auth, 'unk-bought');
    expect(first.status).toBe(202);
    const manual = await request(server())
      .post(`/shipments/${first.body.id}/reconcile`)
      .set(manager.auth)
      .send({
        resolution: 'purchased',
        trackingNumber: 'TN-RECON-1',
        reason: 'Visto en el panel',
      });
    expect(manual.status).toBe(200);
    const replay = await buy(saleId, manager.auth, 'unk-bought');
    expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({
      id: first.body.id,
      status: 'PURCHASED',
    });
    expect(purchase).toHaveBeenCalledTimes(1);
  });

  it('T4 verify D2: a request dying mid-purchase is reconciled (slot settled), and the late provider answer never overwrites it', async () => {
    const { saleId, manager, tenantId } = await seedOrder();
    let answer!: (label: PurchasedLabel) => void;
    purchase.mockImplementationOnce(
      () =>
        new Promise<PurchasedLabel>((resolve) => {
          answer = resolve;
        }),
    );
    const pending = buy(saleId, manager.auth, 'late').then((r) => r);
    for (let i = 0; i < 100 && purchase.mock.calls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(purchase).toHaveBeenCalledTimes(1);
    const shipment = await db.shipment.findFirstOrThrow({ where: { saleId } });
    expect(shipment.status).toBe('PURCHASING');
    const slotWhere = {
      tenantId_operation_key: {
        tenantId,
        operation: 'shipment_purchase',
        key: 'late',
      },
    };
    expect(
      await db.saleIdempotency.findUniqueOrThrow({ where: slotWhere }),
    ).toMatchObject({
      status: 'IN_FLIGHT',
      responseJson: { shipmentId: shipment.id },
    });
    // The request looks dead (> 10 min): the manager reconciles it.
    await db.shipment.update({
      where: { id: shipment.id },
      data: { createdAt: new Date(Date.now() - 11 * 60_000) },
    });
    const manual = await request(server())
      .post(`/shipments/${shipment.id}/reconcile`)
      .set(manager.auth)
      .send({ resolution: 'not_purchased', reason: 'No aparece en el panel' });
    expect(manual.status).toBe(200);
    expect(manual.body.status).toBe('FAILED');
    // The key is not stuck IN_FLIGHT.
    expect(
      (await db.saleIdempotency.findUniqueOrThrow({ where: slotWhere })).status,
    ).toBe('FAILED');

    answer({
      providerShipmentId: 'EP-LATE-1',
      trackingNumber: 'TN-LATE-1',
      trackingUrl: null,
      costCents: 14800,
      insuranceCostCents: null,
      policyNumber: null,
    });
    const late = await pending;
    expect(late.status).toBe(202);
    expect(late.body).toMatchObject({ id: shipment.id, status: 'FAILED' });
    const row = await db.shipment.findUniqueOrThrow({
      where: { id: shipment.id },
    });
    expect(row).toMatchObject({
      status: 'FAILED',
      trackingNumber: null,
      reconcileResolution: 'not_purchased',
    });
    const events = await db.shipmentTrackingEvent.findMany({
      where: { shipmentId: shipment.id },
    });
    expect(events.map((e) => e.description)).toEqual(
      expect.arrayContaining([expect.stringContaining('TN-LATE-1')]),
    );
    expect(
      (await db.saleIdempotency.findUniqueOrThrow({ where: slotWhere })).status,
    ).toBe('FAILED');
    // Same key may buy again (FAILED slot re-armed).
    expect((await buy(saleId, manager.auth, 'late')).status).toBe(201);
  });

  it('reads: GET /sales/:id/shipments, GET /shipments/:id, label PDF; other tenant → 404', async () => {
    const { saleId, manager } = await seedOrder();
    const bought = await buy(saleId, manager.auth, 'read-1');
    const list = await request(server())
      .get(`/sales/${saleId}/shipments`)
      .set(manager.auth);
    expect(list.status).toBe(200);
    const listed = (list.body as { shipments: Array<{ id: string }> })
      .shipments;
    expect(listed.map((s) => s.id)).toEqual([bought.body.id]);
    const one = await request(server())
      .get(`/shipments/${bought.body.id}`)
      .set(manager.auth);
    expect(one.status).toBe(200);
    expect(one.body.events).toHaveLength(1);
    const label = await request(server())
      .get(`/shipments/${bought.body.id}/label`)
      .set(manager.auth);
    expect(label.status).toBe(200);
    expect(label.headers['content-type']).toContain('application/pdf');
    const policy = await request(server())
      .get(`/shipments/${bought.body.id}/insurance-policy`)
      .set(manager.auth);
    expect(policy.status).toBe(404);
    expect(policy.body.code).toBe('POLICY_NOT_AVAILABLE');

    const other = await seedOrder();
    for (const path of [
      `/shipments/${bought.body.id}`,
      `/shipments/${bought.body.id}/label`,
      `/sales/${saleId}/shipments`,
    ]) {
      const res = await request(server()).get(path).set(other.manager.auth);
      expect(res.status).toBe(404);
    }
  });

  it('a cashier without create:Shipment cannot buy (403 guard)', async () => {
    const { saleId, tenantId } = await seedOrder();
    const cashier = await seedUser(tenantId, [['Shipment', 'read']]);
    expect((await buy(saleId, cashier.auth, 'nope')).status).toBe(403);
    const reconcile = await request(server())
      .post(`/shipments/${randomUUID()}/reconcile`)
      .set(cashier.auth)
      .send({});
    expect(reconcile.status).toBe(403);
  });

  describe('migration invariants', () => {
    const shipmentData = (
      tenantId: string,
      saleId: string,
      status: 'PURCHASING' | 'FAILED' | 'CANCELLED' | 'PURCHASE_UNKNOWN',
    ) => ({
      tenantId,
      saleId,
      provider: 'ENVIOS_PERROS' as const,
      carrier: 'Estafeta',
      service: 'Económica',
      status,
      quotedCostCents: 100,
      labelFormat: 'letter',
      cartaPorte: {},
      package: {},
      providerRef: {},
      createdByUserId: randomUUID(),
      // A cancelled label was bought: it has its tracking number (CHECK).
      trackingNumber: status === 'CANCELLED' ? `TN-${randomUUID()}` : null,
    });

    it('partial unique index: one active shipment per sale; FAILED / CANCELLED do not count', async () => {
      const { tenantId, saleId } = await seedOrder();
      await db.shipment.create({
        data: shipmentData(tenantId, saleId, 'FAILED'),
      });
      await db.shipment.create({
        data: shipmentData(tenantId, saleId, 'CANCELLED'),
      });
      await db.shipment.create({
        data: shipmentData(tenantId, saleId, 'PURCHASE_UNKNOWN'),
      });
      // And a bought label without tracking number is refused.
      await expect(
        db.shipment.create({
          data: {
            ...shipmentData(tenantId, randomUUID(), 'FAILED'),
            saleId,
            status: 'PURCHASED',
          },
        }),
      ).rejects.toThrow(/shipments_tracking_chk|shipments_one_active_per_sale/);
      await expect(
        db.shipment.create({
          data: shipmentData(tenantId, saleId, 'PURCHASING'),
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('tenant-consistent FK: a shipment cannot point at another tenant sale', async () => {
      const a = await seedOrder();
      const b = await seedOrder();
      await expect(
        db.shipment.create({
          data: shipmentData(a.tenantId, b.saleId, 'PURCHASING'),
        }),
      ).rejects.toMatchObject({ code: 'P2003' });
    });

    it('events deduplicated per shipment', async () => {
      const { tenantId, saleId } = await seedOrder();
      const shipment = await db.shipment.create({
        data: shipmentData(tenantId, saleId, 'PURCHASING'),
      });
      const event = {
        tenantId,
        shipmentId: shipment.id,
        occurredAt: new Date(),
        status: 'IN_TRANSIT',
        source: 'POLL' as const,
        dedupeHash: 'h1',
      };
      await db.shipmentTrackingEvent.create({ data: event });
      await expect(
        db.shipmentTrackingEvent.create({ data: event }),
      ).rejects.toMatchObject({
        code: 'P2002',
      });
    });
  });
});
