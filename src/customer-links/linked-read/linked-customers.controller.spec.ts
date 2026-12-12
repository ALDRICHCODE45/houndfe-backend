/**
 * linked-customers / T2 (S3, S5, doc 76 §3.3, §8) — `GET
 * /customers/:id/linked`: guards and `read:Customer` in the session branch,
 * the person and branch from the token only, the customer-detail 404 and 400,
 * and no clash with `GET /customers/:id` (both controllers mounted together).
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
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CustomersController } from '../../customers/customers.controller';
import { CustomersService } from '../../customers/customers.service';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { LinkedCustomersController } from './linked-customers.controller';
import { LinkedCustomersReader } from './linked-customers.reader';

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

describe('LinkedCustomersController (linked-customers T2, S3, S5)', () => {
  let app: INestApplication;
  const reader = { read: jest.fn() };
  const customers = { findOne: jest.fn() };
  const get = (path: string) =>
    request(app.getHttpServer() as SupertestApp).get(path);

  beforeEach(async () => {
    reader.read.mockReset();
    customers.findOne.mockReset();
    const moduleRef = await Test.createTestingModule({
      controllers: [CustomersController, LinkedCustomersController],
      providers: [
        { provide: LinkedCustomersReader, useValue: reader },
        { provide: CustomersService, useValue: customers },
        { provide: CaslAbilityFactory, useValue: {} },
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
      Reflect.getMetadata(GUARDS_METADATA, LinkedCustomersController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        Object.getOwnPropertyDescriptor(
          LinkedCustomersController.prototype,
          'linked',
        )?.value as object,
      ),
    ).toEqual([['read', 'Customer']]);
  });

  it('reads with the token person and branch, uncached', async () => {
    const view = { groupId: null, branches: [], decisions: [] };
    reader.read.mockResolvedValue(view);

    const res = await get(`/customers/${CUSTOMER}/linked`).expect(200);

    expect(res.body).toEqual(view);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(reader.read).toHaveBeenCalledWith('u1', 't-centro', CUSTOMER);
    expect(customers.findOne).not.toHaveBeenCalled();
  });

  it('answers the same 404 as the customer detail for a customer of another branch', async () => {
    reader.read.mockRejectedValue(
      new EntityNotFoundError('Customer', CUSTOMER),
    );
    customers.findOne.mockRejectedValue(
      new EntityNotFoundError('Customer', CUSTOMER),
    );

    const linked = await get(`/customers/${CUSTOMER}/linked`).expect(404);
    const detail = await get(`/customers/${CUSTOMER}`).expect(404);

    expect(withoutTimestamp(linked.body as Record<string, unknown>)).toEqual(
      withoutTimestamp(detail.body as Record<string, unknown>),
    );
  });

  it('rejects a non-uuid id like the customer detail does', async () => {
    const linked = await get('/customers/not-a-uuid/linked').expect(400);
    const detail = await get('/customers/not-a-uuid').expect(400);

    expect(withoutTimestamp(linked.body as Record<string, unknown>)).toEqual(
      withoutTimestamp(detail.body as Record<string, unknown>),
    );
    expect(reader.read).not.toHaveBeenCalled();
  });
});
