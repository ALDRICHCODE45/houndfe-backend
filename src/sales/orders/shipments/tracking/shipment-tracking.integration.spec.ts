/**
 * pos-orders-shipping / T5 (S6) — carrier tracking against REAL PostgreSQL:
 * the Skydropx webhook through the route-scoped RAW body parser and the real
 * HMAC check, the refresh route through JWT → TenantContext → Permissions,
 * the ingestion transaction (locks, dedupe index, monotonic status, sale
 * mapping) under concurrency, and the replica-safe poll claim. Providers are
 * FAKES: nothing is ever called.
 */
import { createHmac, randomUUID } from 'node:crypto';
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
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextGuard } from '../../../../shared/tenant/tenant-context.guard';
import { TenantRunnerService } from '../../../../shared/tenant/tenant-runner.service';
import { POS_QUOTE_OPTIONS } from '../../../../shipping/pos-quotes/shipping-pos-quotes.module';
import {
  SHIPPING_LABEL_PURCHASERS,
  SHIPPING_TRACKERS,
  type ShippingTrackingProvider,
  type TrackingLookup,
  type TrackingResult,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import {
  PosShipmentService,
  SHIPMENT_CLOCK,
  SHIPMENT_FILE_STORAGE,
} from '../pos-shipment.service';
import { PrismaShipmentStore, SHIPMENT_STORE } from '../shipment.store';
import {
  ShipmentTrackingController,
  SkydropxWebhookController,
} from './shipment-tracking.controller';
import {
  ShipmentTrackingScheduler,
  TRACKING_POLL_EVERY_MS,
  TRACKING_POLL_OPTIONS,
} from './shipment-tracking.scheduler';
import { ShipmentTrackingService } from './shipment-tracking.service';
import {
  PrismaShipmentTrackingStore,
  SHIPMENT_TRACKING_STORE,
  type ShipmentTrackingStore,
} from './shipment-tracking.store';
import {
  SKYDROPX_WEBHOOK_BODY_LIMIT_BYTES,
  SKYDROPX_WEBHOOK_OPTIONS,
  type SkydropxWebhookOptions,
} from './skydropx-webhook';
import { installSkydropxWebhookBodyParser } from './skydropx-webhook-body-parser';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'tracking-it-jwt-secret';
const WEBHOOK_SECRET = 'whsec-tracking-it';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});

const sign = (raw: string | Buffer) =>
  `HMAC ${createHmac('sha512', WEBHOOK_SECRET).update(raw).digest('hex')}`;

