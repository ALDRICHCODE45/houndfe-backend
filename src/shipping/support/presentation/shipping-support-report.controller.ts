/**
 * shipping-support-policy / T3 (S4; contract §4.3, §11.1 Q5, §12.5) — the
 * shipping support report of the sucursal.
 *
 *   GET /shipping/support-policy/report?from=&to=&groupBy=  read:ShippingSupport
 *
 * Same prefix, guards and tenant rule as `ShippingSupportPolicyController`
 * (a separate class so the policy controller keeps its single dependency).
 * The query is read raw: the domain answers `400 SUPPORT_REPORT_INVALID
 * {field, rule}`.
 */
import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { ShippingSupportReportService } from '../application/shipping-support-report.service';

@Controller('shipping/support-policy')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ShippingSupportReportController {
  constructor(private readonly reports: ShippingSupportReportService) {}

  @Get('report')
  @RequirePermissions(['read', 'ShippingSupport'])
  @Header('Cache-Control', 'no-store')
  report(
    @Query('from') from: unknown,
    @Query('to') to: unknown,
    @Query('groupBy') groupBy: unknown,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (!user.tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    return this.reports.report(user.tenantId, { from, to, groupBy });
  }
}
