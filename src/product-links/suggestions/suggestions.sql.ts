/**
 * linked-products / T9 (S9, S13, doc 75 §6.1) — the matching SQL of
 * GET /product-links/suggestions. Raw SQL on purpose: the matching is a set
 * join between the session branch's catalog and the readable branches'
 * catalogs, so it stays in PostgreSQL (no catalog is loaded into memory).
 *
 * Tenant filters are explicit everywhere (product_link_* and
 * product_link_dismissals are not tenant-scoped): the products of the page
 * are `p."tenantId" = session`; every candidate join is
 * `c."tenantId" = ANY(branchIds)`, where `branchIds` are only the branches
 * where the person is an active member with read:Product (decided by the
 * caller through BranchAuthority).
 *
 * Shape (CTE `a` is referenced several times, so PostgreSQL materializes it
 * once):
 *   a     products of the session branch: non-archived, `q`, after the
 *         cursor (page query) or one of the page ids (candidates query),
 *         with their match keys and real group;
 *   pairs one equi-join per reason, UNIONed: SKU via the expression index
 *         products(tenantId, lower(btrim(sku))), BARCODE / BARCODE_TWIN via
 *         the unique (tenantId, barcode), NAME (only with includePossible)
 *         by folded name (no index: a hash join over the readable branches);
 *   ok    pairs whose candidate is non-archived, not in the product's own
 *         group, unlinked when onlyUnlinked, and not dismissed unless
 *         includeDismissed.
 * Cost per request: one pass over the session branch's products after the
 * cursor plus the candidate rows of the readable branches (hash / index
 * joins, never a nested scan per product); the output is bounded by the page
 * size (limit + 1 products) and, for candidates, by a per-(product, branch)
 * cap.
 *
 * The twin expression below is only the index-friendly pre-filter; the
 * reported reasons are re-derived in suggestion-matching.ts with the shared
 * `barcodeTwins` helper (UPC-A ↔ EAN-13 with one leading zero).
 */
import { Prisma } from '@prisma/client';
import {
  allWordsSql,
  buildSearchTerm,
  escapeLike,
  foldCol,
} from '../../search/domain/search-text';
import type { CursorKey } from './suggestions-cursor';

export interface SuggestionSearch {
  sessionTenantId: string;
  /** Readable branches to search (never the session one). */
  branchIds: string[];
  includePossible: boolean;
  includeDismissed: boolean;
  onlyUnlinked: boolean;
  /** Normalized (trimmed, collapsed) query; '' = no filter. */
  q: string;
  after: CursorKey | null;
}

/** Real group of `alias`: its group only when another branch is in it. */
const realGroup = (alias: string) =>
  Prisma.raw(
    `(SELECT m."groupId" FROM "product_link_members" m WHERE m."tenantId" = ${alias}."tenantId" AND m."productId" = ${alias}."id" AND EXISTS (SELECT 1 FROM "product_link_members" o WHERE o."groupId" = m."groupId" AND o."tenantId" <> m."tenantId"))`,
  );

/** Folded name, spaces collapsed; NULL when empty. */
const nameKeySql = (column: string) =>
  Prisma.sql`NULLIF(btrim(regexp_replace(${foldCol(column)}, '[[:space:]]+', ' ', 'g')), '')`;

const TWIN = Prisma.raw(
  `CASE WHEN btrim(p."barcode") ~ '^[0-9]{12}$' THEN '0' || btrim(p."barcode") WHEN btrim(p."barcode") ~ '^0[0-9]{12}$' THEN substr(btrim(p."barcode"), 2) END`,
);

function queryFilter(q: string): Prisma.Sql {
  if (!q) return Prisma.empty;
  const term = buildSearchTerm(q);
  const lowered = `%${escapeLike(q.toLowerCase())}%`;
  const raw = `%${escapeLike(q)}%`;
  const name =
    term.words.length > 0
      ? allWordsSql(foldCol('p."name"'), term)
      : Prisma.sql`FALSE`;
  return Prisma.sql` AND (${name} OR lower(coalesce(p."sku", '')) LIKE ${lowered} OR coalesce(p."barcode", '') LIKE ${raw})`;
}

function anchorsCte(s: SuggestionSearch, restriction: Prisma.Sql): Prisma.Sql {
  const nameKey = s.includePossible
    ? nameKeySql('p."name"')
    : Prisma.sql`NULL::text`;
  const unlinked = s.onlyUnlinked
    ? Prisma.sql` AND a."group_id" IS NULL`
    : Prisma.empty;
  return Prisma.sql`a AS (
    SELECT a.* FROM (
      SELECT p."id", p."name", p."sku", p."barcode",
        NULLIF(lower(btrim(p."sku")), '') AS "sku_key",
        NULLIF(btrim(p."barcode"), '') AS "bc",
        ${TWIN} AS "bc_twin",
        ${nameKey} AS "name_key",
        ${realGroup('p')} AS "group_id"
      FROM "products" p
      WHERE p."tenantId" = ${s.sessionTenantId} AND p."archivedAt" IS NULL${queryFilter(s.q)}${restriction}
    ) a
    WHERE TRUE${unlinked}
  )`;
}

