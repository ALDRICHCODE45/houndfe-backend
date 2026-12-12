/**
 * linked-customers / T6 (S7, doc 76 §5.3, §8) — `GET
 * /customers/:id/linked/:tenantId/prefill`: guards, read:Customer in the
 * session branch (the other branch is checked by CustomerPrefill), the
 * person and branch from the token only, uncached, the customer-detail 400
 * for a non-uuid id and the CUSTOMER_NOT_LINKED body.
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
import { customerNotLinked } from '../unlink/customer-not-linked';
import { CustomerPrefillController } from './customer-prefill.controller';
import { CustomerPrefill } from './customer-prefill.service';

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

describe('CustomerPrefillController (linked-customers T6)', () => {
  let app: INestApplication;
  const prefill = { prefill: jest.fn() };
  const get = (path: string) =>
    request(app.getHttpServer() as SupertestApp).get(path);

  beforeEach(async () => {
    prefill.prefill.mockReset();
    const moduleRef = await Test.createTestingModule({
      controllers: [CustomerPrefillController],
      providers: [{ provide: CustomerPrefill, useValue: prefill }],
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
      Reflect.getMetadata(GUARDS_METADATA, CustomerPrefillController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        Object.getOwnPropertyDescriptor(
          CustomerPrefillController.prototype,
          'prefill',
        )?.value as object,
      ),
    ).toEqual([['read', 'Customer']]);
  });

  it('reads with the token person and branch, uncached', async () => {
    const view = { fields: {}, addresses: [], pets: [] };
    prefill.prefill.mockResolvedValue(view);

    const res = await get(
      `/customers/${CUSTOMER}/linked/t-norte/prefill`,
    ).expect(200);

    expect(res.body).toEqual(view);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(prefill.prefill).toHaveBeenCalledWith(
      'u1',
      't-centro',
      CUSTOMER,
      't-norte',
    );
  });

  it('404 CUSTOMER_NOT_LINKED body', async () => {
    prefill.prefill.mockRejectedValue(customerNotLinked());

    const res = await get(
      `/customers/${CUSTOMER}/linked/t-norte/prefill`,
    ).expect(404);

    expect(res.body).toMatchObject({ code: 'CUSTOMER_NOT_LINKED' });
  });

  it('rejects a non-uuid id', async () => {
    await get('/customers/not-a-uuid/linked/t-norte/prefill').expect(400);
    expect(prefill.prefill).not.toHaveBeenCalled();
  });
});
