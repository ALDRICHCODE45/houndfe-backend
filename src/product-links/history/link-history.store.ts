/**
 * linked-products / T12 (S14, doc 75 §8.1) — data access of a product's link
 * history.
 *
 * `product_link_events` names several tenants and is NOT tenant-scoped (like
 * every product_link_* table): the root client is used on purpose and every
 * query names its tenant explicitly. One page is ONE bounded query, a UNION
 * of up to three index paths, each limited to `take` rows past the cursor:
 *   1. ("sourceTenantId", "sourceProductId", "createdAt" DESC, "id" DESC) —
 *      events where this product is the source;
 *   2. ("targetTenantId", "targetProductId", "createdAt" DESC, "id" DESC) —
 *      events where it is the target;
 *   3. legacy rows (before phase 4, both product ids null) of the product's
 *      current real group that touch the session branch ("groupId",
 *      "createdAt" index).
 * UNION removes a row found on two paths (an UNLINK names the product on
 * both sides). The rows themselves (actor, branch names) are read by id.
 * No value is stored or read: only key names.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import type { HistoryCursor } from './link-history-cursor';

export interface HistoryPageQuery {
  tenantId: string;
  productId: string;
  /** The product's current real group (2+ members): its legacy rows. */
  legacyGroupId: string | null;
  after: HistoryCursor | null;
  take: number;
}

export interface HistoryRow {
  id: string;
  createdAt: Date;
  groupId: string | null;
  op: string;
  status: string;
  reason: string | null;
  code: string | null;
  fields: string[];
  excludedKeys: string[];
  warnings: string[];
  sourceTenantId: string;
  sourceTenantName: string;
  sourceProductId: string | null;
  targetTenantId: string | null;
  targetTenantName: string | null;
  targetProductId: string | null;
  /** Null when the person no longer exists. */
  actor: { id: string; name: string } | null;
}

export interface ProductRef {
  tenantId: string;
  productId: string;
}

export const productRefKey = (tenantId: string, productId: string) =>
  `${tenantId}\u0000${productId}`;

@Injectable()
export class LinkHistoryStore {
  constructor(private readonly prisma: PrismaService) {}

  async productExists(tenantId: string, productId: string): Promise<boolean> {
    const row = await this.prisma.product.findFirst({
      where: { tenantId, id: productId },
      select: { id: true },
    });
    return row !== null;
  }

  /** The product's group when it is a real link (2+ members), else null. */
  async realGroupId(
    tenantId: string,
    productId: string,
  ): Promise<string | null> {
    const member = await this.prisma.productLinkMember.findUnique({
      where: { tenantId_productId: { tenantId, productId } },
      select: {
        groupId: true,
        group: { select: { _count: { select: { members: true } } } },
      },
    });
    return member && member.group._count.members > 1 ? member.groupId : null;
  }

  /** One page, newest first by (createdAt, id), strictly after `after`. */
  async page(q: HistoryPageQuery): Promise<HistoryRow[]> {
    const after = q.after
      ? Prisma.sql`AND ("createdAt", "id") < (${q.after.at.toISOString()}::timestamp(3), ${q.after.id})`
      : Prisma.empty;
    const order = Prisma.sql`ORDER BY "createdAt" DESC, "id" DESC LIMIT ${q.take}`;
    const legacy = q.legacyGroupId
      ? Prisma.sql`
        UNION
        (SELECT "id", "createdAt" FROM "product_link_events"
          WHERE "groupId" = ${q.legacyGroupId}
            AND "sourceProductId" IS NULL AND "targetProductId" IS NULL
            AND ("sourceTenantId" = ${q.tenantId} OR "targetTenantId" = ${q.tenantId})
            ${after}
          ${order})`
      : Prisma.empty;
    const ids = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM (
        (SELECT "id", "createdAt" FROM "product_link_events"
          WHERE "sourceTenantId" = ${q.tenantId}
            AND "sourceProductId" = ${q.productId}
            ${after}
          ${order})
        UNION
        (SELECT "id", "createdAt" FROM "product_link_events"
          WHERE "targetTenantId" = ${q.tenantId}
            AND "targetProductId" = ${q.productId}
            ${after}
          ${order})
        ${legacy}
      ) AS "page"
      ORDER BY "createdAt" DESC, "id" DESC
      LIMIT ${q.take}
    `);
    if (!ids.length) return [];
    const rows = await this.prisma.productLinkEvent.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      select: {
        id: true,
        createdAt: true,
        groupId: true,
        op: true,
        status: true,
        reason: true,
        code: true,
        fields: true,
        excludedKeys: true,
        warnings: true,
        sourceTenantId: true,
        sourceProductId: true,
        targetTenantId: true,
        targetProductId: true,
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

  /** Current names of the given products (missing = deleted). */
  async productNames(
    refs: readonly ProductRef[],
  ): Promise<Map<string, string>> {
    if (!refs.length) return new Map();
    const rows = await this.prisma.product.findMany({
      where: {
        OR: refs.map((r) => ({ tenantId: r.tenantId, id: r.productId })),
      },
      select: { id: true, tenantId: true, name: true },
    });
    return new Map(rows.map((p) => [productRefKey(p.tenantId, p.id), p.name]));
  }
}
