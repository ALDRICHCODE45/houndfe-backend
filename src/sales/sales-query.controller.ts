import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { ParseCuidPipe } from '../shared/pipes/parse-cuid.pipe';
import { SalesService } from './sales.service';
import { ListSalesQueryDto } from './dto/list-sales-query.dto';
import { CustomerPetErrorFilter } from './customer-pet-error.filter';
import { ListPendingRefundsQueryDto } from './dto/list-pending-refunds-query.dto';
import { SettleRefundDto } from './dto/settle-refund.dto';
import { UpdateSaleDueDateDto } from './dto/update-sale-due-date.dto';
import { AssignSellerDto } from './dto/assign-seller.dto';
import { CancelSaleDto } from './dto/cancel-sale.dto';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import type { OrderCaller } from './orders/pos-order-read';

/** The permissions guard attaches the caller's CASL ability. */
interface RequestWithAbility {
  ability?: OrderCaller;
}

/** bot-sale-cancel / T2 — the CASL ability of the caller (guard-built). */
interface RequestWithCan {
  ability?: { can(action: string, subject: string): boolean };
}

@Controller('sales')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
// customer-pets / T3 — `GET /sales?customerId=&petId=` → 404 PET_NOT_FOUND.
@UseFilters(CustomerPetErrorFilter)
export class SalesQueryController {
  constructor(private readonly salesService: SalesService) {}

  @Get()
  @RequirePermissions(['read', 'Sale'])
  list(@Query() query: ListSalesQueryDto, @Req() req?: RequestWithAbility) {
    query.resolveLegacyAlias();
    return this.salesService.listSales(query, req?.ability ?? null);
  }

  /**
   * GET /sales/refunds/pending — pending refund obligations (prf-3).
   *
   * Declared BEFORE the `:id` route below: Nest matches routes in
   * declaration order, and a parameterized route must never get the
   * chance to read `refunds` as a sale id.
   */
  @Get('refunds/pending')
  @RequirePermissions(['read', 'SaleRefund'])
  // bot-sale-cancel / T4 follow-up (doc 74 T3-5) — every refund response
  // is no-store, like the refunds controller.
  @Header('Cache-Control', 'no-store')
  listPendingRefunds(@Query() query: ListPendingRefundsQueryDto) {
    return this.salesService.listPendingRefunds(query);
  }

  /**
   * POST /sales/refunds/:refundId/settlements — rfs-3b settlement entry point.
   *
   * Declared BEFORE the parameterized `:id` sale routes: Nest matches in
   * declaration order and `refunds` must never be read as a sale id. The
   * idempotency key is normalized here (trimmed; blank rejected) so an
   * equivalent retry replays the stored settlement instead of appending a
   * second one, while the service-owned request hash keeps the key
   * actor-scoped. Domain failures surface through DomainExceptionFilter:
   * REFUND_NOT_FOUND → 404, IDEMPOTENCY_KEY_CONFLICT / REFUND_ALREADY_SETTLED
   * → 409, SETTLEMENT_EXCEEDS_REFUND → 422. SaleRefund ids are Prisma
   * `cuid()` values, so the param is validated as a cuid, not a UUID.
   */
  @Post('refunds/:refundId/settlements')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'SaleRefund'])
  @Header('Cache-Control', 'no-store')
  settleRefund(
    @Param('refundId', new ParseCuidPipe()) refundId: string,
    @Body() dto: SettleRefundDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const normalizedIdempotencyKey = idempotencyKey?.trim();

    if (!normalizedIdempotencyKey) {
      throw new BadRequestException('IDEMPOTENCY_KEY_REQUIRED');
    }

    return this.salesService.settleRefund(
      refundId,
      user.userId,
      dto,
      normalizedIdempotencyKey,
    );
  }

  /**
   * bot-sale-cancel / T2 (S12, doc 74 §3.2) — GET /sales/:id/cancel-preview:
   * the POS cancel dialog pre-filled (cancellable, expected deductions on
   * what was paid). Same permission as cancelling (`delete:Sale`).
   */
  @Get(':id/cancel-preview')
  @RequirePermissions(['delete', 'Sale'])
  cancelPreview(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.salesService.getCancelPreview(id);
  }

  @Get(':id')
  @RequirePermissions(['read', 'Sale'])
  detail(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req?: RequestWithAbility & { user?: { userId?: string } },
  ) {
    // pos-orders-shipping / T3 — the ability drives `order.actions`.
    // move-sale / T4 — the person reading (the trail's other sale id).
    const userId = req?.user?.userId;
    return userId
      ? this.salesService.getSaleDetail(id, req?.ability ?? null, { userId })
      : this.salesService.getSaleDetail(id, req?.ability ?? null);
  }

  @Patch(':id/due-date')
  @RequirePermissions(['update', 'Sale'])
  setDueDate(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateSaleDueDateDto,
  ) {
    return this.salesService.setDueDate(id, dto);
  }

  @Put(':id/seller')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  assignSeller(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AssignSellerDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.salesService.assignSeller(id, user.userId, dto);
  }

  @Delete(':id/seller')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Sale'])
  async clearSeller(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.salesService.clearSeller(id, user.userId);
  }

  /**
   * POST /sales/:id/cancel — Cancel a confirmed sale (admin).
   * Requires `delete:Sale` permission. Maps domain errors via DomainExceptionFilter:
   *   SALE_NOT_CANCELLABLE / SALE_DELIVERED_CANNOT_CANCEL → 409 Conflict
   *   SALE_NOT_FOUND → 404 Not Found
   */
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['delete', 'Sale'])
  cancelSale(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CancelSaleDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req?: RequestWithCan,
  ) {
    // bot-sale-cancel / T2 (S12) — `deductions[]` different from the
    // expected ones needs update:RefundDeduction (checked by the service
    // against the expected list, under the sale lock).
    return this.salesService.cancelSale(id, user.userId, dto, {
      canEditDeductions:
        req?.ability?.can('update', 'RefundDeduction') === true,
    });
  }
}
