/**
 * pos-orders-shipping / T4 (S5, Log L44) — Carta Porte selector routes
 * against REAL PostgreSQL through the real JWT → TenantContext → Permissions
 * chain (CASL reading RolePermission rows). Skydropx is a fake requester
 * behind the real catalog adapter: no provider is ever called.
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
  SkydropxError,
  type SkydropxRequester,
  type SkydropxResponse,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import {
  CARTA_PORTE_CATALOG_OPTIONS,
  CARTA_PORTE_CATALOG_SOURCE,
  CartaPorteCatalogService,
  type CartaPorteCatalogOptions,
} from '../application/carta-porte-catalog.service';
import { SkydropxCartaPorteCatalog } from '../infrastructure/skydropx-carta-porte-catalog';
import { CartaPorteCatalogController } from './carta-porte-catalog.controller';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'carta-porte-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});

const meta = (current: number, next: number | null) => ({
  current_page: current,
  next_page: next,
  prev_page: null,
  total_pages: next ? current + 1 : current,
  total_count: 3,
});

describeDb('Carta Porte selector routes (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  let disconnectedApp: INestApplication;
  let guardedApp: INestApplication;
  const tenants: string[] = [];
  const users: string[] = [];
  const answer = jest.fn<SkydropxResponse | Error, [string]>();
  const requester: SkydropxRequester = {
    request: (_method, path) => {
      const outcome = answer(path);
      return outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve(outcome);
    },
  };

  async function buildApp(
    source: SkydropxCartaPorteCatalog | null,
    options: CartaPorteCatalogOptions,
  ): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [CartaPorteCatalogController],
      providers: [
        CartaPorteCatalogService,
        { provide: CARTA_PORTE_CATALOG_SOURCE, useValue: source },
        { provide: CARTA_PORTE_CATALOG_OPTIONS, useValue: options },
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
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[carta-porte]');
    db = new PrismaClient();
    const catalog = new SkydropxCartaPorteCatalog(requester, 1000);
    app = await buildApp(catalog, {
      baseUrl: 'https://sb-pro.skydropx.com',
      nodeEnv: 'test',
      allowProductionReads: null,
    });
    disconnectedApp = await buildApp(null, {
      baseUrl: null,
      nodeEnv: 'test',
      allowProductionReads: null,
    });
    guardedApp = await buildApp(catalog, {
      baseUrl: 'https://api-pro.skydropx.com',
      nodeEnv: 'test',
      allowProductionReads: null,
    });
  });

  afterAll(async () => {
    await app?.close();
    await disconnectedApp?.close();
    await guardedApp?.close();
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  beforeEach(() => answer.mockReset());

  async function seedTenant(
    grants: [string, string][] = [['Shipment', 'read']],
  ) {
    const tenantId = randomUUID();
    const userId = randomUUID();
    tenants.push(tenantId);
    users.push(userId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Carta Porte IT', slug: `cp-${tenantId}` },
    });
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@carta-porte.invalid`,
        name: 'Cajero',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Carta Porte ${userId}` },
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
      email: `${userId}@carta-porte.invalid`,
      tenantId,
      tenantSlug: `cp-${tenantId}`,
      isSuperAdmin: false,
    });
    return { tenantId, auth: { Authorization: `Bearer ${token}` } };
  }

  const http = (nest: INestApplication = app) =>
    request(nest.getHttpServer() as Server);

  const ROUTES = [
    '/shipping/carta-porte/product-codes?q=perro',
    '/shipping/carta-porte/packagings',
    '/shipping/carta-porte/unit-codes',
  ];

  it.each(ROUTES)('%s: 401 without a token', async (route) => {
    expect((await http().get(route)).status).toBe(401);
  });

  it.each(ROUTES)('%s: 403 without read:Shipment', async (route) => {
    const t = await seedTenant([['Sale', 'read']]);
    expect((await http().get(route).set(t.auth)).status).toBe(403);
    expect(answer).not.toHaveBeenCalled();
  });

  describe('GET /shipping/carta-porte/product-codes', () => {
    it('description search → { items: [{ code, description }], source }', async () => {
      const t = await seedTenant();
      answer.mockReturnValue({
        status: 200,
        body: {
          data: [
            {
              consignment_note: '10121800',
              description: 'Alimento para perros y gatos',
            },
            {
              consignment_note: '10121801',
              description: 'Comida seca para perros',
            },
          ],
          meta: meta(1, null),
        },
      });
      const res = await http()
        .get('/shipping/carta-porte/product-codes')
        .query({ q: 'perro carta-it' })
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [
          { code: '10121800', description: 'Alimento para perros y gatos' },
          { code: '10121801', description: 'Comida seca para perros' },
        ],
        source: 'SKYDROPX',
      });
      const [[path]] = answer.mock.calls;
      expect(path).toContain('/api/v1/shipments/consignment_notes?');
      expect(path).toContain('description=perro+carta-it');
    });

    it('8 digits → consignment_note lookup', async () => {
      const t = await seedTenant();
      answer.mockReturnValue({
        status: 200,
        body: {
          data: [
            {
              consignment_note: '10111304',
              description: 'Descripción de prueba',
            },
          ],
          meta: meta(1, null),
        },
      });
      const res = await http()
        .get('/shipping/carta-porte/product-codes?q=10111304')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ items: [{ code: '10111304' }] });
      expect(answer.mock.calls[0][0]).toContain('consignment_note=10111304');
    });

    it('400 QUERY_TOO_SHORT (shipping envelope)', async () => {
      const t = await seedTenant();
      for (const q of ['', '?q=a']) {
        const res = await http()
          .get(`/shipping/carta-porte/product-codes${q}`)
          .set(t.auth);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          statusCode: 400,
          error: 'QUERY_TOO_SHORT',
          code: 'QUERY_TOO_SHORT',
        });
      }
      expect(answer).not.toHaveBeenCalled();
    });

    it('provider failure → 503 with reason, never 500', async () => {
      const t = await seedTenant();
      answer.mockReturnValue(new SkydropxError('answered 500', 500));
      const res = await http()
        .get('/shipping/carta-porte/product-codes?q=juguete-fail')
        .set(t.auth);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        statusCode: 503,
        code: 'CARTA_PORTE_CATALOG_UNAVAILABLE',
        details: { provider: 'SKYDROPX', reason: 'PROVIDER_ERROR' },
      });
    });
  });

  describe('GET /shipping/carta-porte/packagings', () => {
    it('answers the whole paginated catalog as { items: [{ code, name }] }', async () => {
      const t = await seedTenant();
      answer.mockImplementation((path) =>
        path.includes('page=1&')
          ? {
              status: 200,
              body: {
                data: [{ code: '4G', name: 'Caja de cartón' }],
                meta: meta(1, 2),
              },
            }
          : {
              status: 200,
              body: {
                data: [{ code: '5H4', name: 'Bolsa de película de plástico' }],
                meta: meta(2, null),
              },
            },
      );
      const res = await http()
        .get('/shipping/carta-porte/packagings')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [
          { code: '4G', name: 'Caja de cartón' },
          { code: '5H4', name: 'Bolsa de película de plástico' },
        ],
        source: 'SKYDROPX',
      });
      expect(answer).toHaveBeenCalledTimes(2);
    });
  });

  describe('GET /shipping/carta-porte/unit-codes', () => {
    it('answers the static SAT list, even without Skydropx', async () => {
      const t = await seedTenant();
      const res = await http(disconnectedApp)
        .get('/shipping/carta-porte/unit-codes')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ source: 'SAT' });
      expect((res.body as { items: unknown[] }).items).toEqual(
        expect.arrayContaining([
          { code: 'H87', name: 'Pieza' },
          { code: 'XBX', name: 'Caja' },
        ]),
      );
    });
  });

  it('Skydropx not connected → 503 PROVIDER_NOT_CONNECTED', async () => {
    const t = await seedTenant();
    for (const route of ROUTES.slice(0, 2)) {
      const res = await http(disconnectedApp).get(route).set(t.auth);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        code: 'CARTA_PORTE_CATALOG_UNAVAILABLE',
        details: { reason: 'PROVIDER_NOT_CONNECTED' },
      });
    }
  });

  it('production read guard → 503 PRODUCTION_BLOCKED_IN_NON_PRODUCTION', async () => {
    const t = await seedTenant();
    for (const route of ROUTES.slice(0, 2)) {
      const res = await http(guardedApp).get(route).set(t.auth);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        code: 'CARTA_PORTE_CATALOG_UNAVAILABLE',
        details: { reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' },
      });
    }
    expect(answer).not.toHaveBeenCalled();
  });
});
