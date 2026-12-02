/**
 * pos-orders-shipping / T6 (S7; contract §4.1, §4.5, §4.6, §10.5) — label
 * cancel and carrier pickup routes:
 *
 *   POST /shipments/:id/cancel  delete:Shipment  Idempotency-Key  {reason}
 *        → 200 shipment (CANCELLED) | 202 shipment (CANCEL_REQUESTED)
 *   POST /shipments/:id/pickup  create:Shipment  Idempotency-Key
 *        {date, windowFrom?, windowTo?}
 *        → 200 shipment (pickup REQUESTED) | 202 shipment (pickup UNKNOWN)
 *
 * Tenant-scoped; a non-UUID id is the route's 404.
 */
import {
  Body,
  Controller,
  Headers,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { RequirePermissions } from '../../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../../shared/tenant/tenant-context.guard';
import { shippingHttpError } from '../../../../shipping/shipping-http-error';
import { ShipmentIdPipe } from '../pos-shipment.controller';
import {
  CancelShipmentDto,
  RequestPickupDto,
} from './dto/shipment-actions.dto';
import { ShipmentActionsService } from './shipment-actions.service';

function requireIdempotencyKey(raw: string | undefined): string {
  const key = raw?.trim();
  if (!key) {
    throw shippingHttpError(
      HttpStatus.BAD_REQUEST,
      'IDEMPOTENCY_KEY_REQUIRED',
      'The Idempotency-Key header is required',
    );
  }
  return key;
}

@Controller('shipments')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ShipmentActionsController {
  constructor(private readonly actions: ShipmentActionsService) {}

  @Post(':id/cancel')
  @RequirePermissions(['delete', 'Shipment'])
  async cancel(
    @Param('id', ShipmentIdPipe) id: string,
    @Body() dto: CancelShipmentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = requireIdempotencyKey(idempotencyKey);
    const result = await this.actions.cancel(id, user.userId, dto, key);
    res.status(result.status);
    return result.body;
  }

  @Post(':id/pickup')
  @RequirePermissions(['create', 'Shipment'])
  async pickup(
    @Param('id', ShipmentIdPipe) id: string,
    @Body() dto: RequestPickupDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = requireIdempotencyKey(idempotencyKey);
    const result = await this.actions.pickup(id, user.userId, dto, key);
    res.status(result.status);
    return result.body;
  }
}
