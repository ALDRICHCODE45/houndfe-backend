import {
  Controller,
  Get,
  Header,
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
  parseTransferIdempotencyKey,
  parseTransferSettingsInput,
} from './transfer-contract';
import { TransferCommands } from './transfer-commands';
import { TransferHttpFilter } from './transfer-http.filter';
import { jsonBody, noBody, noQuery } from './transfer-http';
import { TransferQueries } from './transfer-queries';

/** Doc 71 §6 — transfer settings of the session's sucursal. */
@Controller('inventory/transfer-settings')
@UseFilters(TransferHttpFilter)
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class TransferSettingsController {
  constructor(
    private readonly commands: TransferCommands,
    private readonly queries: TransferQueries,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'BranchTransferSettings'])
  get(@Req() request: Request) {
    noQuery(request);
    noBody(request);
    return this.queries.getSettings();
  }

  @Put()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'BranchTransferSettings'])
  async put(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const key = parseTransferIdempotencyKey(request.rawHeaders);
    parseTransferSettingsInput(request.body);
    const result = await this.commands.updateSettings(key, request.body);
    response.status(result.statusCode);
    return result.body;
  }
}
