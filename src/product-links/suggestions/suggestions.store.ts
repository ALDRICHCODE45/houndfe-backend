/**
 * linked-products / T9 (doc 75 §6.1) — runs the matching SQL
 * (suggestions.sql.ts) through the root client: the rows span several
 * tenants, so the tenant-scoped client does not apply and every query names
 * its tenants explicitly.
 */
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma/prisma.service';
import type { AnchorRow, CandidateRow } from './suggestion-matching';
import {
  anchorPageSql,
  candidatesSql,
  type SuggestionSearch,
} from './suggestions.sql';

interface RawAnchor {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  group_id: string | null;
  linked_count: number;
}

interface RawCandidate {
  anchor_id: string;
  id: string;
  tenantId: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  group_id: string | null;
  dismissal_id: string | null;
  dismissed_at: Date | null;
  dismissed_by_id: string | null;
  dismissed_by_name: string | null;
}

@Injectable()
export class SuggestionsStore {
  constructor(private readonly prisma: PrismaService) {}

  async pageAnchors(s: SuggestionSearch, take: number): Promise<AnchorRow[]> {
    const rows = await this.prisma.$queryRaw<RawAnchor[]>(
      anchorPageSql(s, take),
    );
    return rows.map((r) => ({
      productId: r.id,
      productName: r.name,
      sku: r.sku,
      barcode: r.barcode,
      groupId: r.group_id,
      linkedBranchCount: Number(r.linked_count),
    }));
  }

  async candidates(
    s: SuggestionSearch,
    anchorIds: string[],
    perBranchCap: number,
  ): Promise<CandidateRow[]> {
    if (anchorIds.length === 0) return [];
    const rows = await this.prisma.$queryRaw<RawCandidate[]>(
      candidatesSql(s, anchorIds, perBranchCap),
    );
    return rows.map((r) => ({
      anchorId: r.anchor_id,
      tenantId: r.tenantId,
      productId: r.id,
      productName: r.name,
      sku: r.sku,
      barcode: r.barcode,
      groupId: r.group_id,
      dismissal:
        r.dismissal_id && r.dismissed_at
          ? {
              id: r.dismissal_id,
              at: r.dismissed_at,
              userId: r.dismissed_by_id,
              userName: r.dismissed_by_name,
            }
          : null,
    }));
  }
}
