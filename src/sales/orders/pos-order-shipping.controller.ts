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
 * The quote aborts every provider call when the client disconnects (S3b).
 */
import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  ParseUUIDPipe,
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
import { PosOrderShippingService } from './pos-order-shipping.service';

interface RequestWithAbility {
  ability?: { can(action: string, subject: string): boolean };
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
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetFulfillmentDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.orders.setFulfillment(id, user.userId, dto);
  }

  @Delete(':id/fulfillment')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['update', 'Sale'])
  clearFulfillment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.orders.clearFulfillment(id, user.userId);
  }

  @Post(':id/shipping-quotes')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['update', 'Sale'])
  async quote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QuoteShippingDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: RequestWithAbility,
    @Res({ passthrough: true }) res: ClosableResponse,
  ) {
    const disconnect = clientDisconnectSignal(res);
    try {
      return await this.orders.quote(id, dto, {
        userId: user.userId,
        canOverridePackage:
          req.ability?.can('update', 'ShippingCharge') ?? false,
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
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ShippingSelectionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.orders.select(id, user.userId, dto);
  }

  @Put(':id/shipping-charge')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'ShippingCharge'])
  adjustCharge(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ShippingChargeDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.orders.adjustCharge(id, user.userId, dto);
  }
}
