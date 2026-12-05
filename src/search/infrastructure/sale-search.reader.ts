/**
 * global-search T2 — `sales` and `orders` scopes (S6, S7).
 *
 * orders = sales with a delivery method (`deliveryMethod IS NOT NULL`, the
 * same split as `GET /sales?deliveryMethod=ANY`); sales = the rest. DRAFT
 * sales are excluded from both (a draft has no folio yet and is the
 * cashier's working ticket, not a record to find).
 *
 * Searchable: folio (a digits-only query targets the running number like
 * `listSales`; anything else is a folded contains), the customer's name
 * («firstName lastName businessName», every word) and, for orders, the
 * tracking number of any of its shipments (`match: {field:'trackingNumber'}`).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  escapeLike,
  folioDigitsSuffix,
  foldCol,
  foldSql,
  rankSql,
  type SearchTerm,
} from '../domain/search-text';
import {
  customerDisplayName,
  type OrderMeta,
  type RankedHit,
  type SaleMeta,
  type ScopeHits,
  type SearchItem,
} from '../domain/search.types';
import {
  rankedBranch,
  rankedHitsSql,
  toScopeHits,
  type HitRow,
} from './search-sql';

export type SaleKind = 'sales' | 'orders';

/** Rank of a folio column: running-number suffix or folded contains. */
export function folioRankSql(column: string, term: SearchTerm): Prisma.Sql {
  const suffix = folioDigitsSuffix(term.raw);
  if (suffix) {
    return Prisma.sql`(CASE WHEN ${Prisma.raw(column)} LIKE ${`%-${escapeLike(suffix)}`} THEN 1 ELSE 9 END)`;
  }
  return rankSql(foldCol(column), term);
}

/** Folded «firstName lastName businessName» of the joined customer `c`. */
export const CUSTOMER_NAME_FOLDED = foldSql(
  Prisma.sql`coalesce(c."firstName", '') || ' ' || coalesce(c."lastName", '') || ' ' || coalesce(c."businessName", '')`,
);

export function buildSaleHitsSql(
  tenantId: string,
  term: SearchTerm,
  limit: number,
  kind: SaleKind,
): Prisma.Sql {
  const orders = kind === 'orders';
  const trackingFolded = foldCol('sh."trackingNumber"');
  const trackingJoin = orders
    ? Prisma.sql`LEFT JOIN (
        SELECT DISTINCT ON (sh."saleId") sh."saleId", sh."trackingNumber",
          ${rankSql(trackingFolded, term)} AS "rank"
        FROM "shipments" sh
        WHERE sh."tenantId" = ${tenantId} AND sh."trackingNumber" IS NOT NULL
          AND ${trackingFolded} LIKE ${term.contains}
        ORDER BY sh."saleId", "rank", sh."createdAt" DESC, sh."id"
      ) trk ON trk."saleId" = s."id"`
    : Prisma.empty;
  const fields: Array<[string, Prisma.Sql]> = [
    ['folio', folioRankSql('s."folio"', term)],
    ['customer', rankSql(CUSTOMER_NAME_FOLDED, term, { words: true })],
  ];
  if (orders) {
    fields.push(['trackingNumber', Prisma.sql`coalesce(trk."rank", 9)`]);
  }
  const branch = rankedBranch({
    id: Prisma.sql`s."id"`,
    matchValue: orders ? Prisma.sql`trk."trackingNumber"` : undefined,
    from: Prisma.sql`FROM "sales" s
      LEFT JOIN "customers" c ON c."id" = s."customerId" AND c."tenantId" = ${tenantId}
      ${trackingJoin}
      WHERE s."tenantId" = ${tenantId} AND s."status" <> 'DRAFT'
        AND s."deliveryMethod" IS ${orders ? Prisma.sql`NOT NULL` : Prisma.sql`NULL`}`,
    fields,
    sorts: [['s0', Prisma.sql`s."createdAt"`]],
  });
  return rankedHitsSql([branch], `h."s0" DESC`, limit);
}

const INACTIVE_SHIPMENT = new Set(['CANCELLED', 'FAILED']);

