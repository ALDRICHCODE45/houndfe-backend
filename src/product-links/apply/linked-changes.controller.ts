/**
 * linked-products / T5 (S9, S11, S12) — «¿Aplicar también en…?» (doc 75 §5):
 *
 *   POST /products/:id/linked/preview   read:Product in the session branch
 *   POST /products/:id/linked/apply     read:Product in the session branch
 *
 * The source is only read in the session branch; every target branch is
 * authorized on its own by LinkedChangesApply (membership + the permissions
 * of the equivalent edit there). Both answer 200: per-branch outcomes travel
 * in the body, never as an HTTP error. The person and the session branch come
 * only from the JWT. Three path segments after `products/`, so they never
 * clash with ProductsController routes.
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
import { LinkedChangesApply } from './linked-changes.apply';
import { LinkedApplyDto, LinkedPreviewDto } from './linked-changes.dto';
import { LinkedChangesPreview } from './linked-changes.preview';
import type { ApplyOutcome, LinkedPreview } from './linked-changes.types';

@Controller('products')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class LinkedChangesController {
  constructor(
    private readonly previewer: LinkedChangesPreview,
    private readonly applier: LinkedChangesApply,
  ) {}

  @Post(':id/linked/preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Product'])
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkedPreviewDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkedPreview> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.previewer.preview(user.userId, user.tenantId, id, dto.changes);
  }

  @Post(':id/linked/apply')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'Product'])
  apply(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkedApplyDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ApplyOutcome> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.applier.apply(user.userId, user.tenantId, id, {
      changes: dto.changes,
      targets: dto.targets,
    });
  }
}
