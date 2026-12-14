/**
 * linked-customers / T8 (S2, S5, doc 76 §6, §8) — customer preview / apply
 * routes: guards and `read:Customer` in the session branch (targets are
 * authorized per branch by the services), the person and branch only from the
 * token, body validation, and 200 for both (per-branch outcomes in the body).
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
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { LinkedCustomerChangesApply } from './customer-changes.apply';
import { LinkedCustomerChangesController } from './customer-changes.controller';
import { LinkedCustomerChangesPreview } from './customer-changes.preview';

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

const allow: CanActivate = { canActivate: () => true };
type SupertestApp = Parameters<typeof request>[0];

describe('LinkedCustomerChangesController (linked-customers T8, S2, S5)', () => {
  let app: INestApplication;
  const preview = { preview: jest.fn() };
  const apply = { apply: jest.fn() };
  const post = (path: string) =>
    request(app.getHttpServer() as SupertestApp).post(path);

  beforeEach(async () => {
    preview.preview.mockReset();
    apply.apply.mockReset();
    const moduleRef = await Test.createTestingModule({
      controllers: [LinkedCustomerChangesController],
      providers: [
        { provide: LinkedCustomerChangesPreview, useValue: preview },
        { provide: LinkedCustomerChangesApply, useValue: apply },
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

  it('is guarded like the customer routes and needs read:Customer in the session branch', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, LinkedCustomerChangesController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    for (const method of ['preview', 'apply']) {
      expect(
        Reflect.getMetadata(
          PERMISSIONS_KEY,
          Object.getOwnPropertyDescriptor(
            LinkedCustomerChangesController.prototype,
            method,
          )?.value as object,
        ),
      ).toEqual([['read', 'Customer']]);
    }
  });

  it('previews with the token person and branch (200, uncached)', async () => {
    preview.preview.mockResolvedValue({
      groupId: null,
      source: { values: {}, redacted: [] },
      branches: [],
    });
    const res = await post(`/customers/${CUSTOMER}/linked/preview`)
      .send({ changes: ['firstName'] })
      .expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(preview.preview).toHaveBeenCalledWith('u1', 't-centro', CUSTOMER, [
      'firstName',
    ]);
  });

  it('applies with the token person and branch (200)', async () => {
    apply.apply.mockResolvedValue({ results: [] });
    const body = {
      changes: ['firstName', 'comments'],
      targets: [
        { tenantId: 't-norte', token: 'v1.x', excludeChanges: ['comments'] },
        { tenantId: 't-sur' },
      ],
    };
    await post(`/customers/${CUSTOMER}/linked/apply`).send(body).expect(200);
    expect(apply.apply).toHaveBeenCalledWith(
      'u1',
      't-centro',
      CUSTOMER,
      expect.objectContaining({
        changes: body.changes,
        targets: [
          expect.objectContaining(body.targets[0]),
          expect.objectContaining(body.targets[1]),
        ],
      }),
    );
  });

  it.each([
    ['preview', {}],
    ['preview', { changes: 'name' }],
    ['preview', { changes: [1] }],
    ['apply', { changes: ['name'] }],
    ['apply', { changes: ['name'], targets: [{}] }],
    ['apply', { changes: ['name'], targets: [{ tenantId: 't', token: 3 }] }],
    [
      'apply',
      {
        changes: ['name'],
        targets: [{ tenantId: 't', excludeChanges: 'name' }],
      },
    ],
    ['apply', { changes: ['name'], targets: [{ tenantId: 't', extra: 1 }] }],
  ])('rejects a malformed %s body with 400', async (route, body) => {
    await post(`/customers/${CUSTOMER}/linked/${route}`).send(body).expect(400);
    expect(preview.preview).not.toHaveBeenCalled();
    expect(apply.apply).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid id', async () => {
    await post('/customers/nope/linked/preview')
      .send({ changes: ['name'] })
      .expect(400);
  });
});
