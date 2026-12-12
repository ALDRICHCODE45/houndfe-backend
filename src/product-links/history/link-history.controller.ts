/**
 * linked-products / T12 (S9, S14) — a product's link history (doc 75 §8.1):
 *
 *   GET /products/:id/link-history?cursor=&limit=   read:Product in the
 *                                                   session branch
 *
 * Two path segments after `products/`, so it never matches
 * `ProductsController`'s `GET /products/:id`. The person and the session
 * branch come only from the JWT; per-branch visibility of products is
 * decided by `LinkHistory` (BranchAuthority). `limit` and `cursor` are
 * validated there (400 INVALID_ARGUMENT).
 */
import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { LinkHistory, type LinkHistoryPage } from './link-history.service';

export class LinkHistoryQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  cursor?: string;

  /** 1–50 (validated by LinkHistory: 400 INVALID_ARGUMENT). */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  limit?: string;
}

@Controller('products')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class LinkHistoryController {
  constructor(private readonly history: LinkHistory) {}

  @Get(':id/link-history')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Product'])
  read(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: LinkHistoryQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkHistoryPage> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.history.read(user.userId, user.tenantId, id, {
      cursor: query.cursor,
      limit: query.limit,
    });
  }
}
