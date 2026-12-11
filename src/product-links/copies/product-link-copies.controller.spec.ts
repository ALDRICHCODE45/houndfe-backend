/**
 * linked-products / T3 (S5, S9, doc 75 §4.2) — POST /product-links/copies:
 * read:Product in the session branch, the person and branch from the JWT,
 * LINKED_* 400s before any copy, NOT_FOUND per item.
 */
import {
  ForbiddenException,
  INestApplication,
  ValidationPipe,
  type CanActivate,
  type ExecutionContext,
  type Type,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'http';
import request from 'supertest';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { ProductLinkCopiesController } from './product-link-copies.controller';
import { ProductLinkCopies } from './product-link-copies.service';

const SOURCE = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';

class TestJwtGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      user?: unknown;
    }>();
    const perms =
      req.headers.authorization === 'Bearer reader' ? ['read:Product'] : [];
    req.user = {
      userId: 'user-ana',
      tenantId: 'centro',
      tenantSlug: 'centro',
      isSuperAdmin: false,
      permissions: perms,
    };
    return true;
  }
}

class TestPermissionsGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ user: { permissions: string[] } }>();
    const required = (Reflect.getMetadata(
      'required_permissions',
      context.getHandler(),
    ) ?? []) as string[][];
    for (const [action, subject] of required) {
      if (!req.user.permissions.includes(`${action}:${subject}`))
        throw new ForbiddenException('Insufficient permissions');
    }
    return true;
  }
}

describe('POST /product-links/copies', () => {
  let app: INestApplication;
  const copies = {
    copyItems: jest.fn(),
  };

  beforeEach(async () => {
    copies.copyItems.mockReset();
    const real = new ProductLinkCopies(
      { loadSource: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    copies.copyItems.mockImplementation(
      (_actor: string, tenant: string, items: never[]) => {
        // The real request-level checks, then a canned outcome.
        items.forEach((item: { targets: never[] }) =>
          real.assertTargets(tenant, item.targets),
        );
        return Promise.resolve({
          items: [
            {
              sourceProductId: SOURCE,
              groupId: 'g-1',
              results: [
                { tenantId: 'norte', status: 'CREATED', productId: 'p-n' },
              ],
            },
          ],
        });
      },
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductLinkCopiesController],
      providers: [{ provide: ProductLinkCopies, useValue: copies }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TestJwtGuard as Type<CanActivate>)
      .overrideGuard(TenantContextGuard)
      .useValue({ canActivate: () => true })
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

  afterEach(() => app.close());

  const post = (body: unknown, token = 'reader') =>
    request(app.getHttpServer() as Server)
      .post('/product-links/copies')
      .set('Authorization', `Bearer ${token}`)
      .send(body as object);

  it('requires read:Product in the session branch', async () => {
    expect(
      Reflect.getMetadata(
        'required_permissions',
        Object.getOwnPropertyDescriptor(
          ProductLinkCopiesController.prototype,
          'copy',
        )!.value as object,
      ),
    ).toEqual([['read', 'Product']]);
    await post(
      {
        items: [
          {
            sourceProductId: SOURCE,
            targets: [{ tenantId: 'norte', mode: 'SAME' }],
          },
        ],
      },
      'nobody',
    ).expect(403);
    expect(copies.copyItems).not.toHaveBeenCalled();
  });

  it('copies with the person and branch of the JWT and answers 200 with per-item results', async () => {
    const items = [
      {
        sourceProductId: SOURCE,
        targets: [
          {
            tenantId: 'norte',
            mode: 'CUSTOM',
            overrides: { priceCents: 100 },
            variants: [{ ref: { sourceVariantId: 'v-1' }, initialStock: 2 }],
          },
        ],
      },
    ];
    const res = await post({ items }).expect(200);
    expect(res.body).toEqual({
      items: [
        {
          sourceProductId: SOURCE,
          groupId: 'g-1',
          results: [{ tenantId: 'norte', status: 'CREATED', productId: 'p-n' }],
        },
      ],
    });
    expect(copies.copyItems).toHaveBeenCalledWith('user-ana', 'centro', [
      expect.objectContaining({ sourceProductId: SOURCE }),
    ]);
  });

  it.each([
    ['LINKED_TARGET_IS_SOURCE', [{ tenantId: 'centro', mode: 'SAME' }]],
    [
      'LINKED_TARGET_DUPLICATE',
      [
        { tenantId: 'norte', mode: 'SAME' },
        { tenantId: 'norte', mode: 'CUSTOM' },
      ],
    ],
    [
      'LINKED_STOCK_NOT_PROPAGATED',
      [{ tenantId: 'norte', mode: 'CUSTOM', overrides: { lots: [] } }],
    ],
  ])('answers 400 %s', async (code, targets) => {
    const res = await post({
      items: [{ sourceProductId: SOURCE, targets }],
    }).expect(400);
    expect((res.body as { error: string }).error).toBe(code);
  });

  it.each([
    [{}],
    [{ items: [] }],
    [
      {
        items: [
          {
            sourceProductId: 'not-a-uuid',
            targets: [{ tenantId: 'n', mode: 'SAME' }],
          },
        ],
      },
    ],
    [{ items: [{ sourceProductId: SOURCE, targets: [] }] }],
  ])('rejects a malformed body %j', async (body) => {
    await post(body).expect(400);
    expect(copies.copyItems).not.toHaveBeenCalled();
  });
});
