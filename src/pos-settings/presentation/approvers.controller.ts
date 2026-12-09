/**
 * pos-manager-approval / T6 (S8) — approver list for the POS approval prompt.
 *
 *   GET /pos-settings/approvers   update:Sale → [{ id, name, hasPin, lockedUntil }]
 *
 * `update:Sale` is the permission of the manual price / discount routes, so
 * whoever can trigger APPROVAL_REQUIRED can pick an approver. Scoped to the
 * caller's JWT tenant (no tenant in the path). See ApproverDirectoryService
 * for who is listed; no PIN data is ever returned.
 *
 * reserved-stock / T2 (S6) — `?purpose=RESERVED_STOCK` lists the approvers of
 * selling reserved stock (`approve:ReservedStockOverride`); absent or
 * `PRICE_OVERRIDE` keeps the manual price list. Any other value is 400.
 */
import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  ApproverDirectoryService,
  type PosApprover,
} from '../application/approver-directory.service';

@Controller('pos-settings/approvers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ApproversController {
  constructor(private readonly directory: ApproverDirectoryService) {}

  @Get()
  @RequirePermissions(['update', 'Sale'])
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('purpose') purpose?: string,
  ): Promise<PosApprover[]> {
    if (
      purpose !== undefined &&
      purpose !== 'PRICE_OVERRIDE' &&
      purpose !== 'RESERVED_STOCK'
    ) {
      throw new BadRequestException(
        'purpose must be PRICE_OVERRIDE or RESERVED_STOCK',
      );
    }
    return purpose === 'RESERVED_STOCK'
      ? this.directory.list(user.tenantId, 'RESERVED_STOCK')
      : this.directory.list(user.tenantId);
  }
}
