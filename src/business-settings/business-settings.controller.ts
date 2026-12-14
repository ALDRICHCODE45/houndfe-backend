/**
 * linked-customers / T12 (S6, doc 76 §9.4):
 *
 *   GET /business-settings/linked-customers
 *     → { sharedStoreCredit, sharedCredit, updatedAt, updatedBy }
 *     read:Customer in the session sucursal.
 *   PUT /business-settings/linked-customers { sharedStoreCredit?, sharedCredit? }
 *     update:LinkedCustomerMoneySettings in EVERY active sucursal (checked by
 *     BusinessSettingsService, 403 NO_PERMISSION_IN_ALL_BRANCHES with the
 *     list), audited. Any other key / type → 400 (global pipe, whitelist).
 *
 * `JwtAuthGuard → TenantContextGuard → ActiveUserGuard` (like the linked
 * preferences). The person comes only from the JWT. `Cache-Control:
 * no-store`.
 */
import { Body, Controller, Get, Header, Put, UseGuards } from '@nestjs/common';
import { IsBoolean, IsOptional } from 'class-validator';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { BusinessSettingsService } from './business-settings.service';
import type { LinkedCustomerMoneySettingsView } from './linked-customer-money-settings';

export class PutLinkedCustomerMoneySettingsDto {
  @IsOptional()
  @IsBoolean()
  sharedStoreCredit?: boolean;

  @IsOptional()
  @IsBoolean()
  sharedCredit?: boolean;
}

@Controller('business-settings')
@UseGuards(JwtAuthGuard, TenantContextGuard, ActiveUserGuard)
export class BusinessSettingsController {
  constructor(private readonly settings: BusinessSettingsService) {}

  @Get('linked-customers')
  @Header('Cache-Control', 'no-store')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(['read', 'Customer'])
  getLinkedCustomers(): Promise<LinkedCustomerMoneySettingsView> {
    return this.settings.getLinkedCustomers();
  }

  @Put('linked-customers')
  @Header('Cache-Control', 'no-store')
  putLinkedCustomers(
    @Body() dto: PutLinkedCustomerMoneySettingsDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LinkedCustomerMoneySettingsView> {
    return this.settings.updateLinkedCustomers(user.userId, {
      sharedStoreCredit: dto.sharedStoreCredit,
      sharedCredit: dto.sharedCredit,
    });
  }
}
