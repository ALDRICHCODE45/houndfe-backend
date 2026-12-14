/**
 * linked-customers / T13b (S6, doc 76 §9.8) — the inter-branch store credit
 * account (Norte's sale used Centro's balance → «Centro le debe a Norte»):
 *
 *   GET  /inter-branch/store-credit/access
 *        → { canRead, readableTenantIds, canSettleIn } (menu signal; no key)
 *   GET  /inter-branch/store-credit/balances
 *   GET  /inter-branch/store-credit/movements?tenantId=&cursor=&limit=
 *   POST /inter-branch/store-credit/settlements
 *        { debtorTenantId, creditorTenantId, amountCents, note? }
 *
 * `JwtAuthGuard → TenantContextGuard → PermissionsGuard`. The keys
 * (read:InterBranchBalance, create:InterBranchSettlement) are per sucursal —
 * the session one is not enough nor required — so they are checked by
 * InterBranchStoreCreditService with BranchAuthority (membership + active +
 * ability there), not by route metadata. The person comes only from the JWT.
 * `Cache-Control: no-store` (money).
 */
import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import {
  InterBranchStoreCreditService,
  type InterBranchAccessView,
  type InterBranchBalanceView,
  type InterBranchMovementView,
} from './inter-branch.service';

export class InterBranchMovementsQueryDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  tenantId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  cursor?: string;

  /** 1–50 (validated by the service: 400 INVALID_ARGUMENT). */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  limit?: string;
}

export class InterBranchSettlementDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  debtorTenantId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  creditorTenantId!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  amountCents!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

@Controller('inter-branch/store-credit')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class InterBranchController {
  constructor(private readonly service: InterBranchStoreCreditService) {}

  /**
   * doc 76 §9.8 — the FE only knows the session sucursal's keys; this says
   * whether the person can read / settle ANYWHERE, with the same rules as
   * the routes below. No route key: any authenticated tenant session.
   */
  @Get('access')
  @Header('Cache-Control', 'no-store')
  access(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<InterBranchAccessView> {
    return this.service.access(user.userId);
  }

  @Get('balances')
  @Header('Cache-Control', 'no-store')
  balances(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ items: InterBranchBalanceView[] }> {
    return this.service.balances(user.userId);
  }

  @Get('movements')
  @Header('Cache-Control', 'no-store')
  movements(
    @Query() query: InterBranchMovementsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ items: InterBranchMovementView[]; nextCursor: string | null }> {
    return this.service.movements(user.userId, {
      tenantId: query.tenantId,
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  @Post('settlements')
  @Header('Cache-Control', 'no-store')
  settle(
    @Body() dto: InterBranchSettlementDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ movement: InterBranchMovementView; netCents: number }> {
    return this.service.settle(user.userId, {
      debtorTenantId: dto.debtorTenantId,
      creditorTenantId: dto.creditorTenantId,
      amountCents: dto.amountCents,
      ...(dto.note !== undefined ? { note: dto.note } : {}),
    });
  }
}
