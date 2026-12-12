/**
 * linked-products / T12 (S9, S14, doc 75 §8.1) — GET /products/:id/link-history:
 * the link events of a product of the session branch, newest first.
 *
 * Order:
 *   1. `limit` (1–50, default 50) and `cursor` → 400 INVALID_ARGUMENT before
 *      anything is read;
 *   2. the product must be of the session branch (the 404 of
 *      `GET /products/:id`); read:Product there is the route's guard;
 *   3. one page from LinkHistoryStore (limit + 1 rows, to know whether a
 *      next page exists): events where this product is the source or the
 *      target in the session branch, plus legacy rows (no product ids) of
 *      its current real group that touch the session branch;
 *   4. per branch of the page (BranchAuthority, asked once per branch; the
 *      session branch never): product ids / names only with membership in
 *      an active branch + read:Product there — else only the branch name
 *      (S9, same rule as /linked NONE). Names are read only for products
 *      that can be shown.
 * Mapping: `keys` only for APPLY (applied / excluded) and PAIR_VARIANTS
 * (applied = variantLinkKeys); `by` null when the person no longer exists;
 * `target` null without a target branch; a legacy row shows this product on
 * the session side and null on the other side.
 */
import { Injectable } from '@nestjs/common';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { BranchAuthority } from '../branch-authority';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
} from './link-history-cursor';
import {
  type HistoryRow,
  LinkHistoryStore,
  type ProductRef,
  productRefKey,
} from './link-history.store';

export const LINK_HISTORY_MAX_LIMIT = 50;

export interface LinkHistoryParams {
  cursor?: string;
  limit?: string;
}

export interface HistorySide {
  tenantId: string;
  name: string;
  productId: string | null;
  productName: string | null;
}

export interface LinkHistoryItem {
  id: string;
  at: string;
  op: string;
  status: string;
  reason: string | null;
  code: string | null;
  by: { userId: string; name: string } | null;
  source: HistorySide;
  target: HistorySide | null;
  keys: { applied: string[]; excluded: string[] };
  warnings: string[];
}

export interface LinkHistoryPage {
  items: LinkHistoryItem[];
  nextCursor: string | null;
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return LINK_HISTORY_MAX_LIMIT;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > LINK_HISTORY_MAX_LIMIT) {
    throw new InvalidArgumentError(
      `limit must be an integer between 1 and ${LINK_HISTORY_MAX_LIMIT}`,
    );
  }
  return n;
}

const KEYED_OPS = new Set(['APPLY', 'PAIR_VARIANTS']);

@Injectable()
export class LinkHistory {
  constructor(
    private readonly store: LinkHistoryStore,
    private readonly authority: BranchAuthority,
  ) {}

  async read(
    userId: string,
    sessionTenantId: string,
    productId: string,
    params: LinkHistoryParams,
  ): Promise<LinkHistoryPage> {
    const limit = parseLimit(params.limit);
    const after =
      params.cursor === undefined ? null : decodeHistoryCursor(params.cursor);
    if (!(await this.store.productExists(sessionTenantId, productId)))
      throw new EntityNotFoundError('Product', productId);

    const legacyGroupId = await this.store.realGroupId(
      sessionTenantId,
      productId,
    );
    const rows = await this.store.page({
      tenantId: sessionTenantId,
      productId,
      legacyGroupId,
      after,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? encodeHistoryCursor({ at: last.createdAt, id: last.id })
        : null;

    const sides = page.map((r) => this.sidesOf(r, sessionTenantId, productId));
    const readable = await this.readableBranches(
      userId,
      sessionTenantId,
      sides.flatMap((s) => [s.source, s.target]),
    );
    const shown = (side: RawSide | null): ProductRef | null =>
      side && side.productId && readable.has(side.tenantId)
        ? { tenantId: side.tenantId, productId: side.productId }
        : null;
    const refs = uniqueRefs(
      sides.flatMap((s) => [shown(s.source), shown(s.target)]),
    );
    const names = await this.store.productNames(refs);
    const view = (side: RawSide): HistorySide => {
      const ref = shown(side);
      return {
        tenantId: side.tenantId,
        name: side.name,
        productId: ref?.productId ?? null,
        productName: ref
          ? (names.get(productRefKey(ref.tenantId, ref.productId)) ?? null)
          : null,
      };
    };

    return {
      items: page.map((r, i) => ({
        id: r.id,
        at: r.createdAt.toISOString(),
        op: r.op,
        status: r.status,
        reason: r.reason,
        code: r.code,
        by: r.actor ? { userId: r.actor.id, name: r.actor.name } : null,
        source: view(sides[i].source),
        target: sides[i].target ? view(sides[i].target) : null,
        keys: KEYED_OPS.has(r.op)
          ? { applied: r.fields, excluded: r.excludedKeys }
          : { applied: [], excluded: [] },
        warnings: r.warnings,
      })),
      nextCursor,
    };
  }

  /** Both sides as stored; a legacy row gets this product on its side. */
  private sidesOf(
    r: HistoryRow,
    sessionTenantId: string,
    productId: string,
  ): { source: RawSide; target: RawSide | null } {
    const legacy = r.sourceProductId === null && r.targetProductId === null;
    const productOf = (tenantId: string, stored: string | null) =>
      legacy ? (tenantId === sessionTenantId ? productId : null) : stored;
    return {
      source: {
        tenantId: r.sourceTenantId,
        name: r.sourceTenantName,
        productId: productOf(r.sourceTenantId, r.sourceProductId),
      },
      target: r.targetTenantId
        ? {
            tenantId: r.targetTenantId,
            name: r.targetTenantName ?? '',
            productId: productOf(r.targetTenantId, r.targetProductId),
          }
        : null,
    };
  }

  /** Branches where products may be shown: the session one always. */
  private async readableBranches(
    userId: string,
    sessionTenantId: string,
    sides: ReadonlyArray<RawSide | null>,
  ): Promise<Set<string>> {
    const readable = new Set([sessionTenantId]);
    const others = [
      ...new Set(
        sides
          .filter((s): s is RawSide => !!s)
          .map((s) => s.tenantId)
          .filter((t) => t !== sessionTenantId),
      ),
    ];
    for (const tenantId of others) {
      const access = await this.authority.accessIn(userId, tenantId);
      if (access.kind === 'OK' && access.ability.can('read', 'Product'))
        readable.add(tenantId);
    }
    return readable;
  }
}

interface RawSide {
  tenantId: string;
  name: string;
  productId: string | null;
}

function uniqueRefs(refs: ReadonlyArray<ProductRef | null>): ProductRef[] {
  const seen = new Map<string, ProductRef>();
  for (const r of refs) {
    if (r) seen.set(productRefKey(r.tenantId, r.productId), r);
  }
  return [...seen.values()];
}
