/**
 * shipping-support-policy / T1 (S2; contract §2) — the shipping support
 * policy («apoyo de envío») of the sucursal.
 *
 *   GET  /shipping/support-policy                  read:ShippingSupport
 *   GET  /shipping/support-policy/versions?limit=  read:ShippingSupport
 *   PUT  /shipping/support-policy                  manage:ShippingSupport
 *   POST /shipping/support-policy/preview          read:ShippingSupport
 *
 * The tenant comes from the JWT (no tenant in the path). Bodies are typed
 * `unknown` on purpose: the domain validation answers `400
 * SUPPORT_POLICY_INVALID {field, rule}` (the global ValidationPipe skips
 * non-class bodies). A super admin without a selected tenant gets 403
 * «Tenant context required» (same rule as the chatbot settings routes).
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { ShippingSupportPolicyService } from '../application/shipping-support-policy.service';

function tenantOf(user: AuthenticatedUser): string {
  if (!user.tenantId) throw new ForbiddenException('Tenant context required');
  return user.tenantId;
}

@Controller('shipping/support-policy')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ShippingSupportPolicyController {
  constructor(private readonly policies: ShippingSupportPolicyService) {}

  @Get()
  @RequirePermissions(['read', 'ShippingSupport'])
  @Header('Cache-Control', 'no-store')
  active(@CurrentUser() user: AuthenticatedUser) {
    return this.policies.view(tenantOf(user));
  }

  @Get('versions')
  @RequirePermissions(['read', 'ShippingSupport'])
  @Header('Cache-Control', 'no-store')
  versions(
    @Query('limit') limit: unknown,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.policies.listVersions(tenantOf(user), limit);
  }

  @Put()
  @RequirePermissions(['manage', 'ShippingSupport'])
  @Header('Cache-Control', 'no-store')
  publish(@Body() body: unknown, @CurrentUser() user: AuthenticatedUser) {
    return this.policies.publish(tenantOf(user), user.userId, body);
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'ShippingSupport'])
  @Header('Cache-Control', 'no-store')
  preview(@Body() body: unknown, @CurrentUser() user: AuthenticatedUser) {
    return this.policies.preview(tenantOf(user), body);
  }
}
