/**
 * ENVIOS-01 (audit 2026-12-05, Crítico) — the `DeliveryRoute` subject
 * resolver registered for `PermissionsGuard` must actually resolve the
 * route's assigned driver. When it silently returns `null` the guard defers
 * and a driver-only caller can open / act on ANOTHER driver's route.
 */
import { SubjectInstanceResolverRegistry } from '../auth/authorization/subject-instance-resolver';
import { DeliveryRouteSubjectResolverRegistrar } from './delivery-routes.module';

describe('DeliveryRouteSubjectResolverRegistrar (ENVIOS-01)', () => {
  afterEach(() => SubjectInstanceResolverRegistry.__resetForTests());

  it('Given a registered resolver, when the guard resolves `:id`, then it returns the assigned driver of that tenant route', async () => {
    const repo = {
      findDriverUserIdById: jest.fn(() =>
        Promise.resolve({ driverUserId: 'driver-luis' }),
      ),
    };
    const tenantPrisma = { getTenantId: jest.fn(() => 'tenant-1') };
    const registrar = new DeliveryRouteSubjectResolverRegistrar(
      repo as never,
      tenantPrisma as never,
    );
    registrar.onApplicationBootstrap();

    const resolver = SubjectInstanceResolverRegistry.get('DeliveryRoute')!;
    const instance = await resolver.resolveSubject({
      params: { id: 'route-1' },
    } as never);

    expect(instance).toEqual({ driverUserId: 'driver-luis' });
    expect(repo.findDriverUserIdById).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      id: 'route-1',
    });
  });

  it('Given no tenant context, when the guard resolves, then it defers with null', async () => {
    const repo = { findDriverUserIdById: jest.fn() };
    const tenantPrisma = {
      getTenantId: jest.fn(() => {
        throw new Error('no tenant');
      }),
    };
    new DeliveryRouteSubjectResolverRegistrar(
      repo as never,
      tenantPrisma as never,
    ).onApplicationBootstrap();

    const resolver = SubjectInstanceResolverRegistry.get('DeliveryRoute')!;
    await expect(
      resolver.resolveSubject({ params: { id: 'route-1' } } as never),
    ).resolves.toBeNull();
    expect(repo.findDriverUserIdById).not.toHaveBeenCalled();
  });
});
