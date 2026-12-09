/* eslint-disable @typescript-eslint/unbound-method -- handler references read decorator metadata only. */
/**
 * pos-manager-approval / T6 (S8) — HTTP adapter of the approver list.
 *
 *   GET /pos-settings/approvers   update:Sale (who can request an approval)
 *
 * Always the caller's JWT tenant (no tenant in the path).
 */
import {
  GUARDS_METADATA,
  HEADERS_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import type { ApproverDirectoryService } from '../application/approver-directory.service';
import { ApproversController } from './approvers.controller';

describe('ApproversController (S8)', () => {
  const directory = { list: jest.fn().mockResolvedValue([{ id: 'a' }]) };
  const controller = new ApproversController(
    directory as unknown as ApproverDirectoryService,
  );

  it('is mounted at pos-settings/approvers behind JWT, tenant context and permissions', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ApproversController)).toBe(
      'pos-settings/approvers',
    );
    expect(Reflect.getMetadata(GUARDS_METADATA, ApproversController)).toEqual([
      JwtAuthGuard,
      TenantContextGuard,
      PermissionsGuard,
    ]);
  });

  it('requires update:Sale and is not cached', () => {
    const handler = ApproversController.prototype.list;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual([
      ['update', 'Sale'],
    ]);
    expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  it("lists the approvers of the caller's JWT tenant", async () => {
    const user: AuthenticatedUser = {
      userId: 'u1',
      email: 'u1@x.invalid',
      tenantId: 't1',
      tenantSlug: 'centro',
      isSuperAdmin: false,
    };
    await expect(controller.list(user)).resolves.toEqual([{ id: 'a' }]);
    expect(directory.list).toHaveBeenCalledWith('t1');
  });

  it('customer-credit / T1 — ?purpose=CREDIT_LIMIT lists the credit approvers; unknown purposes are 400', async () => {
    const user: AuthenticatedUser = {
      userId: 'u1',
      email: 'u1@x.invalid',
      tenantId: 't1',
      tenantSlug: 'centro',
      isSuperAdmin: false,
    };
    directory.list.mockClear();
    await controller.list(user, 'CREDIT_LIMIT');
    expect(directory.list).toHaveBeenCalledWith('t1', 'CREDIT_LIMIT');
    await controller.list(user, 'RESERVED_STOCK');
    expect(directory.list).toHaveBeenLastCalledWith('t1', 'RESERVED_STOCK');
    await controller.list(user, 'PRICE_OVERRIDE');
    expect(directory.list).toHaveBeenLastCalledWith('t1');
    expect(() => controller.list(user, 'CREDIT')).toThrow(
      'purpose must be PRICE_OVERRIDE, RESERVED_STOCK or CREDIT_LIMIT',
    );
  });
});
