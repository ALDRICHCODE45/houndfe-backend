/**
 * linked-products / T1 — cross-branch product link routes (doc 75):
 *
 *   GET /product-links/branches   read:Product in the session branch (§3.1)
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
import { ProductLinkBranches } from './product-link-branches';

@Controller('product-links')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ProductLinksController {
  constructor(private readonly branchList: ProductLinkBranches) {}

  @Get('branches')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Product'])
  branches(@CurrentUser() user: AuthenticatedUser) {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.branchList.list(user.userId, user.tenantId);
  }
}
