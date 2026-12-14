/**
 * linked-products / T12 (S9, S14, doc 75 §8.1) — `GET /products/:id/link-history`:
 * guards and read:Product in the session branch, the person and branch from
 * the token only, the product-detail 404, 400 INVALID_ARGUMENT for a bad
 * limit / cursor, no clash with `GET /products/:id`.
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
import { BranchAuthority } from '../branch-authority';
import { LinkHistoryController } from './link-history.controller';
import { LinkHistory } from './link-history.service';
import { LinkHistoryStore } from './link-history.store';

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

describe('LinkHistoryController (linked-products T12, S9, S14)', () => {
  let app: INestApplication;
  const store = {
    productExists: jest.fn(),
    realGroupId: jest.fn(),
    page: jest.fn(),
    productNames: jest.fn(),
  };
  const authority = { accessIn: jest.fn() };
  const products = { findOne: jest.fn() };
  const get = (path: string) =>
    request(app.getHttpServer() as SupertestApp).get(path);

  beforeEach(async () => {
    jest.resetAllMocks();
    store.productExists.mockResolvedValue(true);
    store.realGroupId.mockResolvedValue(null);
    store.page.mockResolvedValue([]);
    store.productNames.mockResolvedValue(new Map());
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductsController, LinkHistoryController],
      providers: [
        LinkHistory,
        { provide: LinkHistoryStore, useValue: store },
        { provide: BranchAuthority, useValue: authority },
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
    expect(Reflect.getMetadata(GUARDS_METADATA, LinkHistoryController)).toEqual(
      [JwtAuthGuard, TenantContextGuard, PermissionsGuard],
    );
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        Object.getOwnPropertyDescriptor(LinkHistoryController.prototype, 'read')
          ?.value as object,
      ),
    ).toEqual([['read', 'Product']]);
  });

  it('reads with the token person and branch, uncached', async () => {
    const res = await get(`/products/${PRODUCT}/link-history?limit=10`).expect(
      200,
    );
    expect(res.body).toEqual({ items: [], nextCursor: null });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(store.productExists).toHaveBeenCalledWith('t-centro', PRODUCT);
    expect(store.page).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't-centro',
        productId: PRODUCT,
        take: 11,
      }),
    );
    expect(products.findOne).not.toHaveBeenCalled();
  });

  it.each(['0', '51', 'x'])(
    'limit=%s → 400 INVALID_ARGUMENT',
    async (limit) => {
      const res = await get(
        `/products/${PRODUCT}/link-history?limit=${limit}`,
      ).expect(400);
      expect(res.body).toMatchObject({ error: 'INVALID_ARGUMENT' });
      expect(store.page).not.toHaveBeenCalled();
    },
  );

  it('a bad cursor → 400 INVALID_ARGUMENT', async () => {
    const res = await get(
      `/products/${PRODUCT}/link-history?cursor=nope!`,
    ).expect(400);
    expect(res.body).toMatchObject({ error: 'INVALID_ARGUMENT' });
  });

  it('answers the same 404 as the product detail for a product of another branch', async () => {
    store.productExists.mockResolvedValue(false);
    products.findOne.mockRejectedValue(
      new EntityNotFoundError('Product', PRODUCT),
    );
    const history = await get(`/products/${PRODUCT}/link-history`).expect(404);
    const detail = await get(`/products/${PRODUCT}`).expect(404);
    expect(withoutTimestamp(history.body as Record<string, unknown>)).toEqual(
      withoutTimestamp(detail.body as Record<string, unknown>),
    );
  });
});