function pairsCte(s: SuggestionSearch): Prisma.Sql {
  const join = (on: Prisma.Sql) =>
    Prisma.sql`SELECT a."id" AS "anchor_id", c."id", c."tenantId" FROM a JOIN "products" c ON c."tenantId" = ANY(${s.branchIds}::text[]) AND ${on}`;
  const parts = [
    join(Prisma.sql`lower(btrim(c."sku")) = a."sku_key"`),
    join(Prisma.sql`c."barcode" = a."bc"`),
    join(Prisma.sql`c."barcode" = a."bc_twin"`),
  ];
  if (s.includePossible) {
    parts.push(join(Prisma.sql`${nameKeySql('c."name"')} = a."name_key"`));
  }
  return Prisma.sql`pairs AS (${Prisma.join(parts, ' UNION ')})`;
}

/** The dismissal of (session product a, candidate pr), in either order. */
const dismissalOf = (s: SuggestionSearch) =>
  Prisma.sql`((d."tenantAId" = ${s.sessionTenantId} AND d."productAId" = a."id" AND d."tenantBId" = pr."tenantId" AND d."productBId" = pr."id") OR (d."tenantBId" = ${s.sessionTenantId} AND d."productBId" = a."id" AND d."tenantAId" = pr."tenantId" AND d."productAId" = pr."id"))`;

function okCte(s: SuggestionSearch): Prisma.Sql {
  const unlinked = s.onlyUnlinked
    ? Prisma.sql` AND pr."group_id" IS NULL`
    : Prisma.empty;
  const notDismissed = s.includeDismissed
    ? Prisma.empty
    : Prisma.sql` AND NOT EXISTS (SELECT 1 FROM "product_link_dismissals" d WHERE ${dismissalOf(s)})`;
  return Prisma.sql`ok AS (
    SELECT pr.* FROM (
      SELECT x."anchor_id", c."id", c."tenantId", c."name", c."sku", c."barcode",
        ${realGroup('c')} AS "group_id"
      FROM pairs x JOIN "products" c ON c."id" = x."id" AND c."tenantId" = x."tenantId"
      WHERE c."archivedAt" IS NULL
    ) pr
    JOIN a ON a."id" = pr."anchor_id"
    WHERE COALESCE(a."group_id" <> pr."group_id", TRUE)${unlinked}${notDismissed}
  )`;
}

/**
 * Products of the session branch that have at least one candidate, in
 * (name, id) order after the cursor; `take` = limit + 1 (the extra row says
 * whether there is a next page).
 */
export function anchorPageSql(s: SuggestionSearch, take: number): Prisma.Sql {
  const after = s.after
    ? Prisma.sql` AND (p."name", p."id") > (${s.after.name}, ${s.after.id})`
    : Prisma.empty;
  return Prisma.sql`WITH ${anchorsCte(s, after)}, ${pairsCte(s)}, ${okCte(s)}
    SELECT a."id", a."name", a."sku", a."barcode", a."group_id",
      (SELECT count(*)::int FROM "product_link_members" o WHERE a."group_id" IS NOT NULL AND o."groupId" = a."group_id" AND o."tenantId" <> ${s.sessionTenantId}) AS "linked_count"
    FROM a WHERE EXISTS (SELECT 1 FROM ok WHERE ok."anchor_id" = a."id")
    ORDER BY a."name", a."id" LIMIT ${take}`;
}

/**
 * Candidates of the page products (`anchorIds`), at most `perBranchCap` per
 * (product, branch) — code matches first — with their dismissal (when
 * includeDismissed lets one through).
 */
export function candidatesSql(
  s: SuggestionSearch,
  anchorIds: string[],
  perBranchCap: number,
): Prisma.Sql {
  const restriction = Prisma.sql` AND p."id" = ANY(${anchorIds}::text[])`;
  return Prisma.sql`WITH ${anchorsCte(s, restriction)}, ${pairsCte(s)}, ${okCte(s)}
    SELECT * FROM (
      SELECT pr."anchor_id", pr."id", pr."tenantId", pr."name", pr."sku", pr."barcode", pr."group_id",
        d."id" AS "dismissal_id", d."createdAt" AS "dismissed_at",
        d."createdById" AS "dismissed_by_id", u."name" AS "dismissed_by_name",
        row_number() OVER (PARTITION BY pr."anchor_id", pr."tenantId" ORDER BY (a."sku_key" = lower(btrim(pr."sku")) OR a."bc" = pr."barcode" OR a."bc_twin" = pr."barcode") IS TRUE DESC, pr."name", pr."id") AS "rn"
      FROM ok pr
      JOIN a ON a."id" = pr."anchor_id"
      LEFT JOIN "product_link_dismissals" d ON ${dismissalOf(s)}
      LEFT JOIN "users" u ON u."id" = d."createdById"
    ) ranked
    WHERE ranked."rn" <= ${perBranchCap}`;
}
