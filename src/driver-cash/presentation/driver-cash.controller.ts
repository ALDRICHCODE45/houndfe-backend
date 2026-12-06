/**
 * HTTP CONTROLLER: driver cash — audit-decisions-r2 / T7 (S9, owner L4).
 *
 *   GET  /driver-cash/me                      → create:DriverCashHandover
 *   POST /driver-cash/handovers               → create:DriverCashHandover
 *   GET  /driver-cash/handovers?status=       → update:DriverCashHandover
 *   POST /driver-cash/handovers/:id/receive   → update:DriverCashHandover
 *   GET  /driver-cash/custody                 → read:DriverCashCustody
 *
 * The acting user is always the JWT subject: a driver only ever reads and
 * hands over HIS custody; the receiving cashier is the authenticated user and
 * the session must be his own OPEN one. Both writes require an
 * `Idempotency-Key` header (400 when missing or longer than 200).
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { IdempotencyKey } from '../../cash-register/presentation/decorators/idempotency-key.decorator';
import { DriverCashService } from '../application/driver-cash.service';
import type {
  DriverCashBalanceDto,
  DriverCashCustodyListDto,
  DriverCashHandoverDto,
  DriverCashHandoverListDto,
} from '../application/driver-cash.types';
import {
  CreateDriverCashHandoverDto,
  ListDriverCashHandoversQueryDto,
  ReceiveDriverCashHandoverDto,
} from './dto/driver-cash.dto';

@Controller('driver-cash')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class DriverCashController {
  constructor(private readonly driverCash: DriverCashService) {}

  @Get('me')
  @RequirePermissions(['create', 'DriverCashHandover'])
  me(@CurrentUser() user: AuthenticatedUser): Promise<DriverCashBalanceDto> {
    return this.driverCash.getMyBalance(user.userId);
  }

  @Post('handovers')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['create', 'DriverCashHandover'])
  createHandover(
    @Body() dto: CreateDriverCashHandoverDto,
    @IdempotencyKey() key: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DriverCashHandoverDto> {
    return this.driverCash.createHandover(user.userId, dto, key);
  }

  @Get('handovers')
  @RequirePermissions(['update', 'DriverCashHandover'])
  listHandovers(
    @Query() query: ListDriverCashHandoversQueryDto,
  ): Promise<DriverCashHandoverListDto> {
    return this.driverCash.listHandovers(query.status ?? 'PENDING');
  }

  @Post('handovers/:id/receive')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'DriverCashHandover'])
  receiveHandover(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ReceiveDriverCashHandoverDto,
    @IdempotencyKey() key: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DriverCashHandoverDto> {
    return this.driverCash.receiveHandover(user.userId, id, dto, key);
  }

  @Get('custody')
  @RequirePermissions(['read', 'DriverCashCustody'])
  custody(): Promise<DriverCashCustodyListDto> {
    return this.driverCash.listCustody();
  }
}
