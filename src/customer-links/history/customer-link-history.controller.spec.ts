/**
 * linked-customers / T10 (S3, S5, doc 76 §7) — `GET /customers/:id/link-history`:
 * guards and read:Customer in the session branch, the person and branch from
 * the token only, the customer-detail 404, 400 INVALID_ARGUMENT for a bad
 * limit / cursor, no clash with `GET /customers/:id`.
 */
import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CustomersController } from '../../customers/customers.controller';
import { CustomersService } from '../../customers/customers.service';
import { BranchAuthority } from '../../product-links/branch-authority';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { CustomerLinkHistoryController } from './customer-link-history.controller';
import { CustomerLinkHistory } from './customer-link-history.service';
import { CustomerLinkHistoryStore } from './customer-link-history.store';

const CUSTOMER = '7d4c2f7e-2b7a-4e55-9d0e-0a1c2b3d4e5f';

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

const withoutTimestamp = (body: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'timestamp'));

const allow: CanActivate = { canActivate: () => true };
type SupertestApp = Parameters<typeof request>[0];

describe('CustomerLinkHistoryController (linked-customers T10, S3, S5)', () => {
  let app: INestApplication;
  const store = {
    customerExists: jest.fn(),
    page: jest.fn(),
    customerNames: jest.fn(),
  };
  const authority = { accessIn: jest.fn() };
  const customers = { findOne: jest.fn() };
  const get = (path: string) =>
    request(app.getHttpServer() as SupertestApp).get(path);

  beforeEach(async () => {
    jest.resetAllMocks();
    store.customerExists.mockResolvedValue(true);
    store.page.mockResolvedValue([]);
    store.customerNames.mockResolvedValue(new Map());
    const moduleRef = await Test.createTestingModule({
      controllers: [CustomersController, CustomerLinkHistoryController],
      providers: [
        CustomerLinkHistory,
        { provide: CustomerLinkHistoryStore, useValue: store },
        { provide: BranchAuthority, useValue: authority },
        { provide: CustomersService, useValue: customers },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TokenUserGuard)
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

  afterEach(async () => {
    await app.close();
  });

  it('is guarded like the customer reads and needs read:Customer', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, CustomerLinkHistoryController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        Object.getOwnPropertyDescriptor(
          CustomerLinkHistoryController.prototype,
          'read',
        )?.value as object,
      ),
    ).toEqual([['read', 'Customer']]);
  });

  it('reads with the token person and branch, uncached', async () => {
    const res = await get(
      `/customers/${CUSTOMER}/link-history?limit=10`,
    ).expect(200);
    expect(res.body).toEqual({ items: [], nextCursor: null });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(store.customerExists).toHaveBeenCalledWith('t-centro', CUSTOMER);
    expect(store.page).toHaveBeenCalledWith({
      tenantId: 't-centro',
      customerId: CUSTOMER,
      after: null,
      take: 11,
    });
    expect(customers.findOne).not.toHaveBeenCalled();
  });

  it.each(['0', '51', 'x'])(
    'limit=%s → 400 INVALID_ARGUMENT',
    async (limit) => {
      const res = await get(
        `/customers/${CUSTOMER}/link-history?limit=${limit}`,
      ).expect(400);
      expect(res.body).toMatchObject({ error: 'INVALID_ARGUMENT' });
      expect(store.page).not.toHaveBeenCalled();
    },
  );

  it('a bad cursor → 400 INVALID_ARGUMENT', async () => {
    const res = await get(
      `/customers/${CUSTOMER}/link-history?cursor=nope!`,
    ).expect(400);
    expect(res.body).toMatchObject({ error: 'INVALID_ARGUMENT' });
  });

  it('a non-uuid id → 400 like GET /customers/:id', async () => {
    await get('/customers/not-a-uuid/link-history').expect(400);
    expect(store.customerExists).not.toHaveBeenCalled();
  });

  it('answers the same 404 as the customer detail for a customer of another branch', async () => {
    store.customerExists.mockResolvedValue(false);
    customers.findOne.mockRejectedValue(
      new EntityNotFoundError('Customer', CUSTOMER),
    );
    const history = await get(`/customers/${CUSTOMER}/link-history`).expect(
      404,
    );
    const detail = await get(`/customers/${CUSTOMER}`).expect(404);
    expect(withoutTimestamp(history.body as Record<string, unknown>)).toEqual(
      withoutTimestamp(detail.body as Record<string, unknown>),
    );
  });
});
