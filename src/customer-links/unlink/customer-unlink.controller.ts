/**
 * linked-customers / T6 (S5, doc 76 §5.5, §8):
 *
 *   DELETE /customers/:id/link   update:Customer in the session branch only
 *
 * 204, `Cache-Control: no-store`. The person and the session branch come
 * only from the JWT. Two path segments after `customers/` with DELETE, which
 * CustomersController does not use.
 */
import {
  Controller,
  Delete,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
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
import { CustomerUnlinker } from './customer-unlinker';

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerUnlinkController {
  constructor(private readonly unlinker: CustomerUnlinker) {}

  @Delete(':id/link')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'Customer'])
  async unlink(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    await this.unlinker.unlink(user.userId, user.tenantId, id);
  }
}
