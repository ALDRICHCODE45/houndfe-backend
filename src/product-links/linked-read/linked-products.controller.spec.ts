/**
 * linked-products / T2 (S6, S9, doc 75 §3.3) — `GET /products/:id/linked`:
 * guards and `read:Product` in the session branch, the person and branch from
 * the token only, the product-detail 404, and no clash with
 * `GET /products/:id` (both controllers mounted together).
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
import { ProductsController } from '../../products/products.controller';
import { ProductsService } from '../../products/products.service';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { LinkedProductsController } from './linked-products.controller';
import { LinkedProductsReader } from './linked-products.reader';

const PRODUCT = '7d4c2f7e-2b7a-4e55-9d0e-0a1c2b3d4e5f';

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

describe('LinkedProductsController (linked-products T2, S6, S9)', () => {
  let app: INestApplication;
  const reader = { read: jest.fn() };
  const products = { findOne: jest.fn() };
  const get = (path: string) =>
    request(app.getHttpServer() as SupertestApp).get(path);

  beforeEach(async () => {
    reader.read.mockReset();
    products.findOne.mockReset();
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductsController, LinkedProductsController],
      providers: [
        { provide: LinkedProductsReader, useValue: reader },
        { provide: ProductsService, useValue: products },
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

  it('is guarded like the product reads and needs read:Product', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, LinkedProductsController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        Object.getOwnPropertyDescriptor(
          LinkedProductsController.prototype,
          'linked',
        )?.value as object,
      ),
    ).toEqual([['read', 'Product']]);
  });

  it('reads with the token person and branch, uncached', async () => {
    reader.read.mockResolvedValue({ groupId: null, branches: [] });

    const res = await get(`/products/${PRODUCT}/linked`).expect(200);

    expect(res.body).toEqual({ groupId: null, branches: [] });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(reader.read).toHaveBeenCalledWith('u1', 't-centro', PRODUCT);
    expect(products.findOne).not.toHaveBeenCalled();
  });

  it('answers the same 404 as the product detail for a product of another branch', async () => {
    reader.read.mockRejectedValue(new EntityNotFoundError('Product', PRODUCT));
    products.findOne.mockRejectedValue(
      new EntityNotFoundError('Product', PRODUCT),
    );

    const linked = await get(`/products/${PRODUCT}/linked`).expect(404);
    const detail = await get(`/products/${PRODUCT}`).expect(404);

    expect(withoutTimestamp(linked.body as Record<string, unknown>)).toEqual(
      withoutTimestamp(detail.body as Record<string, unknown>),
    );
  });

  it('rejects a non-uuid id like the product detail does', async () => {
    const linked = await get('/products/not-a-uuid/linked').expect(400);
    const detail = await get('/products/not-a-uuid').expect(400);

    expect(withoutTimestamp(linked.body as Record<string, unknown>)).toEqual(
      withoutTimestamp(detail.body as Record<string, unknown>),
    );
    expect(reader.read).not.toHaveBeenCalled();
  });
});
