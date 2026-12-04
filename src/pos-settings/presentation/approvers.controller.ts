/**
 * pos-manager-approval / T6 (S8) — approver list for the POS approval prompt.
 *
 *   GET /pos-settings/approvers   update:Sale → [{ id, name, hasPin, lockedUntil }]
 *
 * `update:Sale` is the permission of the manual price / discount routes, so
 * whoever can trigger APPROVAL_REQUIRED can pick an approver. Scoped to the
 * caller's JWT tenant (no tenant in the path). See ApproverDirectoryService
 * for who is listed; no PIN data is ever returned.
 */
import { Controller, Get, Header, UseGuards } from '@nestjs/common';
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
  list(@CurrentUser() user: AuthenticatedUser): Promise<PosApprover[]> {
    return this.directory.list(user.tenantId);
  }
}