const SALE_META_SELECT = {
  id: true,
  folio: true,
  status: true,
  totalCents: true,
  createdAt: true,
  deliveryMethod: true,
  carrierName: true,
  trackingRef: true,
  customer: { select: { firstName: true, lastName: true } },
  shipments: {
    select: { carrier: true, trackingNumber: true, status: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  },
} satisfies Prisma.SaleSelect;

export type SaleMetaRow = Prisma.SaleGetPayload<{
  select: typeof SALE_META_SELECT;
}>;

/** Which scope a non-draft sale belongs to. */
export function saleKindOf(sale: { deliveryMethod: string | null }): SaleKind {
  return sale.deliveryMethod === null ? 'sales' : 'orders';
}

export function toSaleItem(
  hit: RankedHit,
  sale: SaleMetaRow | undefined,
): SearchItem<SaleMeta | OrderMeta> | null {
  if (!sale) return null;
  const customerName = customerDisplayName(sale.customer);
  const base: SaleMeta = {
    saleId: sale.id,
    folio: sale.folio,
    status: sale.status,
    totalCents: sale.totalCents,
    createdAt: sale.createdAt.toISOString(),
    customerName,
  };
  let meta: SaleMeta | OrderMeta = base;
  if (saleKindOf(sale) === 'orders') {
    // The active shipment (one per sale), else the most recent one.
    const shipment =
      sale.shipments.find((s) => !INACTIVE_SHIPMENT.has(s.status)) ??
      sale.shipments[0];
    meta = {
      ...base,
      deliveryMethod: sale.deliveryMethod,
      carrier: shipment?.carrier ?? sale.carrierName ?? null,
      trackingNumber: shipment?.trackingNumber ?? sale.trackingRef ?? null,
      shipmentStatus: shipment?.status ?? null,
    };
  }
  const match =
    hit.hitField === 'trackingNumber' && hit.matchValue
      ? { field: 'trackingNumber', value: hit.matchValue }
      : undefined;
  return {
    id: sale.id,
    title: sale.folio ?? `Venta ${sale.id.slice(0, 8)}`,
    subtitle: customerName,
    ...(match ? { match } : {}),
    meta,
  };
}

@Injectable()
export class SaleSearchReader {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async hits(
    tenantId: string,
    term: SearchTerm,
    limit: number,
    kind: SaleKind,
  ): Promise<ScopeHits> {
    const rows = await this.tenantPrisma
      .getClient()
      .$queryRaw<HitRow[]>(buildSaleHitsSql(tenantId, term, limit, kind));
    return toScopeHits(rows);
  }

  /** ONE batched read (sales + customer name + their shipments). */
  async items(hits: RankedHit[]): Promise<SearchItem<SaleMeta | OrderMeta>[]> {
    if (hits.length === 0) return [];
    const rows = await this.tenantPrisma.getClient().sale.findMany({
      where: { id: { in: hits.map((h) => h.id) } },
      select: SALE_META_SELECT,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return hits
      .map((hit) => toSaleItem(hit, byId.get(hit.id)))
      .filter((i): i is SearchItem<SaleMeta | OrderMeta> => i !== null);
  }

  /** Non-draft sales whose folio is exactly one of `folios` (max 2 rows). */
  async byFolio(
    folios: string[],
  ): Promise<Array<{ id: string; deliveryMethod: string | null }>> {
    return this.tenantPrisma.getClient().sale.findMany({
      where: { folio: { in: folios }, status: { not: 'DRAFT' } },
      select: { id: true, deliveryMethod: true },
      take: 2,
    });
  }

  /**
   * Non-draft sales of the requested `kinds` whose folio ends with
   * `-<suffix>` (max 2 rows). The kind filter runs in the query, before
   * `take: 2`, so rows of a scope the caller did not ask for can never hide
   * a unique hit in the requested one.
   */
  async byFolioSuffix(
    suffix: string,
    kinds: readonly SaleKind[],
  ): Promise<Array<{ id: string; deliveryMethod: string | null }>> {
    const wantsSales = kinds.includes('sales');
    const wantsOrders = kinds.includes('orders');
    if (!wantsSales && !wantsOrders) return [];
    const kindFilter: Prisma.SaleWhereInput =
      wantsSales && wantsOrders
        ? {}
        : { deliveryMethod: wantsSales ? null : { not: null } };
    return this.tenantPrisma.getClient().sale.findMany({
      where: {
        folio: { endsWith: `-${suffix}` },
        status: { not: 'DRAFT' },
        ...kindFilter,
      },
      select: { id: true, deliveryMethod: true },
      take: 2,
    });
  }
}
