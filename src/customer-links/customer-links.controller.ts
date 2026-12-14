/**
 * linked-customers / T1 — cross-branch customer link routes (doc 76):
 *
 *   GET /customer-links/branches   read:Customer in the session branch (§3.1)
 *
 * The person and the session branch come only from the JWT.
 */
import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { CustomerLinkBranches } from './customer-link-branches';

@Controller('customer-links')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerLinksController {
  constructor(private readonly branchList: CustomerLinkBranches) {}

  @Get('branches')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  branches(@CurrentUser() user: AuthenticatedUser) {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.branchList.list(user.userId, user.tenantId);
  }
}
