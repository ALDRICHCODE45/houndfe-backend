/**
 * linked-customers / T3 (S4, doc 76 §4.1, §10) — POST /customer-links/copies:
 * read:Customer in the session branch, the person and branch from the JWT,
 * LINKED_* 400s before any copy, body limits (50 targets, 200 items).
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
import { CustomerLinkCopiesController } from './customer-link-copies.controller';
import { CustomerLinkCopies } from './customer-link-copies.service';

const SOURCE = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';

class TestJwtGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      user?: unknown;
    }>();
    const perms =
      req.headers.authorization === 'Bearer reader' ? ['read:Customer'] : [];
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

describe('POST /customer-links/copies', () => {
  let app: INestApplication;
  const copies = { copyItems: jest.fn() };

  beforeEach(async () => {
    copies.copyItems.mockReset();
    const real = new CustomerLinkCopies(
      { loadSource: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    copies.copyItems.mockImplementation(
      (_actor: string, tenant: string, items: never[]) => {
        // The real request-level checks, then a canned outcome.
        real.assertItems(tenant, items);
        return Promise.resolve({
          items: [
            {
              sourceCustomerId: SOURCE,
              groupId: 'g-1',
              results: [
                { tenantId: 'norte', status: 'CREATED', customerId: 'c-n' },
              ],
            },
          ],
        });
      },
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [CustomerLinkCopiesController],
      providers: [{ provide: CustomerLinkCopies, useValue: copies }],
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
      .post('/customer-links/copies')
      .set('Authorization', `Bearer ${token}`)
      .send(body as object);

  it('requires read:Customer in the session branch', async () => {
    expect(
      Reflect.getMetadata(
        'required_permissions',
        Object.getOwnPropertyDescriptor(
          CustomerLinkCopiesController.prototype,
          'copy',
        )!.value as object,
      ),
    ).toEqual([['read', 'Customer']]);
    await post(
      { items: [{ sourceCustomerId: SOURCE, targets: [{ tenantId: 'n' }] }] },
      'nobody',
    ).expect(403);
    expect(copies.copyItems).not.toHaveBeenCalled();
  });

  it('copies with the person and branch of the JWT and answers 200', async () => {
    const items = [
      {
        sourceCustomerId: SOURCE,
        targets: [
          {
            tenantId: 'norte',
            include: { commercial: true, pets: false },
            onDuplicate: 'LINK',
          },
        ],
      },
    ];
    const res = await post({ items }).expect(200);
    expect(res.body).toEqual({
      items: [
        {
          sourceCustomerId: SOURCE,
          groupId: 'g-1',
          results: [
            { tenantId: 'norte', status: 'CREATED', customerId: 'c-n' },
          ],
        },
      ],
    });
    expect(copies.copyItems).toHaveBeenCalledWith('user-ana', 'centro', [
      expect.objectContaining({
        sourceCustomerId: SOURCE,
        targets: [
          expect.objectContaining({
            tenantId: 'norte',
            onDuplicate: 'LINK',
            include: expect.objectContaining({
              commercial: true,
              pets: false,
            }) as unknown,
          }),
        ],
      }),
    ]);
  });

  it.each([
    ['LINKED_TARGET_IS_SOURCE', [{ tenantId: 'centro' }]],
    ['LINKED_TARGET_DUPLICATE', [{ tenantId: 'norte' }, { tenantId: 'norte' }]],
  ])('answers 400 %s', async (code, targets) => {
    const res = await post({
      items: [{ sourceCustomerId: SOURCE, targets }],
    }).expect(400);
    expect((res.body as { error: string }).error).toBe(code);
  });

  const target = (i: number) => ({ tenantId: `t-${i}` });
  it.each([
    [{}],
    [{ items: [] }],
    [{ items: [{ sourceCustomerId: 'not-a-uuid', targets: [target(0)] }] }],
    [{ items: [{ sourceCustomerId: SOURCE, targets: [] }] }],
    [
      {
        items: [
          {
            sourceCustomerId: SOURCE,
            targets: Array.from({ length: 51 }, (_, i) => target(i)),
          },
        ],
      },
    ],
    [
      {
        items: Array.from({ length: 201 }, () => ({
          sourceCustomerId: SOURCE,
          targets: [target(0)],
        })),
      },
    ],
    [
      {
        items: [
          {
            sourceCustomerId: SOURCE,
            targets: [{ tenantId: 'norte', onDuplicate: 'MERGE' }],
          },
        ],
      },
    ],
    [
      {
        items: [
          {
            sourceCustomerId: SOURCE,
            targets: [{ tenantId: 'norte', include: { credit: true } }],
          },
        ],
      },
    ],
  ])('rejects a malformed body #%#', async (body) => {
    await post(body).expect(400);
    expect(copies.copyItems).not.toHaveBeenCalled();
  });
});
