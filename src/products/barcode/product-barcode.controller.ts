/**
 * barcode-assignment / T1 (S1–S4) — barcode assignment HTTP adapter.
 *
 *   PATCH /products/:id/barcode                      {barcode: string|null}
 *   PATCH /products/:id/variants/:variantId/barcode  {barcode: string|null}
 *   GET   /products/barcode-queue?search&categoryId&page&limit
 *
 * S1: every route needs `read:Product` AND (`update:ProductBarcode` OR
 * `update:Product`) — the writes too, because a 409 discloses the current
 * owner's name and id (R1-001). The narrow permission opens ONLY these
 * routes and their single `barcode` field.
 *
 * Registered in ProductsModule BEFORE ProductsController so
 * `GET /products/barcode-queue` is not captured by `GET /products/:id`.
 * Responses never carry cost data (no ProductCostVisibilityInterceptor
 * needed).
 */
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { RequireAnyPermission } from '../../auth/authorization/decorators/require-any-permission.decorator';
import { ProductBarcodeService } from './product-barcode.service';
import { AssignBarcodeDto } from './dto/assign-barcode.dto';
import { BarcodeQueueQueryDto } from './dto/barcode-queue-query.dto';

@Controller('products')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ProductBarcodeController {
  constructor(private readonly barcodes: ProductBarcodeService) {}

  @Get('barcode-queue')
  @RequirePermissions(['read', 'Product'])
  @RequireAnyPermission(['update', 'ProductBarcode'], ['update', 'Product'])
  queue(@Query() query: BarcodeQueueQueryDto) {
    return this.barcodes.listQueue(query);
  }

  @Patch(':id/barcode')
  @RequirePermissions(['read', 'Product'])
  @RequireAnyPermission(['update', 'ProductBarcode'], ['update', 'Product'])
  assignProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignBarcodeDto,
  ) {
    return this.barcodes.assignProductBarcode(id, dto.barcode);
  }

  @Patch(':id/variants/:variantId/barcode')
  @RequirePermissions(['read', 'Product'])
  @RequireAnyPermission(['update', 'ProductBarcode'], ['update', 'Product'])
  assignVariant(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('variantId', ParseUUIDPipe) variantId: string,
    @Body() dto: AssignBarcodeDto,
  ) {
    return this.barcodes.assignVariantBarcode(id, variantId, dto.barcode);
  }
}
