/**
 * linked-customers / T10 (S3, S5, doc 76 §7) — GET /customers/:id/link-history:
 * the link events of a customer of the session branch, newest first.
 * Mirrors src/product-links/history/link-history.service.ts.
 *
 * Order:
 *   1. `limit` (1–50, default 50) and `cursor` → 400 INVALID_ARGUMENT before
 *      anything is read;
 *   2. the customer must be of the session branch (the 404 of
 *      `GET /customers/:id`); read:Customer there is the route's guard;
 *   3. one page from CustomerLinkHistoryStore (limit + 1 rows, to know
 *      whether a next page exists): events where this customer is the
 *      source or the target in the session branch;
 *   4. per other branch of the page (BranchAuthority, asked once per
 *      branch; the session branch never): the customer id only with
 *      membership in an active branch + read:Customer there. The branch
 *      name and the customer's current name are always shown — the owner's
 *      rule for customers (S5 «Nombre y sucursal, nada más»), the same as
 *      `GET /customers/:id/linked` with access NONE and the inbox.
 * Mapping: `keys` only for APPLY (applied / excluded) and COPY (applied =
 * the copied, or attempted, keys); `by` null when the person no longer
 * exists; `target` null without a target branch; a side without a customer,
 * or whose customer was deleted, has `customerName: null`.
 */
import { Injectable } from '@nestjs/common';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
} from '../../product-links/history/link-history-cursor';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import {
  type CustomerHistoryRef,
  type CustomerHistoryRow,
  CustomerLinkHistoryStore,
  customerRefKey,
} from './customer-link-history.store';

export const CUSTOMER_LINK_HISTORY_MAX_LIMIT = 50;

export interface CustomerLinkHistoryParams {
  cursor?: string;
  limit?: string;
}

export interface CustomerHistorySide {
  tenantId: string;
  name: string;
  customerId: string | null;
  customerName: string | null;
}

export interface CustomerLinkHistoryItem {
  id: string;
  at: string;
  op: string;
  status: string;
  reason: string | null;
  code: string | null;
  by: { userId: string; name: string } | null;
  source: CustomerHistorySide;
  target: CustomerHistorySide | null;
  keys: { applied: string[]; excluded: string[] };
  warnings: string[];
}

export interface CustomerLinkHistoryPage {
  items: CustomerLinkHistoryItem[];
  nextCursor: string | null;
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return CUSTOMER_LINK_HISTORY_MAX_LIMIT;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > CUSTOMER_LINK_HISTORY_MAX_LIMIT) {
    throw new InvalidArgumentError(
      `limit must be an integer between 1 and ${CUSTOMER_LINK_HISTORY_MAX_LIMIT}`,
    );
  }
  return n;
}

interface RawSide {
  tenantId: string;
  name: string;
  customerId: string | null;
}

@Injectable()
export class CustomerLinkHistory {
  constructor(
    private readonly store: CustomerLinkHistoryStore,
    private readonly authority: BranchAuthority,
  ) {}

  async read(
    userId: string,
    sessionTenantId: string,
    customerId: string,
    params: CustomerLinkHistoryParams,
  ): Promise<CustomerLinkHistoryPage> {
    const limit = parseLimit(params.limit);
    const after =
      params.cursor === undefined ? null : decodeHistoryCursor(params.cursor);
    if (!(await this.store.customerExists(sessionTenantId, customerId)))
      throw new EntityNotFoundError('Customer', customerId);

    const rows = await this.store.page({
      tenantId: sessionTenantId,
      customerId,
      after,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? encodeHistoryCursor({ at: last.createdAt, id: last.id })
        : null;

    const sides = page.map(sidesOf);
    const all = sides.flatMap((s) => [s.source, s.target]);
    const readable = await this.readableBranches(userId, sessionTenantId, all);
    const names = await this.store.customerNames(uniqueRefs(all));
    const view = (side: RawSide): CustomerHistorySide => ({
      tenantId: side.tenantId,
      name: side.name,
      customerId:
        side.customerId && readable.has(side.tenantId) ? side.customerId : null,
      customerName: side.customerId
        ? (names.get(customerRefKey(side.tenantId, side.customerId)) ?? null)
        : null,
    });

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
        keys: keysOf(r),
        warnings: r.warnings,
      })),
      nextCursor,
    };
  }

  /** Branches where customer ids may be shown: the session one always. */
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
      if (access.kind === 'OK' && access.ability.can('read', 'Customer'))
        readable.add(tenantId);
    }
    return readable;
  }
}

function sidesOf(r: CustomerHistoryRow): {
  source: RawSide;
  target: RawSide | null;
} {
  return {
    source: {
      tenantId: r.sourceTenantId,
      name: r.sourceTenantName,
      customerId: r.sourceCustomerId,
    },
    target: r.targetTenantId
      ? {
          tenantId: r.targetTenantId,
          name: r.targetTenantName ?? '',
          customerId: r.targetCustomerId,
        }
      : null,
  };
}

function keysOf(r: CustomerHistoryRow): CustomerLinkHistoryItem['keys'] {
  if (r.op === 'APPLY') return { applied: r.fields, excluded: r.excludedKeys };
  if (r.op === 'COPY') return { applied: r.fields, excluded: [] };
  return { applied: [], excluded: [] };
}

function uniqueRefs(
  sides: ReadonlyArray<RawSide | null>,
): CustomerHistoryRef[] {
  const seen = new Map<string, CustomerHistoryRef>();
  for (const s of sides) {
    if (s?.customerId) {
      seen.set(customerRefKey(s.tenantId, s.customerId), {
        tenantId: s.tenantId,
        customerId: s.customerId,
      });
    }
  }
  return [...seen.values()];
}
