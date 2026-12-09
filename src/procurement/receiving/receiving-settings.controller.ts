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
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  parseReceivingIdempotencyKey,
  parseReceivingSettingsInput,
} from './receiving-contract';
import { ReceivingCommands } from './receiving-commands';
import { ReceivingHttpFilter } from './receiving-http.filter';
import { jsonBody, noBody, noQuery } from './receiving-http';
import { ReceivingQueries } from './receiving-queries';

/** Doc 69 §3.4 — receiving settings of the session's sucursal. */
@Controller('procurement/receiving-settings')
@UseFilters(ReceivingHttpFilter)
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ReceivingSettingsController {
  constructor(
    private readonly commands: ReceivingCommands,
    private readonly queries: ReceivingQueries,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'ProcurementReceivingSettings'])
  get(@Req() request: Request) {
    noQuery(request);
    noBody(request);
    return this.queries.getSettings();
  }

  @Put()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'ProcurementReceivingSettings'])
  async put(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    noQuery(request);
    jsonBody(request);
    const key = parseReceivingIdempotencyKey(request.rawHeaders);
    parseReceivingSettingsInput(request.body);
    const result = await this.commands.updateSettings(key, request.body);
    response.status(result.statusCode);
    return result.body;
  }
}