describeDb('POS shipment tracking (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  let service: ShipmentTrackingService;
  let scheduler: ShipmentTrackingScheduler;
  const tenants: string[] = [];
  const users: string[] = [];
  const webhookOptions: SkydropxWebhookOptions = {
    secret: WEBHOOK_SECRET,
    headerName: 'authorization',
  };
  const results = new Map<string, TrackingResult>();
  const track = jest.fn(
    async (lookup: TrackingLookup): Promise<TrackingResult> => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return (
        results.get(lookup.trackingNumber) ?? {
          events: [],
          estimatedDeliveryAt: null,
        }
      );
    },
  );
  const tracker = (
    provider: ShippingTrackingProvider['provider'],
  ): ShippingTrackingProvider => ({
    provider,
    baseUrl: 'https://sandbox.test',
    assertReadAllowed: () => undefined,
    track: (lookup) => track(lookup),
  });

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[pos-tracking]');
    db = new PrismaClient();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [ShipmentTrackingController, SkydropxWebhookController],
      providers: [
        ShipmentTrackingService,
        ShipmentTrackingScheduler,
        TenantRunnerService,
        {
          provide: SHIPMENT_TRACKING_STORE,
          useClass: PrismaShipmentTrackingStore,
        },
        { provide: SHIPMENT_STORE, useClass: PrismaShipmentStore },
        { provide: SHIPMENT_CLOCK, useValue: () => new Date() },
        // S5 (L45) — the tick's pending-label step; no purchaser here, so
        // it never resolves anything in this spec.
        PosShipmentService,
        { provide: SHIPPING_LABEL_PURCHASERS, useValue: [] },
        { provide: SHIPMENT_FILE_STORAGE, useValue: {} },
        {
          provide: POS_QUOTE_OPTIONS,
          useValue: {
            providerTimeoutMs: 2000,
            nodeEnv: 'test',
            allowProductionReads: null,
          },
        },
        {
          provide: SHIPPING_TRACKERS,
          useValue: [tracker('SKYDROPX'), tracker('ENVIOS_PERROS')],
        },
        { provide: SKYDROPX_WEBHOOK_OPTIONS, useValue: webhookOptions },
        {
          provide: TRACKING_POLL_OPTIONS,
          useValue: {
            batchSize: 50,
            maxBatches: 4,
            spacingMs: { SKYDROPX: 0, ENVIOS_PERROS: 0 },
            sleep: () => Promise.resolve(),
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
    // As main.ts: before Nest mounts its default parsers at init.
    installSkydropxWebhookBodyParser(app);
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new PrismaExceptionFilter(),
    );
    await app.init();
    service = moduleRef.get(ShipmentTrackingService);
    scheduler = moduleRef.get(ShipmentTrackingScheduler);
  });

  afterAll(async () => {
    await app?.close();
    if (db) {
      await db.shipmentTrackingEvent.deleteMany({
        where: { tenantId: { in: tenants } },
      });
      await db.shipment.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.tenant.deleteMany({ where: { id: { in: tenants } } });
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.$disconnect();
    }
  });

  beforeEach(() => {
    track.mockClear();
    results.clear();
    webhookOptions.secret = WEBHOOK_SECRET;
  });

  const server = () => app.getHttpServer() as Server;

  async function seedTenant() {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Croquetas IT', slug: `trk-${tenantId}` },
    });
    const userId = randomUUID();
    users.push(userId);
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@tracking.invalid`,
        name: 'Cajero',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Tracking ${userId}` },
    });
    const permission = await db.permission.upsert({
      where: { subject_action: { subject: 'Shipment', action: 'read' } },
      create: { subject: 'Shipment', action: 'read' },
      update: {},
    });
    await db.rolePermission.create({
      data: { roleId: role.id, permissionId: permission.id },
    });
    await db.tenantMembership.create({
      data: { tenantId, userId, roleId: role.id },
    });
    const token = jwt.sign({
      sub: userId,
      email: `${userId}@tracking.invalid`,
      tenantId,
      tenantSlug: `trk-${tenantId}`,
      isSuperAdmin: false,
    });
    return { tenantId, userId, auth: { Authorization: `Bearer ${token}` } };
  }

  /** A CONFIRMED, paid CARRIER order with a bought label. */
  async function seedShipment(
    options: {
      tenant?: Awaited<ReturnType<typeof seedTenant>>;
      provider?: 'SKYDROPX' | 'ENVIOS_PERROS';
      status?:
        | 'PURCHASED'
        | 'IN_TRANSIT'
        | 'DELIVERED'
        | 'EXCEPTION'
        | 'CANCELLED';
      saleStatus?: 'CONFIRMED' | 'CANCELED';
      deliveryStatus?: 'PENDING' | 'SHIPPED' | 'DELIVERED';
      lastTrackedAt?: Date | null;
    } = {},
  ) {
    const tenant = options.tenant ?? (await seedTenant());
    const sale = await db.sale.create({
      data: {
        tenantId: tenant.tenantId,
        userId: tenant.userId,
        status: options.saleStatus ?? 'CONFIRMED',
        confirmedAt: new Date(),
        deliveryMethod: 'CARRIER',
        fulfillmentMode: 'DELIVERY',
        deliveryStatus: options.deliveryStatus ?? 'PENDING',
        totalCents: 13000,
        paidCents: 13000,
        debtCents: 0,
      },
    });
    const tn = `TN-TRK-${randomUUID().slice(0, 12)}`;
    const providerShipmentId = `sky-${randomUUID()}`;
    const shipment = await db.shipment.create({
      data: {
        tenantId: tenant.tenantId,
        saleId: sale.id,
        provider: options.provider ?? 'SKYDROPX',
        providerShipmentId,
        carrier: 'FedEx',
        service: 'Express',
        trackingNumber: tn,
        status: options.status ?? 'PURCHASED',
        quotedCostCents: 15000,
        costCents: 14800,
        labelFormat: 'thermal_4x6',
        cartaPorte: {},
        package: {},
        providerRef: {},
        purchasedAt: new Date(),
        createdByUserId: tenant.userId,
        lastTrackedAt: options.lastTrackedAt ?? null,
      },
    });
    return { tenant, sale, shipment, tn, providerShipmentId };
  }

  const webhookBody = (
    providerShipmentId: string,
    tn: string,
    status: string,
    description = `evento ${status}`,
  ) =>
    JSON.stringify({
      data: {
        id: `pkg-${randomUUID()}`,
        type: 'packages',
        attributes: {
          status,
          tracking_number: tn,
          tracking_url_provider: `https://fedex.example.test/${tn}`,
          label_url: '',
          event_description: description,
          returned: false,
          returned_status: null,
        },
        relationships: {
          shipment: { data: { id: providerShipmentId, type: 'shipments' } },
        },
      },
      // Never trusted:
      tenantId: randomUUID(),
    });

  const postWebhook = (raw: string, signature?: string) => {
    const call = request(server())
      .post('/webhooks/skydropx')
      .set('Content-Type', 'application/json');
    if (signature !== undefined) call.set('Authorization', signature);
    return call.send(raw);
  };

  const state = async (shipmentId: string, saleId: string) => {
    const [shipment, sale, events] = await Promise.all([
      db.shipment.findUniqueOrThrow({ where: { id: shipmentId } }),
      db.sale.findUniqueOrThrow({ where: { id: saleId } }),
      db.shipmentTrackingEvent.findMany({
        where: { shipmentId },
        orderBy: { occurredAt: 'asc' },
      }),
    ]);
    return { shipment, sale, events };
  };

  describe('POST /webhooks/skydropx (HMAC over the raw body)', () => {
    it('valid signature → 200, event stored (WEBHOOK), shipment IN_TRANSIT, sale SHIPPED with carrier data; replay is idempotent', async () => {
      const s = await seedShipment();
      const raw = webhookBody(s.providerShipmentId, s.tn, 'in_transit');
      const first = await postWebhook(raw, sign(raw));
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ received: true });
      // Skydropx retries (same bytes): no second event, no change.
      const replay = await postWebhook(raw, sign(raw));
      expect(replay.status).toBe(200);
      const after = await state(s.shipment.id, s.sale.id);
      expect(after.events).toHaveLength(1);
      expect(after.events[0]).toMatchObject({
        tenantId: s.tenant.tenantId,
        status: 'IN_TRANSIT',
        rawStatus: 'in_transit',
        description: 'evento in_transit',
        source: 'WEBHOOK',
      });
      expect(after.shipment.status).toBe('IN_TRANSIT');
      expect(after.sale).toMatchObject({
        deliveryStatus: 'SHIPPED',
        carrierName: 'FedEx',
        trackingRef: s.tn,
      });
    });

    it('the signature is checked on the EXACT bytes (re-serialized JSON fails) → 401, nothing written', async () => {
      const s = await seedShipment();
      const raw = webhookBody(s.providerShipmentId, s.tn, 'delivered');
      const reformatted = JSON.stringify(JSON.parse(raw), null, 2);
      for (const response of [
        await postWebhook(reformatted, sign(raw)),
        await postWebhook(raw),
        await postWebhook(raw, 'HMAC 00'),
        await postWebhook(raw, `Bearer ${WEBHOOK_SECRET}`),
      ]) {
        expect(response.status).toBe(401);
        expect(response.body).toEqual({
          statusCode: 401,
          message: 'Unauthorized',
        });
      }
      const after = await state(s.shipment.id, s.sale.id);
      expect(after.events).toHaveLength(0);
      expect(after.shipment.status).toBe('PURCHASED');
    });

    it('unknown shipment → 200 ignored; a body over 256 KB → 413; no secret → 404', async () => {
      const raw = webhookBody(`sky-${randomUUID()}`, 'TN-NOPE', 'delivered');
      const unknown = await postWebhook(raw, sign(raw));
      expect(unknown.status).toBe(200);
      expect(unknown.body).toEqual({ received: true });

      const huge = `{"pad":"${'x'.repeat(SKYDROPX_WEBHOOK_BODY_LIMIT_BYTES)}"}`;
      const tooLarge = await postWebhook(huge, sign(huge));
      expect(tooLarge.status).toBe(413);

      webhookOptions.secret = null;
      const disabled = await postWebhook(raw, sign(raw));
      expect(disabled.status).toBe(404);
    });

    it('resolves by tracking number too, and always in the shipment tenant (payload tenant ignored)', async () => {
      const s = await seedShipment();
      const raw = webhookBody(`sky-unknown-${randomUUID()}`, s.tn, 'delivered');
      expect((await postWebhook(raw, sign(raw))).status).toBe(200);
      const after = await state(s.shipment.id, s.sale.id);
      expect(after.shipment.status).toBe('DELIVERED');
      expect(after.events[0].tenantId).toBe(s.tenant.tenantId);
      expect(after.sale.deliveryStatus).toBe('DELIVERED');
    });
  });

  describe('sale mapping (§5.1)', () => {
    const at = (iso: string) => new Date(iso);
    const ev = (status: string, raw: string, iso: string) => ({
      occurredAt: at(iso),
      status: status as never,
      rawStatus: raw,
      description: raw,
      location: 'CDMX',
    });

    it('IN_TRANSIT → SHIPPED (+ estimate); DELIVERED → DELIVERED; terminal never moves back', async () => {
      const s = await seedShipment({ provider: 'ENVIOS_PERROS' });
      const tenant = s.tenant.tenantId;
      const runner = app.get(TenantRunnerService);
      const ingest = (
        events: ReturnType<typeof ev>[],
        eta: Date | null = null,
      ) =>
        runner.runWithTenant(tenant, () =>
          service.ingest(
            s.shipment.id,
            { events, estimatedDeliveryAt: eta },
            'POLL',
          ),
        );

      await ingest(
        [ev('IN_TRANSIT', 'traveling', '2026-12-02T10:00:00Z')],
        at('2026-12-05T00:00:00Z'),
      );
      let now = await state(s.shipment.id, s.sale.id);
      expect(now.shipment.status).toBe('IN_TRANSIT');
      expect(now.sale).toMatchObject({
        deliveryStatus: 'SHIPPED',
        carrierName: 'FedEx',
        trackingRef: s.tn,
        estimatedDeliveryAt: at('2026-12-05T00:00:00Z'),
      });

      await ingest([ev('DELIVERED', 'delivered', '2026-12-03T10:00:00Z')]);
      now = await state(s.shipment.id, s.sale.id);
      expect(now.shipment.status).toBe('DELIVERED');
      expect(now.sale.deliveryStatus).toBe('DELIVERED');

      // A late «in transit» / exception never reopens it; events are kept.
      await ingest([
        ev('EXCEPTION', 'attempted', '2026-12-04T10:00:00Z'),
        ev('IN_TRANSIT', 'traveling', '2026-12-04T11:00:00Z'),
      ]);
      now = await state(s.shipment.id, s.sale.id);
      expect(now.shipment.status).toBe('DELIVERED');
      expect(now.sale.deliveryStatus).toBe('DELIVERED');
      expect(now.events).toHaveLength(4);
    });

    it('RETURNED → sale back to PENDING; unknown raw status keeps the status and stores rawStatus', async () => {
      const s = await seedShipment({
        provider: 'ENVIOS_PERROS',
        status: 'IN_TRANSIT',
        deliveryStatus: 'SHIPPED',
      });
      const runner = app.get(TenantRunnerService);
      await runner.runWithTenant(s.tenant.tenantId, () =>
        service.ingest(
          s.shipment.id,
          {
            events: [
              {
                occurredAt: at('2026-12-02T10:00:00Z'),
                status: null,
                rawStatus: 'teleported',
                description: null,
                location: null,
              },
            ],
            estimatedDeliveryAt: null,
          },
          'POLL',
        ),
      );
      let now = await state(s.shipment.id, s.sale.id);
      expect(now.shipment.status).toBe('IN_TRANSIT');
      expect(now.events[0]).toMatchObject({
        status: 'IN_TRANSIT',
        rawStatus: 'teleported',
      });
      await runner.runWithTenant(s.tenant.tenantId, () =>
        service.ingest(
          s.shipment.id,
          {
            events: [ev('RETURNED', 'return', '2026-12-03T10:00:00Z')],
            estimatedDeliveryAt: null,
          },
          'POLL',
        ),
      );
      now = await state(s.shipment.id, s.sale.id);
      expect(now.shipment.status).toBe('RETURNED');
      expect(now.sale.deliveryStatus).toBe('PENDING');
    });

    it('a late event of an old CANCELLED shipment never touches the sale of its newer active shipment; terminal shipments with no status change never touch the sale', async () => {
      // Shipment A cancelled, the order bought B, B is in transit.
      const a = await seedShipment({
        status: 'CANCELLED',
        deliveryStatus: 'SHIPPED',
      });
      const tenant = a.tenant.tenantId;
      const bTn = `TN-TRK-${randomUUID().slice(0, 12)}`;
      const b = await db.shipment.create({
        data: {
          tenantId: tenant,
          saleId: a.sale.id,
          provider: 'SKYDROPX',
          providerShipmentId: `sky-${randomUUID()}`,
          carrier: 'DHL',
          service: 'Express',
          trackingNumber: bTn,
          status: 'IN_TRANSIT',
          quotedCostCents: 15000,
          costCents: 14800,
          labelFormat: 'thermal_4x6',
          cartaPorte: {},
          package: {},
          providerRef: {},
          purchasedAt: new Date(),
          createdByUserId: a.tenant.userId,
        },
      });
      await db.sale.update({
        where: { id: a.sale.id },
        data: { carrierName: 'DHL', trackingRef: bTn },
      });
      const runner = app.get(TenantRunnerService);
      const ingest = (
        shipmentId: string,
        events: ReturnType<typeof ev>[],
        eta: Date | null = null,
      ) =>
        runner.runWithTenant(tenant, () =>
          service.ingest(
            shipmentId,
            { events, estimatedDeliveryAt: eta },
            'POLL',
          ),
        );

      // New events for A (a late «cancelled» and a stray movement).
      const outcome = await ingest(a.shipment.id, [
        ev('CANCELLED', 'canceled', '2026-12-02T18:00:00Z'),
        ev('IN_TRANSIT', 'traveling', '2026-12-02T19:00:00Z'),
      ]);
      expect(outcome).toMatchObject({ inserted: 2, status: 'CANCELLED' });
      let now = await state(a.shipment.id, a.sale.id);
      expect(now.shipment.status).toBe('CANCELLED');
      expect(now.events).toHaveLength(2);
      expect(now.sale).toMatchObject({
        deliveryStatus: 'SHIPPED',
        carrierName: 'DHL',
        trackingRef: bTn,
      });

      // The webhook path too (late Skydropx retry of A's cancellation).
      const raw = webhookBody(a.providerShipmentId, a.tn, 'canceled');
      expect((await postWebhook(raw, sign(raw))).status).toBe(200);
      now = await state(a.shipment.id, a.sale.id);
      expect(now.sale.deliveryStatus).toBe('SHIPPED');

      // B still drives the sale: a new movement with a new estimate (same
      // shipment status) refreshes the estimate; DELIVERED is applied.
      await ingest(
        b.id,
        [ev('IN_TRANSIT', 'in_transit', '2026-12-02T20:00:00Z')],
        at('2026-12-06T00:00:00Z'),
      );
      now = await state(b.id, a.sale.id);
      expect(now.sale).toMatchObject({
        deliveryStatus: 'SHIPPED',
        estimatedDeliveryAt: at('2026-12-06T00:00:00Z'),
      });
      await ingest(b.id, [
        ev('DELIVERED', 'delivered', '2026-12-03T10:00:00Z'),
      ]);
      now = await state(b.id, a.sale.id);
      expect(now.sale.deliveryStatus).toBe('DELIVERED');
    });

    it('T6 verify D3: CANCEL_REQUESTED → CANCELLED by tracking stamps cancelledAt and refund PENDING (never overwriting a known refund)', async () => {
      const s = await seedShipment({ deliveryStatus: 'PENDING' });
      await db.shipment.update({
        where: { id: s.shipment.id },
        data: {
          status: 'CANCEL_REQUESTED',
          cancelFromStatus: 'PURCHASED',
          cancelRequestedAt: at('2026-12-02T17:00:00Z'),
        },
      });
      const runner = app.get(TenantRunnerService);
      const outcome = await runner.runWithTenant(s.tenant.tenantId, () =>
        service.ingest(
          s.shipment.id,
          {
            events: [ev('CANCELLED', 'canceled', '2026-12-02T18:00:00Z')],
            estimatedDeliveryAt: null,
          },
          'POLL',
        ),
      );
      expect(outcome).toMatchObject({ status: 'CANCELLED' });
      const row = await db.shipment.findUniqueOrThrow({
        where: { id: s.shipment.id },
      });
      expect(row.status).toBe('CANCELLED');
      expect(row.cancelledAt).not.toBeNull();
      expect(row.refundStatus).toBe('PENDING');

      // A refund already known (provider «pending» review answered
      // REFUNDED elsewhere) and a cancelledAt already stamped are kept.
      const k = await seedShipment();
      const stamped = at('2026-12-02T17:30:00Z');
      await db.shipment.update({
        where: { id: k.shipment.id },
        data: {
          status: 'CANCEL_REQUESTED',
          cancelFromStatus: 'PURCHASED',
          refundStatus: 'REFUNDED',
          cancelledAt: stamped,
        },
      });
      await runner.runWithTenant(k.tenant.tenantId, () =>
        service.ingest(
          k.shipment.id,
          {
            events: [ev('CANCELLED', 'canceled', '2026-12-02T18:00:00Z')],
            estimatedDeliveryAt: null,
          },
          'POLL',
        ),
      );
      expect(
        await db.shipment.findUniqueOrThrow({ where: { id: k.shipment.id } }),
      ).toMatchObject({
        status: 'CANCELLED',
        refundStatus: 'REFUNDED',
        cancelledAt: stamped,
      });
    });

    it('a RETURNED shipment receiving more events leaves a sale that was moved on unchanged', async () => {
      const s = await seedShipment({
        provider: 'ENVIOS_PERROS',
        status: 'IN_TRANSIT',
        deliveryStatus: 'SHIPPED',
      });
      const runner = app.get(TenantRunnerService);
      const ingest = (events: ReturnType<typeof ev>[]) =>
        runner.runWithTenant(s.tenant.tenantId, () =>
          service.ingest(
            s.shipment.id,
            { events, estimatedDeliveryAt: null },
            'POLL',
          ),
        );
      await ingest([ev('RETURNED', 'return', '2026-12-02T10:00:00Z')]);
      expect((await state(s.shipment.id, s.sale.id)).sale.deliveryStatus).toBe(
        'PENDING',
      );
      // Someone marks the sale shipped again by other means; a later
      // «return» scan of the already RETURNED shipment changes nothing.
      await db.sale.update({
        where: { id: s.sale.id },
        data: { deliveryStatus: 'SHIPPED' },
      });
      const outcome = await ingest([
        ev('RETURNED', 'return', '2026-12-03T10:00:00Z'),
      ]);
      expect(outcome).toMatchObject({
        inserted: 1,
        status: 'RETURNED',
        saleDeliveryStatus: null,
      });
      expect((await state(s.shipment.id, s.sale.id)).sale.deliveryStatus).toBe(
        'SHIPPED',
      );
    });

    it('a cancelled sale is never touched (the shipment still records its events)', async () => {
      const s = await seedShipment({ saleStatus: 'CANCELED' });
      const raw = webhookBody(s.providerShipmentId, s.tn, 'delivered');
      expect((await postWebhook(raw, sign(raw))).status).toBe(200);
      const now = await state(s.shipment.id, s.sale.id);
      expect(now.shipment.status).toBe('DELIVERED');
      expect(now.sale.deliveryStatus).toBe('PENDING');
      expect(now.sale.carrierName).toBeNull();
    });
  });

  describe('concurrency: webhook + poll', () => {
    it('no lost update: a DELIVERED webhook racing an IN_TRANSIT poll always ends DELIVERED (shipment and sale)', async () => {
      for (let round = 0; round < 4; round++) {
        const s = await seedShipment();
        results.set(s.tn, {
          events: [
            {
              occurredAt: new Date('2026-12-02T10:00:00Z'),
              status: 'IN_TRANSIT',
              rawStatus: 'in_transit',
              description: 'En tránsito',
              location: 'CDMX',
            },
            {
              occurredAt: new Date('2026-12-02T12:00:00Z'),
              status: 'OUT_FOR_DELIVERY',
              rawStatus: 'last_mile',
              description: 'En ruta',
              location: 'GDL',
            },
          ],
          estimatedDeliveryAt: null,
        });
        const raw = webhookBody(
          s.providerShipmentId,
          s.tn,
          'delivered',
          'Entregado',
        );
        const runner = app.get(TenantRunnerService);
        const [hook] = await Promise.all([
          postWebhook(raw, sign(raw)),
          runner.runWithTenant(s.tenant.tenantId, () =>
            service.pollShipment(s.shipment.id),
          ),
        ]);
        expect(hook.status).toBe(200);
        const now = await state(s.shipment.id, s.sale.id);
        expect(now.shipment.status).toBe('DELIVERED');
        expect(now.sale.deliveryStatus).toBe('DELIVERED');
        expect(now.events.map((e) => e.rawStatus).sort()).toEqual([
          'delivered',
          'in_transit',
          'last_mile',
        ]);
      }
    });

    it('the same event delivered concurrently (webhook retries / poll overlap) is stored once', async () => {
      const s = await seedShipment();
      const raw = webhookBody(s.providerShipmentId, s.tn, 'in_transit');
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => postWebhook(raw, sign(raw))),
      );
      expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      const now = await state(s.shipment.id, s.sale.id);
      expect(now.events).toHaveLength(1);
      expect(now.shipment.status).toBe('IN_TRANSIT');
    });
  });

  describe('POST /shipments/:id/tracking/refresh', () => {
    it('pulls now and returns the view with events; a second call within a minute → 429 + Retry-After', async () => {
      const s = await seedShipment({ provider: 'ENVIOS_PERROS' });
      results.set(s.tn, {
        events: [
          {
            occurredAt: new Date('2026-12-02T10:00:00Z'),
            status: 'IN_TRANSIT',
            rawStatus: 'documented',
            description: 'La paquetería ha recibido el envío',
            location: 'Ciudad de México',
          },
        ],
        estimatedDeliveryAt: null,
      });
      const first = await request(server())
        .post(`/shipments/${s.shipment.id}/tracking/refresh`)
        .set(s.tenant.auth);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        id: s.shipment.id,
        status: 'IN_TRANSIT',
        lastEvent: {
          status: 'IN_TRANSIT',
          description: 'La paquetería ha recibido el envío',
        },
        events: [
          expect.objectContaining({
            source: 'POLL',
            location: 'Ciudad de México',
          }),
        ],
      });
      // T6 (FE) — the last provider pull, exposed in the view.
      const pulled = await db.shipment.findUniqueOrThrow({
        where: { id: s.shipment.id },
      });
      expect((first.body as { lastTrackedAt: unknown }).lastTrackedAt).toBe(
        pulled.lastTrackedAt!.toISOString(),
      );
      const second = await request(server())
        .post(`/shipments/${s.shipment.id}/tracking/refresh`)
        .set(s.tenant.auth);
      expect(second.status).toBe(429);
      expect(second.body).toMatchObject({ code: 'TRACKING_REFRESH_TOO_SOON' });
      const retryAfter = Number(second.headers['retry-after']);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(60);
      expect(track).toHaveBeenCalledTimes(1);
      const sale = await db.sale.findUniqueOrThrow({
        where: { id: s.sale.id },
      });
      expect(sale.deliveryStatus).toBe('SHIPPED');
    });

    it('another tenant / unknown / non-UUID → 404; delivered → 409 SHIPMENT_NOT_TRACKABLE; no JWT → 401', async () => {
      const s = await seedShipment();
      const other = await seedTenant();
      const delivered = await seedShipment({
        tenant: s.tenant,
        status: 'DELIVERED',
      });
      const call = (id: string, auth?: Record<string, string>) => {
        const r = request(server()).post(`/shipments/${id}/tracking/refresh`);
        if (auth) r.set(auth);
        return r;
      };
      expect((await call(s.shipment.id, other.auth)).status).toBe(404);
      expect((await call(randomUUID(), s.tenant.auth)).status).toBe(404);
      expect((await call('nope', s.tenant.auth)).body).toMatchObject({
        code: 'SHIPMENT_NOT_FOUND',
      });
      const notTrackable = await call(delivered.shipment.id, s.tenant.auth);
      expect(notTrackable.status).toBe(409);
      expect(notTrackable.body).toMatchObject({
        code: 'SHIPMENT_NOT_TRACKABLE',
        details: { status: 'DELIVERED' },
      });
      expect((await call(s.shipment.id)).status).toBe(401);
      expect(track).not.toHaveBeenCalled();
    });
  });

  describe('poller', () => {
    it('the due query can use the partial index shipments_tracking_due_idx (EXPLAIN of the exact SQL)', async () => {
      const prisma = app.get(PrismaService);
      const spy = jest.spyOn(prisma, '$queryRaw');
      let captured: Prisma.Sql | undefined;
      try {
        await app
          .get<ShipmentTrackingStore>(SHIPMENT_TRACKING_STORE)
          .findDue(['SKYDROPX', 'ENVIOS_PERROS'], new Date(), 50);
        const [strings, ...values] = spy.mock.calls[0] as unknown as [
          TemplateStringsArray,
          ...unknown[],
        ];
        captured = Prisma.sql(strings, ...values);
      } finally {
        spy.mockRestore();
      }
      // Tiny test tables make the planner pick anything: forbid seq / bitmap
      // scans and sorts, so only an index matching BOTH the predicate and
      // the ORDER BY is cheap — the plan then shows whether the partial index
      // is USABLE for this exact SQL.
      const explain = (sql: Prisma.Sql) =>
        db.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
          await tx.$executeRawUnsafe('SET LOCAL enable_bitmapscan = off');
          await tx.$executeRawUnsafe('SET LOCAL enable_sort = off');
          const rows = await tx.$queryRaw<Array<{ 'QUERY PLAN': string }>>(
            Prisma.sql`EXPLAIN ${sql}`,
          );
          return rows.map((row) => row['QUERY PLAN']).join('\n');
        });
      const due = captured;
      expect(await explain(due)).toContain('shipments_tracking_due_idx');
      // Control: the old `::text` cast makes the same query miss the index.
      const casted = Prisma.sql(
        due.strings.map((part) =>
          part.replace('"status" IN (', '"status"::text IN ('),
        ),
        ...due.values,
      );
      expect(casted.sql).toContain('"status"::text IN (');
      expect(await explain(casted)).not.toContain('shipments_tracking_due_idx');
    });

    it('two replicas ticking at once pull each due shipment exactly once; fresh / terminal ones are skipped', async () => {
      const due = await seedShipment({ provider: 'ENVIOS_PERROS' });
      const stale = await seedShipment({
        lastTrackedAt: new Date(Date.now() - TRACKING_POLL_EVERY_MS - 60_000),
      });
      const fresh = await seedShipment({ lastTrackedAt: new Date() });
      const delivered = await seedShipment({ status: 'DELIVERED' });
      const now = new Date();
      await Promise.all([scheduler.tick(now), scheduler.tick(now)]);
      const pulled = track.mock.calls.map(([lookup]) => lookup.trackingNumber);
      const count = (tn: string) => pulled.filter((x) => x === tn).length;
      expect(count(due.tn)).toBe(1);
      expect(count(stale.tn)).toBe(1);
      expect(count(fresh.tn)).toBe(0);
      expect(count(delivered.tn)).toBe(0);
      const claimed = await db.shipment.findUniqueOrThrow({
        where: { id: due.shipment.id },
      });
      expect(claimed.lastTrackedAt?.getTime()).toBe(now.getTime());
      // A restart right after does not pull again.
      track.mockClear();
      await scheduler.tick(new Date(now.getTime() + 60_000));
      expect(
        track.mock.calls.filter(([l]) =>
          [due.tn, stale.tn].includes(l.trackingNumber),
        ),
      ).toHaveLength(0);
    });
  });
});
