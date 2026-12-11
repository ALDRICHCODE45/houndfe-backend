/**
 * ProductsController — Sub-resource RBAC Integration Tests
 *
 * Tests that all 14 sub-resource routes (variants, variant-prices, lots,
 * product-price-lists) enforce @RequirePermissions correctly.
 *
 * Pattern mirrors brands.controller.spec.ts (proven in Slice 1).
 */
import {
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
  type CanActivate,
  type ExecutionContext,
  type Type,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'http';
import request from 'supertest';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { UpdateProductDto } from './dto/update-product.dto';
import { CreateProductDto } from './dto/create-product.dto';
import { ProductLinkCopies } from '../product-links/copies/product-link-copies.service';
import { assertCopyTargets } from '../product-links/copies/linked-copy-payload';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';

const UUID = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';
const UUID2 = 'c6f3c9fe-cefe-482a-c798-fd451e689996';

function makeMockProductsService() {
  return {
    create: jest.fn().mockResolvedValue({ id: UUID }),
    findAll: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue({ id: UUID }),
    update: jest.fn().mockResolvedValue({ id: UUID }),
    remove: jest.fn().mockResolvedValue(undefined),
    addVariant: jest.fn().mockResolvedValue({ id: 'v-1' }),
    getVariants: jest.fn().mockResolvedValue([]),
    updateVariant: jest.fn().mockResolvedValue({ id: 'v-1' }),
    removeVariant: jest.fn().mockResolvedValue(undefined),
    getVariantPrices: jest.fn().mockResolvedValue([]),
    upsertVariantPrice: jest.fn().mockResolvedValue({ id: 'vp-1' }),
    removeVariantPrice: jest.fn().mockResolvedValue(undefined),
    bulkUpsertVariantPrices: jest.fn().mockResolvedValue([]),
    addLot: jest.fn().mockResolvedValue({ id: 'lot-1' }),
    getLots: jest.fn().mockResolvedValue([]),
    updateLot: jest.fn().mockResolvedValue({ id: 'lot-1' }),
    removeLot: jest.fn().mockResolvedValue(undefined),
    getPriceLists: jest.fn().mockResolvedValue([]),
    updatePriceList: jest.fn().mockResolvedValue({ id: 'pl-1' }),
    uploadProductImage: jest.fn().mockResolvedValue({ id: 'img-1' }),
    uploadVariantImage: jest.fn().mockResolvedValue({ id: 'img-2' }),
    addImage: jest.fn().mockResolvedValue({ id: 'img-3' }),
    getImages: jest.fn().mockResolvedValue([]),
    setMainImage: jest.fn().mockResolvedValue(undefined),
    removeImage: jest.fn().mockResolvedValue(undefined),
  } as any;
}

/**
 * Test guard tokens:
 * - 'super-admin'          → manage:all (super admin)
 * - 'product-full-crud'    → Product:create/read/update/delete
 * - 'product-read-only'    → Product:read only
 * - 'no-product-perms'     → authenticated but no Product permissions
 * - (no header)            → unauthenticated → 401
 */

class TestJwtAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    // Typed request keeps the token assignments free of unsafe-any
    // member access (F1.WU4c4 added the update-only token below).
    const req = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      user?: {
        userId: string;
        tenantId: string | null;
        tenantSlug: string | null;
        isSuperAdmin: boolean;
        permissions: string[];
      };
    }>();
    const auth = req.headers.authorization;
    if (!auth) throw new UnauthorizedException('Unauthorized');

    const token = auth.replace('Bearer ', '');

    if (token === 'super-admin') {
      req.user = {
        userId: 'user-sa',
        tenantId: null,
        tenantSlug: null,
        isSuperAdmin: true,
        permissions: ['manage:all'],
      };
      return true;
    }

    if (token === 'product-full-crud') {
      req.user = {
        userId: 'user-mgr',
        tenantId: 'tenant-1',
        tenantSlug: 'centro',
        isSuperAdmin: false,
        permissions: [
          'create:Product',
          'read:Product',
          'update:Product',
          'delete:Product',
        ],
      };
      return true;
    }

    if (token === 'product-read-only') {
      req.user = {
        userId: 'user-cashier',
        tenantId: 'tenant-1',
        tenantSlug: 'centro',
        isSuperAdmin: false,
        permissions: ['read:Product'],
      };
      return true;
    }

    if (token === 'product-update-only') {
      req.user = {
        userId: 'user-editor',
        tenantId: 'tenant-1',
        tenantSlug: 'centro',
        isSuperAdmin: false,
        permissions: ['read:Product', 'update:Product'],
      };
      return true;
    }

    if (token === 'no-product-perms') {
      req.user = {
        userId: 'user-empty',
        tenantId: 'tenant-1',
        tenantSlug: 'centro',
        isSuperAdmin: false,
        permissions: [],
      };
      return true;
    }

    throw new UnauthorizedException('Unauthorized');
  }
}

class TestPermissionsGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const permissions = (req.user?.permissions ?? []) as string[];

    // Super admin bypass
    if (permissions.includes('manage:all')) return true;

    // Extract required permissions from metadata
    const handler = context.getHandler();
    const classRef = context.getClass();
    const requiredPerms =
      Reflect.getMetadata('required_permissions', handler) ??
      Reflect.getMetadata('required_permissions', classRef) ??
      [];

    for (const [action, subject] of requiredPerms) {
      const key = `${action}:${subject}`;
      if (!permissions.includes(key)) {
        throw new ForbiddenException('Insufficient permissions');
      }
    }

    return true;
  }
}

class TestTenantContextGuard implements CanActivate {
  canActivate(): boolean {
    return true;
  }
}

describe('ProductsController sub-resource auth integration', () => {
  let app: INestApplication;
  let service: ReturnType<typeof makeMockProductsService>;

  beforeEach(async () => {
    service = makeMockProductsService();

    const moduleRef = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [{ provide: ProductsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TestJwtAuthGuard as Type<CanActivate>)
      .overrideGuard(TenantContextGuard)
      .useClass(TestTenantContextGuard as Type<CanActivate>)
      .overrideGuard(PermissionsGuard)
      .useClass(TestPermissionsGuard as Type<CanActivate>)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  // ==================== Variants ====================

  // POST /products/:id/variants → ['update', 'Product']
  it('POST /products/:id/variants returns 401 without JWT', async () => {
    await request(app.getHttpServer())
      .post(`/products/${UUID}/variants`)
      .send({ name: 'Red', sku: 'RED-001' })
      .expect(401);
  });

  it('POST /products/:id/variants returns 403 without Product:update', async () => {
    await request(app.getHttpServer())
      .post(`/products/${UUID}/variants`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ name: 'Red', sku: 'RED-001' })
      .expect(403);
  });

  it('POST /products/:id/variants returns 201 with Product:update', async () => {
    await request(app.getHttpServer())
      .post(`/products/${UUID}/variants`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ name: 'Red', sku: 'RED-001' })
      .expect(201);
  });

  // GET /products/:id/variants → ['read', 'Product']
  it('GET /products/:id/variants returns 403 without Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/variants`)
      .set('Authorization', 'Bearer no-product-perms')
      .expect(403);
  });

  it('GET /products/:id/variants returns 200 with Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/variants`)
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);
  });

  // PATCH /products/:id/variants/:variantId → ['update', 'Product']
  it('PATCH /products/:id/variants/:variantId returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .patch(`/products/${UUID}/variants/${UUID2}`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ name: 'Blue' })
      .expect(403);
  });

  it('PATCH /products/:id/variants/:variantId returns 200 with Product:update', async () => {
    await request(app.getHttpServer())
      .patch(`/products/${UUID}/variants/${UUID2}`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ name: 'Blue' })
      .expect(200);
  });

  it('DELETE /products/:id/variants/:variantId returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .delete(`/products/${UUID}/variants/${UUID2}`)
      .set('Authorization', 'Bearer product-read-only')
      .expect(403);
  });

  it.each<[string, number]>([
    ['product-update-only', 403],
    ['product-full-crud', 204],
  ])('DELETE variant for %s returns %i', async (token, status) => {
    await request(app.getHttpServer())
      .delete(`/products/${UUID}/variants/${UUID2}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(status);
  });

  // ==================== Variant Prices ====================

  // GET /products/:productId/variants/:variantId/prices → ['read', 'Product']
  it('GET variant prices returns 403 without Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/variants/${UUID2}/prices`)
      .set('Authorization', 'Bearer no-product-perms')
      .expect(403);
  });

  it('GET variant prices returns 200 with Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/variants/${UUID2}/prices`)
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);
  });

  // PUT /products/:productId/variants/:variantId/prices/:priceListId → ['update', 'Product']
  it('PUT single variant price returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .put(`/products/${UUID}/variants/${UUID2}/prices/${UUID}`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ priceCents: 1000 })
      .expect(403);
  });

  it('PUT single variant price returns 200 with Product:update', async () => {
    await request(app.getHttpServer())
      .put(`/products/${UUID}/variants/${UUID2}/prices/${UUID}`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ priceCents: 1000 })
      .expect(200);
  });

  // DELETE /products/:productId/variants/:variantId/prices/:priceListId → ['update', 'Product']
  it('DELETE variant price returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .delete(`/products/${UUID}/variants/${UUID2}/prices/${UUID}`)
      .set('Authorization', 'Bearer product-read-only')
      .expect(403);
  });

  it('DELETE variant price returns 204 with Product:update (aggregate boundary)', async () => {
    await request(app.getHttpServer())
      .delete(`/products/${UUID}/variants/${UUID2}/prices/${UUID}`)
      .set('Authorization', 'Bearer product-full-crud')
      .expect(204);
  });

  // PUT /products/:productId/variants/:variantId/prices (bulk) → ['update', 'Product']
  it('PUT bulk variant prices returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .put(`/products/${UUID}/variants/${UUID2}/prices`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ prices: [{ priceListId: UUID, priceCents: 500 }] })
      .expect(403);
  });

  it('PUT bulk variant prices returns 200 with Product:update', async () => {
    await request(app.getHttpServer())
      .put(`/products/${UUID}/variants/${UUID2}/prices`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ prices: [{ priceListId: UUID, priceCents: 500 }] })
      .expect(200);
  });

  // ==================== Lots ====================

  // POST /products/:id/lots → ['update', 'Product']
  it('POST /products/:id/lots returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .post(`/products/${UUID}/lots`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ lotNumber: 'L001', expirationDate: '2027-12-31' })
      .expect(403);
  });

  it('POST /products/:id/lots returns 201 with Product:update', async () => {
    await request(app.getHttpServer())
      .post(`/products/${UUID}/lots`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ lotNumber: 'L001', expirationDate: '2027-12-31' })
      .expect(201);
  });

  // GET /products/:id/lots → ['read', 'Product']
  it('GET /products/:id/lots returns 403 without Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/lots`)
      .set('Authorization', 'Bearer no-product-perms')
      .expect(403);
  });

  it('GET /products/:id/lots returns 200 with Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/lots`)
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);
  });

  // PATCH /products/:id/lots/:lotId → ['update', 'Product']
  it('PATCH /products/:id/lots/:lotId returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .patch(`/products/${UUID}/lots/${UUID2}`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ quantity: 10 })
      .expect(403);
  });

  it('PATCH /products/:id/lots/:lotId returns 200 with Product:update', async () => {
    await request(app.getHttpServer())
      .patch(`/products/${UUID}/lots/${UUID2}`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ quantity: 10 })
      .expect(200);
  });

  // DELETE /products/:id/lots/:lotId → ['update', 'Product']
  it('DELETE /products/:id/lots/:lotId returns 403 for read-only user (aggregate boundary)', async () => {
    await request(app.getHttpServer())
      .delete(`/products/${UUID}/lots/${UUID2}`)
      .set('Authorization', 'Bearer product-read-only')
      .expect(403);
  });

  it('DELETE /products/:id/lots/:lotId returns 204 with Product:update', async () => {
    await request(app.getHttpServer())
      .delete(`/products/${UUID}/lots/${UUID2}`)
      .set('Authorization', 'Bearer product-full-crud')
      .expect(204);
  });

  // ==================== Product Price Lists ====================

  // GET /products/:id/price-lists → ['read', 'Product']
  it('GET /products/:id/price-lists returns 403 without Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/price-lists`)
      .set('Authorization', 'Bearer no-product-perms')
      .expect(403);
  });

  it('GET /products/:id/price-lists returns 200 with Product:read', async () => {
    await request(app.getHttpServer())
      .get(`/products/${UUID}/price-lists`)
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);
  });

  // PATCH /products/:id/price-lists/:priceListId → ['update', 'Product']
  it('PATCH /products/:id/price-lists/:priceListId returns 403 for read-only user', async () => {
    await request(app.getHttpServer())
      .patch(`/products/${UUID}/price-lists/${UUID2}`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ priceCents: 1500 })
      .expect(403);
  });

  it('PATCH /products/:id/price-lists/:priceListId returns 200 with Product:update', async () => {
    await request(app.getHttpServer())
      .patch(`/products/${UUID}/price-lists/${UUID2}`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ priceCents: 1500 })
      .expect(200);
  });

  // ==================== Super admin bypass ====================

  it('POST /products/:id/variants returns 201 for super-admin', async () => {
    await request(app.getHttpServer())
      .post(`/products/${UUID}/variants`)
      .set('Authorization', 'Bearer super-admin')
      .send({ name: 'Red', sku: 'RED-001' })
      .expect(201);
  });

  it('DELETE /products/:id/lots/:lotId returns 204 for super-admin', async () => {
    await request(app.getHttpServer())
      .delete(`/products/${UUID}/lots/${UUID2}`)
      .set('Authorization', 'Bearer super-admin')
      .expect(204);
  });

  // ==================== GET /products — query alias regression ====================
  //
  // Regression: commit c61bbb8 introduced ListProductsQueryDto on
  // GET /products. With the global ValidationPipe's
  // `whitelist + forbidNonWhitelisted` policy (replicated below), any
  // unknown query param now returns 400. The frontend POS screen sends
  // `?q=` (legacy alias) in addition to `?search=`, so the product list
  // was rejected and rendered empty.
  //
  // These tests exercise the FULL pipe (whitelist + forbidNonWhitelisted +
  // transform) so the fix is proven end-to-end, not just at the DTO unit
  // level.
  //
  // Trade-off: the chosen fix (Approach A in the design discussion) adds
  // `q` as an explicit, documented alias on the DTO. We CANNOT apply a
  // handler-scoped @UsePipes with forbidNonWhitelisted:false because the
  // global ValidationPipe runs FIRST in NestJS' pipe chain
  // (global → controller → method → parameter) and throws before the
  // handler pipe runs. Relaxing the global pipe itself would weaken
  // mutation endpoints. Therefore unknown legacy params other than `q`
  // will still 400 — that is intentional and documented.

  it('GET /products?q=ibup returns 200 (q accepted as legacy alias of search)', async () => {
    const res = await request(app.getHttpServer())
      .get('/products?q=ibup')
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);

    // The service is called with the DTO instance. `q` must be preserved
    // on the DTO (so the service can resolve the alias).
    expect(service.findAll).toHaveBeenCalledTimes(1);
    const passedQuery = service.findAll.mock.calls[0][0];
    expect(passedQuery.q).toBe('ibup');
  });

  it('GET /products?search=ibup returns 200 (canonical search still works)', async () => {
    await request(app.getHttpServer())
      .get('/products?search=ibup')
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);

    const passedQuery = service.findAll.mock.calls[0][0];
    expect(passedQuery.search).toBe('ibup');
  });

  it('GET /products?search=para&q=ibup returns 200 (both params present, no 400)', async () => {
    await request(app.getHttpServer())
      .get('/products?search=para&q=ibup')
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);

    const passedQuery = service.findAll.mock.calls[0][0];
    expect(passedQuery.search).toBe('para');
    expect(passedQuery.q).toBe('ibup');
  });

  it('GET /products with NO params returns 200 (flat array, unchanged)', async () => {
    await request(app.getHttpServer())
      .get('/products')
      .set('Authorization', 'Bearer product-read-only')
      .expect(200);

    expect(service.findAll).toHaveBeenCalledTimes(1);
  });

  // Defense-in-depth: the global pipe is still strict on this endpoint.
  // An unknown param (anything other than the documented DTO fields)
  // MUST still 400, proving we did NOT weaken the global policy.
  it('GET /products?someUnknownParam=1 returns 400 (global pipe still rejects unknown query props)', async () => {
    await request(app.getHttpServer())
      .get('/products?someUnknownParam=1')
      .set('Authorization', 'Bearer product-read-only')
      .expect(400);
  });
});

