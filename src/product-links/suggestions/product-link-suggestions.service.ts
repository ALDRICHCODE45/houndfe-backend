/**
 * linked-products / T9 (S9, S13, doc 75 §6.1) — GET /product-links/suggestions.
 *
 * Searched branches: the person's ACTIVE member branches other than the
 * session one where they have read:Product THERE (BranchAuthority, one
 * ability per membership), narrowed by `tenantIds` when given. A branch
 * outside that set is never queried, so its products never appear (S9). The
 * session branch needs read:Product too (route guard).
 *
 * Page: products of the session branch with at least one candidate, in
 * (name, id) order; limit + 1 rows are read to know whether a next page
 * exists, then the candidates of the page products only (capped per
 * product and branch). Nothing is linked here: a person confirms with
 * POST /product-links.
 */
import { Injectable } from '@nestjs/common';
import { normalizeQuery } from '../../search/domain/search-text';
import { BranchAuthority } from '../branch-authority';
import { buildSuggestion, type SuggestionItem } from './suggestion-matching';
import { decodeCursor, encodeCursor } from './suggestions-cursor';
import type { SuggestionSearch } from './suggestions.sql';
import { SuggestionsStore } from './suggestions.store';

export const SUGGESTIONS_MAX_LIMIT = 50;
/** Candidates shown per (product, branch); more only make it ambiguous. */
export const CANDIDATES_PER_BRANCH = 10;

export interface SuggestionParams {
  tenantIds?: string[];
  includePossible?: boolean;
  includeDismissed?: boolean;
  onlyUnlinked?: boolean;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface SuggestionsPage {
  items: SuggestionItem[];
  nextCursor: string | null;
}

@Injectable()
export class ProductLinkSuggestions {
  constructor(
    private readonly authority: BranchAuthority,
    private readonly store: SuggestionsStore,
  ) {}

  async list(
    userId: string,
    sessionTenantId: string,
    params: SuggestionParams,
  ): Promise<SuggestionsPage> {
    const after = decodeCursor(params.cursor);
    const limit = Math.min(
      Math.max(params.limit ?? SUGGESTIONS_MAX_LIMIT, 1),
      SUGGESTIONS_MAX_LIMIT,
    );
    const branches = await this.readableBranches(
      userId,
      sessionTenantId,
      params.tenantIds,
    );
    if (branches.size === 0) return { items: [], nextCursor: null };

    const search: SuggestionSearch = {
      sessionTenantId,
      branchIds: [...branches.keys()],
      includePossible: params.includePossible ?? false,
      includeDismissed: params.includeDismissed ?? false,
      onlyUnlinked: params.onlyUnlinked ?? true,
      q: normalizeQuery(params.q),
      after,
    };
    const rows = await this.store.pageAnchors(search, limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? encodeCursor({ name: last.productName, id: last.productId })
        : null;

    const candidates = await this.store.candidates(
      search,
      page.map((a) => a.productId),
      CANDIDATES_PER_BRANCH,
    );
    const byAnchor = new Map<string, typeof candidates>();
    for (const c of candidates) {
      const list = byAnchor.get(c.anchorId) ?? [];
      list.push(c);
      byAnchor.set(c.anchorId, list);
    }
    const items: SuggestionItem[] = [];
    for (const anchor of page) {
      const item = buildSuggestion(
        anchor,
        byAnchor.get(anchor.productId) ?? [],
        branches,
        search.includePossible,
      );
      if (item) items.push(item);
    }
    return { items, nextCursor };
  }

  /** tenantId → name of the branches the person may read products in. */
  private async readableBranches(
    userId: string,
    sessionTenantId: string,
    tenantIds: string[] | undefined,
  ): Promise<Map<string, string>> {
    const wanted = tenantIds ? new Set(tenantIds) : null;
    const members = (await this.authority.memberBranches(userId)).filter(
      (b) =>
        b.tenantId !== sessionTenantId && (!wanted || wanted.has(b.tenantId)),
    );
    const readable = await Promise.all(
      members.map(async (b) => {
        const ability = await this.authority.abilityIn(userId, b.tenantId);
        return ability.can('read', 'Product') ? b : null;
      }),
    );
    return new Map(
      readable
        .filter((b): b is NonNullable<typeof b> => b !== null)
        .map((b) => [b.tenantId, b.name]),
    );
  }
}
