/**
 * linked-customers / T5 (S3, S4, S5) — «¿Es el mismo cliente?» and the
 * possible-duplicates inbox (doc 76 §5.2, §5.4, §8):
 *
 *   POST   /customer-links/decisions               update:Customer (session)
 *   GET    /customer-links/decisions               read:Customer (session)
 *   POST   /customer-links/decisions/:id/resolve   update:Customer (session)
 *   DELETE /customer-links/decisions/:id           update:Customer (session)
 *   GET    /customer-links/decisions/:id/compare   read:Customer (session; T15)
 *
 * Writes also need membership in the other branch (CustomerDecisions).
 * `Cache-Control: no-store` everywhere. The person and the session branch
 * come only from the JWT.
 */
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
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
  CreateDecisionDto,
  ListDecisionsQueryDto,
  ResolveDecisionDto,
} from './customer-decisions.dto';
import {
  CustomerDecisions,
  type DecisionCompareView,
  type DecisionResult,
  type InboxItem,
} from './customer-decisions.service';

const sessionOf = (user: AuthenticatedUser): string => {
  // TenantContextGuard already refuses a token without a tenant.
  if (!user.tenantId) throw new ForbiddenException('Tenant context required');
  return user.tenantId;
};

@Controller('customer-links/decisions')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class CustomerDecisionsController {
  constructor(private readonly decisions: CustomerDecisions) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'Customer'])
  answer(
    @Body() dto: CreateDecisionDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionResult> {
    return this.decisions.answer(user.userId, sessionOf(user), {
      customerId: dto.customerId,
      other: {
        tenantId: dto.other.tenantId,
        customerId: dto.other.customerId,
        matchToken: dto.other.matchToken,
      },
      answer: dto.answer,
    });
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  list(
    @Query() query: ListDecisionsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ items: InboxItem[]; nextCursor: string | null }> {
    return this.decisions.list(user.userId, sessionOf(user), {
      status: query.status ?? 'PENDING',
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  @Get(':id/compare')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Customer'])
  compare(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionCompareView> {
    return this.decisions.compare(user.userId, sessionOf(user), id);
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'Customer'])
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveDecisionDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionResult> {
    return this.decisions.resolve(user.userId, sessionOf(user), id, dto.answer);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['update', 'Customer'])
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.decisions.remove(user.userId, sessionOf(user), id);
  }
}
