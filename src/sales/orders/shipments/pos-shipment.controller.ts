/**
 * pos-orders-shipping / T4 (S5, S10) — carrier label routes (contract §4.1,
 * §10.5):
 *
 *   POST /sales/:id/shipments             create:Shipment  Idempotency-Key
 *        → 201 shipment | 202 shipment (status PURCHASE_UNKNOWN)
 *   GET  /sales/:id/shipments             read:Shipment
 *   GET  /shipments/:id                   read:Shipment
 *   GET  /shipments/:id/label?format=     read:Shipment    → application/pdf
 *   GET  /shipments/:id/insurance-policy  read:Shipment    → application/pdf
 *   POST /shipments/:id/reconcile         manage:Shipment
 *
 * Every read is tenant-scoped; a non-UUID id is the route's 404.
 */
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Injectable,
  Param,
  type PipeTransform,
  Post,
  Query,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { Response } from 'express';
import { RequirePermissions } from '../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { shippingHttpError } from '../../../shipping/shipping-http-error';
import { SaleIdPipe } from '../sale-id.pipe';
import {
  LabelQueryDto,
  PurchaseShipmentDto,
  ReconcileShipmentDto,
} from './dto/pos-shipment.dto';
import { PosShipmentService, type ShipmentFile } from './pos-shipment.service';

/** A non-UUID shipment id is simply «not found». */
@Injectable()
export class ShipmentIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !isUUID(value)) {
      throw shippingHttpError(
        HttpStatus.NOT_FOUND,
        'SHIPMENT_NOT_FOUND',
        'Shipment not found',
      );
    }
    return value;
  }
}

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

/**
 * T4 verify D3 — the filename carries provider strings: only
 * `[A-Za-z0-9_.-]` reach the header (no quote, CR/LF or `;`).
 */
export function pdfDisposition(filename: string): string {
  const safe = filename.replace(/[^A-Za-z0-9_.-]/g, '');
  return `inline; filename="${/[A-Za-z0-9]/.test(safe) ? safe : 'documento.pdf'}"`;
}

function pdf(res: Response, file: ShipmentFile): StreamableFile {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return new StreamableFile(file.bytes, {
    type: 'application/pdf',
    disposition: pdfDisposition(file.filename),
    length: file.bytes.length,
  });
}

@Controller('sales')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class SaleShipmentsController {
  constructor(private readonly shipments: PosShipmentService) {}

  @Post(':id/shipments')
  @RequirePermissions(['create', 'Shipment'])
  async purchase(
    @Param('id', SaleIdPipe) id: string,
    @Body() dto: PurchaseShipmentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = requireIdempotencyKey(idempotencyKey);
    const result = await this.shipments.purchase(id, user.userId, dto, key);
    res.status(result.status);
    return result.body;
  }

  @Get(':id/shipments')
  @RequirePermissions(['read', 'Shipment'])
  list(@Param('id', SaleIdPipe) id: string) {
    return this.shipments.listForSale(id);
  }
}

@Controller('shipments')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ShipmentsController {
  constructor(private readonly shipments: PosShipmentService) {}

  @Get(':id')
  @RequirePermissions(['read', 'Shipment'])
  get(@Param('id', ShipmentIdPipe) id: string) {
    return this.shipments.get(id);
  }

  @Get(':id/label')
  @RequirePermissions(['read', 'Shipment'])
  async label(
    @Param('id', ShipmentIdPipe) id: string,
    @Query() query: LabelQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return pdf(res, await this.shipments.label(id, query.format ?? null));
  }

  @Get(':id/insurance-policy')
  @RequirePermissions(['read', 'Shipment'])
  async policy(
    @Param('id', ShipmentIdPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return pdf(res, await this.shipments.policy(id));
  }

  @Post(':id/reconcile')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['manage', 'Shipment'])
  reconcile(
    @Param('id', ShipmentIdPipe) id: string,
    @Body() dto: ReconcileShipmentDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.shipments.reconcile(id, user.userId, dto);
  }
}
