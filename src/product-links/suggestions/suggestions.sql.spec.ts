/**
 * linked-products / T9 (S9, S13, doc 75 §6.1) — the matching SQL. The
 * behaviour against real rows is covered by
 * product-link-suggestions.integration.spec.ts; here the builder is pinned
 * offline: explicit tenant filters on both sides, archived products out,
 * NAME only with includePossible, onlyUnlinked, same-group exclusion,
 * dismissed pairs, keyset cursor and the page size.
 */
import type { Prisma } from '@prisma/client';
import {
  anchorPageSql,
  candidatesSql,
  type SuggestionSearch,
} from './suggestions.sql';

const base: SuggestionSearch = {
  sessionTenantId: 't-centro',
  branchIds: ['t-norte', 't-sur'],
  includePossible: false,
  includeDismissed: false,
  onlyUnlinked: true,
  q: '',
  after: null,
};

const text = (sql: Prisma.Sql) => sql.text.replace(/\s+/g, ' ');

describe.each([
  ['anchorPageSql', (s: SuggestionSearch) => anchorPageSql(s, 51)],
  ['candidatesSql', (s: SuggestionSearch) => candidatesSql(s, ['p-1'], 10)],
] as const)('%s', (_name, build) => {
  it('names the session branch and the searched branches explicitly', () => {
    const sql = build(base);
    expect(text(sql)).toContain('p."tenantId" = $1');
    expect(sql.values[0]).toBe('t-centro');
    expect(sql.values).toContainEqual(['t-norte', 't-sur']);
    // every candidate join is bounded by the searched branches
    const joins = text(sql).match(/c\."tenantId" = ANY\(\$\d+::text\[\]\)/g);
    expect(joins?.length).toBe(3);
  });

  it('never suggests archived products (either side)', () => {
    const sql = text(build(base));
    expect(sql).toContain('p."archivedAt" IS NULL');
    expect(sql).toContain('c."archivedAt" IS NULL');
  });

  it('SKU (trim + case), BARCODE and its twin; NAME only with includePossible', () => {
    const off = text(build(base));
    expect(off).toContain('lower(btrim(c."sku")) = a."sku_key"');
    expect(off).toContain('c."barcode" = a."bc"');
    expect(off).toContain('c."barcode" = a."bc_twin"');
    expect(off).not.toContain('a."name_key"');
    const on = text(build({ ...base, includePossible: true }));
    expect(on).toContain('= a."name_key"');
    expect(on.match(/c\."tenantId" = ANY/g)?.length).toBe(4);
  });

  it('onlyUnlinked keeps products and candidates without a real group', () => {
    const on = text(build(base));
    expect(on).toContain('a."group_id" IS NULL');
    expect(on).toContain('pr."group_id" IS NULL');
    const off = text(build({ ...base, onlyUnlinked: false }));
    expect(off).not.toContain('a."group_id" IS NULL');
    expect(off).not.toContain('pr."group_id" IS NULL');
  });

  it('a real group has another branch; same-group candidates never appear', () => {
    const sql = text(build({ ...base, onlyUnlinked: false }));
    expect(sql).toContain(
      'o."groupId" = m."groupId" AND o."tenantId" <> m."tenantId"',
    );
    expect(sql).toContain('COALESCE(a."group_id" <> pr."group_id", TRUE)');
  });

  it('dismissed pairs are excluded unless includeDismissed', () => {
    expect(text(build(base))).toContain(
      'NOT EXISTS (SELECT 1 FROM "product_link_dismissals"',
    );
    expect(text(build({ ...base, includeDismissed: true }))).not.toContain(
      'NOT EXISTS (SELECT 1 FROM "product_link_dismissals"',
    );
  });

  it('q filters the product of the session branch only', () => {
    const sql = build({ ...base, q: 'Croq' });
    expect(text(sql)).toMatch(/AND \(lower\(translate\(coalesce\(p\."name"/);
    expect(sql.values).toContain('%croq%');
  });
});

describe('anchorPageSql', () => {
  it('orders by name then id, starts after the cursor, takes limit + 1', () => {
    const sql = anchorPageSql(
      { ...base, after: { name: 'Croquetas', id: 'p-9' } },
      51,
    );
    const s = text(sql);
    expect(s).toContain('(p."name", p."id") > ($');
    expect(sql.values).toEqual(expect.arrayContaining(['Croquetas', 'p-9']));
    expect(s).toMatch(/ORDER BY a\."name", a\."id" LIMIT \$\d+$/);
    expect(sql.values[sql.values.length - 1]).toBe(51);
  });

  it('keeps only products with at least one candidate', () => {
    expect(text(anchorPageSql(base, 51))).toContain(
      'WHERE EXISTS (SELECT 1 FROM ok WHERE ok."anchor_id" = a."id")',
    );
  });
});

describe('candidatesSql', () => {
  it('reads only the page products and caps candidates per branch', () => {
    const sql = candidatesSql(base, ['p-1', 'p-2'], 10);
    const s = text(sql);
    expect(s).toContain('p."id" = ANY($');
    expect(sql.values).toContainEqual(['p-1', 'p-2']);
    expect(s).toContain(
      'row_number() OVER (PARTITION BY pr."anchor_id", pr."tenantId"',
    );
    expect(sql.values[sql.values.length - 1]).toBe(10);
  });

  it('returns the dismissal of a pair in either stored order', () => {
    const s = text(
      candidatesSql({ ...base, includeDismissed: true }, ['p'], 5),
    );
    expect(s).toContain('LEFT JOIN "product_link_dismissals" d');
    expect(s).toContain(
      'd."tenantAId" = pr."tenantId" AND d."productAId" = pr."id"',
    );
    expect(s).toContain(
      'd."tenantBId" = pr."tenantId" AND d."productBId" = pr."id"',
    );
  });
});
