import {
  Controller,
  Delete,
  Get,
  Header,
  Post,
  Put,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import {
  parseTransferCancelInput,
  parseTransferDraftInput,
  parseTransferDraftUpdateInput,
  parseTransferId,
  parseTransferIdempotencyKey,
  parseTransferListQuery,
  parseTransferReceiveInput,
  parseTransferResolveInput,
  parseTransferVersionInput,
} from './transfer-contract';
import { TransferCommands } from './transfer-commands';
import { TransferHttpFilter } from './transfer-http.filter';
import { jsonBody, noBody, noQuery } from './transfer-http';
import { TransferQueries } from './transfer-queries';

/**
 * Doc 71 §3 — branch transfers of the session's sucursal: drafts, send,
 * cancel / recall, list and detail; T2 receipt preview, receive and the
 * source's shortage resolution (§10).
 */
@Controller('inventory/transfers')
@UseFilters(TransferHttpFilter)
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class TransfersController {
  constructor(
    private readonly commands: TransferCommands,
    private readonly queries: TransferQueries,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'BranchTransfer'])
  list(@Req() request: Request) {
    noBody(request);
    parseTransferListQuery(request.query);
    return this.queries.listTransfers(request.query);
  }

  @Get(':transferId/receive-preview')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['receive', 'BranchTransfer'])
  receivePreview(@Req() request: Request) {
    noQuery(request);
    noBody(request);
    return this.queries.receivePreview(
      parseTransferId(request.params.transferId),
    );
  }

  @Post(':transferId/receive')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['receive', 'BranchTransfer'])
  async receive(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseTransferId(request.params.transferId);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferReceiveInput(request.body);
    const result = await this.commands.receive(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }

  @Post(':transferId/resolve-shortage')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['resolve', 'BranchTransfer'])
  async resolveShortage(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseTransferId(request.params.transferId);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferResolveInput(request.body);
    const result = await this.commands.resolveShortage(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }

  @Get(':transferId')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'BranchTransfer'])
  detail(@Req() request: Request) {
    noQuery(request);
    noBody(request);
    return this.queries.getTransfer(parseTransferId(request.params.transferId));
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['create', 'BranchTransfer'])
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferDraftInput(request.body);
    const result = await this.commands.createDraft(key, request.body);
    response.status(result.statusCode);
    return result.body;
  }

  @Put(':transferId/draft')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['create', 'BranchTransfer'])
  async update(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseTransferId(request.params.transferId);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferDraftUpdateInput(request.body);
    const result = await this.commands.updateDraft(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }

  @Delete(':transferId')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['create', 'BranchTransfer'])
  async remove(@Req() request: Request, @Res() response: Response) {
    noQuery(request);
    jsonBody(request);
    const id = parseTransferId(request.params.transferId);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferVersionInput(request.body);
    const result = await this.commands.deleteDraft(id, key, request.body);
    response.status(result.statusCode).end();
  }

  @Post(':transferId/send')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['send', 'BranchTransfer'])
  async send(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseTransferId(request.params.transferId);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferVersionInput(request.body);
    const result = await this.commands.send(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }

  @Post(':transferId/cancel')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['cancel', 'BranchTransfer'])
  async cancel(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const id = parseTransferId(request.params.transferId);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferCancelInput(request.body);
    const result = await this.commands.cancel(id, key, request.body);
    response.status(result.statusCode);
    return result.body;
  }
}
