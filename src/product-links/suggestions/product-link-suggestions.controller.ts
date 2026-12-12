/**
 * linked-products / T9 (S9, S13) — suggestions and «No son el mismo»
 * (doc 75 §6.1, §6.5):
 *
 *   GET    /product-links/suggestions       grouped proposals (§6.1)
 *   POST   /product-links/dismissals        dismiss pairs, ≤ 200 (§6.5)
 *   GET    /product-links/dismissals        ?productId= of the session branch
 *   DELETE /product-links/dismissals/:id    undo (204)
 *
 * Every route needs read:Product in the session branch; the other branches
 * are authorized per branch by the services (BranchAuthority). The person
 * and the session branch come only from the JWT. Nothing here links
 * products: a person confirms with POST /product-links.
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
import { ProductLinkDismissals } from './product-link-dismissals.service';
import { ProductLinkSuggestions } from './product-link-suggestions.service';
import {
  DismissPairsDto,
  ListDismissalsQueryDto,
  SuggestionsQueryDto,
} from './suggestions.dto';

/** TenantContextGuard already refuses a token without a tenant. */
function sessionOf(user: AuthenticatedUser): string {
  if (!user.tenantId) throw new ForbiddenException('Tenant context required');
  return user.tenantId;
}

@Controller('product-links')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class ProductLinkSuggestionsController {
  constructor(
    private readonly suggestionList: ProductLinkSuggestions,
    private readonly dismissalService: ProductLinkDismissals,
  ) {}

  @Get('suggestions')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Product'])
  suggestions(
    @Query() query: SuggestionsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.suggestionList.list(user.userId, sessionOf(user), {
      ...query,
    });
  }

  @Post('dismissals')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(['read', 'Product'])
  dismiss(
    @Body() dto: DismissPairsDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.dismissalService.dismiss(
      user.userId,
      sessionOf(user),
      dto.pairs.map(({ a, b }) => ({
        a: { tenantId: a.tenantId, productId: a.productId },
        b: { tenantId: b.tenantId, productId: b.productId },
      })),
    );
  }

  @Get('dismissals')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(['read', 'Product'])
  dismissals(
    @Query() query: ListDismissalsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.dismissalService.list(
      user.userId,
      sessionOf(user),
      query.productId,
    );
  }

  @Delete('dismissals/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['read', 'Product'])
  async undismiss(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.dismissalService.undo(user.userId, sessionOf(user), id);
  }
}
