/**
 * pos-orders-shipping / T1 (S2, S8) — provider routes against REAL PostgreSQL
 * through the real JWT → TenantContext → Permissions chain (CASL reading
 * RolePermission rows). Providers are fakes: no provider is ever called.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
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
import {
  ENVIOS_PERROS_CAPABILITIES,
  SHIPPING_LOCATIONS_SOURCE,
  SHIPPING_PROVIDER_SOURCES,
  SHIPPING_PROVIDERS_OPTIONS,
  SKYDROPX_CAPABILITIES,
  ShippingProvidersService,
  type LocationsSource,
  type ShippingProviderSource,
  type ShippingProvidersOptions,
} from '../application/shipping-providers.service';
import { ShippingProvidersController } from './shipping-providers.controller';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'shipping-providers-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});

const ORIGIN = {
  addressLine1: 'Av. Juárez 123',
  neighborhood: 'Centro',
  municipality: 'Cuauhtémoc',
  state: 'Ciudad de México',
  postalCode: '06000',
  contactPhone: '5512345678',
};

describeDb('shipping provider routes (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const users: string[] = [];
  const locations = jest.fn<
    ReturnType<LocationsSource['locations']>,
    [string]
  >();
  const epBalance = jest.fn();

  const sources: ShippingProviderSource[] = [
    {
      provider: 'ENVIOS_PERROS',
      baseUrl: 'https://staging-app.enviosperros.com/api',
      capabilities: ENVIOS_PERROS_CAPABILITIES,
      webhookConfigured: false,
      balance: (signal) =>
        epBalance(signal) as ReturnType<
          NonNullable<ShippingProviderSource['balance']>
        >,
    },
    {
      provider: 'SKYDROPX',
      baseUrl: null,
      capabilities: SKYDROPX_CAPABILITIES,
      webhookConfigured: false,
      balance: null,
    },
  ];

  // Same routes, but both providers point at production hosts in a
  // non-production process (production read guard, contract §11.6).
  let guardedApp: INestApplication;
  const prodLocations = jest.fn<
    ReturnType<LocationsSource['locations']>,
    [string]
  >();
  const prodEpBalance = jest.fn();
  const prodSkyBalance = jest.fn();
  const productionSources: ShippingProviderSource[] = [
    {
      ...sources[0],
      baseUrl: 'https://app.enviosperros.com/api',
      balance: (signal) =>
        prodEpBalance(signal) as ReturnType<
          NonNullable<ShippingProviderSource['balance']>
        >,
    },
    {
      ...sources[1],
      baseUrl: 'https://api-pro.skydropx.com',
      balance: (signal) =>
        prodSkyBalance(signal) as ReturnType<
          NonNullable<ShippingProviderSource['balance']>
        >,
    },
  ];

  async function buildApp(
    providerSources: ShippingProviderSource[],
    locationsSource: LocationsSource,
    options: ShippingProvidersOptions,
  ): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [ShippingProvidersController],
      providers: [
        ShippingProvidersService,
        { provide: SHIPPING_PROVIDER_SOURCES, useValue: providerSources },
        { provide: SHIPPING_LOCATIONS_SOURCE, useValue: locationsSource },
        { provide: SHIPPING_PROVIDERS_OPTIONS, useValue: options },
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
    const nest = moduleRef.createNestApplication();
    nest.useGlobalPipes(createAppValidationPipe());
    nest.useGlobalFilters(
      new DomainExceptionFilter(),
      new PrismaExceptionFilter(),
    );
    await nest.init();
    return nest;
  }

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[shipping-providers]');
    db = new PrismaClient();
    app = await buildApp(
      sources,
      { locations },
      { balanceTimeoutMs: 200, nodeEnv: 'test' },
    );
    guardedApp = await buildApp(
      productionSources,
      { locations: prodLocations },
      { balanceTimeoutMs: 200, nodeEnv: 'test', allowProductionReads: null },
    );
  });

  afterAll(async () => {
    await app?.close();
    await guardedApp?.close();
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  beforeEach(() => {
    locations.mockReset();
    epBalance.mockReset();
    prodLocations.mockReset();
    prodEpBalance.mockReset();
    prodSkyBalance.mockReset();
  });

  async function seedTenant(
    grants: [string, string][] = [['Shipment', 'read']],
  ) {
    const tenantId = randomUUID();
    const userId = randomUUID();
    tenants.push(tenantId);
    users.push(userId);
    await db.tenant.create({
      data: {
        id: tenantId,
        name: 'Providers IT',
        slug: `prov-${tenantId}`,
      },
    });
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@providers.invalid`,
        name: 'Cajero',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Providers ${userId}` },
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
      email: `${userId}@providers.invalid`,
      tenantId,
      tenantSlug: `prov-${tenantId}`,
      isSuperAdmin: false,
    });
    return { tenantId, auth: { Authorization: `Bearer ${token}` } };
  }

  const http = () => request(app.getHttpServer() as Server);

  describe('GET /shipping/providers', () => {
    it('answers the status of both providers, no-store, without calling them', async () => {
      const t = await seedTenant();
      await db.shippingOrigin.create({
        data: { ...ORIGIN, tenantId: t.tenantId, contactEmail: 'a@b.mx' },
      });
      const res = await http().get('/shipping/providers').set(t.auth);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toMatchObject({
        providers: [
          {
            provider: 'ENVIOS_PERROS',
            status: 'connected',
            environment: 'staging',
            balance: null,
            balanceError: null,
          },
          {
            provider: 'SKYDROPX',
            status: 'not_configured',
            environment: null,
            balance: null,
          },
        ],
        warnings: [],
      });
      expect(epBalance).not.toHaveBeenCalled();
    });

    it('adds the balance with ?withBalance=true', async () => {
      const t = await seedTenant();
      epBalance.mockResolvedValue({ amountCents: 125000, currency: 'MXN' });
      const res = await http()
        .get('/shipping/providers?withBalance=true')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect((res.body as { providers: unknown[] }).providers[0]).toMatchObject(
        {
          balance: { amountCents: 125000, currency: 'MXN' },
          balanceError: null,
        },
      );
    });

    it('warns ORIGIN_CONTACT_EMAIL_MISSING for an origin without contactEmail', async () => {
      const t = await seedTenant();
      await db.shippingOrigin.create({
        data: { ...ORIGIN, tenantId: t.tenantId },
      });
      const res = await http().get('/shipping/providers').set(t.auth);
      expect(res.body).toMatchObject({
        warnings: ['ORIGIN_CONTACT_EMAIL_MISSING'],
      });
    });

    it('reads only the caller tenant origin', async () => {
      const mine = await seedTenant();
      const other = await seedTenant();
      await db.shippingOrigin.create({
        data: { ...ORIGIN, tenantId: other.tenantId, contactEmail: 'o@b.mx' },
      });
      const res = await http().get('/shipping/providers').set(mine.auth);
      expect(res.body).toMatchObject({
        warnings: ['ORIGIN_CONTACT_EMAIL_MISSING'],
      });
    });

    it('is 403 without read:Shipment', async () => {
      const t = await seedTenant([['ShippingSettings', 'read']]);
      const res = await http().get('/shipping/providers').set(t.auth);
      expect(res.status).toBe(403);
    });

    it('is 401 without a token', async () => {
      const res = await http().get('/shipping/providers');
      expect(res.status).toBe(401);
    });
  });

  describe('GET /shipping/locations', () => {
    it('answers the colonias of a zip code', async () => {
      const t = await seedTenant();
      locations.mockResolvedValue([
        {
          zipCode: '44630',
          neighborhood: 'Providencia 1a Secc',
          municipality: 'Guadalajara',
          state: 'Jalisco',
        },
      ]);
      const res = await http()
        .get('/shipping/locations?zipCode=44630')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        zipCode: '44630',
        state: 'Jalisco',
        municipality: 'Guadalajara',
        neighborhoods: ['Providencia 1a Secc'],
        source: 'ENVIOS_PERROS',
      });
    });

    it('answers an unknown zip code with 200 and no neighborhoods', async () => {
      const t = await seedTenant();
      locations.mockResolvedValue([]);
      const res = await http()
        .get('/shipping/locations?zipCode=99999')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ zipCode: '99999', neighborhoods: [] });
    });

    it.each([
      '',
      '?zipCode=4463',
      '?zipCode=abcde',
      '?zipCode=44630&zipCode=44631',
    ])('answers 400 ZIP_CODE_INVALID for %s', async (query) => {
      const t = await seedTenant();
      const res = await http().get(`/shipping/locations${query}`).set(t.auth);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        statusCode: 400,
        code: 'ZIP_CODE_INVALID',
        error: 'ZIP_CODE_INVALID',
      });
      expect(locations).not.toHaveBeenCalled();
    });

    it('answers 503 LOCATIONS_UNAVAILABLE when the provider fails', async () => {
      const t = await seedTenant();
      locations.mockRejectedValue(new Error('down'));
      const res = await http()
        .get('/shipping/locations?zipCode=44630')
        .set(t.auth);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        statusCode: 503,
        code: 'LOCATIONS_UNAVAILABLE',
      });
    });

    it('is 403 without read:Shipment', async () => {
      const t = await seedTenant([['Sale', 'read']]);
      const res = await http()
        .get('/shipping/locations?zipCode=44630')
        .set(t.auth);
      expect(res.status).toBe(403);
      expect(locations).not.toHaveBeenCalled();
    });
  });
  describe('production read guard (contract §11.6)', () => {
    const guarded = () => request(guardedApp.getHttpServer() as Server);

    it('GET /shipping/providers?withBalance=true reports production providers connected, warns once, and calls neither', async () => {
      const t = await seedTenant();
      await db.shippingOrigin.create({
        data: { ...ORIGIN, tenantId: t.tenantId, contactEmail: 'a@b.mx' },
      });
      const res = await guarded()
        .get('/shipping/providers?withBalance=true')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        providers: [
          {
            provider: 'ENVIOS_PERROS',
            status: 'connected',
            environment: 'production',
            balance: null,
            balanceError: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
          },
          {
            provider: 'SKYDROPX',
            status: 'connected',
            environment: 'production',
            balance: null,
            balanceError: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
          },
        ],
        warnings: ['PRODUCTION_PROVIDER_IN_NON_PRODUCTION'],
      });
      expect(prodEpBalance).not.toHaveBeenCalled();
      expect(prodSkyBalance).not.toHaveBeenCalled();
    });

    it('GET /shipping/providers without balance still warns', async () => {
      const t = await seedTenant();
      await db.shippingOrigin.create({
        data: { ...ORIGIN, tenantId: t.tenantId, contactEmail: 'a@b.mx' },
      });
      const res = await guarded().get('/shipping/providers').set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        warnings: ['PRODUCTION_PROVIDER_IN_NON_PRODUCTION'],
      });
      expect(
        (res.body as { providers: { balanceError: unknown }[] }).providers.map(
          (p) => p.balanceError,
        ),
      ).toEqual([null, null]);
    });

    it('GET /shipping/locations answers 503 LOCATIONS_UNAVAILABLE with the reason, without calling Envíos Perros', async () => {
      const t = await seedTenant();
      const res = await guarded()
        .get('/shipping/locations?zipCode=44630')
        .set(t.auth);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        statusCode: 503,
        error: 'LOCATIONS_UNAVAILABLE',
        code: 'LOCATIONS_UNAVAILABLE',
        details: { reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' },
      });
      expect(prodLocations).not.toHaveBeenCalled();
    });
  });
});
