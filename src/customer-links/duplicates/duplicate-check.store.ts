/**
 * linked-customers / T5 (S3, S7, doc 76 §5.1) — the reads of `POST
 * /customers/duplicate-check`. Root client on purpose: the question is about
 * OTHER branches; every query names its tenants explicitly. No writes.
 *
 * Cost: ONE SQL statement for every searched branch. For each branch (a
 * LATERAL over the branch ids) the candidates are read through
 * `customers (tenantId, phoneCountryCode, phone)` for the phone forms and
 * the migration-only expression index `customers_tenantId_email_lower_idx`
 * ("tenantId", lower(btrim("email"))) WHERE "email" IS NOT NULL for the
 * email (20270111000100_customer_email_lookup_index: keep the predicate
 * textually `lower(btrim(c."email")) = $1`); every exclusion runs before
 * the per-branch LIMIT, so a real match is never cut by excluded rows.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import type { MatchKeys } from './customer-match';

export interface DuplicateSearch extends MatchKeys {
  /** Branches to search (never the session one). */
  tenantIds: string[];
  /** The customer being edited (session branch), or null for a new one. */
  source: { tenantId: string; customerId: string } | null;
  /** Customers linked with `source` (excluded). */
  excludeCustomerIds: string[];
  limitPerTenant: number;
}

export interface DuplicateRow {
  tenantId: string;
  id: string;
  firstName: string;
  lastName: string | null;
  phoneCountryCode: string | null;
  phone: string | null;
  email: string | null;
  createdAt: Date;
  /** The pair's decision with `source` (DISTINCT never comes back). */
  decision: 'PENDING' | null;
}

@Injectable()
export class DuplicateCheckStore {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Unarchived customers of the branches that match exactly, not linked
   * with the source and not decided DISTINCT with it. Oldest first per
   * branch, at most `limitPerTenant` per branch.
   */
  async find(search: DuplicateSearch): Promise<DuplicateRow[]> {
    const or: Prisma.Sql[] = search.phonePairs.map(
      (p) =>
        Prisma.sql`(c."phoneCountryCode" = ${p.phoneCountryCode} AND c."phone" = ${p.phone})`,
    );
    if (search.email) {
      or.push(Prisma.sql`lower(btrim(c."email")) = ${search.email}`);
    }
    if (!or.length || !search.tenantIds.length) return [];
    const src = search.source;
    const decisionJoin = src
      ? Prisma.sql`
        LEFT JOIN "customer_pair_decisions" d
          ON (d."tenantAId" = ${src.tenantId} AND d."customerAId" = ${src.customerId}
              AND d."tenantBId" = c."tenantId" AND d."customerBId" = c."id")
          OR (d."tenantBId" = ${src.tenantId} AND d."customerBId" = ${src.customerId}
              AND d."tenantAId" = c."tenantId" AND d."customerAId" = c."id")`
      : Prisma.sql`LEFT JOIN (SELECT NULL::text AS "status") d ON FALSE`;
    const exclude = search.excludeCustomerIds.length
      ? Prisma.sql`AND c."id" <> ALL(${search.excludeCustomerIds}::text[])`
      : Prisma.empty;
    return this.prisma.$queryRaw<DuplicateRow[]>(Prisma.sql`
      SELECT x.* FROM unnest(${search.tenantIds}::text[]) AS t("id")
      CROSS JOIN LATERAL (
        SELECT c."tenantId", c."id", c."firstName", c."lastName",
               c."phoneCountryCode", c."phone", c."email", c."createdAt",
               CASE WHEN d."status"::text = 'PENDING' THEN 'PENDING' END AS "decision"
          FROM "customers" c
          ${decisionJoin}
         WHERE c."tenantId" = t."id"
           AND c."archivedAt" IS NULL
           AND (${Prisma.join(or, ' OR ')})
           ${exclude}
           AND (d."status" IS NULL OR d."status"::text <> 'DISTINCT')
         ORDER BY c."createdAt" ASC, c."id" ASC
         LIMIT ${search.limitPerTenant}
      ) x
    `);
  }

  /** The other members of the customer's link group (any branch). */
  async linkedCustomerIds(
    tenantId: string,
    customerId: string,
  ): Promise<string[]> {
    const member = await this.prisma.customerLinkMember.findUnique({
      where: { tenantId_customerId: { tenantId, customerId } },
      select: {
        group: { select: { members: { select: { customerId: true } } } },
      },
    });
    return (member?.group.members ?? [])
      .map((m) => m.customerId)
      .filter((id) => id !== customerId);
  }
}
