import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { SearchRecentsService } from '../application/search-recents.service';
import type { SearchRecentView } from '../domain/search-recent';
import { CreateSearchRecentDto } from './search-recent.dto';

type StaffRequest = Request & { user?: AuthenticatedUser };

/**
 * global-search T3 (S9) — Ctrl K recents of the signed-in person in the
 * current sucursal:
 *
 *   GET    /me/search-recents → SearchRecentView[] (newest first, ≤ 20)
 *   POST   /me/search-recents {kind, refId?, label} → 201 SearchRecentView
 *   DELETE /me/search-recents → 204 (clears only the caller's recents)
 *
 * No route permission: any authenticated member. The person always comes
 * from the JWT, the sucursal from the tenant context.
 */
@Controller('me/search-recents')
@UseGuards(JwtAuthGuard, TenantContextGuard)
export class SearchRecentsController {
  constructor(
    private readonly recents: SearchRecentsService,
    private readonly abilities: CaslAbilityFactory,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: StaffRequest): Promise<SearchRecentView[]> {
    const user = this.userOf(req);
    const ability = await this.abilities.createForUser(user.userId, {
      tenantId: user.tenantId,
      isSuperAdmin: user.isSuperAdmin,
    });
    return this.recents.list(user.userId, ability);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  record(
    @Body() body: CreateSearchRecentDto,
    @Req() req: StaffRequest,
  ): Promise<SearchRecentView> {
    return this.recents.record(this.userOf(req).userId, {
      kind: body.kind,
      refId: body.refId ?? null,
      label: body.label,
    });
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async clear(@Req() req: StaffRequest): Promise<void> {
    await this.recents.clear(this.userOf(req).userId);
  }

  private userOf(req: StaffRequest): AuthenticatedUser {
    if (!req.user) {
      throw new Error(
        'JwtAuthGuard must attach request.user (search-recents wiring).',
      );
    }
    return req.user;
  }
}
