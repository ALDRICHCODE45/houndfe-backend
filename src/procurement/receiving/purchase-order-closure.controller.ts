import {
  Controller,
  Header,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  parseCloseOrderInput,
  parseReceivingId,
  parseReceivingIdempotencyKey,
} from './receiving-contract';
import { ReceivingCommands } from './receiving-commands';
import { ReceivingHttpFilter } from './receiving-http.filter';
import { jsonBody, noQuery } from './receiving-http';

/**
 * Doc 69 §2 — close a purchase order short. Lives with receiving (its error
 * envelope and idempotency records), under the purchase-order path.
 */
@Controller('procurement/purchase-orders')
@UseFilters(ReceivingHttpFilter)
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class PurchaseOrderClosureController {
  constructor(private readonly commands: ReceivingCommands) {}

  @Post(':orderId/close')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['create', 'ProcurementOrderClosure'])
  async close(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseReceivingId(request.params.orderId);
    const key = parseReceivingIdempotencyKey(request.rawHeaders);
    parseCloseOrderInput(request.body);
    const result = await this.commands.closeOrder(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }
}
