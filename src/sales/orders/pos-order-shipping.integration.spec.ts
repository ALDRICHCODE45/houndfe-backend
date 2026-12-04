/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment */
/**
 * pos-orders-shipping / T2 (S1, S3, S3b, S8, S10) — «Pasar a pedido» routes
 * against REAL PostgreSQL through the real JWT → TenantContext → Permissions
 * chain (CASL reading RolePermission rows), the real sale repository,
 * packaging, zones and migration CHECKs. Providers are fakes: no provider is
 * ever called.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import { normalizeTestDatabaseUrl } from '../../../test/integration/setup/test-database-url';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../auth/infrastructure/strategies/jwt.strategy';
import { DELIVERY_ZONE_REPOSITORY } from '../../delivery-zones/domain/delivery-zone.repository';
import { PrismaDeliveryZoneRepository } from '../../delivery-zones/infrastructure/prisma-delivery-zone.repository';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { ProductPackagingService } from '../../shipping/packaging/application/product-packaging.service';
import { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import {
  SHIPPING_LABEL_PROVIDERS,
  type ProviderRate,
  type ShippingLabelProvider,
} from '../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { POS_QUOTE_OPTIONS } from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import { DEFAULT_SHIPPING_CREDIT_RULE } from '../../shipping/quotes/domain/shipping-credit';
import { SHIPPING_QUOTES_CONFIG } from '../../shipping/quotes/shipping-quotes.config';
import { ShippingSupportPolicyService } from '../../shipping/support/application/shipping-support-policy.service';
import { SALE_REPOSITORY } from '../domain/sale.repository';
import { PrismaSaleRepository } from '../infrastructure/prisma-sale.repository';
import { PosOrderShippingController } from './pos-order-shipping.controller';
import {
  POS_ORDER_CLOCK,
  PosOrderShippingService,
} from './pos-order-shipping.service';
import { POS_ORDER_STORE, PrismaPosOrderStore } from './pos-order.store';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'pos-order-shipping-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});

const DEST = {
  zipCode: '44630',
  state: 'Jalisco',
  municipality: 'Guadalajara',
  neighborhood: 'Providencia 1a Secc',
};

const CASHIER: [string, string][] = [
  ['Sale', 'update'],
  ['Shipment', 'read'],
];
const MANAGER: [string, string][] = [...CASHIER, ['ShippingCharge', 'update']];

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
    providerRef: {
      courier: 'Estafeta',
      service: 'Económica',
      neighborhood: DEST.neighborhood,
    },
    ...partial,
  };
}

describeDb('POS order shipping routes (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const users: string[] = [];

  const skydropx = jest.fn<Promise<ProviderRate[]>, [unknown, AbortSignal]>();
  const enviosPerros = jest.fn<
    Promise<ProviderRate[]>,
    [unknown, AbortSignal]
  >();
  const events = { emit: jest.fn<boolean, [string, unknown]>() };
  const providers: ShippingLabelProvider[] = [
    {
      provider: 'SKYDROPX',
      baseUrl: 'https://sb-pro.skydropx.com',
      quoteAll: (r, s) => skydropx(r, s),
    },
    {
      provider: 'ENVIOS_PERROS',
      baseUrl: 'https://staging-app.enviosperros.com/api',
      quoteAll: (r, s) => enviosPerros(r, s),
    },
  ];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[pos-order-shipping]');
    db = new PrismaClient();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [PosOrderShippingController],
      providers: [
        PosOrderShippingService,
        // shipping-support-policy / T1 — the support policy of the quotes.
        ShippingSupportPolicyService,
        { provide: POS_ORDER_STORE, useClass: PrismaPosOrderStore },
        { provide: POS_ORDER_CLOCK, useValue: () => new Date() },
        { provide: SALE_REPOSITORY, useClass: PrismaSaleRepository },
        {
          provide: DELIVERY_ZONE_REPOSITORY,
          useClass: PrismaDeliveryZoneRepository,
        },
        ProductPackagingService,
        ShippingSettingsService,
        {
          provide: SHIPPING_QUOTES_CONFIG,
          useValue: {
            ttlMinutes: 30,
            carrierTimeoutMs: 2000,
            credit: DEFAULT_SHIPPING_CREDIT_RULE,
            fakeCarrierEnabled: false,
            isProduction: false,
          },
        },
        { provide: SHIPPING_LABEL_PROVIDERS, useValue: providers },
        { provide: EventEmitter2, useValue: events },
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
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  beforeEach(() => {
    events.emit.mockReset();
    skydropx.mockReset().mockResolvedValue([
      rate({
        carrier: 'FedEx',
        service: 'Express',
        costCents: 30000,
        etaDays: 1,
        insuranceCostCents: null,
        providerRef: { rateId: 'r1' },
      }),
    ]);
    enviosPerros.mockReset().mockResolvedValue([rate()]);
  });

  async function seedUser(tenantId: string, grants: [string, string][]) {
    const userId = randomUUID();
    users.push(userId);
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@orders.invalid`,
        name: 'Cajero',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Orders ${userId}` },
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
      email: `${userId}@orders.invalid`,
      tenantId,
      tenantSlug: `ord-${tenantId}`,
      isSuperAdmin: false,
    });
    return { userId, auth: { Authorization: `Bearer ${token}` } };
  }

  async function seed(
    options: {
      zone?: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY' | 'DENIED' | null;
      packaging?: boolean;
      boxes?: boolean;
      origin?: boolean;
      customer?: boolean;
      address?: Partial<typeof DEST> | false;
      status?: 'DRAFT' | 'CONFIRMED';
    } = {},
  ) {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Orders IT', slug: `ord-${tenantId}` },
    });
    const cashier = await seedUser(tenantId, CASHIER);
    const manager = await seedUser(tenantId, MANAGER);
    const productId = randomUUID();
    await db.product.create({
      data: { id: productId, tenantId, name: 'Croquetas', useStock: false },
    });
    if (options.packaging !== false) {
      await db.productPackaging.create({
        data: {
          productId,
          tenantId,
          weightG: 450,
          lengthCm: 20,
          widthCm: 12,
          heightCm: 8,
        },
      });
    }
    if (options.boxes !== false) {
      await db.shippingBox.create({
        data: {
          tenantId,
          name: 'Caja mediana',
          innerLengthCm: 40,
          innerWidthCm: 30,
          innerHeightCm: 30,
          weightG: 300,
          maxContentWeightG: 20000,
        },
      });
    }
    if (options.origin !== false) {
      await db.shippingOrigin.create({
        data: {
          tenantId,
          addressLine1: 'Av. Juárez 123',
          neighborhood: 'Centro',
          municipality: 'Cuauhtémoc',
          state: 'Ciudad de México',
          postalCode: '06000',
          contactPhone: '5512345678',
        },
      });
    }
    if (options.zone !== null) {
      await db.deliveryZone.create({
        data: {
          tenantId,
          zipCode: DEST.zipCode,
          type: options.zone ?? 'CARRIER_ONLY',
          surchargeCents: options.zone === 'SURCHARGE' ? 9000 : null,
          etaDays:
            options.zone === 'FREE' || options.zone === 'SURCHARGE' ? 1 : null,
          isActive: true,
          approvedById: randomUUID(),
          approvedByDisplayName: 'Gerente',
          approvedAt: new Date(),
        },
      });
    }
    let customerId: string | null = null;
    let addressId: string | null = null;
    if (options.customer !== false) {
      customerId = randomUUID();
      await db.customer.create({
        data: { id: customerId, tenantId, firstName: 'Ana' },
      });
      if (options.address !== false) {
        const address = await db.customerAddress.create({
          data: {
            tenantId,
            customerId,
            street: 'Calle 1',
            ...DEST,
            ...(options.address ?? {}),
          },
        });
        addressId = address.id;
      }
    }
    const saleId = randomUUID();
    await db.sale.create({
      data: {
        id: saleId,
        tenantId,
        userId: cashier.userId,
        customerId,
        status: options.status ?? 'DRAFT',
        items: {
          create: [
            {
              tenantId,
              productId,
              productName: 'Croquetas',
              quantity: 2,
              unitPriceCents: 60000,
            },
          ],
        },
      },
    });
    return {
      tenantId,
      saleId,
      productId,
      customerId,
      addressId,
      cashier,
      manager,
    };
  }

  const http = () => request(app.getHttpServer() as Server);
  const fulfillment = (s: { saleId: string }, auth: object, body: object) =>
    http().put(`/sales/${s.saleId}/fulfillment`).set(auth).send(body);
  const quote = (s: { saleId: string }, auth: object, body: object = {}) =>
    http().post(`/sales/${s.saleId}/shipping-quotes`).set(auth).send(body);
  const select = (s: { saleId: string }, auth: object, body: object) =>
    http().put(`/sales/${s.saleId}/shipping-selection`).set(auth).send(body);
  const charge = (s: { saleId: string }, auth: object, body: object) =>
    http().put(`/sales/${s.saleId}/shipping-charge`).set(auth).send(body);

  it('full flow: fulfillment → quote → selection → manager adjustment, audited, totals untouched', async () => {
    const s = await seed();
    const f = await fulfillment(s, s.cashier.auth, {
      method: 'CARRIER',
    }).expect(200);
    expect(f.body).toMatchObject({
      saleId: s.saleId,
      deliveryMethod: 'CARRIER',
      fulfillmentMode: 'DELIVERY',
      shippingAddressId: s.addressId,
      destination: DEST,
      zoneStatus: 'CARRIER_ONLY',
      allowedMethods: ['CARRIER', 'STORE_PICKUP'],
    });

    const q = await quote(s, s.cashier.auth, {
      declaredValueCents: 120000,
    }).expect(201);
    expect(q.body).toMatchObject({
      quoteId: expect.stringMatching(/^shq_[A-Za-z0-9_-]{43}$/),
      zoneStatus: 'CARRIER_ONLY',
      ownRoute: null,
      package: {
        source: 'BOX',
        boxName: 'Caja mediana',
        lengthCm: 40,
        widthCm: 30,
        heightCm: 30,
        weightGrams: 1200,
      },
      unavailableProviders: [],
    });
    expect(q.body.options).toEqual([
      expect.objectContaining({
        optionId: 'opt_1',
        provider: 'ENVIOS_PERROS',
        carrier: 'Estafeta',
        costCents: 15000,
        creditCents: 15000,
        customerChargeCents: 0,
        recommended: true,
      }),
      expect.objectContaining({
        optionId: 'opt_2',
        provider: 'SKYDROPX',
        carrier: 'FedEx',
        creditCents: 24000,
        customerChargeCents: 6000,
        recommended: false,
      }),
    ]);
    expect(enviosPerros.mock.calls[0][0]).toMatchObject({
      destination: {
        postalCode: DEST.zipCode,
        neighborhood: DEST.neighborhood,
      },
      declaredValueCents: 120000,
      parcel: { weightG: 1200, lengthCm: 40, widthCm: 30, heightCm: 30 },
    });
    const stored = await db.shippingQuote.findFirstOrThrow({
      where: { tenantId: s.tenantId },
    });
    expect(stored).toMatchObject({
      source: 'POS',
      saleId: s.saleId,
      phone: null,
      declaredValueCents: 120000,
    });
    // shipping-support-policy / T1 (§4.1) — the seeded v1 priced the quote
    // (identical credits to the former env rule) and is snapshotted on the
    // row (headline = recommended option) and inside every stored option.
    const policy = await db.shippingSupportPolicy.findFirstOrThrow({
      where: { tenantId: s.tenantId, active: true },
    });
    expect(policy).toMatchObject({
      version: 1,
      note: 'Migrado de la regla fija',
    });
    expect(stored).toMatchObject({
      supportPolicyId: policy.id,
      supportPolicyVersion: 1,
      supportBreakdown: {
        breakdown: [{ type: 'PER_PIECE', amountCents: 24000, applies: true }],
        winningRule: 'PER_PIECE',
        cappedBy: 'COST',
        freeShippingRemainingCents: null,
      },
    });
    expect(stored.options).toEqual([
      expect.objectContaining({
        optionId: 'opt_1',
        supportPolicyId: policy.id,
        supportPolicyVersion: 1,
      }),
      expect.objectContaining({
        optionId: 'opt_2',
        supportPolicyId: policy.id,
        supportPolicyVersion: 1,
        supportBreakdown: expect.objectContaining({ cappedBy: null }),
      }),
    ]);
    for (const option of q.body.options as object[]) {
      expect(option).not.toHaveProperty('supportPolicyId');
    }

    const sel = await select(s, s.cashier.auth, {
      quoteId: q.body.quoteId,
      optionId: 'opt_2',
      insurance: { enabled: false, chargeToCustomer: false },
    }).expect(200);
    expect(sel.body).toMatchObject({
      selectedOptionId: 'opt_2',
      merchandiseTotalCents: 120000,
      shippingChargeCents: 6000,
      totalCents: 126000,
    });

    await charge(s, s.cashier.auth, {
      chargeCents: 1000,
      reason: 'Cliente frecuente',
    }).expect(403);
    const adj = await charge(s, s.manager.auth, {
      chargeCents: 1000,
      reason: 'Cliente frecuente',
    }).expect(200);
    expect(adj.body).toMatchObject({
      shippingChargeCents: 1000,
      shippingChargeComputedCents: 6000,
    });

    const sale = await db.sale.findUniqueOrThrow({ where: { id: s.saleId } });
    expect(sale).toMatchObject({
      deliveryMethod: 'CARRIER',
      shippingQuoteRecordId: stored.id,
      selectedShippingOptionId: 'opt_2',
      shippingChargeComputedCents: 6000,
      shippingChargeCents: 1000,
      totalCents: 0,
      status: 'DRAFT',
    });
    const audit = await db.saleShippingChargeAdjustment.findMany({
      where: { tenantId: s.tenantId },
    });
    expect(audit).toEqual([
      expect.objectContaining({
        kind: 'CHARGE',
        previousCents: 6000,
        newCents: 1000,
        computedCents: 6000,
        reason: 'Cliente frecuente',
        userId: s.manager.userId,
      }),
    ]);

    await http()
      .delete(`/sales/${s.saleId}/fulfillment`)
      .set(s.cashier.auth)
      .expect(204);
    expect(
      await db.sale.findUniqueOrThrow({ where: { id: s.saleId } }),
    ).toMatchObject({
      deliveryMethod: null,
      fulfillmentMode: null,
      shippingQuoteRecordId: null,
      shippingChargeCents: 0,
    });
  });

  it('PUT shipping-charge: the adjustment carries the actor userName and the persisted createdAt, equal to the draft order.shipping.adjustments[] row', async () => {
    const s = await seed();
    await db.user.update({
      where: { id: s.manager.userId },
      data: { name: 'Gerente Lupita' },
    });
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    const q = await quote(s, s.cashier.auth).expect(201);
    await select(s, s.cashier.auth, {
      quoteId: q.body.quoteId,
      optionId: 'opt_2',
    }).expect(200);
    const adj = await charge(s, s.manager.auth, {
      chargeCents: 1000,
      reason: 'Cliente frecuente',
    }).expect(200);
    expect(adj.body.adjustment).toMatchObject({
      userId: s.manager.userId,
      userName: 'Gerente Lupita',
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
    const row = await db.saleShippingChargeAdjustment.findFirstOrThrow({
      where: { tenantId: s.tenantId, saleId: s.saleId, kind: 'CHARGE' },
    });
    expect(adj.body.adjustment.createdAt).toBe(row.createdAt.toISOString());

    // The kept selection of a no-op fulfillment is the draft's
    // `order.shipping` view (same loadOrderDetailFacts + orderShippingView).
    const kept = await fulfillment(s, s.cashier.auth, {
      method: 'CARRIER',
    }).expect(200);
    const drafted = (
      kept.body.shipping.adjustments as Array<{
        userId: string;
        userName: string | null;
        createdAt: string;
      }>
    ).find((a) => a.userId === s.manager.userId);
    expect(drafted).toBeDefined();
    expect(adj.body.adjustment.userName).toBe(drafted!.userName);
    expect(adj.body.adjustment.createdAt).toBe(drafted!.createdAt);
  });

  it('shipping-support-policy T2: support block on every option, the own route and the kept selection; charge presets on a draft, audited', async () => {
    const s = await seed({ zone: 'SURCHARGE' });
    // Active v1: today's per-piece rule + free shipping from $2,000.
    await db.shippingSupportPolicy.create({
      data: {
        tenantId: s.tenantId,
        version: 1,
        active: true,
        rules: [
          { type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 },
          { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 200000 },
        ],
        appliesToCarrier: true,
        appliesToOwnRouteSurcharge: true,
      },
    });
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    const q = await quote(s, s.cashier.auth).expect(201);
    // L16: each row carries the parameters of the policy version used.
    const breakdown = [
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
      {
        type: 'FREE_FROM_TOTAL',
        amountCents: 0,
        applies: true,
        rule: { minOrderTotalCents: 200000 },
      },
    ];
    // Merchandise 2 × 60000 = 120000 → 80000 missing for free shipping.
    expect(q.body.ownRoute).toEqual({
      costCents: 9000,
      creditCents: 9000,
      customerChargeCents: 0,
      support: {
        policyVersion: 1,
        breakdown,
        winningRule: 'PER_PIECE',
        cappedBy: 'COST',
        freeShippingRemainingCents: 80000,
      },
    });
    expect(q.body.options).toEqual([
      expect.objectContaining({
        optionId: 'opt_1',
        carrier: 'Estafeta',
        costCents: 15000,
        creditCents: 15000,
        customerChargeCents: 0,
        support: {
          policyVersion: 1,
          breakdown,
          winningRule: 'PER_PIECE',
          cappedBy: 'COST',
          freeShippingRemainingCents: 80000,
        },
      }),
      expect.objectContaining({
        optionId: 'opt_2',
        carrier: 'FedEx',
        costCents: 30000,
        creditCents: 24000,
        customerChargeCents: 6000,
        support: {
          policyVersion: 1,
          breakdown,
          winningRule: 'PER_PIECE',
          cappedBy: null,
          freeShippingRemainingCents: 80000,
        },
      }),
    ]);

    await select(s, s.cashier.auth, {
      quoteId: q.body.quoteId,
      optionId: 'opt_2',
    }).expect(200);
    // The kept selection (no-op fulfillment) reads order.shipping from the DB.
    const kept = await fulfillment(s, s.cashier.auth, {
      method: 'CARRIER',
    }).expect(200);
    expect(kept.body.shipping).toMatchObject({
      selectedOptionId: 'opt_2',
      computedChargeCents: 6000,
      support: {
        policyVersion: 1,
        breakdown,
        winningRule: 'PER_PIECE',
        cappedBy: null,
        freeShippingRemainingCents: 80000,
      },
      freeShippingRemainingCents: 80000,
    });
    expect(kept.body.shipping.support.breakdown).toEqual(breakdown);

    // Presets: cost = FedEx 30000 (no insurance), computed 6000.
    await charge(s, s.cashier.auth, {
      preset: 'FREE',
      reason: 'Cortesía',
    }).expect(403);
    const steps: Array<[Record<string, unknown>, number]> = [
      [{ preset: 'PERCENT', value: 50 }, 15000],
      [{ preset: 'AMOUNT', value: 10000 }, 20000],
      [{ preset: 'FREE' }, 0],
      [{ preset: 'DEFAULT' }, 6000],
    ];
    for (const [body, expected] of steps) {
      const res = await charge(s, s.manager.auth, {
        ...body,
        reason: 'Apoyo del gerente',
      }).expect(200);
      expect(res.body).toMatchObject({
        shippingChargeComputedCents: 6000,
        shippingChargeCents: expected,
        totalCents: 120000 + expected,
        adjustment: { preset: body.preset, value: body.value ?? null },
        unchanged: false,
      });
    }
    for (const [body, field, rule] of [
      [{ chargeCents: 0, preset: 'FREE' }, 'body', 'EXCLUSIVE'],
      [{}, 'body', 'REQUIRED'],
      [{ preset: 'PERCENT', value: 0 }, 'value', 'OUT_OF_RANGE'],
      [{ preset: 'AMOUNT', value: -1 }, 'value', 'NEGATIVE'],
      [{ preset: 'GRATIS' }, 'preset', 'OUT_OF_RANGE'],
    ] as const) {
      const res = await charge(s, s.manager.auth, {
        ...body,
        reason: 'Apoyo del gerente',
      }).expect(400);
      expect(res.body).toEqual({
        statusCode: 400,
        error: 'SHIPPING_CHARGE_PRESET_INVALID',
        code: 'SHIPPING_CHARGE_PRESET_INVALID',
        message: expect.any(String),
        details: { field, rule },
      });
    }
    expect(
      await db.sale.findUniqueOrThrow({ where: { id: s.saleId } }),
    ).toMatchObject({
      shippingChargeComputedCents: 6000,
      shippingChargeCents: 6000,
      totalCents: 0,
    });
    const audit = await db.saleShippingChargeAdjustment.findMany({
      where: { tenantId: s.tenantId, saleId: s.saleId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    // Same-millisecond rows may tie on createdAt: compare as a set.
    expect(audit).toHaveLength(4);
    expect(
      audit.map((a) => [a.kind, a.previousCents, a.newCents, a.details]),
    ).toEqual(
      expect.arrayContaining([
        ['CHARGE', 6000, 15000, { preset: 'PERCENT', value: 50 }],
        ['CHARGE', 15000, 20000, { preset: 'AMOUNT', value: 10000 }],
        ['CHARGE', 20000, 0, { preset: 'FREE', value: null }],
        ['CHARGE', 0, 6000, { preset: 'DEFAULT', value: null }],
      ]),
    );
    expect(audit.every((a) => a.userId === s.manager.userId)).toBe(true);
    expect(audit.every((a) => a.computedCents === 6000)).toBe(true);

    // A charge equal to the current one (preset or chargeCents) is a no-op:
    // 200 with unchanged: true, no audit row, the sale untouched.
    const updatedAt = (
      await db.sale.findUniqueOrThrow({ where: { id: s.saleId } })
    ).updatedAt;
    for (const body of [{ preset: 'DEFAULT' }, { chargeCents: 6000 }]) {
      const res = await charge(s, s.manager.auth, {
        ...body,
        reason: 'Sin cambio',
      }).expect(200);
      expect(res.body).toMatchObject({
        shippingChargeComputedCents: 6000,
        shippingChargeCents: 6000,
        totalCents: 126000,
        unchanged: true,
      });
      expect(res.body).not.toHaveProperty('adjustment');
    }
    expect(
      await db.saleShippingChargeAdjustment.count({
        where: { tenantId: s.tenantId, saleId: s.saleId },
      }),
    ).toBe(4);
    expect(
      (await db.sale.findUniqueOrThrow({ where: { id: s.saleId } })).updatedAt,
    ).toEqual(updatedAt);

    // Owner L8 «B: solo sobre el envío»: presets apply to the shipping cost
    // only; the insurance charged to the customer is kept on top.
    const insured = await quote(s, s.cashier.auth, {
      declaredValueCents: 120000,
    }).expect(201);
    await select(s, s.cashier.auth, {
      quoteId: insured.body.quoteId,
      optionId: 'opt_1',
      insurance: { enabled: true, chargeToCustomer: true },
    }).expect(200);
    // Estafeta 15000 shipping fully supported → computed = insurance 2500.
    for (const [body, expected] of [
      [{ preset: 'FREE' }, 2500],
      [{ preset: 'PERCENT', value: 50 }, 7500 + 2500],
      [{ preset: 'AMOUNT', value: 20000 }, 2500],
      [{ preset: 'DEFAULT' }, 2500],
    ] as Array<[Record<string, unknown>, number]>) {
      const res = await charge(s, s.manager.auth, {
        ...body,
        reason: 'Apoyo del gerente',
      }).expect(200);
      expect(res.body).toMatchObject({
        shippingChargeComputedCents: 2500,
        shippingChargeCents: expected,
      });
    }
  });

  it('pos-manager-approval S7: DEFAULT clears a manager adjustment equal to the computed charge (audited); without one it is a no-op; an equal chargeCents stays a no-op', async () => {
    const s = await seed({ zone: 'SURCHARGE' });
    await db.shippingSupportPolicy.create({
      data: {
        tenantId: s.tenantId,
        version: 1,
        active: true,
        rules: [
          { type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 },
          { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 200000 },
        ],
        appliesToCarrier: true,
        appliesToOwnRouteSurcharge: true,
      },
    });
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    const q = await quote(s, s.cashier.auth).expect(201);
    // FedEx: cost 30000, policy support 24000 → computed 6000.
    await select(s, s.cashier.auth, {
      quoteId: q.body.quoteId,
      optionId: 'opt_2',
    }).expect(200);
    const auditCount = () =>
      db.saleShippingChargeAdjustment.count({
        where: { tenantId: s.tenantId, saleId: s.saleId },
      });

    // No adjustment yet: DEFAULT (and an equal chargeCents) is the no-op.
    for (const body of [{ preset: 'DEFAULT' }, { chargeCents: 6000 }]) {
      const res = await charge(s, s.manager.auth, {
        ...body,
        reason: 'Sin cambio',
      }).expect(200);
      expect(res.body).toMatchObject({
        shippingChargeCents: 6000,
        unchanged: true,
      });
      expect(res.body).not.toHaveProperty('adjustment');
    }
    expect(await auditCount()).toBe(0);

    // A manual adjustment, then a manual save back to what the policy gives:
    // the charge equals the computed one but a manager adjustment is active.
    await charge(s, s.manager.auth, {
      chargeCents: 4000,
      reason: 'Cliente frecuente',
    }).expect(200);
    await charge(s, s.manager.auth, {
      chargeCents: 6000,
      reason: 'Igual que la política',
    }).expect(200);
    expect(await auditCount()).toBe(2);

    // An equal chargeCents save stays the no-op.
    const same = await charge(s, s.manager.auth, {
      chargeCents: 6000,
      reason: 'Sin cambio',
    }).expect(200);
    expect(same.body).toMatchObject({ unchanged: true });
    expect(await auditCount()).toBe(2);

    // DEFAULT clears it although the amount is equal.
    const updatedAt = (
      await db.sale.findUniqueOrThrow({ where: { id: s.saleId } })
    ).updatedAt;
    const cleared = await charge(s, s.manager.auth, {
      preset: 'DEFAULT',
      reason: 'Volver al predeterminado',
    }).expect(200);
    expect(cleared.body).toMatchObject({
      shippingChargeComputedCents: 6000,
      shippingChargeCents: 6000,
      totalCents: 126000,
      unchanged: false,
    });
    expect(cleared.body).not.toHaveProperty('adjustment');
    expect(await auditCount()).toBe(3);
    const resetRow = await db.saleShippingChargeAdjustment.findFirstOrThrow({
      where: {
        tenantId: s.tenantId,
        saleId: s.saleId,
        reason: 'Volver al predeterminado',
      },
    });
    expect(resetRow).toMatchObject({
      kind: 'CHARGE',
      previousCents: 6000,
      newCents: 6000,
      computedCents: 6000,
      userId: s.manager.userId,
      details: { preset: 'DEFAULT', value: null },
    });
    expect(
      await db.sale.findUniqueOrThrow({ where: { id: s.saleId } }),
    ).toMatchObject({
      shippingChargeComputedCents: 6000,
      shippingChargeCents: 6000,
      updatedAt,
    });

    // The order no longer shows as adjusted: charge = computed and a second
    // DEFAULT is the plain no-op.
    const kept = await fulfillment(s, s.cashier.auth, {
      method: 'CARRIER',
    }).expect(200);
    expect(kept.body.shipping).toMatchObject({
      computedChargeCents: 6000,
      chargeCents: 6000,
    });
    expect(kept.body.shipping.adjustments).toHaveLength(3);
    const again = await charge(s, s.manager.auth, {
      preset: 'DEFAULT',
      reason: 'Volver al predeterminado',
    }).expect(200);
    expect(again.body).toMatchObject({ unchanged: true });
    expect(await auditCount()).toBe(3);
  });

  it('pos-manager-approval S7 (L13): a new quote resets a manager adjustment equal to the computed charge with a system row; reset rows are identified by details.system, not the reason', async () => {
    const s = await seed({ zone: 'SURCHARGE' });
    await db.shippingSupportPolicy.create({
      data: {
        tenantId: s.tenantId,
        version: 1,
        active: true,
        rules: [
          { type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 },
          { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 200000 },
        ],
        appliesToCarrier: true,
        appliesToOwnRouteSurcharge: true,
      },
    });
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    const q = await quote(s, s.cashier.auth).expect(201);
    // FedEx: computed 6000.
    await select(s, s.cashier.auth, {
      quoteId: q.body.quoteId,
      optionId: 'opt_2',
    }).expect(200);
    const rows = () =>
      db.saleShippingChargeAdjustment.findMany({
        where: { tenantId: s.tenantId, saleId: s.saleId, kind: 'CHARGE' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

    // A manager save back to the computed amount whose reason is exactly a
    // reset text: still a manager adjustment (stored with the marker).
    await charge(s, s.manager.auth, {
      chargeCents: 4000,
      reason: 'Cliente frecuente',
    }).expect(200);
    await charge(s, s.manager.auth, {
      chargeCents: 6000,
      reason: 'Reset: new quote',
    }).expect(200);
    expect((await rows()).at(-1)).toMatchObject({
      reason: 'Reset: new quote',
      userId: s.manager.userId,
      details: { system: false },
    });

    // A new quote with the same computed charge resets it (system row; the
    // charge does not move).
    await quote(s, s.cashier.auth).expect(201);
    const afterQuote = await rows();
    expect(afterQuote).toHaveLength(3);
    expect(afterQuote[2]).toMatchObject({
      previousCents: 6000,
      newCents: 6000,
      computedCents: 6000,
      reason: 'Reset: new quote',
      userId: s.cashier.userId,
      details: { system: true },
    });
    expect(
      await db.sale.findUniqueOrThrow({ where: { id: s.saleId } }),
    ).toMatchObject({
      shippingChargeComputedCents: 6000,
      shippingChargeCents: 6000,
    });

    // DEFAULT is the plain no-op now.
    const noop = await charge(s, s.manager.auth, {
      preset: 'DEFAULT',
      reason: 'Volver al predeterminado',
    }).expect(200);
    expect(noop.body).toMatchObject({ unchanged: true });
    expect(noop.body).not.toHaveProperty('adjustment');
    expect(await rows()).toHaveLength(3);

    // A legacy reset row (written before the marker: reset reason, no
    // details) is still a reset.
    await db.saleShippingChargeAdjustment.create({
      data: {
        tenantId: s.tenantId,
        saleId: s.saleId,
        kind: 'CHARGE',
        previousCents: 4000,
        newCents: 6000,
        computedCents: 6000,
        reason: 'Reset: new selection',
        userId: s.cashier.userId,
        createdAt: new Date(Date.now() + 60_000),
      },
    });
    const legacy = await charge(s, s.manager.auth, {
      preset: 'DEFAULT',
      reason: 'Volver al predeterminado',
    }).expect(200);
    expect(legacy.body).toMatchObject({ unchanged: true });
    expect(await rows()).toHaveLength(4);
  });

  it('403 without update:Sale; packageOverride without update:ShippingCharge is 403', async () => {
    const s = await seed();
    const reader = await seedUser(s.tenantId, [['Shipment', 'read']]);
    await fulfillment(s, reader.auth, { method: 'CARRIER' }).expect(403);
    await quote(s, reader.auth).expect(403);
    await select(s, reader.auth, {
      quoteId: 'shq_x',
      optionId: 'opt_1',
    }).expect(403);
    await http()
      .delete(`/sales/${s.saleId}/fulfillment`)
      .set(reader.auth)
      .expect(403);
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    const override = {
      lengthCm: 50,
      widthCm: 40,
      heightCm: 30,
      weightGrams: 4000,
    };
    await quote(s, s.cashier.auth, {
      packageOverride: override,
      packageOverrideReason: 'Bulto raro',
    }).expect(403);
    const ok = await quote(s, s.manager.auth, {
      packageOverride: override,
      packageOverrideReason: 'Bulto raro',
    }).expect(201);
    expect(ok.body.package).toEqual({
      source: 'OVERRIDE',
      boxId: null,
      boxName: null,
      ...override,
    });
    const overrideQuote = await db.shippingQuote.findFirstOrThrow({
      where: { tenantId: s.tenantId, saleId: s.saleId },
    });
    expect(
      await db.saleShippingChargeAdjustment.findMany({
        where: { tenantId: s.tenantId },
      }),
    ).toEqual([
      expect.objectContaining({
        kind: 'PACKAGE_OVERRIDE',
        reason: 'Bulto raro',
        newCents: null,
        userId: s.manager.userId,
        details: {
          packageOverride: override,
          shippingQuoteId: overrideQuote.id,
        },
      }),
    ]);
    await http().put(`/sales/${s.saleId}/fulfillment`).expect(401);
  });

  it('draft owner rule: another cashier gets 403 SALE_UPDATE_FORBIDDEN on every update:Sale order route; update:ShippingCharge bypasses it', async () => {
    const s = await seed();
    const intruder = await seedUser(s.tenantId, CASHIER);
    const forbidden = (res: request.Response) => {
      expect([res.status, res.body.code]).toEqual([
        403,
        'SALE_UPDATE_FORBIDDEN',
      ]);
    };
    forbidden(await fulfillment(s, intruder.auth, { method: 'CARRIER' }));
    forbidden(
      await http().delete(`/sales/${s.saleId}/fulfillment`).set(intruder.auth),
    );
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    forbidden(await quote(s, intruder.auth));
    const q = await quote(s, s.cashier.auth).expect(201);
    forbidden(
      await select(s, intruder.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
      }),
    );
    // Nothing written by the rejected calls.
    expect(
      await db.shippingQuote.count({ where: { tenantId: s.tenantId } }),
    ).toBe(1);
    expect(
      await db.sale.findUniqueOrThrow({ where: { id: s.saleId } }),
    ).toMatchObject({ deliveryMethod: 'CARRIER', shippingQuoteRecordId: null });

    // The manager (update:ShippingCharge) edits the cashier's draft.
    const mq = await quote(s, s.manager.auth).expect(201);
    await select(s, s.manager.auth, {
      quoteId: mq.body.quoteId,
      optionId: 'opt_1',
    }).expect(200);
    await fulfillment(s, s.manager.auth, { method: 'STORE_PICKUP' }).expect(
      200,
    );
    await http()
      .delete(`/sales/${s.saleId}/fulfillment`)
      .set(s.manager.auth)
      .expect(204);
  });

  it('fulfillment emits sale.shipping-address.set when it sets or changes the address (not when unchanged)', async () => {
    const s = await seed();
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    const setEvents = () =>
      events.emit.mock.calls.filter(
        ([name]) => name === 'sale.shipping-address.set',
      );
    expect(setEvents()).toEqual([
      [
        'sale.shipping-address.set',
        expect.objectContaining({
          saleId: s.saleId,
          tenantId: s.tenantId,
          userId: s.cashier.userId,
          previousShippingAddressId: null,
          shippingAddressId: s.addressId,
        }),
      ],
    ]);
    // Same address again → no new event.
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    expect(setEvents()).toHaveLength(1);
    // Another address of the customer → event with the previous one.
    const second = await db.customerAddress.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId!,
        street: 'Calle 2',
        ...DEST,
      },
    });
    await fulfillment(s, s.cashier.auth, {
      method: 'CARRIER',
      shippingAddressId: second.id,
    }).expect(200);
    expect(setEvents()[1][1]).toMatchObject({
      previousShippingAddressId: s.addressId,
      shippingAddressId: second.id,
    });
  });

  // pos-orders-shipping / T3 (frontend, owner design B) — re-sending the same
  // fulfillment is a no-op: the selection, quote and adjustment survive.
  describe('PUT /sales/:id/fulfillment is idempotent when nothing changes', () => {
    async function selectedWithAdjustment() {
      const s = await seed();
      await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
      const q = await quote(s, s.cashier.auth).expect(201);
      await select(s, s.cashier.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_2',
      }).expect(200);
      await charge(s, s.manager.auth, {
        chargeCents: 1000,
        reason: 'Cliente frecuente',
      }).expect(200);
      const before = await db.sale.findUniqueOrThrow({
        where: { id: s.saleId },
      });
      return { s, before };
    }
    const audit = (saleId: string) =>
      db.saleShippingChargeAdjustment.findMany({
        where: { saleId },
        orderBy: { createdAt: 'asc' },
      });

    it('same method + same resolved address (explicit or default) → no write, selection and adjustment kept, current state returned', async () => {
      const { s, before } = await selectedWithAdjustment();
      const auditBefore = await audit(s.saleId);

      const implicit = await fulfillment(s, s.cashier.auth, {
        method: 'CARRIER',
      }).expect(200);
      const explicit = await fulfillment(s, s.cashier.auth, {
        method: 'CARRIER',
        shippingAddressId: s.addressId,
      }).expect(200);

      const after = await db.sale.findUniqueOrThrow({
        where: { id: s.saleId },
      });
      expect(after).toMatchObject({
        deliveryMethod: 'CARRIER',
        shippingQuoteRecordId: before.shippingQuoteRecordId,
        selectedShippingOptionId: 'opt_2',
        shippingChargeCents: 1000,
        shippingChargeComputedCents: before.shippingChargeComputedCents,
      });
      expect(after.updatedAt).toEqual(before.updatedAt);
      expect(await audit(s.saleId)).toEqual(auditBefore);
      for (const res of [implicit, explicit]) {
        expect(res.body).toMatchObject({
          saleId: s.saleId,
          deliveryMethod: 'CARRIER',
          shippingAddressId: s.addressId,
          shipping: {
            quoteId: before.shippingQuoteRecordId,
            selectedOptionId: 'opt_2',
            chargeCents: 1000,
            computedChargeCents: before.shippingChargeComputedCents,
          },
        });
      }
    });

    it('a real change (method, address or pickupBy) keeps the reset: selection cleared + reset audit row', async () => {
      const { s } = await selectedWithAdjustment();
      const auditBefore = (await audit(s.saleId)).length;

      const res = await fulfillment(s, s.cashier.auth, {
        method: 'STORE_PICKUP',
      }).expect(200);

      expect(res.body.shipping).toBeNull();
      const after = await db.sale.findUniqueOrThrow({
        where: { id: s.saleId },
      });
      expect(after).toMatchObject({
        deliveryMethod: 'STORE_PICKUP',
        shippingQuoteRecordId: null,
        selectedShippingOptionId: null,
        shippingChargeCents: 0,
      });
      const rows = await audit(s.saleId);
      expect(rows).toHaveLength(auditBefore + 1);
      expect(rows[rows.length - 1]).toMatchObject({
        kind: 'CHARGE',
        reason: 'Reset: fulfillment changed',
      });

      // STORE_PICKUP: same pickupBy → no-op; another pickupBy → a write.
      await fulfillment(s, s.cashier.auth, {
        method: 'STORE_PICKUP',
        pickupBy: '2026-12-10',
      }).expect(200);
      const pinned = await db.sale.findUniqueOrThrow({
        where: { id: s.saleId },
      });
      await fulfillment(s, s.cashier.auth, {
        method: 'STORE_PICKUP',
        pickupBy: '2026-12-10',
      }).expect(200);
      expect(
        (await db.sale.findUniqueOrThrow({ where: { id: s.saleId } }))
          .updatedAt,
      ).toEqual(pinned.updatedAt);
      const moved = await fulfillment(s, s.cashier.auth, {
        method: 'STORE_PICKUP',
        pickupBy: '2026-12-11',
      }).expect(200);
      expect(moved.body.pickupBy).toBe('2026-12-11');
    });
  });

  it('a non-UUID :id is 404 SALE_NOT_FOUND on every order route (§10.5)', async () => {
    const s = await seed();
    const bad = { saleId: 'not-a-uuid' };
    const responses = [
      await fulfillment(bad, s.manager.auth, { method: 'CARRIER' }),
      await http().delete('/sales/not-a-uuid/fulfillment').set(s.manager.auth),
      await quote(bad, s.manager.auth),
      await select(bad, s.manager.auth, {
        quoteId: 'shq_x',
        optionId: 'opt_1',
      }),
      await charge(bad, s.manager.auth, { chargeCents: 0, reason: 'Cortesía' }),
    ];
    for (const res of responses) {
      expect([res.status, res.body.code]).toEqual([404, 'SALE_NOT_FOUND']);
    }
  });

  describe('§10.5 codes', () => {
    const code = (res: request.Response) =>
      (res.body as { code?: string }).code;

    it('SALE_NOT_FOUND (404, also another tenant) and SALE_NOT_DRAFT (409 {status})', async () => {
      const s = await seed();
      const other = await seed();
      const missing = await fulfillment(
        { saleId: randomUUID() },
        s.cashier.auth,
        { method: 'CARRIER' },
      );
      expect([missing.status, code(missing)]).toEqual([404, 'SALE_NOT_FOUND']);
      const foreign = await quote(other, s.cashier.auth);
      expect([foreign.status, code(foreign)]).toEqual([404, 'SALE_NOT_FOUND']);
      const confirmed = await seed({ status: 'CONFIRMED' });
      const res = await fulfillment(confirmed, confirmed.cashier.auth, {
        method: 'CARRIER',
      });
      expect([res.status, res.body]).toEqual([
        409,
        expect.objectContaining({
          code: 'SALE_NOT_DRAFT',
          details: { status: 'CONFIRMED' },
        }),
      ]);
    });

    it('fulfillment: CUSTOMER_REQUIRED_FOR_ORDER, SHIPPING_ADDRESS_REQUIRED, CUSTOMER_ADDRESS_NOT_FOUND, DELIVERY_METHOD_NOT_ALLOWED', async () => {
      const noCustomer = await seed({ customer: false });
      let res = await fulfillment(noCustomer, noCustomer.cashier.auth, {
        method: 'STORE_PICKUP',
      });
      expect([res.status, code(res)]).toEqual([
        422,
        'CUSTOMER_REQUIRED_FOR_ORDER',
      ]);

      const noAddress = await seed({ address: false });
      res = await fulfillment(noAddress, noAddress.cashier.auth, {
        method: 'CARRIER',
      });
      expect([res.status, code(res)]).toEqual([
        422,
        'SHIPPING_ADDRESS_REQUIRED',
      ]);
      // Store pickup needs no address.
      res = await fulfillment(noAddress, noAddress.cashier.auth, {
        method: 'STORE_PICKUP',
        pickupBy: '2026-12-10',
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        fulfillmentMode: 'PICKUP',
        pickupBy: '2026-12-10',
      });

      const s = await seed();
      const other = await seed();
      res = await fulfillment(s, s.cashier.auth, {
        method: 'CARRIER',
        shippingAddressId: other.addressId,
      });
      expect([res.status, code(res)]).toEqual([
        404,
        'CUSTOMER_ADDRESS_NOT_FOUND',
      ]);

      res = await fulfillment(s, s.cashier.auth, { method: 'OWN_ROUTE' });
      expect([res.status, res.body.details]).toEqual([
        422,
        { method: 'OWN_ROUTE', zoneStatus: 'CARRIER_ONLY' },
      ]);
      expect(code(res)).toBe('DELIVERY_METHOD_NOT_ALLOWED');

      const free = await seed({ zone: 'FREE' });
      res = await fulfillment(free, free.cashier.auth, { method: 'OWN_ROUTE' });
      expect(res.status).toBe(200);
    });

    it('quote: FULFILLMENT_REQUIRED, SHIPPING_ADDRESS_INCOMPLETE, PACKAGING_DATA_MISSING, NO_SHIPPING_BOX_FITS, SHIPPING_ORIGIN_NOT_CONFIGURED', async () => {
      const s = await seed();
      let res = await quote(s, s.cashier.auth);
      expect([res.status, code(res)]).toEqual([422, 'FULFILLMENT_REQUIRED']);

      const incomplete = await seed({
        address: { neighborhood: '', zipCode: '446' },
      });
      await fulfillment(incomplete, incomplete.cashier.auth, {
        method: 'CARRIER',
      }).expect(200);
      res = await quote(incomplete, incomplete.cashier.auth);
      expect([res.status, code(res), res.body.details]).toEqual([
        422,
        'SHIPPING_ADDRESS_INCOMPLETE',
        { missing: ['zipCode', 'neighborhood'] },
      ]);

      const noPackaging = await seed({ packaging: false });
      await fulfillment(noPackaging, noPackaging.cashier.auth, {
        method: 'CARRIER',
      }).expect(200);
      res = await quote(noPackaging, noPackaging.cashier.auth);
      expect([res.status, code(res)]).toEqual([422, 'PACKAGING_DATA_MISSING']);
      expect(res.body.details).toEqual({
        items: [
          {
            productId: noPackaging.productId,
            variantId: null,
            name: 'Croquetas',
            missing: ['weight', 'length', 'width', 'height'],
          },
        ],
      });

      const noBoxes = await seed({ boxes: false });
      await fulfillment(noBoxes, noBoxes.cashier.auth, {
        method: 'CARRIER',
      }).expect(200);
      res = await quote(noBoxes, noBoxes.cashier.auth);
      expect([res.status, code(res), res.body.details]).toEqual([
        422,
        'NO_SHIPPING_BOX_FITS',
        { package: { weightGrams: 900, volumeCm3: 3840, maxItemCm: 20 } },
      ]);

      const noOrigin = await seed({ origin: false });
      await fulfillment(noOrigin, noOrigin.cashier.auth, {
        method: 'CARRIER',
      }).expect(200);
      res = await quote(noOrigin, noOrigin.cashier.auth);
      expect([res.status, code(res)]).toEqual([
        422,
        'SHIPPING_ORIGIN_NOT_CONFIGURED',
      ]);
    });

    it('quote: partial failure lists the provider; all failing is 503 SHIPPING_QUOTE_UNAVAILABLE; DENIED never fails the quote', async () => {
      const s = await seed({ zone: 'DENIED' });
      await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
      skydropx.mockRejectedValue(new Error('down'));
      let res = await quote(s, s.cashier.auth).expect(201);
      expect(res.body).toMatchObject({
        zoneStatus: 'DENIED',
        unavailableProviders: [
          { provider: 'SKYDROPX', reason: 'PROVIDER_ERROR' },
        ],
      });
      expect(res.body.options).toHaveLength(1);
      enviosPerros.mockRejectedValue(new Error('down'));
      res = await quote(s, s.cashier.auth);
      expect([res.status, code(res)]).toEqual([
        503,
        'SHIPPING_QUOTE_UNAVAILABLE',
      ]);
      expect(res.body.details.unavailableProviders).toHaveLength(2);
    });

    it('selection: SHIPPING_QUOTE_NOT_FOUND, SHIPPING_OPTION_NOT_FOUND, EXPIRED, STALE, DECLARED_VALUE_REQUIRED, INSURANCE_NOT_AVAILABLE', async () => {
      const s = await seed();
      await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
      const q = await quote(s, s.cashier.auth).expect(201);
      let res = await select(s, s.cashier.auth, {
        quoteId: 'shq_unknown',
        optionId: 'opt_1',
      });
      expect([res.status, code(res)]).toEqual([
        404,
        'SHIPPING_QUOTE_NOT_FOUND',
      ]);
      // Another sale's quote is not found either.
      const other = await seed();
      await fulfillment(other, other.cashier.auth, {
        method: 'CARRIER',
      }).expect(200);
      res = await select(other, other.cashier.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
      });
      expect([res.status, code(res)]).toEqual([
        404,
        'SHIPPING_QUOTE_NOT_FOUND',
      ]);

      res = await select(s, s.cashier.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_9',
      });
      expect([res.status, code(res)]).toEqual([
        422,
        'SHIPPING_OPTION_NOT_FOUND',
      ]);
      res = await select(s, s.cashier.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: true },
      });
      expect([res.status, code(res)]).toEqual([422, 'DECLARED_VALUE_REQUIRED']);

      const insured = await quote(s, s.cashier.auth, {
        declaredValueCents: 100000,
      }).expect(201);
      res = await select(s, s.cashier.auth, {
        quoteId: insured.body.quoteId,
        optionId: 'opt_2',
        insurance: { enabled: true, chargeToCustomer: true },
      });
      expect([res.status, code(res), res.body.details]).toEqual([
        422,
        'INSURANCE_NOT_AVAILABLE',
        { provider: 'SKYDROPX' },
      ]);
      res = await select(s, s.cashier.auth, {
        quoteId: insured.body.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: true },
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        shippingChargeCents: 2500,
        insurance: { enabled: true, chargeToCustomer: true, costCents: 2500 },
      });

      // Draft edit after the quote → STALE.
      await db.saleItem.updateMany({
        where: { saleId: s.saleId },
        data: { quantity: 3 },
      });
      res = await select(s, s.cashier.auth, {
        quoteId: insured.body.quoteId,
        optionId: 'opt_1',
      });
      expect([res.status, code(res), res.body.details]).toEqual([
        409,
        'SHIPPING_QUOTE_STALE',
        { changed: ['LINES'] },
      ]);
      res = await charge(s, s.manager.auth, {
        chargeCents: 0,
        reason: 'Cortesía',
      });
      expect([res.status, code(res)]).toEqual([409, 'SHIPPING_QUOTE_STALE']);

      // Expired.
      const fresh = await quote(s, s.cashier.auth).expect(201);
      await db.shippingQuote.updateMany({
        where: {
          tenantId: s.tenantId,
          saleId: s.saleId,
          createdAt: { gte: new Date(Date.now() - 60_000) },
        },
        data: {
          createdAt: new Date(Date.now() - 120_000),
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      res = await select(s, s.cashier.auth, {
        quoteId: fresh.body.quoteId,
        optionId: 'opt_1',
      });
      expect([res.status, code(res)]).toEqual([409, 'SHIPPING_QUOTE_EXPIRED']);
      expect(res.body.details.expiredAt).toEqual(expect.any(String));
    });

    it('charge: SHIPPING_SELECTION_REQUIRED, SHIPPING_CHARGE_INVALID {min}, ADJUSTMENT_REASON_REQUIRED', async () => {
      const s = await seed();
      await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
      let res = await charge(s, s.manager.auth, {
        chargeCents: 0,
        reason: 'Cortesía',
      });
      expect([res.status, code(res)]).toEqual([
        422,
        'SHIPPING_SELECTION_REQUIRED',
      ]);
      res = await charge(s, s.manager.auth, {
        chargeCents: -5,
        reason: 'Cortesía',
      });
      expect([res.status, code(res), res.body.details]).toEqual([
        422,
        'SHIPPING_CHARGE_INVALID',
        { min: 0 },
      ]);
      res = await charge(s, s.manager.auth, { chargeCents: 5, reason: 'no' });
      expect([res.status, code(res), res.body.details]).toEqual([
        422,
        'ADJUSTMENT_REASON_REQUIRED',
        { minLength: 3, maxLength: 200 },
      ]);
    });
  });

  it('S3b: a client that disconnects aborts the provider calls (response close, not req.destroyed)', async () => {
    const s = await seed();
    await fulfillment(s, s.cashier.auth, { method: 'CARRIER' }).expect(200);
    let aborted!: () => void;
    const providerAborted = new Promise<void>((resolve) => (aborted = resolve));
    const hang = (_r: unknown, signal: AbortSignal) =>
      new Promise<ProviderRate[]>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted();
          reject(new Error('aborted'));
        });
      });
    skydropx.mockImplementation(hang);
    enviosPerros.mockImplementation(hang);
    await expect(quote(s, s.cashier.auth).timeout(300)).rejects.toThrow();
    await providerAborted;
    // Nothing stored for an aborted quote.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      await db.shippingQuote.count({ where: { tenantId: s.tenantId } }),
    ).toBe(0);
  });

  describe('migration CHECKs and FKs', () => {
    it('POS quotes need a sale of the same tenant', async () => {
      const s = await seed();
      const other = await seed();
      const pos = {
        tenantId: s.tenantId,
        source: 'POS' as const,
        lines: [],
        destination: DEST,
        zone: {},
        options: [],
        costCents: 0,
        creditCents: 0,
        customerChargeCents: 0,
        expiresAt: new Date(Date.now() + 60_000),
      };
      const hash = () => randomUUID().replace(/-/g, '').padEnd(64, '0');
      await expect(
        db.shippingQuote.create({ data: { ...pos, tokenHash: hash() } }),
      ).rejects.toThrow(/shipping_quotes_source_binding_chk/);
      await expect(
        db.shippingQuote.create({
          data: { ...pos, saleId: other.saleId, tokenHash: hash() },
        }),
      ).rejects.toThrow(/shipping_quotes_tenantId_saleId_fkey|Foreign key/);
      await expect(
        db.shippingQuote.create({
          data: { ...pos, saleId: s.saleId, tokenHash: hash() },
        }),
      ).resolves.toMatchObject({ source: 'POS', phone: null });
    });

    it('sales: method ↔ fulfillment mode, pickupBy only for pickup; adjustments reason 3–200', async () => {
      const s = await seed();
      await expect(
        db.sale.update({
          where: { id: s.saleId },
          data: { deliveryMethod: 'STORE_PICKUP', fulfillmentMode: 'DELIVERY' },
        }),
      ).rejects.toThrow(/sales_delivery_method_chk/);
      await expect(
        db.sale.update({
          where: { id: s.saleId },
          data: { deliveryMethod: 'CARRIER', fulfillmentMode: null },
        }),
      ).rejects.toThrow(/sales_delivery_method_chk/);
      await expect(
        db.sale.update({
          where: { id: s.saleId },
          data: {
            deliveryMethod: 'CARRIER',
            fulfillmentMode: 'DELIVERY',
            pickupBy: new Date(),
          },
        }),
      ).rejects.toThrow(/sales_delivery_method_chk/);
      await expect(
        db.saleShippingChargeAdjustment.create({
          data: {
            tenantId: s.tenantId,
            saleId: s.saleId,
            kind: 'CHARGE',
            newCents: 0,
            reason: 'no',
            userId: s.manager.userId,
          },
        }),
      ).rejects.toThrow(/sale_shipping_charge_adjustments_chk/);
    });
  });
});
