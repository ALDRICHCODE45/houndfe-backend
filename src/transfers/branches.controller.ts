import {
  Controller,
  Get,
  Header,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { TransferHttpFilter } from './transfer-http.filter';
import { noBody, noQuery } from './transfer-http';
import { TransferQueries } from './transfer-queries';

/** Doc 71 §5 (S9) — branch directory: possible transfer destinations. */
@Controller('inventory/branches')
@UseFilters(TransferHttpFilter)
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class BranchesController {
  constructor(private readonly queries: TransferQueries) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'BranchTransfer'])
  list(@Req() request: Request) {
    noQuery(request);
    noBody(request);
    return this.queries.listBranches();
  }
}
