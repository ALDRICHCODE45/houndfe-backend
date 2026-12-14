/**
 * linked-customers / T10 (S3, S5) — a customer's link history (doc 76 §7):
 *
 *   GET /customers/:id/link-history?cursor=&limit=   read:Customer in the
 *                                                    session branch
 *
 * Two path segments after `customers/`, so it never matches
 * `CustomersController`'s `GET /customers/:id`. The person and the session
 * branch come only from the JWT; per-branch visibility of customers is
 * decided by `CustomerLinkHistory` (BranchAuthority). `limit` and `cursor`
 * are validated there (400 INVALID_ARGUMENT).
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
import {
  CustomerLinkHistory,
  type CustomerLinkHistoryPage,
} from './customer-link-history.service';

export class CustomerLinkHistoryQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  cursor?: string;

  /** 1–50 (validated by CustomerLinkHistory: 400 INVALID_ARGUMENT). */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  limit?: string;
}

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerLinkHistoryController {
  constructor(private readonly history: CustomerLinkHistory) {}

  @Get(':id/link-history')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  read(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CustomerLinkHistoryQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CustomerLinkHistoryPage> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.history.read(user.userId, user.tenantId, id, {
      cursor: query.cursor,
      limit: query.limit,
    });
  }
}
