/**
 * pos-manager-approval / T1 (S3) — self-service personal approval PIN.
 *
 *   GET /pos-settings/approval-pin   validate:PriceOverride → { hasPin, lockedUntil, pinSetAt }
 *   PUT /pos-settings/approval-pin   validate:PriceOverride, body { currentPassword, pin }
 *                                    (wrong current passwords: 5 per 15 min per
 *                                    user, then 429 APPROVAL_PIN_PASSWORD_RATE_LIMITED)
 *
 * Always the caller's own PIN (JWT user); nobody can read or set another
 * person's PIN. The permission is checked in the JWT tenant; the PIN itself
 * is per user (see ApprovalPinService). The PIN is never returned.
 *
 * reserved-stock / T2 (S6) — `approve:ReservedStockOverride` also opens both
 * routes (either permission): a reserved-stock approver needs a PIN too.
 * customer-credit / T1 (S4) — so does `approve:CreditLimitOverride`.
 */
import { Body, Controller, Get, Header, Put, UseGuards } from '@nestjs/common';
import { RequireAnyPermission } from '../../auth/authorization/decorators/require-any-permission.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  ApprovalPinService,
  type ApprovalPinStatus,
} from '../application/approval-pin.service';
import { SetApprovalPinDto } from '../dto/set-approval-pin.dto';

@Controller('pos-settings/approval-pin')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ApprovalPinController {
  constructor(private readonly pins: ApprovalPinService) {}

  @Get()
  @RequireAnyPermission(
    ['validate', 'PriceOverride'],
    ['approve', 'ReservedStockOverride'],
    ['approve', 'CreditLimitOverride'],
  )
  status(@CurrentUser() user: AuthenticatedUser): Promise<ApprovalPinStatus> {
    return this.pins.status(user.userId);
  }

  @Put()
  @RequireAnyPermission(
    ['validate', 'PriceOverride'],
    ['approve', 'ReservedStockOverride'],
    ['approve', 'CreditLimitOverride'],
  )
  @Header('Cache-Control', 'no-store')
  setPin(
    @Body() dto: SetApprovalPinDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ApprovalPinStatus> {
    return this.pins.setPin(user.userId, dto.currentPassword, dto.pin);
  }
}
