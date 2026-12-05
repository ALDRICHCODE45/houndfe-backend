import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { SearchService } from '../application/search.service';
import type { SearchResponse } from '../domain/search.types';
import { SearchQueryDto } from './search-query.dto';

type SearchRequest = Request & {
  user?: AuthenticatedUser;
  ability?: AppAbility;
};

/**
 * global-search T2 (S1, S7) — `GET /search`, the Ctrl K palette.
 *
 * No route permission: any authenticated member of the sucursal may call
 * it, and each scope is included only when the caller can `read` its
 * subject (scopes without permission are omitted, never a 403). The
 * `PermissionsGuard` attaches `request.ability` only on routes with
 * metadata, so the ability is built here from the same factory when absent.
 */
@Controller('search')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class SearchController {
  constructor(
    private readonly search: SearchService,
    private readonly abilities: CaslAbilityFactory,
  ) {}

  @Get()
  async find(
    @Query() query: SearchQueryDto,
    @Req() req: SearchRequest,
  ): Promise<SearchResponse> {
    const ability = req.ability ?? (await this.abilityOf(req));
    return this.search.search(
      { q: query.q, scopes: query.scopes, limit: query.limit },
      ability,
    );
  }

  private async abilityOf(req: SearchRequest): Promise<AppAbility> {
    const user = req.user;
    if (!user) {
      throw new Error('JwtAuthGuard must attach request.user (search wiring).');
    }
    return this.abilities.createForUser(user.userId, {
      tenantId: user.tenantId,
      isSuperAdmin: user.isSuperAdmin,
    });
  }
}
