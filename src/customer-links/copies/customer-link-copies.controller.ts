/**
 * linked-customers / T3 — POST /customer-links/copies (doc 76 §4.1): copy
 * customers of the session branch to other branches as linked copies.
 *
 * `read:Customer` in the session branch (the source is only read); every
 * target branch is authorized on its own (membership + `create:Customer`
 * there, and the pet create permission when pets are copied; see
 * CustomerLinkCopies); `onDuplicate: LINK` also needs `update:Customer` in
 * the session branch (linking, doc 76 §5.2), else that branch is SKIPPED
 * NO_PERMISSION. Request-level LINKED_* errors are 400 before anything
 * is written; per-branch outcomes travel in `results`, never as an HTTP
 * error. Idempotent per branch (ALREADY_LINKED). The person and the session
 * branch come only from the JWT.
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
import { CreateCustomerCopiesDto } from './create-customer-copies.dto';
import { CustomerLinkCopies } from './customer-link-copies.service';

@Controller('customer-links')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerLinkCopiesController {
  constructor(private readonly copies: CustomerLinkCopies) {}

  @Post('copies')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'Customer'])
  copy(
    @Body() dto: CreateCustomerCopiesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.copies.copyItems(user.userId, user.tenantId, dto.items);
  }
}
