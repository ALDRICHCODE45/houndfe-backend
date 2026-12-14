/**
 * linked-products / T3 — POST /product-links/copies (doc 75 §4.2): copy
 * products of the session branch to other branches.
 *
 * `read:Product` in the session branch (the source is only read); every
 * target branch is authorized on its own (membership + `create:Product`
 * there, see ProductLinkCopies). Request-level LINKED_* errors are 400 before
 * anything is written; per-branch outcomes travel in `results`, never as an
 * HTTP error. Idempotent per branch (ALREADY_LINKED). The person and the
 * session branch come only from the JWT.
 */
import {
  Body,
  Controller,
  ForbiddenException,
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
import { CreateLinkedCopiesDto } from './create-linked-copies.dto';
import { ProductLinkCopies } from './product-link-copies.service';

@Controller('product-links')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ProductLinkCopiesController {
  constructor(private readonly copies: ProductLinkCopies) {}

  @Post('copies')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'Product'])
  copy(
    @Body() dto: CreateLinkedCopiesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.copies.copyItems(user.userId, user.tenantId, dto.items);
  }
}
