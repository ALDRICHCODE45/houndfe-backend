/**
 * pos-manager-approval / T1 (S1) — per-sucursal POS settings.
 *
 *   GET /tenants/:tenantId/pos-settings   read:PosSettings
 *   PUT /tenants/:tenantId/pos-settings   update:PosSettings
 *
 * Tenant scope mirrors `CatalogSettingsController`: a JWT/path tenant
 * mismatch is a non-oracle 404 before any service call, unless the request
 * ability allows `manage:all`.
 */
import {
  Body,
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { PosSettingsService } from '../application/pos-settings.service';
import type { PosSettingsResponse } from '../domain/pos-settings';
import { UpdatePosSettingsDto } from '../dto/update-pos-settings.dto';

type RequestWithAbility = Request & { ability?: AppAbility };

@Controller('tenants/:tenantId/pos-settings')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class PosSettingsController {
  constructor(private readonly settings: PosSettingsService) {}

  @Get()
  @RequirePermissions(['read', 'PosSettings'])
  get(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
  ): Promise<PosSettingsResponse> {
    this.admitTenant(tenantId, user, req);
    return this.settings.get(tenantId);
  }

  @Put()
  @RequirePermissions(['update', 'PosSettings'])
  @Header('Cache-Control', 'no-store')
  put(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() dto: UpdatePosSettingsDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
  ): Promise<PosSettingsResponse> {
    this.admitTenant(tenantId, user, req);
    return this.settings.put(tenantId, user.userId, {
      manualPriceManagerApprovalPercent: dto.manualPriceManagerApprovalPercent,
      ...(dto.stockDeductionMode !== undefined
        ? { stockDeductionMode: dto.stockDeductionMode }
        : {}),
      ...(dto.reservedStockPolicy !== undefined
        ? { reservedStockPolicy: dto.reservedStockPolicy }
        : {}),
      // customer-credit / T1 (S1) — omitted = unchanged.
      ...(dto.defaultCreditDays !== undefined
        ? { defaultCreditDays: dto.defaultCreditDays }
        : {}),
      ...(dto.defaultCreditLimitCents !== undefined
        ? { defaultCreditLimitCents: dto.defaultCreditLimitCents }
        : {}),
      ...(dto.creditOverLimitPolicy !== undefined
        ? { creditOverLimitPolicy: dto.creditOverLimitPolicy }
        : {}),
      ...(dto.creditOverduePolicy !== undefined
        ? { creditOverduePolicy: dto.creditOverduePolicy }
        : {}),
      // customer-credit / T2 (S8) — omitted = unchanged.
      ...(dto.creditRemindersEnabled !== undefined
        ? { creditRemindersEnabled: dto.creditRemindersEnabled }
        : {}),
      ...(dto.creditReminderOffsetsDays !== undefined
        ? { creditReminderOffsetsDays: dto.creditReminderOffsetsDays }
        : {}),
      // bot-sale-cancel / T2 — omitted = unchanged (validated by the service).
      ...(dto.botCancelMode !== undefined
        ? { botCancelMode: dto.botCancelMode }
        : {}),
      ...(dto.botCancelApprovalThresholdCents !== undefined
        ? {
            botCancelApprovalThresholdCents:
              dto.botCancelApprovalThresholdCents,
          }
        : {}),
      ...(dto.botCancelApprovalReminderHours !== undefined
        ? {
            botCancelApprovalReminderHours: dto.botCancelApprovalReminderHours,
          }
        : {}),
      ...(dto.refundDeductionPolicy !== undefined
        ? { refundDeductionPolicy: dto.refundDeductionPolicy }
        : {}),
      // move-sale / T4 (L23) — omitted = unchanged; null = no limit.
      ...(dto.saleMoveClosedTillCorrectionMaxDays !== undefined
        ? {
            saleMoveClosedTillCorrectionMaxDays:
              dto.saleMoveClosedTillCorrectionMaxDays,
          }
        : {}),
    });
  }

  /** Non-oracle 404 for a foreign tenant path; `manage:all` may cross. */
  private admitTenant(
    tenantId: string,
    user: AuthenticatedUser,
    req: RequestWithAbility,
  ): void {
    const crossTenantAllowed = req.ability?.can('manage', 'all') === true;
    if (user.tenantId !== tenantId && !crossTenantAllowed) {
      throw new NotFoundException(
        `POS settings not found for tenant ${tenantId}`,
      );
    }
  }
}
