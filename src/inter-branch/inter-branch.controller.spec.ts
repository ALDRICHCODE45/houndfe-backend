/**
 * linked-customers / T13b (S6, doc 76 §9.8) — the inter-branch routes:
 * guards (JwtAuthGuard → TenantContextGuard → PermissionsGuard; the
 * per-sucursal keys are checked by the service), the person only from the
 * token, `Cache-Control: no-store`, body validation (400) of the
 * settlement and its 201.
 */
import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ANY_PERMISSIONS_KEY } from '../auth/authorization/decorators/require-any-permission.decorator';
import { PERMISSIONS_KEY } from '../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { InterBranchController } from './inter-branch.controller';
import { InterBranchStoreCreditService } from './inter-branch.service';

class TokenUserGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ user?: unknown }>();
    req.user = {
      userId: 'u1',
      email: 'u1@x.invalid',
      tenantId: 't-centro',
      tenantSlug: 'centro',
      isSuperAdmin: false,
    };
    return true;
  }
}

const allow: CanActivate = { canActivate: () => true };
type SupertestApp = Parameters<typeof request>[0];

describe('InterBranchController (linked-customers T13b)', () => {
  let app: INestApplication;
  const service = {
    balances: jest.fn(() => Promise.resolve({ items: [] })),
    access: jest.fn(() =>
      Promise.resolve({
        canRead: true,
        readableTenantIds: ['t-norte'],
        canSettleIn: [],
      }),
    ),
    movements: jest.fn(() => Promise.resolve({ items: [], nextCursor: null })),
    settle: jest.fn(() =>
      Promise.resolve({ movement: { id: 'ib-1' }, netCents: 0 }),
    ),
  };
  const server = () => app.getHttpServer() as SupertestApp;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [InterBranchController],
      providers: [
        { provide: InterBranchStoreCreditService, useValue: service },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new TokenUserGuard())
      .overrideGuard(TenantContextGuard)
      .useValue(allow)
      .overrideGuard(PermissionsGuard)
      .useValue(allow)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => jest.clearAllMocks());

  it('guards JwtAuthGuard, TenantContextGuard, PermissionsGuard in that order', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, InterBranchController)).toEqual(
      [JwtAuthGuard, TenantContextGuard, PermissionsGuard],
    );
  });

  it('GET access: the token user, no route permission metadata, no-store', async () => {
    const res = await request(server()).get(
      '/inter-branch/store-credit/access',
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      canRead: true,
      readableTenantIds: ['t-norte'],
      canSettleIn: [],
    });
    expect(service.access).toHaveBeenCalledWith('u1');
    // PermissionsGuard stays on the class but the handler declares no key:
    // only an authenticated tenant session is required.
    const handler = Object.getOwnPropertyDescriptor(
      InterBranchController.prototype,
      'access',
    )?.value as object;
    for (const key of [PERMISSIONS_KEY, ANY_PERMISSIONS_KEY]) {
      expect(Reflect.getMetadata(key, handler)).toBeUndefined();
      expect(Reflect.getMetadata(key, InterBranchController)).toBeUndefined();
    }
  });

  it('GET balances: the token user, no-store', async () => {
    const res = await request(server()).get(
      '/inter-branch/store-credit/balances',
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(service.balances).toHaveBeenCalledWith('u1');
  });

  it('GET movements: tenantId / cursor / limit passed through, no-store; unknown params → 400', async () => {
    const res = await request(server()).get(
      '/inter-branch/store-credit/movements?tenantId=t-norte&cursor=abc&limit=10',
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(service.movements).toHaveBeenCalledWith('u1', {
      tenantId: 't-norte',
      cursor: 'abc',
      limit: '10',
    });
    const bad = await request(server()).get(
      '/inter-branch/store-credit/movements?userId=other',
    );
    expect(bad.status).toBe(400);
  });

  it('POST settlements: 201, the token user, body as sent; no-store', async () => {
    const res = await request(server())
      .post('/inter-branch/store-credit/settlements')
      .send({
        debtorTenantId: 't-norte',
        creditorTenantId: 't-centro',
        amountCents: 500,
        note: 'transferencia',
      });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(service.settle).toHaveBeenCalledWith('u1', {
      debtorTenantId: 't-norte',
      creditorTenantId: 't-centro',
      amountCents: 500,
      note: 'transferencia',
    });
  });

  it.each([
    [{ creditorTenantId: 't-c', amountCents: 1 }],
    [{ debtorTenantId: 't-n', creditorTenantId: 't-c', amountCents: 0 }],
    [{ debtorTenantId: 't-n', creditorTenantId: 't-c', amountCents: 1.5 }],
    [{ debtorTenantId: 't-n', creditorTenantId: 't-c', amountCents: '5' }],
    [{ debtorTenantId: '', creditorTenantId: 't-c', amountCents: 5 }],
    [
      {
        debtorTenantId: 't-n',
        creditorTenantId: 't-c',
        amountCents: 5,
        note: 'x'.repeat(501),
      },
    ],
    [
      {
        debtorTenantId: 't-n',
        creditorTenantId: 't-c',
        amountCents: 5,
        createdById: 'u-other',
      },
    ],
  ])('POST settlements invalid body %j → 400, nothing called', async (body) => {
    const res = await request(server())
      .post('/inter-branch/store-credit/settlements')
      .send(body);
    expect(res.status).toBe(400);
    expect(service.settle).not.toHaveBeenCalled();
  });
});
