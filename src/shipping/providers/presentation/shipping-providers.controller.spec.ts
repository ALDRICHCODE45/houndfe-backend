/**
 * pos-orders-shipping / T1 (S2, S8) — both provider routes need read:Shipment
 * (contract §10.7) and pass the query through to the service.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import type { ShippingProvidersService } from '../application/shipping-providers.service';
import { ShippingProvidersController } from './shipping-providers.controller';

describe('ShippingProvidersController', () => {
  it.each(['providers', 'locations'] as const)(
    '%s requires exactly read:Shipment',
    (method) => {
      const handler = ShippingProvidersController.prototype[method];
      expect(Reflect.getMetadata('required_permissions', handler)).toEqual([
        ['read', 'Shipment'],
      ]);
    },
  );

  it('runs JWT, tenant context and permissions guards', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ShippingProvidersController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
  });

  const user = { userId: 'u1', tenantId: 't1' } as AuthenticatedUser;

  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
    ['1', true],
    [['true', 'false'], false],
  ])('withBalance=%j asks balance: %s', async (raw, expected) => {
    const listProviders = jest.fn().mockResolvedValue({ providers: [] });
    const controller = new ShippingProvidersController({
      listProviders,
    } as unknown as ShippingProvidersService);
    await controller.providers(raw as string | undefined, user);
    expect(listProviders).toHaveBeenCalledWith('t1', expected);
  });

  it('passes the raw zipCode to the service', async () => {
    const locations = jest.fn().mockResolvedValue({});
    const controller = new ShippingProvidersController({
      locations,
    } as unknown as ShippingProvidersService);
    await controller.locations('44630');
    expect(locations).toHaveBeenCalledWith('44630');
  });
});
