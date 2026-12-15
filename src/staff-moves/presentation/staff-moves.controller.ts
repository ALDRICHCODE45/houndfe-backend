/**
 * move-user-customer / T6 (doc 80 §3.1-§3.3) — move a staff member:
 *
 *   GET  /users/:userId/move/eligibility?targetTenantId=  read:TenantMembership
 *   POST /users/:userId/move/preview { targetTenantId, keepOrigin }
 *                                                         read:TenantMembership
 *   POST /users/:userId/move  (Idempotency-Key)           move:User — 201
 *   GET  /users/:userId/moves (phase 4, §3.5)            read:TenantMembership
 *
 * The guard checks the session (origin) branch; `move:User` in the origin
 * and in the target, the membership and the rank rules are blockers
 * (eligibility) or 422 MOVE_BLOCKED (preview), and are re-checked inside the
 * move's transaction. The mover and the origin come only from the JWT.
 * User ids are opaque TEXT (never parsed as UUID), except the read-only
 * history, which answers 400 for a malformed id (phase 4 polish).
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
  StaffMoveService,
  type StaffMoveEligibilityView,
  type StaffMoveHistoryView,
  type StaffMovePreviewView,
  type StaffMoveResult,
} from '../application/staff-move.service';
import {
  StaffMoveDto,
  StaffMoveEligibilityQueryDto,
  StaffMovePreviewDto,
} from './staff-move.dto';

@Controller('users')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class StaffMovesController {
  constructor(private readonly moves: StaffMoveService) {}

  /**
   * §3.5 (phase 4) — the «Historial»: the person's moves touching the
   * session branch, newest first. Same guard as the eligibility
   * (`read:TenantMembership` in the session branch); the branch comes only
   * from the JWT, so a move between two other branches is never listed.
   */
  @Get(':userId/moves')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'TenantMembership'])
  history(
    // Phase 4 polish: a malformed id is 400, never a 500 from the read.
    @Param('userId', ParseUUIDPipe) userId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StaffMoveHistoryView> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.history(user.tenantId, userId);
  }

  @Get(':userId/move/eligibility')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'TenantMembership'])
  eligibility(
    @Param('userId') userId: string,
    @Query() query: StaffMoveEligibilityQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StaffMoveEligibilityView> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.eligibility(
      user.userId,
      user.tenantId,
      userId,
      query.targetTenantId,
    );
  }

  @Post(':userId/move/preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'TenantMembership'])
  preview(
    @Param('userId') userId: string,
    @Body() body: StaffMovePreviewDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StaffMovePreviewView> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.preview(user.userId, user.tenantId, userId, {
      targetTenantId: body.targetTenantId,
      keepOrigin: body.keepOrigin === true,
    });
  }

  @Post(':userId/move')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['move', 'User'])
  move(
    @Param('userId') userId: string,
    @Body() body: StaffMoveDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StaffMoveResult> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.move({
      actorId: user.userId,
      originTenantId: user.tenantId,
      userId,
      idempotencyKey,
      body: { ...body, keepOrigin: body.keepOrigin === true },
    });
  }
}
