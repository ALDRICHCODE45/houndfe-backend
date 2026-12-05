/**
 * HTTP CONTROLLER: DeliveryStopPaymentsController — D24 / ENVIOS-05.
 *
 *   POST /delivery-routes/:id/stops/:stopId/payments → update:DeliveryRoute
 *
 * The driver permission gates the route; `PermissionsGuard` re-checks the
 * `:id` instance (assigned driver or route manager) and the service checks it
 * again before the money effect. Body = `POST /sales/:id/payments` body;
 * `Idempotency-Key` header required (same replay semantics).
 */
import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { AddSalePaymentDto } from '../../sales/dto/add-sale-payment.dto';
import {
  DeliveryStopPaymentsService,
  type DeliveryStopPaymentResult,
} from '../application/delivery-stop-payments.service';

type RequestWithAbility = Request & { ability?: AppAbility };

@Controller('delivery-routes')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class DeliveryStopPaymentsController {
  constructor(private readonly payments: DeliveryStopPaymentsService) {}

  @Post(':id/stops/:stopId/payments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'DeliveryRoute'])
  collect(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('stopId', new ParseUUIDPipe()) stopId: string,
    @Body() dto: AddSalePaymentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
  ): Promise<DeliveryStopPaymentResult> {
    const key = idempotencyKey?.trim();
    if (!key) throw new BadRequestException('IDEMPOTENCY_KEY_REQUIRED');
    if (!req.ability) {
      throw new Error('PermissionsGuard must attach request.ability (D24).');
    }
    return this.payments.collect(
      { userId: user.userId, ability: req.ability },
      id,
      stopId,
      dto,
      key,
    );
  }
}
