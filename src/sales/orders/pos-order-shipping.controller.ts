/**
 * pos-orders-shipping / T2 (S1, S3, S3b) — «Pasar a pedido» routes
 * (contract §2.1, §10.5, §11.1, §11.3).
 *
 *   PUT    /sales/:id/fulfillment          update:Sale
 *   DELETE /sales/:id/fulfillment          update:Sale            → 204
 *   POST   /sales/:id/shipping-quotes      update:Sale            → 201
 *          (packageOverride also needs update:ShippingCharge, Q8)
 *   PUT    /sales/:id/shipping-selection   update:Sale
 *   PUT    /sales/:id/shipping-charge      update:ShippingCharge
 *
 * Fulfillment, quote and selection apply the draft-owner rule unless the
 * caller holds `update:ShippingCharge`; a non-UUID `:id` is `404
 * SALE_NOT_FOUND`. L18: quote and selection also accept a CONFIRMED carrier
 * order without an active shipment when the caller ALSO holds
 * `create:Shipment` (checked in the service; the route keeps update:Sale). The quote aborts every provider call when the client
 * disconnects (S3b).
 */
import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { QuoteAbortedError } from '../../shipping/pos-quotes/application/quote-all-providers';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  clientDisconnectSignal,
  type ClosableResponse,
} from './client-disconnect';
import {
  QuoteShippingDto,
  SetFulfillmentDto,
  ShippingChargeDto,
  ShippingSelectionDto,
} from './dto/pos-order-shipping.dto';
import {
  PosOrderShippingService,
  type OrderActor,
} from './pos-order-shipping.service';
import { SaleIdPipe } from './sale-id.pipe';

interface RequestWithAbility {
  ability?: { can(action: string, subject: string): boolean };
}

function actorOf(user: AuthenticatedUser, req: RequestWithAbility): OrderActor {
  return {
    userId: user.userId,
    canManageShippingCharge:
      req.ability?.can('update', 'ShippingCharge') ?? false,
    // L18 — re-quote / re-select a confirmed carrier order.
    canCreateShipment: req.ability?.can('create', 'Shipment') ?? false,
  };
}

/** nginx's «client closed request»; never seen by a client that left. */
const CLIENT_CLOSED_REQUEST = 499;

@Controller('sales')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class PosOrderShippingController {
  constructor(private readonly orders: PosOrderShippingService) {}

  @Put(':id/fulfillment')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  setFulfillment(
    @Param('id', SaleIdPipe) id: string,
    @Body() dto: SetFulfillmentDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
  ) {
    return this.orders.setFulfillment(id, actorOf(user, req), dto);
  }

  @Delete(':id/fulfillment')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Sale'])
  clearFulfillment(
    @Param('id', SaleIdPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
  ) {
    return this.orders.clearFulfillment(id, actorOf(user, req));
  }

  @Post(':id/shipping-quotes')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Sale'])
  async quote(
    @Param('id', SaleIdPipe) id: string,
    @Body() dto: QuoteShippingDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
    @Res({ passthrough: true }) res: ClosableResponse,
  ) {
    const disconnect = clientDisconnectSignal(res);
    try {
      return await this.orders.quote(id, dto, {
        ...actorOf(user, req),
        signal: disconnect.signal,
      });
    } catch (error) {
      if (error instanceof QuoteAbortedError) {
        throw new HttpException(
          {
            statusCode: CLIENT_CLOSED_REQUEST,
            error: 'QUOTE_ABORTED',
            code: 'QUOTE_ABORTED',
            message: 'The client closed the request',
          },
          CLIENT_CLOSED_REQUEST,
        );
      }
      throw error;
    } finally {
      disconnect.dispose();
    }
  }

  @Put(':id/shipping-selection')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'Sale'])
  select(
    @Param('id', SaleIdPipe) id: string,
    @Body() dto: ShippingSelectionDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
  ) {
    return this.orders.select(id, actorOf(user, req), dto);
  }

  @Put(':id/shipping-charge')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'ShippingCharge'])
  adjustCharge(
    @Param('id', SaleIdPipe) id: string,
    @Body() dto: ShippingChargeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.orders.adjustCharge(id, user.userId, dto);
  }
}
