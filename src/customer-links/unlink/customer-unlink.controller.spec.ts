/**
 * linked-customers / T6 (doc 76 §5.5, §8) — `DELETE /customers/:id/link`:
 * guards, update:Customer in the session branch only, 204 uncached, the
 * person and branch from the token only, 404 CUSTOMER_NOT_LINKED body and
 * the customer-detail 400 for a non-uuid id.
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
import { customerNotLinked } from './customer-not-linked';
import { CustomerUnlinkController } from './customer-unlink.controller';
import { CustomerUnlinker } from './customer-unlinker';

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

describe('CustomerUnlinkController (linked-customers T6)', () => {
  let app: INestApplication;
  const unlinker = { unlink: jest.fn() };
  const del = (path: string) =>
    request(app.getHttpServer() as SupertestApp).delete(path);

  beforeEach(async () => {
    unlinker.unlink.mockReset();
    const moduleRef = await Test.createTestingModule({
      controllers: [CustomerUnlinkController],
      providers: [{ provide: CustomerUnlinker, useValue: unlinker }],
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

  it('is guarded and needs update:Customer in the session branch only', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, CustomerUnlinkController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        Object.getOwnPropertyDescriptor(
          CustomerUnlinkController.prototype,
          'unlink',
        )?.value as object,
      ),
    ).toEqual([['update', 'Customer']]);
  });

  it('204 uncached with the token person and branch', async () => {
    unlinker.unlink.mockResolvedValue(undefined);

    const res = await del(`/customers/${CUSTOMER}/link`).expect(204);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(unlinker.unlink).toHaveBeenCalledWith('u1', 't-centro', CUSTOMER);
  });

  it('404 CUSTOMER_NOT_LINKED body', async () => {
    unlinker.unlink.mockRejectedValue(customerNotLinked());

    const res = await del(`/customers/${CUSTOMER}/link`).expect(404);

    expect(res.body).toMatchObject({
      statusCode: 404,
      code: 'CUSTOMER_NOT_LINKED',
    });
  });

  it('rejects a non-uuid id', async () => {
    await del('/customers/not-a-uuid/link').expect(400);
    expect(unlinker.unlink).not.toHaveBeenCalled();
  });
});
