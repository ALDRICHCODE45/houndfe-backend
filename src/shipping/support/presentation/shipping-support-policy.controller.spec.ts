/**
 * shipping-support-policy / T1 (S2; contract §2, owner D4) — route
 * permissions and tenant source of the support policy controller.
 */
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import type { ShippingSupportPolicyService } from '../application/shipping-support-policy.service';
import { ShippingSupportPolicyController } from './shipping-support-policy.controller';

describe('ShippingSupportPolicyController', () => {
  it('lives at /shipping/support-policy behind JWT, tenant and permission guards', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, ShippingSupportPolicyController),
    ).toBe('shipping/support-policy');
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ShippingSupportPolicyController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
  });

  it.each([
    ['active', ['read', 'ShippingSupport']],
    ['versions', ['read', 'ShippingSupport']],
    ['preview', ['read', 'ShippingSupport']],
    ['publish', ['manage', 'ShippingSupport']],
  ] as const)('%s requires exactly %j', (method, permission) => {
    expect(
      Reflect.getMetadata(
        'required_permissions',
        ShippingSupportPolicyController.prototype[method],
      ),
    ).toEqual([permission]);
  });

  it('takes the tenant and actor from the JWT', async () => {
    const service = {
      view: jest.fn().mockResolvedValue({}),
      listVersions: jest.fn().mockResolvedValue({ data: [] }),
      publish: jest.fn().mockResolvedValue({}),
      preview: jest.fn().mockResolvedValue({}),
    };
    const controller = new ShippingSupportPolicyController(
      service as unknown as ShippingSupportPolicyService,
    );
    const user = { userId: 'u1', tenantId: 't1' } as AuthenticatedUser;
    await controller.active(user);
    await controller.versions('5', user);
    await controller.publish({ rules: [] }, user);
    await controller.preview({ lines: [] }, user);
    expect(service.view).toHaveBeenCalledWith('t1');
    expect(service.listVersions).toHaveBeenCalledWith('t1', '5');
    expect(service.publish).toHaveBeenCalledWith('t1', 'u1', { rules: [] });
    expect(service.preview).toHaveBeenCalledWith('t1', { lines: [] });
  });
});
