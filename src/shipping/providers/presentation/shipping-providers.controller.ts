/**
 * pos-orders-shipping / T1 (S2, S8) — shipping providers for POS orders.
 *
 *   GET /shipping/providers[?withBalance=true]   read:Shipment  (§10.1, §11.2)
 *   GET /shipping/locations?zipCode=44630         read:Shipment  (§10.2)
 *
 * The tenant comes from the JWT (no tenant in the path). Provider credentials
 * never leave the server: the status only says whether each one is connected.
 */
import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { RequirePermissions } from '../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { ShippingProvidersService } from '../application/shipping-providers.service';

@Controller('shipping')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ShippingProvidersController {
  constructor(private readonly providersService: ShippingProvidersService) {}

  @Get('providers')
  @RequirePermissions(['read', 'Shipment'])
  @Header('Cache-Control', 'no-store')
  providers(
    @Query('withBalance') withBalance: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const asked = withBalance === 'true' || withBalance === '1';
    return this.providersService.listProviders(user.tenantId, asked);
  }

  @Get('locations')
  @RequirePermissions(['read', 'Shipment'])
  locations(@Query('zipCode') zipCode: unknown) {
    return this.providersService.locations(zipCode);
  }
}
