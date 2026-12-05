/**
 * global-search T2 — the ONE ranked-hits statement shape every scope uses.
 *
 * Each scope supplies its FROM/WHERE (always carrying an explicit
 * `"tenantId" = ${tenantId}` on every table: raw queries bypass the Prisma
 * tenant extension), one rank expression per searchable field (see
 * `rankSql`: 0 exact, 1 prefix, 2 contains, 3 every word, 9 miss) and its
 * secondary sort. The statement returns the page of hits (best field first)
 * plus the hit count capped at `SEARCH_TOTAL_CAP + 1`, in ONE round trip.
 * Column names and sort keys are code constants; user input only reaches the
 * statement as bound parameters.
 */
import { Prisma } from '@prisma/client';
import { SEARCH_TOTAL_CAP } from '../domain/search-text';
import type { RankedHit, ScopeHits } from '../domain/search.types';

export interface RankedQuery {
  /** Primary id expression (e.g. `p."id"`). */
  id: Prisma.Sql;
  /** Secondary id expression (variant id), defaults to NULL. */
  subId?: Prisma.Sql;
  /** Value behind a non-title hit (pet name, tracking number), else NULL. */
  matchValue?: Prisma.Sql;
  /** `FROM … WHERE …` (tenant-scoped). */
  from: Prisma.Sql;
  /** Field name → rank expression; first listed wins ties. */
  fields: Array<[string, Prisma.Sql]>;
  /**
   * Extra columns carried for the ORDER BY: alias → expression. Every branch
   * of one statement lists the same aliases with the same types.
   */
  sorts: Array<[string, Prisma.Sql]>;
}

/**
 * One branch of the UNION: columns id, subId, matchValue, rank, hitField +
 * sort aliases.
 */
export function rankedBranch(query: RankedQuery): Prisma.Sql {
  const rankCols = query.fields.map(
    ([, expr], i) => Prisma.sql`${expr} AS ${Prisma.raw(`"r${i}"`)}`,
  );
  const sortCols = query.sorts.map(
    ([alias, expr]) => Prisma.sql`${expr} AS ${Prisma.raw(`"${alias}"`)}`,
  );
  const least = Prisma.raw(
    query.fields.length === 1
      ? `i."r0"`
      : `LEAST(${query.fields.map((_, i) => `i."r${i}"`).join(', ')})`,
  );
  const hitField = Prisma.raw(
    `CASE ${query.fields
      .map(([name], i) => `WHEN m."r${i}" = m."rank" THEN '${name}'`)
      .join(' ')} END`,
  );
  const sortAliases = Prisma.raw(
    query.sorts.map(([alias]) => `, m."${alias}"`).join(''),
  );
  return Prisma.sql`SELECT m."id", m."subId", m."matchValue", m."rank", ${hitField} AS "hitField"${sortAliases}
    FROM (SELECT i.*, ${least} AS "rank"
      FROM (SELECT ${query.id}::text AS "id", ${query.subId ?? Prisma.sql`NULL`}::text AS "subId", ${query.matchValue ?? Prisma.sql`NULL`}::text AS "matchValue", ${Prisma.join([...rankCols, ...sortCols])}
        ${query.from}) i) m
    WHERE m."rank" < 9`;
}

/**
 * The statement: `WITH hits AS (<branches UNION ALL>)` → page ordered by
 * `rank`, then `orderBy` (trusted, over the sort aliases as `h."alias"`),
 * then ids; `total` = hits capped at cap + 1.
 */
export function rankedHitsSql(
  branches: Prisma.Sql[],
  orderBy: string,
  limit: number,
): Prisma.Sql {
  const union = Prisma.join(branches, ' UNION ALL ');
  return Prisma.sql`WITH hits AS (${union})
    SELECT h."id", h."subId", h."hitField", h."matchValue",
      (SELECT count(*)::int FROM (SELECT 1 FROM hits LIMIT ${SEARCH_TOTAL_CAP + 1}) t) AS "total"
    FROM hits h
    ORDER BY h."rank" ASC, ${Prisma.raw(orderBy)}, h."id" ASC, h."subId" ASC NULLS FIRST
    LIMIT ${limit}`;
}

interface HitRow {
  id: string;
  subId: string | null;
  hitField: string | null;
  matchValue?: string | null;
  total: number;
}

/** Rows of `rankedHitsSql` → hits + total (0 when there is no row). */
export function toScopeHits(rows: HitRow[]): ScopeHits {
  const hits: RankedHit[] = rows.map((row) => ({
    id: row.id,
    subId: row.subId,
    hitField: row.hitField,
    matchValue: row.matchValue ?? null,
  }));
  return { hits, total: rows[0] ? Number(rows[0].total) : 0 };
}

export type { HitRow };
