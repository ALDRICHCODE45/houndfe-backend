/**
 * linked-customers / T8 (S2, S5, S8) — «¿Aplicar también en…?» for
 * customers (doc 76 §6, §8):
 *
 *   POST /customers/:id/linked/preview   read:Customer in the session branch
 *   POST /customers/:id/linked/apply     read:Customer in the session branch
 *
 * The source is only read in the session branch; every target branch is
 * authorized on its own by LinkedCustomerChangesApply (membership + the
 * permissions of the equivalent routes there). Both answer 200: per-branch
 * outcomes travel in the body, never as an HTTP error. The person and the
 * session branch come only from the JWT. Three path segments after
 * `customers/`, so they never clash with CustomersController routes.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { LinkedCustomerChangesApply } from './customer-changes.apply';
import {
  LinkedCustomerApplyDto,
  LinkedCustomerPreviewDto,
} from './customer-changes.dto';
import { LinkedCustomerChangesPreview } from './customer-changes.preview';
import type {
  ApplyOutcome,
  LinkedCustomerPreview,
} from './customer-changes.types';

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class LinkedCustomerChangesController {
  constructor(
    private readonly previewer: LinkedCustomerChangesPreview,
    private readonly applier: LinkedCustomerChangesApply,
  ) {}

  @Post(':id/linked/preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkedCustomerPreviewDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkedCustomerPreview> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.previewer.preview(user.userId, user.tenantId, id, dto.changes);
  }

  @Post(':id/linked/apply')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'Customer'])
  apply(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkedCustomerApplyDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ApplyOutcome> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.applier.apply(user.userId, user.tenantId, id, {
      changes: dto.changes,
      targets: dto.targets,
    });
  }
}
