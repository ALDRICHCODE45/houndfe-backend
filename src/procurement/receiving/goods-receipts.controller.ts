import {
  Controller,
  Get,
  Header,
  Patch,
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
  parseGoodsReceiptListQuery,
  parsePaymentInput,
  parseReceiptInput,
  parseReceivingId,
  parseReceivingIdempotencyKey,
  parseReverseReceiptInput,
} from './receiving-contract';
import { ReceivingCommands } from './receiving-commands';
import { ReceivingHttpFilter } from './receiving-http.filter';
import { jsonBody, noBody, noQuery } from './receiving-http';
import { ReceivingQueries } from './receiving-queries';

/** Doc 69 §3 — goods receipts: list, detail, receive, reverse, payment. */
@Controller('procurement/goods-receipts')
@UseFilters(ReceivingHttpFilter)
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class GoodsReceiptsController {
  constructor(
    private readonly commands: ReceivingCommands,
    private readonly queries: ReceivingQueries,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'ProcurementGoodsReceipt'])
  list(@Req() request: Request) {
    noBody(request);
    parseGoodsReceiptListQuery(request.query);
    return this.queries.listReceipts(request.query);
  }

  @Get(':receiptId')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'ProcurementGoodsReceipt'])
  detail(@Req() request: Request) {
    noQuery(request);
    noBody(request);
    return this.queries.getReceipt(parseReceivingId(request.params.receiptId));
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['create', 'ProcurementGoodsReceipt'])
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const key = parseReceivingIdempotencyKey(request.rawHeaders);
    parseReceiptInput(request.body);
    const result = await this.commands.createReceipt(key, request.body);
    response.status(result.statusCode);
    return result.body;
  }

  @Post(':receiptId/reverse')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['create', 'ProcurementGoodsReceiptReversal'])
  async reverse(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseReceivingId(request.params.receiptId);
    const key = parseReceivingIdempotencyKey(request.rawHeaders);
    parseReverseReceiptInput(request.body);
    const result = await this.commands.reverseReceipt(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }

  @Patch(':receiptId/payment')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'ProcurementGoodsReceipt'])
  async payment(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseReceivingId(request.params.receiptId);
    const key = parseReceivingIdempotencyKey(request.rawHeaders);
    parsePaymentInput(request.body);
    const result = await this.commands.updatePayment(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }
}
