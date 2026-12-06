/**
 * S7 (audit-decisions-r2) — PRODUCTOS-06: «traducir la familia «Starter: General»
 * al español → «General» (con Características, Acabado, Notas, Reutilizable,
 * Peso) y dejarla como comodín. No tocar los productos que la usan.»
 *
 * - New installs: the STARTER_V1 seed carries the Spanish labels, while ids and
 *   codes (the stable identities products and bindings point to) stay the same.
 * - Existing DBs: migration 20261216000000_general_family_spanish relabels by
 *   stable `code`, only while the label is still the shipped English default
 *   (a customized label is never overwritten), and touches nothing else.
 */
import * as fs from 'fs';
import * as path from 'path';
import { STARTER_V1 } from './editorial-vocabulary-seed.data';

const MIGRATION = path.join(
  __dirname,
  'migrations',
  '20261216000000_general_family_spanish',
  'migration.sql',
);

// code → [shipped English label, Spanish label]
const RENAMES: Record<string, [string, string]> = {
  'starter.general': ['Starter: General', 'General'],
  'starter.features': ['Features', 'Características'],
  'starter.finish': ['Finish', 'Acabado'],
  'starter.notes': ['Notes', 'Notas'],
  'starter.reusable': ['Reusable', 'Reutilizable'],
  'starter.weight': ['Weight', 'Peso'],
};

describe('STARTER_V1 seed — General family in Spanish (S7)', () => {
  it('family keeps its stable id and code, label «General»', () => {
    expect(STARTER_V1.family).toEqual({
      id: 'starter-v1-general',
      code: 'starter.general',
      label: 'General',
    });
  });

  it('attributes keep their codes, types, owners and order, with Spanish labels', () => {
    expect(
      STARTER_V1.definitions.map(({ code, label, type, owner, sortOrder }) => [
        code,
        label,
        type,
        owner,
        sortOrder,
      ]),
    ).toEqual([
      ['starter.notes', 'Notas', 'text', 'product', 10],
      ['starter.reusable', 'Reutilizable', 'boolean', 'product', 20],
      ['starter.weight', 'Peso', 'number', 'sellable', 30],
      ['starter.finish', 'Acabado', 'single', 'sellable', 40],
      ['starter.features', 'Características', 'multi', 'product', 50],
    ]);
  });
});

describe('migration 20261216000000_general_family_spanish (S7)', () => {
  const sql = fs.existsSync(MIGRATION)
    ? fs.readFileSync(MIGRATION, 'utf8')
    : '';
  const statements = sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  it('is data-only: UPDATE of labels, never DDL, DELETE or id/code changes', () => {
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) {
      if (/^SET LOCAL /i.test(s)) continue;
      expect(s).toMatch(
        /^UPDATE "?editorial_(families|definitions)"? SET "?label"? = '[^']+' WHERE /i,
      );
      expect(s).not.toMatch(/\b(DELETE|TRUNCATE|DROP|ALTER|INSERT|CREATE)\b/i);
      const setClause = /SET (.*) WHERE /i.exec(s)?.[1] ?? '';
      expect(setClause).not.toMatch(/\b(id|code)\b\s*=/i);
    }
  });

  it('renames each row by stable code, only from the shipped English label', () => {
    const updates = statements.filter((s) => /^UPDATE/i.test(s));
    expect(updates).toHaveLength(Object.keys(RENAMES).length);
    for (const [code, [english, spanish]] of Object.entries(RENAMES)) {
      const table =
        code === 'starter.general'
          ? 'editorial_families'
          : 'editorial_definitions';
      const hit = updates.filter((s) => s.includes(`'${code}'`));
      expect(hit).toHaveLength(1);
      expect(hit[0]).toContain(table);
      expect(hit[0]).toContain(`SET label = '${spanish}'`);
      expect(hit[0]).toMatch(
        new RegExp(
          `WHERE code = '${code.replace('.', '\\.')}' AND label = '${english}'$`,
        ),
      );
    }
  });

  it('matches the seed, so new and existing installs converge', () => {
    const labels = new Map<string, string>([
      [STARTER_V1.family.code, STARTER_V1.family.label],
      ...STARTER_V1.definitions.map((d) => [d.code, d.label] as const),
    ]);
    for (const [code, [, spanish]] of Object.entries(RENAMES)) {
      expect(labels.get(code)).toBe(spanish);
    }
  });
});
