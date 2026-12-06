/**
 * audit-decisions-r2 / T1 (S2) — the go-live settings answer to their real
 * permission on the caller's OWN sucursal; acting on ANOTHER sucursal's
 * tenantId stays restricted to `manage:all`.
 *
 * Unlike the per-controller specs (metadata only, or a stub guard), this
 * spec runs the REAL `PermissionsGuard` + `CaslAbilityFactory` (the factory
 * reads a fake membership query) in front of the four controllers:
 *   - catalog-settings  → read/update:TenantCatalogSettings
 *   - shipping-settings → read/update:ShippingSettings (boxes, origin)
 *   - opening-hours     → read/update:ShippingSettings
 *   - pos-settings      → read/update:PosSettings
 * Services are mocked: the spec isolates authorization, not persistence.
 */
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { CaslAbilityFactory } from './casl-ability.factory';
import { PermissionsGuard } from './guards/permissions.guard';
import { MANAGER_DEFAULT_GRANTS } from './domain/default-roles';
import { CatalogSettingsController } from '../../catalog-settings/presentation/catalog-settings.controller';
import { GetCatalogSettingsUseCase } from '../../catalog-settings/application/get-catalog-settings.use-case';
import { UpdateCatalogSettingsUseCase } from '../../catalog-settings/application/update-catalog-settings.use-case';
import { ShippingSettingsController } from '../../shipping/packaging/presentation/shipping-settings.controller';
import { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import { OpeningHoursController } from '../../shipping/pickup/presentation/opening-hours.controller';
import { OpeningHoursService } from '../../shipping/pickup/application/opening-hours.service';
import { PosSettingsController } from '../../pos-settings/presentation/pos-settings.controller';
import { PosSettingsService } from '../../pos-settings/application/pos-settings.service';

const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const BOX = '33333333-3333-4333-8333-333333333333';

type Grant = { subject: string; action: string };

/** Callers by bearer token: their JWT tenant and their role grants. */
const CALLERS: Record<
  string,
  { tenantId: string | null; isSuperAdmin: boolean; grants: Grant[] }
> = {
  // The factory Manager role, as seeded (L12: with TenantCatalogSettings).
  manager: {
    tenantId: OWN,
    isSuperAdmin: false,
    grants: [...MANAGER_DEFAULT_GRANTS],
  },
  // A role holding only the settings permissions (no Product, no manage).
  settings: {
    tenantId: OWN,
    isSuperAdmin: false,
    grants: [
      { subject: 'TenantCatalogSettings', action: 'read' },
      { subject: 'TenantCatalogSettings', action: 'update' },
      { subject: 'ShippingSettings', action: 'read' },
      { subject: 'ShippingSettings', action: 'update' },
      { subject: 'PosSettings', action: 'read' },
      { subject: 'PosSettings', action: 'update' },
    ],
  },
  readers: {
    tenantId: OWN,
    isSuperAdmin: false,
    grants: [
      { subject: 'TenantCatalogSettings', action: 'read' },
      { subject: 'ShippingSettings', action: 'read' },
      { subject: 'PosSettings', action: 'read' },
    ],
  },
  // Every other permission, none of the settings ones.
  none: {
    tenantId: OWN,
    isSuperAdmin: false,
    grants: [
      { subject: 'Product', action: 'update' },
      { subject: 'Tenant', action: 'update' },
      { subject: 'ChatbotSettings', action: 'update' },
    ],
  },
  // Super admin with no tenant selected → `manage:all`.
  admin: { tenantId: null, isSuperAdmin: true, grants: [] },
};

class TokenJwtGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const token = String(req.headers.authorization ?? '').replace(
      'Bearer ',
      '',
    );
    const caller = CALLERS[token];
    if (!caller) throw new UnauthorizedException();
    req.user = {
      userId: `user-${token}`,
      email: `${token}@example.test`,
      tenantId: caller.tenantId,
      tenantSlug: 'slug',
      isSuperAdmin: caller.isSuperAdmin,
    };
    return true;
  }
}

/** Fake membership query read by the real CaslAbilityFactory. */
const prisma = {
  tenantMembership: {
    findMany: jest.fn(({ where }: { where: { userId: string } }) => {
      const token = where.userId.replace('user-', '');
      const caller = CALLERS[token];
      return Promise.resolve([
        {
          role: {
            permissions: caller.grants.map((permission) => ({ permission })),
          },
        },
      ]);
    }),
  },
};

const ok = () => jest.fn().mockResolvedValue({ ok: true });

