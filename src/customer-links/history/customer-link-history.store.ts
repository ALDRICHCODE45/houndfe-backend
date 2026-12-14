/**
 * linked-customers / T10 (S3, S5, doc 76 §7) — data access of a customer's
 * link history. Mirrors src/product-links/history/link-history.store.ts.
 *
 * `customer_link_events` names several tenants and is NOT tenant-scoped
 * (like every customer_link_* table): the root client is used on purpose and
 * every query names its tenant explicitly. One page is ONE bounded query, a
 * UNION of two index paths, each limited to `take` rows past the cursor:
 *   1. customer_link_events_source_history_idx ("sourceTenantId",
 *      "sourceCustomerId", "createdAt" DESC, "id" DESC) — events where this
 *      customer is the source;
 *   2. customer_link_events_target_history_idx — events where it is the
 *      target.
 * UNION removes a row found on both paths (an UNLINK names the customer on
 * both sides). Every writer has always stored the customer ids, so there is
 * no legacy path. The rows themselves (actor, branch names) are read by id.
 * No value is stored or read: only key names.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { HistoryCursor } from '../../product-links/history/link-history-cursor';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { customerDisplayName } from '../linked-read/linked-customer-fields';

export interface CustomerHistoryPageQuery {
  tenantId: string;
  customerId: string;
  after: HistoryCursor | null;
  take: number;
}

export interface CustomerHistoryRow {
  id: string;
  createdAt: Date;
  op: string;
  status: string;
  reason: string | null;
  code: string | null;
  fields: string[];
  excludedKeys: string[];
  warnings: string[];
  sourceTenantId: string;
  sourceTenantName: string;
  sourceCustomerId: string | null;
  targetTenantId: string | null;
  targetTenantName: string | null;
  targetCustomerId: string | null;
  /** Null when the person no longer exists. */
  actor: { id: string; name: string } | null;
}

export interface CustomerHistoryRef {
  tenantId: string;
  customerId: string;
}

export const customerRefKey = (tenantId: string, customerId: string) =>
  `${tenantId}\u0000${customerId}`;

@Injectable()
export class CustomerLinkHistoryStore {
  constructor(private readonly prisma: PrismaService) {}

  /** Archived customers too: the same lookup as GET /customers/:id. */
  async customerExists(tenantId: string, customerId: string): Promise<boolean> {
    const row = await this.prisma.customer.findFirst({
      where: { tenantId, id: customerId },
      select: { id: true },
    });
    return row !== null;
  }

  /** One page, newest first by (createdAt, id), strictly after `after`. */
  async page(q: CustomerHistoryPageQuery): Promise<CustomerHistoryRow[]> {
    const after = q.after
      ? Prisma.sql`AND ("createdAt", "id") < (${q.after.at.toISOString()}::timestamp(3), ${q.after.id})`
      : Prisma.empty;
    const order = Prisma.sql`ORDER BY "createdAt" DESC, "id" DESC LIMIT ${q.take}`;
    const ids = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM (
        (SELECT "id", "createdAt" FROM "customer_link_events"
          WHERE "sourceTenantId" = ${q.tenantId}
            AND "sourceCustomerId" = ${q.customerId}
            ${after}
          ${order})
        UNION
        (SELECT "id", "createdAt" FROM "customer_link_events"
          WHERE "targetTenantId" = ${q.tenantId}
            AND "targetCustomerId" = ${q.customerId}
            ${after}
          ${order})
      ) AS "page"
      ORDER BY "createdAt" DESC, "id" DESC
      LIMIT ${q.take}
    `);
    if (!ids.length) return [];
    const rows = await this.prisma.customerLinkEvent.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      select: {
        id: true,
        createdAt: true,
        op: true,
        status: true,
        reason: true,
        code: true,
        fields: true,
        excludedKeys: true,
        warnings: true,
        sourceTenantId: true,
        sourceCustomerId: true,
        targetTenantId: true,
        targetCustomerId: true,
        sourceTenant: { select: { name: true } },
        targetTenant: { select: { name: true } },
        actor: { select: { id: true, name: true } },
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap(({ id }) => {
      const r = byId.get(id);
      if (!r) return [];
      const { sourceTenant, targetTenant, actor, ...rest } = r;
      return [
        {
          ...rest,
          sourceTenantName: sourceTenant.name,
          targetTenantName: targetTenant?.name ?? null,
          actor: actor ?? null,
        },
      ];
    });
  }

  /** Current display names of the given customers (missing = deleted). */
  async customerNames(
    refs: readonly CustomerHistoryRef[],
  ): Promise<Map<string, string>> {
    if (!refs.length) return new Map();
    const rows = await this.prisma.customer.findMany({
      where: {
        OR: refs.map((r) => ({ tenantId: r.tenantId, id: r.customerId })),
      },
      select: { id: true, tenantId: true, firstName: true, lastName: true },
    });
    return new Map(
      rows.map((c) => [
        customerRefKey(c.tenantId, c.id),
        customerDisplayName(c.firstName, c.lastName),
      ]),
    );
  }
}
