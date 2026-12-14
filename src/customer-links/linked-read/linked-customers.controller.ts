/**
 * linked-customers / T2 (S3, S5) — linked customer reads (doc 76 §3.3, §8):
 *
 *   GET /customers/:id/linked   read:Customer in the session branch
 *
 * Two path segments after `customers/`, so it never matches
 * `CustomersController`'s `GET /customers/:id`. The person and the session
 * branch come only from the JWT; per-branch access is computed by
 * `LinkedCustomersReader`.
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
  LinkedCustomersReader,
  type LinkedCustomersView,
} from './linked-customers.reader';

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class LinkedCustomersController {
  constructor(private readonly reader: LinkedCustomersReader) {}

  @Get(':id/linked')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  linked(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkedCustomersView> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.reader.read(user.userId, user.tenantId, id);
  }
}
