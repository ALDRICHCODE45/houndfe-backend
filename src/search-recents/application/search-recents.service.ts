/**
 * global-search T3 (S9) — Ctrl K recents of the signed-in person in the
 * current sucursal.
 *
 * GET drops (without deleting) every recent the caller can no longer `read`
 * (product → read:Product, customer → read:Customer, sale → read:Sale,
 * quotation → read:Quotation) and every recent whose record no longer exists
 * (one batched, tenant-scoped existence check per kind). `query` and `page`
 * recents need no permission. Labels are returned as stored (what the person
 * saw when they picked it); posting the same recent again refreshes it.
 */
import { BadRequestException, Injectable } from '@nestjs/common';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  InvalidSearchRecentError,
  isRefKind,
  normalizeSearchRecent,
  SEARCH_RECENT_REF_KINDS,
  SEARCH_RECENT_SUBJECT,
  SEARCH_RECENTS_MAX,
  toSearchRecentView,
  type NormalizedSearchRecent,
  type SearchRecentInput,
  type SearchRecentRefKind,
  type SearchRecentView,
} from '../domain/search-recent';
import { SearchRecentsRepository } from '../infrastructure/search-recents.repository';

@Injectable()
export class SearchRecentsService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly repository: SearchRecentsRepository,
  ) {}

  async list(userId: string, ability: AppAbility): Promise<SearchRecentView[]> {
    const tenantId = this.tenantPrisma.getTenantId();
    const rows = await this.repository.list(
      tenantId,
      userId,
      SEARCH_RECENTS_MAX,
    );
    const readable = (kind: SearchRecentRefKind) =>
      ability.can('read', SEARCH_RECENT_SUBJECT[kind]);

    const live = new Map<SearchRecentRefKind, Set<string>>();
    await Promise.all(
      SEARCH_RECENT_REF_KINDS.filter(readable).map(async (kind) => {
        const ids = [
          ...new Set(
            rows
              .filter((r) => r.kind === kind && r.refId !== null)
              .map((r) => r.refId as string),
          ),
        ];
        if (ids.length > 0) {
          live.set(kind, await this.repository.existing(tenantId, kind, ids));
        }
      }),
    );

    return rows
      .filter((row) => {
        if (!isRefKind(row.kind)) return true;
        const ids = live.get(row.kind);
        return ids !== undefined && row.refId !== null && ids.has(row.refId);
      })
      .map(toSearchRecentView);
  }

  async record(
    userId: string,
    input: SearchRecentInput,
  ): Promise<SearchRecentView> {
    let recent: NormalizedSearchRecent;
    try {
      recent = normalizeSearchRecent(input);
    } catch (error) {
      if (error instanceof InvalidSearchRecentError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    const tenantId = this.tenantPrisma.getTenantId();
    const row = await this.repository.record(tenantId, userId, recent);
    return toSearchRecentView(row);
  }

  async clear(userId: string): Promise<void> {
    await this.repository.clear(this.tenantPrisma.getTenantId(), userId);
  }
}
