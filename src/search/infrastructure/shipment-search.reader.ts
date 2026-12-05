/**
 * global-search T2 — `shipments` scope (S2, S7): tracking number (folded
 * contains) → the shipment and its `saleId`.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { foldCol, rankSql, type SearchTerm } from '../domain/search-text';
import type {
  RankedHit,
  ScopeHits,
  SearchItem,
  ShipmentMeta,
} from '../domain/search.types';
import {
  rankedBranch,
  rankedHitsSql,
  toScopeHits,
  type HitRow,
} from './search-sql';

export function buildShipmentHitsSql(
  tenantId: string,
  term: SearchTerm,
  limit: number,
): Prisma.Sql {
  const branch = rankedBranch({
    id: Prisma.sql`sh."id"`,
    from: Prisma.sql`FROM "shipments" sh
      WHERE sh."tenantId" = ${tenantId} AND sh."trackingNumber" IS NOT NULL`,
    fields: [['trackingNumber', rankSql(foldCol('sh."trackingNumber"'), term)]],
    sorts: [['s0', Prisma.sql`sh."createdAt"`]],
  });
  return rankedHitsSql([branch], `h."s0" DESC`, limit);
}

const SHIPMENT_META_SELECT = {
  id: true,
  saleId: true,
  carrier: true,
  trackingNumber: true,
  status: true,
  sale: { select: { folio: true } },
} satisfies Prisma.ShipmentSelect;

export type ShipmentMetaRow = Prisma.ShipmentGetPayload<{
  select: typeof SHIPMENT_META_SELECT;
}>;

export function toShipmentItem(
  s: ShipmentMetaRow | undefined,
): SearchItem<ShipmentMeta> | null {
  if (!s) return null;
  const subtitle = [s.carrier, s.sale?.folio].filter(Boolean).join(' · ');
  return {
    id: s.id,
    title: s.trackingNumber ?? s.carrier,
    ...(subtitle ? { subtitle } : {}),
    meta: {
      saleId: s.saleId,
      shipmentId: s.id,
      carrier: s.carrier,
      trackingNumber: s.trackingNumber,
      status: s.status,
    },
  };
}

@Injectable()
export class ShipmentSearchReader {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async hits(
    tenantId: string,
    term: SearchTerm,
    limit: number,
  ): Promise<ScopeHits> {
    const rows = await this.tenantPrisma
      .getClient()
      .$queryRaw<HitRow[]>(buildShipmentHitsSql(tenantId, term, limit));
    return toScopeHits(rows);
  }

  async items(hits: RankedHit[]): Promise<SearchItem<ShipmentMeta>[]> {
    if (hits.length === 0) return [];
    const rows = await this.tenantPrisma.getClient().shipment.findMany({
      where: { id: { in: hits.map((h) => h.id) } },
      select: SHIPMENT_META_SELECT,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return hits
      .map((hit) => toShipmentItem(byId.get(hit.id)))
      .filter((i): i is SearchItem<ShipmentMeta> => i !== null);
  }

  /**
   * Shipments whose tracking number is exactly `raw` (trimmed; as typed,
   * upper- or lower-cased — index-friendly `= ANY`). Max 2 rows.
   */
  async byTracking(
    raw: string,
  ): Promise<Array<{ id: string; saleId: string }>> {
    const code = raw.trim();
    const candidates = [
      ...new Set([code, code.toUpperCase(), code.toLowerCase()]),
    ];
    return this.tenantPrisma.getClient().shipment.findMany({
      where: { trackingNumber: { in: candidates } },
      select: { id: true, saleId: true },
      orderBy: [{ createdAt: 'desc' }],
      take: 2,
    });
  }
}
