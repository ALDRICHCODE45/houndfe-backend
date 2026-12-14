/**
 * linked-customers / T6 (S5, S7, doc 76 §5.3, §8):
 *
 *   GET /customers/:id/linked/:tenantId/prefill
 *       read:Customer in the session branch (route guard); read:Customer in
 *       `:tenantId` is checked by CustomerPrefill (403 otherwise)
 *
 * Read-only, `Cache-Control: no-store`. The person and the session branch
 * come only from the JWT. Four path segments after `customers/`, so it never
 * matches another customer route.
 */
import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  CustomerPrefill,
  type CustomerPrefillView,
} from './customer-prefill.service';

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerPrefillController {
  constructor(private readonly service: CustomerPrefill) {}

  @Get(':id/linked/:tenantId/prefill')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  prefill(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('tenantId') tenantId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CustomerPrefillView> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.service.prefill(user.userId, user.tenantId, id, tenantId);
  }
}
