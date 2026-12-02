/**
 * pos-orders-shipping / T2 (contract §2.1, D8b) — insurable goods catalog.
 *
 *   GET /shipping/insurance/commodities?q=   read:Shipment
 *
 * Envíos Perros only (its labels need the exact `id` + `description`).
 */
import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { RequirePermissions } from '../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { InsuranceCommoditiesService } from '../application/insurance-commodities.service';

@Controller('shipping/insurance')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class InsuranceCommoditiesController {
  constructor(private readonly commodities: InsuranceCommoditiesService) {}

  @Get('commodities')
  @RequirePermissions(['read', 'Shipment'])
  list(@Query('q') q: unknown) {
    return this.commodities.list(q);
  }
}
