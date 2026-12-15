/**
 * move-user-customer / T7 (doc 80 §4.1-§4.3) — move a customer:
 *
 *   GET  /customers/:id/move/eligibility?targetTenantId=  read:Customer
 *   POST /customers/:id/move/preview { targetTenantId }  read:Customer
 *   POST /customers/:id/move  (Idempotency-Key)           move:Customer — 201
 *
 * The guard checks the session (origin) branch; `move:Customer` in the
 * origin and in the target, the archive / moved state and the money are
 * blockers (eligibility) or 422 MOVE_BLOCKED (preview), and are re-checked
 * inside the move's transaction. The mover and the origin come only from
 * the JWT.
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
  CustomerMoveService,
  type CustomerMoveEligibilityView,
  type CustomerMovePreviewView,
  type CustomerMoveResult,
} from '../application/customer-move.service';
import {
  CustomerMoveDto,
  CustomerMoveEligibilityQueryDto,
  CustomerMovePreviewDto,
} from './customer-move.dto';

@Controller('customers')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerMovesController {
  constructor(private readonly moves: CustomerMoveService) {}

  @Get(':id/move/eligibility')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  eligibility(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CustomerMoveEligibilityQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CustomerMoveEligibilityView> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.eligibility(
      user.userId,
      user.tenantId,
      id,
      query.targetTenantId,
    );
  }

  @Post(':id/move/preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CustomerMovePreviewDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CustomerMovePreviewView> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.preview(user.userId, user.tenantId, id, {
      targetTenantId: body.targetTenantId,
    });
  }

  @Post(':id/move')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['move', 'Customer'])
  move(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CustomerMoveDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CustomerMoveResult> {
    if (!user.tenantId) throw new ForbiddenException('Tenant context required');
    return this.moves.move({
      actorId: user.userId,
      originTenantId: user.tenantId,
      customerId: id,
      idempotencyKey,
      body,
    });
  }
}
