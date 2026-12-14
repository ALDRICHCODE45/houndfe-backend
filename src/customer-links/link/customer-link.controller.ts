/**
 * linked-customers / T5 (S4, S5) — link existing customers (doc 76 §5.5):
 *
 *   POST /customer-links   update:Customer in the session branch; the other
 *                          involved branches need only a membership
 *                          (CustomerLinker)
 *
 * Answers 200 with per-group results, even when nothing is linked, and
 * `Cache-Control: no-store`. The person and the session branch come only
 * from the JWT.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { CreateCustomerLinksDto } from './customer-link.dto';
import type { CustomerLinkOutcome } from './customer-link.types';
import { CustomerLinker } from './customer-linker';

@Controller('customer-links')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerLinkController {
  constructor(private readonly linker: CustomerLinker) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'Customer'])
  link(
    @Body() dto: CreateCustomerLinksDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CustomerLinkOutcome> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.linker.link(user.userId, user.tenantId, {
      dryRun: dto.dryRun,
      groups: dto.groups.map((g) => ({
        members: g.members.map((m) => ({
          tenantId: m.tenantId,
          customerId: m.customerId,
        })),
      })),
    });
  }
}