describe('go-live settings — real permission on the own sucursal (S2)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        CatalogSettingsController,
        ShippingSettingsController,
        OpeningHoursController,
        PosSettingsController,
      ],
      providers: [
        PermissionsGuard,
        CaslAbilityFactory,
        { provide: PrismaService, useValue: prisma },
        {
          provide: GetCatalogSettingsUseCase,
          useValue: { executeWithCoverage: jest.fn() },
        },
        {
          provide: UpdateCatalogSettingsUseCase,
          useValue: { execute: ok() },
        },
        {
          provide: ShippingSettingsService,
          useValue: {
            listBoxes: ok(),
            createBox: ok(),
            updateBox: ok(),
            deleteBox: ok(),
            getOrigin: ok(),
            putOrigin: ok(),
          },
        },
        { provide: OpeningHoursService, useValue: { get: ok(), put: ok() } },
        { provide: PosSettingsService, useValue: { get: ok(), put: ok() } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TokenJwtGuard)
      .overrideGuard(TenantContextGuard)
      .useValue({ canActivate: () => true })
      .compile();

    // GET catalog-settings maps the use-case result; return a mappable one.
    moduleRef
      .get<{ executeWithCoverage: jest.Mock }>(GetCatalogSettingsUseCase)
      .executeWithCoverage.mockImplementation(
        ({ tenantId }: { tenantId: string }) =>
          Promise.resolve({
            settings: {
              tenantId,
              catalogPublished: false,
              catalogRequiresPublishedEditorial: false,
              effectivePublication: false,
              priceContexts: [],
              stockPresentationDefault: { mode: 'EXACT' },
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
            defaultContextProductCount: 0,
          }),
      );

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  type Route = [method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: (t: string) => string];

  const CATALOG_READ: Route[] = [
    ['get', (t) => `/tenants/${t}/catalog-settings`],
  ];
  const CATALOG_WRITE: Route[] = [
    ['patch', (t) => `/tenants/${t}/catalog-settings`],
  ];
  const SHIPPING_READ: Route[] = [
    ['get', (t) => `/tenants/${t}/shipping-boxes`],
    ['get', (t) => `/tenants/${t}/shipping-origin`],
    ['get', (t) => `/tenants/${t}/opening-hours`],
  ];
  const SHIPPING_WRITE: Route[] = [
    ['post', (t) => `/tenants/${t}/shipping-boxes`],
    ['patch', (t) => `/tenants/${t}/shipping-boxes/${BOX}`],
    ['delete', (t) => `/tenants/${t}/shipping-boxes/${BOX}`],
    ['put', (t) => `/tenants/${t}/shipping-origin`],
    ['put', (t) => `/tenants/${t}/opening-hours`],
  ];
  const POS_READ: Route[] = [['get', (t) => `/tenants/${t}/pos-settings`]];
  const POS_WRITE: Route[] = [['put', (t) => `/tenants/${t}/pos-settings`]];

  const ALL = [
    ...CATALOG_READ,
    ...CATALOG_WRITE,
    ...SHIPPING_READ,
    ...SHIPPING_WRITE,
    ...POS_READ,
    ...POS_WRITE,
  ];
  const label = ([method, path]: Route) => `${method.toUpperCase()} ${path(':t')}`;

  const call = (token: string, [method, path]: Route, tenantId: string) =>
    request(app.getHttpServer())
      [method](path(tenantId))
      .set('Authorization', `Bearer ${token}`)
      .send({});

  it.each([...SHIPPING_READ, ...SHIPPING_WRITE, ...POS_READ, ...POS_WRITE].map(
    (r) => [label(r), r] as const,
  ))(
    'factory Manager succeeds on its own sucursal: %s',
    async (_l, route) => {
      const res = await call('manager', route, OWN);
      expect(res.status).toBeLessThan(300);
    },
  );

  it.each(ALL.map((r) => [label(r), r] as const))(
    'a holder of only the settings permissions succeeds on its own sucursal: %s',
    async (_l, route) => {
      const res = await call('settings', route, OWN);
      expect(res.status).toBeLessThan(300);
    },
  );

  it.each(ALL.map((r) => [label(r), r] as const))(
    'without the permission the answer is 403: %s',
    async (_l, route) => {
      const res = await call('none', route, OWN);
      expect(res.status).toBe(403);
    },
  );

  it.each(
    [...CATALOG_WRITE, ...SHIPPING_WRITE, ...POS_WRITE].map(
      (r) => [label(r), r] as const,
    ),
  )('read alone does not write (403): %s', async (_l, route) => {
    const res = await call('readers', route, OWN);
    expect(res.status).toBe(403);
  });

  it.each(ALL.map((r) => [label(r), r] as const))(
    'another sucursal without manage:all is rejected (404, never served): %s',
    async (_l, route) => {
      const res = await call('settings', route, OTHER);
      expect(res.status).toBe(404);
    },
  );

  it.each(ALL.map((r) => [label(r), r] as const))(
    'manage:all may target another sucursal: %s',
    async (_l, route) => {
      const res = await call('admin', route, OTHER);
      expect(res.status).toBeLessThan(300);
    },
  );

  // audit-decisions-r2 L12 (owner): the factory Manager now brings
  // read/update:TenantCatalogSettings (removable from Admin → Roles).
  it('the factory Manager can use the online catalog settings of its own sucursal', async () => {
    for (const route of [...CATALOG_READ, ...CATALOG_WRITE]) {
      const res = await call('manager', route, OWN);
      expect(res.status).toBeLessThan(300);
    }
  });

  it('the factory Manager still gets 404 on another sucursal catalog settings', async () => {
    const res = await call('manager', CATALOG_WRITE[0], OTHER);
    expect(res.status).toBe(404);
  });
});
