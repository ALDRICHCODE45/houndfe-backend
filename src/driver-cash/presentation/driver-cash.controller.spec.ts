/**
 * audit-decisions-r2 / T7 (S9) — driver cash routes: permission per route,
 * guards, and the JWT subject as the acting user (never a body/query field).
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { DriverCashController } from './driver-cash.controller';

const permissionsOf = (method: keyof DriverCashController): unknown =>
  Reflect.getMetadata(PERMISSIONS_KEY, DriverCashController.prototype[method]);

describe('DriverCashController (S9)', () => {
  it('guards every route with JWT, tenant context and permissions', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, DriverCashController)).toEqual([
      JwtAuthGuard,
      TenantContextGuard,
      PermissionsGuard,
    ]);
  });

  it.each([
    ['me', ['create', 'DriverCashHandover']],
    ['createHandover', ['create', 'DriverCashHandover']],
    ['listHandovers', ['update', 'DriverCashHandover']],
    ['receiveHandover', ['update', 'DriverCashHandover']],
    ['custody', ['read', 'DriverCashCustody']],
  ] as const)('%s requires %j', (method, permission) => {
    expect(permissionsOf(method)).toEqual([permission]);
  });

  it('acts as the authenticated user', async () => {
    const service = {
      getMyBalance: jest.fn(() => Promise.resolve({})),
      createHandover: jest.fn(() => Promise.resolve({})),
      receiveHandover: jest.fn(() => Promise.resolve({})),
      listHandovers: jest.fn(() => Promise.resolve({ items: [] })),
      listCustody: jest.fn(() => Promise.resolve({})),
    };
    const controller = new DriverCashController(service as never);
    const user = { userId: 'driver-1' } as AuthenticatedUser;

    await controller.me(user);
    await controller.createHandover({ declaredCents: 100 }, 'key-1', user);
    await controller.receiveHandover(
      'h-1',
      { cashSessionId: 's-1', receivedCents: 100 },
      'key-2',
      user,
    );
    await controller.listHandovers({});

    expect(service.getMyBalance).toHaveBeenCalledWith('driver-1');
    expect(service.createHandover).toHaveBeenCalledWith(
      'driver-1',
      { declaredCents: 100 },
      'key-1',
    );
    expect(service.receiveHandover).toHaveBeenCalledWith(
      'driver-1',
      'h-1',
      { cashSessionId: 's-1', receivedCents: 100 },
      'key-2',
    );
    expect(service.listHandovers).toHaveBeenCalledWith('PENDING');
  });
});
