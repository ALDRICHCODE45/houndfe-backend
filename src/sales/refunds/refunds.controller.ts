/**
 * bot-sale-cancel / T3 (S10, S13; doc 74 §5.2, §5.3, §5.5) — the refunds API.
 *
 *   GET   /sales/refunds                          read:SaleRefund
 *   GET   /sales/refunds/:refundId                read:SaleRefund
 *   POST  /sales/refunds/:refundId/bank-details/reveal  read:RefundBankDetails
 *   PATCH /sales/refunds/:refundId/destination    update:SaleRefund
 *
 * Two controllers because of Express route order (registration order):
 * `RefundsListController` (`GET /sales/refunds`) is registered BEFORE
 * `SalesQueryController`, whose `GET /sales/:id` would otherwise read
 * `refunds` as a sale id; `RefundsController` (the `:refundId` routes) is
 * registered AFTER it, so the legacy `GET /sales/refunds/pending` (doc 06,
 * kept as the alias of `status=OPEN`) still reaches its own handler first.
 * Refund ids are cuid() values. Every response is `no-store` (bank and
 * customer data).
 */
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { ParseCuidPipe } from '../../shared/pipes/parse-cuid.pipe';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { ListRefundsQueryDto } from '../dto/list-refunds-query.dto';
import { PatchRefundDestinationDto } from '../dto/refund-destination.dto';
import { abilityOf, type RequestWithAbility } from './refund-request-ability';
import { RefundsService } from './refunds.service';

@Controller('sales')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class RefundsListController {
  constructor(private readonly refunds: RefundsService) {}

  @Get('refunds')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'SaleRefund'])
  list(@Query() query: ListRefundsQueryDto, @Req() req?: RequestWithAbility) {
    return this.refunds.list(query, abilityOf(req));
  }
}

@Controller('sales/refunds')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class RefundsController {
  constructor(private readonly refunds: RefundsService) {}

  @Get(':refundId')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'SaleRefund'])
  detail(
    @Param('refundId', new ParseCuidPipe()) refundId: string,
    @Req() req?: RequestWithAbility,
  ) {
    return this.refunds.detail(refundId, abilityOf(req));
  }

  @Post(':refundId/bank-details/reveal')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'RefundBankDetails'])
  reveal(
    @Param('refundId', new ParseCuidPipe()) refundId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.refunds.revealBankDetails(refundId, user.userId);
  }

  @Patch(':refundId/destination')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'SaleRefund'])
  patchDestination(
    @Param('refundId', new ParseCuidPipe()) refundId: string,
    @Body() dto: PatchRefundDestinationDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req?: RequestWithAbility,
  ) {
    return this.refunds.patchDestination({
      refundId,
      actorUserId: user.userId,
      expectedVersion: dto.expectedVersion,
      reason: dto.reason,
      destination: dto.destination,
      ability: abilityOf(req),
    });
  }
}
