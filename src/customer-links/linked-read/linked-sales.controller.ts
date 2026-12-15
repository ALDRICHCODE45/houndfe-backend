/**
 * move-user-customer / T8 (doc 80 §4.4, phase 4) — «Ventas en Centro»:
 *
 *   GET /customers/:id/linked/:tenantId/sales?cursor=&limit=
 *       read:Customer in the session branch (guard); membership + read:Sale
 *       in `:tenantId` checked by `LinkedSalesReader` (403 NOT_A_MEMBER /
 *       NO_PERMISSION); 404 unless that branch's customer is linked to `:id`.
 *
 * Four path segments after `customers/`, so it never matches the customer
 * routes. Branch ids are opaque strings; the person and the session branch
 * come only from the JWT.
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
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  LINKED_SALES_MAX_LIMIT,
  LinkedSalesReader,
  type LinkedSalesPage,
} from './linked-sales.reader';

export class LinkedSalesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(LINKED_SALES_MAX_LIMIT)
  limit?: number;
}

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class LinkedSalesController {
  constructor(private readonly reader: LinkedSalesReader) {}

  @Get(':id/linked/:tenantId/sales')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  sales(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('tenantId') tenantId: string,
    @Query() query: LinkedSalesQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkedSalesPage> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.reader.page(user.userId, user.tenantId, id, tenantId, query);
  }
}
