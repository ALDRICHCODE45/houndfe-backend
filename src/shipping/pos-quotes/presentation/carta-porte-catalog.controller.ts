/**
 * pos-orders-shipping / T4 (S5, Log L44) — Carta Porte selectors.
 *
 *   GET /shipping/carta-porte/product-codes?q=   read:Shipment
 *   GET /shipping/carta-porte/packagings         read:Shipment
 *   GET /shipping/carta-porte/unit-codes         read:Shipment
 *
 * Feed the `cartaPorte` codes of `POST /sales/:id/shipments` and the
 * shipping-origin defaults (docs/frontend-handoff/37 §10).
 */
import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { RequirePermissions } from '../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { CartaPorteCatalogService } from '../application/carta-porte-catalog.service';

@Controller('shipping/carta-porte')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CartaPorteCatalogController {
  constructor(private readonly catalog: CartaPorteCatalogService) {}

  @Get('product-codes')
  @RequirePermissions(['read', 'Shipment'])
  productCodes(@Query('q') q: unknown) {
    return this.catalog.productCodes(q);
  }

  @Get('packagings')
  @RequirePermissions(['read', 'Shipment'])
  packagings() {
    return this.catalog.packagings();
  }

  @Get('unit-codes')
  @RequirePermissions(['read', 'Shipment'])
  unitCodes() {
    return this.catalog.unitCodes();
  }
}
