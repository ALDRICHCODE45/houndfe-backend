/**
 * linked-products / T2 (S6, S7, S9) — linked product reads (doc 75 §3.3):
 *
 *   GET /products/:id/linked   read:Product in the session branch
 *
 * Two path segments after `products/`, so it never matches
 * `ProductsController`'s `GET /products/:id`. The person and the session
 * branch come only from the JWT; per-branch access is computed by
 * `LinkedProductsReader`.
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
  LinkedProductsReader,
  type LinkedProductsView,
} from './linked-products.reader';

@Controller('products')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class LinkedProductsController {
  constructor(private readonly reader: LinkedProductsReader) {}

  @Get(':id/linked')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Product'])
  linked(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkedProductsView> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.reader.read(user.userId, user.tenantId, id);
  }
}
