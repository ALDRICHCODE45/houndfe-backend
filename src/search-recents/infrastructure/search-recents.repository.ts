/**
 * global-search T3 (S9) — persistence of Ctrl K recents through the tenant
 * Prisma client (`SearchRecent` is in TENANT_SCOPED_MODELS; every query also
 * names `tenantId` explicitly, raw SQL included).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  SEARCH_RECENTS_MAX,
  type NormalizedSearchRecent,
  type SearchRecentRefKind,
  type SearchRecentRow,
} from '../domain/search-recent';

const ROW_SELECT = {
  kind: true,
  refId: true,
  label: true,
  at: true,
} satisfies Prisma.SearchRecentSelect;

@Injectable()
export class SearchRecentsRepository {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  /** The person's recents in this sucursal, newest first. */
  async list(
    tenantId: string,
    userId: string,
    take: number,
  ): Promise<SearchRecentRow[]> {
    return this.tenantPrisma.getClient().searchRecent.findMany({
      where: { tenantId, userId },
      orderBy: [{ at: 'desc' }, { id: 'desc' }],
      take,
      select: ROW_SELECT,
    });
  }

  /**
   * Upsert on the dedupe key (a repeat moves to the top with the new label)
   * and trim to the newest {@link SEARCH_RECENTS_MAX}, in one transaction.
   * A per-person advisory lock serializes concurrent posts of the same
   * person, so the cap holds under concurrency.
   */
  async record(
    tenantId: string,
    userId: string,
    recent: NormalizedSearchRecent,
  ): Promise<SearchRecentRow> {
    return this.tenantPrisma.runInTransaction(async () => {
      const db = this.tenantPrisma.getClient();
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`search_recents:${tenantId}:${userId}`}, 0))`;
      const [row] = await db.$queryRaw<SearchRecentRow[]>`
        INSERT INTO "search_recents"
          ("id", "tenantId", "userId", "kind", "refId", "label", "dedupeKey", "at")
        VALUES (${randomUUID()}, ${tenantId}, ${userId},
          ${recent.kind}::"SearchRecentKind", ${recent.refId}, ${recent.label},
          ${recent.dedupeKey}, clock_timestamp())
        ON CONFLICT ("tenantId", "userId", "kind", "dedupeKey") DO UPDATE
          SET "label" = EXCLUDED."label", "refId" = EXCLUDED."refId",
              "at" = EXCLUDED."at"
        RETURNING "kind"::text AS "kind", "refId", "label", "at"`;
      await db.$executeRaw`
        DELETE FROM "search_recents"
        WHERE "tenantId" = ${tenantId} AND "userId" = ${userId}
          AND "id" NOT IN (
            SELECT "id" FROM "search_recents"
            WHERE "tenantId" = ${tenantId} AND "userId" = ${userId}
            ORDER BY "at" DESC, "id" DESC
            LIMIT ${SEARCH_RECENTS_MAX}
          )`;
      return row;
    });
  }

  /** «Borrar recientes»: only this person's rows in this sucursal. */
  async clear(tenantId: string, userId: string): Promise<number> {
    const { count } = await this.tenantPrisma
      .getClient()
      .searchRecent.deleteMany({ where: { tenantId, userId } });
    return count;
  }

  /** Which of `ids` still exist in this sucursal (one query per table). */
  async existing(
    tenantId: string,
    kind: SearchRecentRefKind,
    ids: string[],
  ): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const db = this.tenantPrisma.getClient();
    const where = { tenantId, id: { in: ids } };
    const select = { id: true } as const;
    let rows: Array<{ id: string }>;
    switch (kind) {
      case 'product': {
        // A products search item is a product or one of its variants.
        const [products, variants] = await Promise.all([
          db.product.findMany({ where, select }),
          db.variant.findMany({ where, select }),
        ]);
        rows = [...products, ...variants];
        break;
      }
      case 'customer':
        rows = await db.customer.findMany({ where, select });
        break;
      case 'sale':
        rows = await db.sale.findMany({ where, select });
        break;
      case 'quotation':
        rows = await db.quotation.findMany({ where, select });
        break;
    }
    return new Set(rows.map((r) => r.id));
  }
}
