/**
 * global-search T2 — `quotations` scope (S5, S7).
 *
 * Every status (DRAFTs carry a folio from creation, T1). Searchable: folio
 * (digits-only → running number, like `quotationFolioSearchSuffix`; else a
 * folded contains) and the customer's name (every word).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { rankSql, type SearchTerm } from '../domain/search-text';
import {
  customerDisplayName,
  type QuotationMeta,
  type RankedHit,
  type ScopeHits,
  type SearchItem,
} from '../domain/search.types';
import { CUSTOMER_NAME_FOLDED, folioRankSql } from './sale-search.reader';
import {
  rankedBranch,
  rankedHitsSql,
  toScopeHits,
  type HitRow,
} from './search-sql';

export function buildQuotationHitsSql(
  tenantId: string,
  term: SearchTerm,
  limit: number,
): Prisma.Sql {
  const branch = rankedBranch({
    id: Prisma.sql`q."id"`,
    from: Prisma.sql`FROM "quotations" q
      LEFT JOIN "customers" c ON c."id" = q."customerId" AND c."tenantId" = ${tenantId}
      WHERE q."tenantId" = ${tenantId}`,
    fields: [
      ['folio', folioRankSql('q."folio"', term)],
      ['customer', rankSql(CUSTOMER_NAME_FOLDED, term, { words: true })],
    ],
    sorts: [['s0', Prisma.sql`q."createdAt"`]],
  });
  return rankedHitsSql([branch], `h."s0" DESC`, limit);
}

const QUOTATION_META_SELECT = {
  id: true,
  folio: true,
  status: true,
  totalCents: true,
  createdAt: true,
  expiresAt: true,
  customer: { select: { firstName: true, lastName: true } },
} satisfies Prisma.QuotationSelect;

export type QuotationMetaRow = Prisma.QuotationGetPayload<{
  select: typeof QUOTATION_META_SELECT;
}>;

export function toQuotationItem(
  q: QuotationMetaRow | undefined,
): SearchItem<QuotationMeta> | null {
  if (!q) return null;
  const customerName = customerDisplayName(q.customer);
  return {
    id: q.id,
    title: q.folio ?? `Cotización ${q.id.slice(0, 8)}`,
    subtitle: customerName,
    meta: {
      quotationId: q.id,
      folio: q.folio,
      status: q.status,
      totalCents: q.totalCents,
      createdAt: q.createdAt.toISOString(),
      expiresAt: q.expiresAt ? q.expiresAt.toISOString() : null,
      customerName,
    },
  };
}

@Injectable()
export class QuotationSearchReader {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async hits(
    tenantId: string,
    term: SearchTerm,
    limit: number,
  ): Promise<ScopeHits> {
    const rows = await this.tenantPrisma
      .getClient()
      .$queryRaw<HitRow[]>(buildQuotationHitsSql(tenantId, term, limit));
    return toScopeHits(rows);
  }

  async items(hits: RankedHit[]): Promise<SearchItem<QuotationMeta>[]> {
    if (hits.length === 0) return [];
    const rows = await this.tenantPrisma.getClient().quotation.findMany({
      where: { id: { in: hits.map((h) => h.id) } },
      select: QUOTATION_META_SELECT,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return hits
      .map((hit) => toQuotationItem(byId.get(hit.id)))
      .filter((i): i is SearchItem<QuotationMeta> => i !== null);
  }

  async byFolio(folio: string): Promise<Array<{ id: string }>> {
    return this.tenantPrisma.getClient().quotation.findMany({
      where: { folio },
      select: { id: true },
      take: 2,
    });
  }

  async byFolioSuffix(suffix: string): Promise<Array<{ id: string }>> {
    return this.tenantPrisma.getClient().quotation.findMany({
      where: { folio: { endsWith: `-${suffix}` } },
      select: { id: true },
      take: 2,
    });
  }
}
