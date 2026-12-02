/**
 * pos-orders-shipping / T5 (S6; contract §4.1, §5.2, §10.5) — tracking
 * routes:
 *
 *   POST /shipments/:id/tracking/refresh   read:Shipment (tenant-scoped)
 *        → 200 shipment view (every event) | 429 TRACKING_REFRESH_TOO_SOON
 *          + `Retry-After` (seconds)
 *   POST /webhooks/skydropx                PUBLIC (no JWT, no tenant guard)
 *        → 200 { received: true } (also for ignored / unknown shipments)
 *        → 404 while SKYDROPX_WEBHOOK_SECRET is not set (route disabled)
 *        → 401 { statusCode, message: 'Unauthorized' } on a missing / bad
 *          signature (nothing else is revealed)
 *        → 400 { statusCode, message: 'Invalid payload' } signed but not JSON
 *
 * The webhook body arrives as the RAW bytes (`req.body` Buffer) from the
 * route-scoped parser installed in `main.ts`
 * (`installSkydropxWebhookBodyParser`, 256 KB). The tenant never comes from
 * the payload: the service resolves the shipment by provider ids.
 */
import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RequirePermissions } from '../../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../../../shared/tenant/tenant-context.guard';
import { ShipmentIdPipe } from '../pos-shipment.controller';
import type { ShipmentView } from '../shipment-view';
import {
  ShipmentTrackingService,
  TrackingRefreshTooSoonError,
} from './shipment-tracking.service';
import {
  SKYDROPX_WEBHOOK_OPTIONS,
  SKYDROPX_WEBHOOK_PATH,
  verifySkydropxSignature,
  type SkydropxWebhookOptions,
} from './skydropx-webhook';

@Controller('shipments')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ShipmentTrackingController {
  constructor(private readonly tracking: ShipmentTrackingService) {}

  @Post(':id/tracking/refresh')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'Shipment'])
  async refresh(
    @Param('id', ShipmentIdPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ShipmentView> {
    try {
      return await this.tracking.refresh(id);
    } catch (error) {
      if (error instanceof TrackingRefreshTooSoonError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
  }
}

@Controller('webhooks')
export class SkydropxWebhookController {
  constructor(
    private readonly tracking: ShipmentTrackingService,
    @Inject(SKYDROPX_WEBHOOK_OPTIONS)
    private readonly options: SkydropxWebhookOptions,
  ) {}

  @Post('skydropx')
  @HttpCode(HttpStatus.OK)
  async receive(@Req() req: Request): Promise<{ received: true }> {
    const secret = this.options.secret;
    if (!secret) {
      // Same answer as an unknown route: the webhook is not enabled.
      throw new NotFoundException(`Cannot POST ${SKYDROPX_WEBHOOK_PATH}`);
    }
    const raw: unknown = req.body;
    if (
      !Buffer.isBuffer(raw) ||
      !verifySkydropxSignature(
        raw,
        req.headers[this.options.headerName],
        secret,
      )
    ) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        message: 'Unauthorized',
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BadRequestException({
        statusCode: HttpStatus.BAD_REQUEST,
        message: 'Invalid payload',
      });
    }
    await this.tracking.handleSkydropxWebhook(payload);
    return { received: true };
  }
}