// F1.WU4c4 — exact permission metadata table. Exact array equality proves
// create stays create:Product, product PATCH and non-delete variant mutations
// require exactly update:Product, and no TenantCatalogSettings entry leaks
// into product/variant authorization.

describe('ProductsController — permission metadata (F1.WU4c4)', () => {
  const table: Array<[keyof ProductsController, string[][]]> = [
    ['create', [['create', 'Product']]],
    ['update', [['update', 'Product']]],
    ['addVariant', [['update', 'Product']]],
    ['updateVariant', [['update', 'Product']]],
    ['removeVariant', [['delete', 'Product']]],
    ['upsertVariantPrice', [['update', 'Product']]],
    ['removeVariantPrice', [['update', 'Product']]],
    ['bulkUpsertVariantPrices', [['update', 'Product']]],
    ['uploadVariantImage', [['update', 'Product']]],
  ];

  it.each(table)('%s requires exactly %j', (method, expected) => {
    const handler = ProductsController.prototype[method];
    expect(Reflect.getMetadata('required_permissions', handler)).toEqual(
      expected,
    );
  });
});

// F1.WU4b2 — the catalog-field PATCH path keeps update:Product and the
// WU4b1-admitted scalars survive validation and reach the service.

describe('ProductsController — online catalog scalar fields (WU4b2)', () => {
  let app: INestApplication;
  let service: jest.Mocked<ProductsService>;

  let update: jest.Mock<Promise<{ id: string }>, [string, UpdateProductDto]>;

  beforeEach(async () => {
    update = jest
      .fn<Promise<{ id: string }>, [string, UpdateProductDto]>()
      .mockResolvedValue({ id: UUID });
    service = Object.assign(
      makeMockProductsService() as unknown as jest.Mocked<ProductsService>,
      { update },
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [{ provide: ProductsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TestJwtAuthGuard as Type<CanActivate>)
      .overrideGuard(TenantContextGuard)
      .useClass(TestTenantContextGuard as Type<CanActivate>)
      .overrideGuard(PermissionsGuard)
      .useClass(TestPermissionsGuard as Type<CanActivate>)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('PATCH /products/:id with catalog scalars returns 200 with update:Product and forwards the fields', async () => {
    await request(app.getHttpServer() as Server)
      .patch(`/products/${UUID}`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({
        hidePriceInOnlineCatalog: true,
        onlineStockPresentation: 'CUSTOM_QUANTITY',
        onlineStockPresentationCustomQty: 5,
      })
      .expect(200);

    expect(update).toHaveBeenCalledTimes(1);
    const dto = update.mock.calls[0][1];
    expect(dto.hidePriceInOnlineCatalog).toBe(true);
    expect(dto.onlineStockPresentation).toBe('CUSTOM_QUANTITY');
    expect(dto.onlineStockPresentationCustomQty).toBe(5);
  });

  it('PATCH /products/:id with catalog scalars returns 403 for a user without update:Product', async () => {
    await request(app.getHttpServer() as Server)
      .patch(`/products/${UUID}`)
      .set('Authorization', 'Bearer product-read-only')
      .send({ hidePriceInOnlineCatalog: true })
      .expect(403);

    expect(update).not.toHaveBeenCalled();
  });
});

// audit-fixes PRODUCTOS-08 — «Archivar» / «Restaurar» are edits of the
// product (reversible, history untouched): `update:Product`, like the
// customer archive routes.
describe('ProductsController — archive / restore (PRODUCTOS-08)', () => {
  it.each([
    ['archive', [['update', 'Product']]],
    ['restore', [['update', 'Product']]],
  ] as Array<[keyof ProductsController, string[][]]>)(
    '%s requires exactly %j',
    (method, expected) => {
      const handler = ProductsController.prototype[method];
      expect(handler).toBeDefined();
      expect(Reflect.getMetadata('required_permissions', handler)).toEqual(
        expected,
      );
    },
  );

  it('archive passes the logged-in user; restore only the id', async () => {
    const service = {
      archive: jest.fn().mockResolvedValue({ id: UUID }),
      restore: jest.fn().mockResolvedValue({ id: UUID }),
    };
    const controller = new ProductsController(service as never);

    await controller.archive(UUID, { userId: 'user-1' } as never);
    await controller.restore(UUID);

    expect(service.archive).toHaveBeenCalledWith(UUID, 'user-1');
    expect(service.restore).toHaveBeenCalledWith(UUID);
  });
});

// linked-products / T3 (S2, S5, S10, doc 75 §4.1) — `alsoCreateIn` on
// POST /products: the source is created first with the usual body; then each
// target branch gets its copy. Request-level LINKED_* 400s fire before the
// source exists; without `alsoCreateIn` nothing changes.
describe('ProductsController — POST /products alsoCreateIn (linked-products T3)', () => {
  let app: INestApplication;
  let service: {
    create: jest.Mock<Promise<unknown>, [CreateProductDto]>;
    update: jest.Mock;
  };
  const copies = {
    assertTargets: jest.fn((sourceTenantId: string, targets: unknown[]) =>
      assertCopyTargets(sourceTenantId, targets as never),
    ),
    copy: jest.fn(),
  };

  beforeEach(async () => {
    service = makeMockProductsService() as typeof service;
    service.create.mockResolvedValue({ id: UUID, name: 'Croquetas' });
    copies.assertTargets.mockClear();
    copies.copy.mockReset().mockResolvedValue({
      groupId: 'g-1',
      results: [{ tenantId: 'tenant-2', status: 'CREATED', productId: UUID2 }],
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [
        { provide: ProductsService, useValue: service },
        { provide: ProductLinkCopies, useValue: copies },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TestJwtAuthGuard as Type<CanActivate>)
      .overrideGuard(TenantContextGuard)
      .useClass(TestTenantContextGuard as Type<CanActivate>)
      .overrideGuard(PermissionsGuard)
      .useClass(TestPermissionsGuard as Type<CanActivate>)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (body: Record<string, unknown>) =>
    request(app.getHttpServer() as Server)
      .post('/products')
      .set('Authorization', 'Bearer product-full-crud')
      .send(body);

  it('without alsoCreateIn: same create call, same response, no copy, no linkedCopies', async () => {
    const res = await post({ name: 'Croquetas', sku: 'CRO' }).expect(201);
    expect(res.body as unknown).toEqual({ id: UUID, name: 'Croquetas' });
    expect(service.create).toHaveBeenCalledTimes(1);
    const dto = service.create.mock.calls[0][0];
    expect(dto).toBeInstanceOf(CreateProductDto);
    expect({ ...dto }).toEqual({ name: 'Croquetas', sku: 'CRO' });
    expect(copies.assertTargets).not.toHaveBeenCalled();
    expect(copies.copy).not.toHaveBeenCalled();
  });

  it('with alsoCreateIn: creates the source without it, then copies with the body variants, and adds linkedCopies', async () => {
    const variants = [{ name: 'Chico', sku: 'CH' }];
    const alsoCreateIn = [
      { tenantId: 'tenant-2', mode: 'SAME', initialStock: 5 },
      {
        tenantId: 'tenant-3',
        mode: 'CUSTOM',
        overrides: { priceCents: 12000 },
        initialStock: null,
        variants: [
          {
            ref: { index: 0 },
            initialStock: 2,
            overrides: { priceCents: 9900 },
          },
        ],
        lots: [],
      },
    ];
    const res = await post({
      name: 'Croquetas',
      hasVariants: true,
      variants,
      alsoCreateIn,
    }).expect(201);

    expect(res.body as unknown).toEqual({
      id: UUID,
      name: 'Croquetas',
      linkedCopies: {
        groupId: 'g-1',
        results: [
          { tenantId: 'tenant-2', status: 'CREATED', productId: UUID2 },
        ],
      },
    });
    const dto = service.create.mock.calls[0][0];
    expect(dto).not.toHaveProperty('alsoCreateIn');
    expect(copies.assertTargets).toHaveBeenCalledWith('tenant-1', alsoCreateIn);
    expect(copies.copy).toHaveBeenCalledWith({
      actorId: 'user-mgr',
      sourceTenantId: 'tenant-1',
      sourceProductId: UUID,
      targets: alsoCreateIn,
      bodyVariants: variants,
    });
    expect(service.create.mock.invocationCallOrder[0]).toBeLessThan(
      copies.copy.mock.invocationCallOrder[0],
    );
  });

  it('with an empty alsoCreateIn: no group, no results', async () => {
    const res = await post({ name: 'Croquetas', alsoCreateIn: [] }).expect(201);
    expect((res.body as { linkedCopies: unknown }).linkedCopies).toEqual({
      groupId: null,
      results: [],
    });
    expect(copies.copy).not.toHaveBeenCalled();
  });

  it.each([
    ['LINKED_TARGET_IS_SOURCE', [{ tenantId: 'tenant-1', mode: 'SAME' }]],
    [
      'LINKED_TARGET_DUPLICATE',
      [
        { tenantId: 'tenant-2', mode: 'SAME' },
        { tenantId: 'tenant-2', mode: 'SAME' },
      ],
    ],
    [
      'LINKED_STOCK_NOT_PROPAGATED',
      [{ tenantId: 'tenant-2', mode: 'CUSTOM', overrides: { quantity: 4 } }],
    ],
    [
      'LINKED_STOCK_NOT_PROPAGATED',
      [
        {
          tenantId: 'tenant-2',
          mode: 'CUSTOM',
          variants: [{ ref: { index: 0 }, overrides: { lots: [] } }],
        },
      ],
    ],
  ])(
    'answers 400 %s BEFORE creating the source',
    async (code, alsoCreateIn) => {
      const res = await post({ name: 'Croquetas', alsoCreateIn }).expect(400);
      expect((res.body as { error: string }).error).toBe(code);
      expect(service.create).not.toHaveBeenCalled();
      expect(copies.copy).not.toHaveBeenCalled();
    },
  );

  it.each([
    [[{ tenantId: 'tenant-2', mode: 'MAYBE' }]],
    [[{ mode: 'SAME' }]],
    [[{ tenantId: 'tenant-2', mode: 'SAME', initialStock: -1 }]],
    [[{ tenantId: 'tenant-2', mode: 'SAME', extra: true }]],
    [[{ tenantId: 'tenant-2', mode: 'SAME', lots: [{ lotNumber: 'L' }] }]],
    ['not-an-array'],
  ])(
    'rejects a malformed alsoCreateIn %j with 400 and creates nothing',
    async (alsoCreateIn) => {
      await post({ name: 'Croquetas', alsoCreateIn }).expect(400);
      expect(service.create).not.toHaveBeenCalled();
    },
  );

  it('PATCH /products/:id does not accept alsoCreateIn', async () => {
    await request(app.getHttpServer() as Server)
      .patch(`/products/${UUID}`)
      .set('Authorization', 'Bearer product-full-crud')
      .send({ alsoCreateIn: [] })
      .expect(400);
    expect(service.update).not.toHaveBeenCalled();
  });
});
