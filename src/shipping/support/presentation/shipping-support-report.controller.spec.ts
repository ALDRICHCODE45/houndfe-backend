/**
 * shipping-support-policy / T3 (S4; contract §11.1 Q5) — route, guards,
 * permission and tenant source of the support report controller.
 */
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import type { ShippingSupportReportService } from '../application/shipping-support-report.service';
import { ShippingSupportReportController } from './shipping-support-report.controller';

/** The route handler, read without detaching a method (unbound-method). */
const handler = Reflect.get(
  ShippingSupportReportController.prototype,
  'report',
) as object;

describe('ShippingSupportReportController', () => {
  it('GET /shipping/support-policy/report behind JWT, tenant and permission guards', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, ShippingSupportReportController),
    ).toBe('shipping/support-policy');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('report');
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ShippingSupportReportController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    expect(Reflect.getMetadata('required_permissions', handler)).toEqual([
      ['read', 'ShippingSupport'],
    ]);
  });

  it('takes the tenant from the JWT and passes the raw query', async () => {
    const service = { report: jest.fn().mockResolvedValue({}) };
    const controller = new ShippingSupportReportController(
      service as unknown as ShippingSupportReportService,
    );
    await controller.report('2026-12-01', '2026-12-02', 'rule', {
      userId: 'u1',
      tenantId: 't1',
    } as AuthenticatedUser);
    expect(service.report).toHaveBeenCalledWith('t1', {
      from: '2026-12-01',
      to: '2026-12-02',
      groupBy: 'rule',
    });
    expect(() =>
      controller.report('a', 'b', undefined, {
        userId: 'u1',
        tenantId: null,
      } as unknown as AuthenticatedUser),
    ).toThrow(ForbiddenException);
  });
});
