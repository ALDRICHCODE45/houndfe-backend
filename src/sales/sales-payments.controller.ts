import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { SalesService } from './sales.service';
import { AddSalePaymentDto } from './dto/add-sale-payment.dto';
import { UpdateSalePaymentReferenceDto } from './dto/update-sale-payment-reference.dto';
import { HandoverOrderDto } from './dto/handover-order.dto';

@Controller('sales')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class SalesPaymentsController {
  constructor(private readonly salesService: SalesService) {}

  @Post(':id/payments')
  @RequirePermissions(['update', 'Sale'])
  addPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddSalePaymentDto,
    @Headers('idempotency-key') idempotencyKey: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const normalizedIdempotencyKey = idempotencyKey?.trim();

    if (!normalizedIdempotencyKey) {
      throw new BadRequestException('IDEMPOTENCY_KEY_REQUIRED');
    }

    return this.salesService.addPayment(
      id,
      user.userId,
      dto,
      normalizedIdempotencyKey,
    );
  }

  /**
   * pos-orders-shipping / T3 (contract §3.4) — store pickup handover: the
   * optional `payments[]` settle the balance in the same transaction, then
   * the order is DELIVERED. Any staff member with `update:Sale`.
   */
  @Post(':id/handover')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  handover(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: HandoverOrderDto,
    @Headers('idempotency-key') idempotencyKey: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const normalizedIdempotencyKey = idempotencyKey?.trim();
    if (!normalizedIdempotencyKey) {
      throw new BadRequestException('IDEMPOTENCY_KEY_REQUIRED');
    }
    return this.salesService.handoverOrder(
      id,
      user.userId,
      dto,
      normalizedIdempotencyKey,
    );
  }

  /**
   * reserved-stock / T2 (S7) — re-reserve from the available stock what a
   * deferred sale lost to a manager-approved sale (409 SALE_STOCK_SHORTAGE
   * when it does not cover it). Any staff member with `update:Sale`.
   */
  @Post(':id/stock/re-reserve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  reReserveStock(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.reReserveSaleStock(id, user.userId);
  }

  @Patch(':saleId/payments/:paymentId/reference')
  @RequirePermissions(['update', 'Sale'])
  updatePaymentReference(
    @Param('saleId', ParseUUIDPipe) saleId: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: UpdateSalePaymentReferenceDto,
  ) {
    return this.salesService.updatePaymentReference(saleId, paymentId, dto);
  }
}
