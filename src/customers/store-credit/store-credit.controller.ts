/**
 * bot-sale-cancel / T4 (S11, owner L5; doc 74 §8.1, §8.2, §10) — a
 * customer's store credit:
 *
 *   GET  /customers/:customerId/store-credit/movements    read:CustomerStoreCredit
 *   POST /customers/:customerId/store-credit/adjustments  update:CustomerStoreCredit
 *        (`Idempotency-Key` required, 1–200 characters)
 *
 * The balance itself (`storeCreditBalanceCents`) rides on the customer reads
 * with read:Customer (doc 74 §7). Registered before `CustomersController`.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import {
  StoreCreditAdjustmentDto,
  StoreCreditMovementsQueryDto,
} from './store-credit.dto';
import { StoreCreditService } from './store-credit.service';

@Controller('customers/:customerId/store-credit')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class StoreCreditController {
  constructor(private readonly storeCredit: StoreCreditService) {}

  @Get('movements')
  @RequirePermissions(['read', 'CustomerStoreCredit'])
  movements(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: StoreCreditMovementsQueryDto,
  ) {
    return this.storeCredit.movements(customerId, query);
  }

  @Post('adjustments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['update', 'CustomerStoreCredit'])
  adjust(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: StoreCreditAdjustmentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const key = idempotencyKey?.trim() ?? '';
    if (key.length === 0 || key.length > 200) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'IDEMPOTENCY_KEY_REQUIRED',
      });
    }
    return this.storeCredit.adjust(customerId, user.userId, dto, key);
  }
}
