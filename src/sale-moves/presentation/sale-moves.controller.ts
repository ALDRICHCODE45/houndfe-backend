/**
 * move-sale / T1 (doc 79 §2, §3) — phase 1 routes:
 *
 *   GET  /sales/:id/move/eligibility?targetTenantId=   read:Sale (session)
 *   POST /sales/:id/move/preview  { targetTenantId }   read:Sale (session)
 *
 *   POST /sales/:id/move  (Idempotency-Key)            move:Sale (session) — T2
 *   GET  /sales/:id/move/target-products?targetTenantId=&q=&cursor=&limit=
 *                                                      move:Sale (session) — L14
 *
 * The read routes' guard only asks read:Sale in the session branch; `move:Sale` in
 * the origin and in the target, the memberships and the tills are reported
 * as blockers (eligibility) or as 422 MOVE_BLOCKED (preview). The person and
 * the session branch come only from the JWT. Both are reads (no-store).
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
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
  SaleMoveEligibility,
  type MoveEligibilityView,
} from '../application/sale-move-eligibility.service';
import {
  SaleMovePreview,
  type MovePreviewView,
} from '../application/sale-move-preview.service';
import {
  SaleMoveCommand,
  type MoveResult,
} from '../application/sale-move-command.service';
import { SaleMoveTargetProducts } from '../application/sale-move-target-products.service';
import type { TargetProductsPage } from '../domain/move-target-search';
import {
  MoveEligibilityQueryDto,
  MovePreviewDto,
  MoveSaleDto,
  MoveTargetProductsQueryDto,
} from './sale-move.dto';

@Controller('sales')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class SaleMovesController {
  constructor(
    private readonly eligibility: SaleMoveEligibility,
    private readonly previews: SaleMovePreview,
    private readonly moves: SaleMoveCommand,
    private readonly targetProducts: SaleMoveTargetProducts,
  ) {}

  @Get(':id/move/eligibility')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Sale'])
  moveEligibility(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: MoveEligibilityQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MoveEligibilityView> {
    // TenantContextGuard already refuses a token without a tenant.
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.eligibility.evaluate(
      user.userId,
      user.tenantId,
      id,
      query.targetTenantId,
    );
  }

  @Post(':id/move/preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Sale'])
  movePreview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: MovePreviewDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MovePreviewView> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.previews.preview(
      user.userId,
      user.tenantId,
      id,
      body.targetTenantId,
    );
  }

  /**
   * move-sale / L14 (doc 79 §3.1) — «Vincular con uno existente»: the
   * target's products a LINK_EXISTING resolution accepts. The guard asks
   * `move:Sale` in the session (origin) branch; membership + `read:Product`
   * in the target are checked by the service (403).
   */
  @Get(':id/move/target-products')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['move', 'Sale'])
  moveTargetProducts(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: MoveTargetProductsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TargetProductsPage> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.targetProducts.search(user.userId, user.tenantId, id, query);
  }

  /**
   * move-sale / T2 (doc 79 §4) — the move itself, all or nothing. The guard
   * asks `move:Sale` in the session (origin) branch; membership + `move:Sale`
   * in BOTH branches are re-checked inside the move's transaction.
   */
  @Post(':id/move')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['move', 'Sale'])
  move(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: MoveSaleDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MoveResult> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.move({
      userId: user.userId,
      originTenantId: user.tenantId,
      saleId: id,
      idempotencyKey,
      body,
    });
  }
}
