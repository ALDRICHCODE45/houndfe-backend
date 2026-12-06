// Offline: `node --test scripts/ops/dedupe-brands-categories.test.cjs`
// (pure planning + execution against an in-memory fake transaction; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseArgs,
  foldName,
  planDedupe,
  executePlan,
  checkForeignKeys,
} = require('./dedupe-brands-categories.cjs');

const rec = (id, name, createdAt = '2026-01-01') => ({
  id,
  name,
  createdAt: new Date(createdAt),
});
const products = (kind, refId, tenantId, count) => ({
  kind,
  refId,
  tenantId,
  count,
});
const target = (id, tenantId, promotionId, targetType, targetId, side = 'DEFAULT') => ({
  id,
  tenantId,
  promotionId,
  side,
  targetType,
  targetId,
});
const TENANTS = [
  { id: 't1', slug: 'centro' },
  { id: 't2', slug: 'norte' },
];
const state = (over) => ({
  tenants: TENANTS,
  brands: [],
  categories: [],
  productCounts: [],
  targetItems: [],
  ...over,
});
const names = (group) => [group.survivor.name, ...group.duplicates.map((d) => d.name)];

test('foldName: trim, spaces, case and accents fold; «ñ» stays distinct', () => {
  assert.equal(foldName('  KONG '), 'kong');
  assert.equal(foldName('Ácuario   Marino'), 'acuario marino');
  assert.equal(foldName('Piña'), 'piña');
  assert.notEqual(foldName('Piña'), foldName('Pina'));
});

test('detection: Kong/KONG and Nupec/NUPEC/nupéc merge; distinct names do not', () => {
  const plan = planDedupe(
    state({
      brands: [
        rec('b1', 'Kong'),
        rec('b2', 'KONG'),
        rec('b3', 'Nupec'),
        rec('b4', 'NUPEC '),
        rec('b5', 'nupéc'),
        rec('b6', 'Royal Canin'),
      ],
    }),
  );
  assert.equal(plan.groups.length, 2);
  assert.deepEqual(
    plan.groups.map((g) => [g.key, g.duplicates.length]),
    [
      ['kong', 1],
      ['nupec', 2],
    ],
  );
  assert.equal(plan.totals.duplicates, 3);
  assert.ok(plan.deletes.every((d) => d.id !== 'b6'));
});

test('brands and categories are separate kinds: same name across kinds never merges', () => {
  const plan = planDedupe(
    state({ brands: [rec('b1', 'Kong')], categories: [rec('c1', 'KONG')] }),
  );
  assert.equal(plan.groups.length, 0);
});

test('survivor: most products across tenants, then oldest, then lowest id', () => {
  const plan = planDedupe(
    state({
      brands: [
        rec('b1', 'Kong', '2025-01-01'),
        rec('b2', 'KONG', '2026-01-01'),
        rec('b3', 'Nupec', '2025-01-01'),
        rec('b4', 'NUPEC', '2024-01-01'),
        rec('b5', 'Pedigree', '2024-01-01'),
        rec('b0', 'PEDIGREE', '2024-01-01'),
      ],
      productCounts: [
        products('brand', 'b1', 't1', 2),
        products('brand', 'b2', 't1', 2),
        products('brand', 'b2', 't2', 1), // b2 has 3 in total → wins over older b1
        products('brand', 'b3', 't1', 1),
        products('brand', 'b4', 't2', 1), // tie on products → older b4
      ],
    }),
  );
  const byKey = Object.fromEntries(plan.groups.map((g) => [g.key, g]));
  assert.equal(byKey.kong.survivor.id, 'b2');
  assert.equal(byKey.kong.survivor.products, 3);
  assert.equal(byKey.nupec.survivor.id, 'b4');
  assert.equal(byKey.pedigree.survivor.id, 'b0'); // full tie → lowest id
});

test('alias rule: Acuario/Acuarios merge only through ALIASES; other plurals are candidates', () => {
  const plan = planDedupe(
    state({
      categories: [
        rec('c1', 'Acuario', '2025-01-01'),
        rec('c2', 'Acuarios', '2026-01-01'),
        rec('c3', 'Perro'),
        rec('c4', 'Perros'),
        rec('c5', 'Collar'),
        rec('c6', 'Collares'),
        rec('c7', 'Snack-Perro'),
        rec('c8', 'Snack Perro'),
      ],
      productCounts: [products('category', 'c2', 't1', 4)],
    }),
  );
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(names(plan.groups[0]), ['Acuarios', 'Acuario']);
  assert.deepEqual(
    plan.candidates.map((c) => [c.names.slice().sort().join('/'), c.reason]).sort(),
    [
      ['Collar/Collares', 'plural'],
      ['Perro/Perros', 'plural'],
      ['Snack Perro/Snack-Perro', 'punctuation/spacing'],
    ],
  );
  assert.ok(plan.deletes.every((d) => !['c3', 'c4', 'c5', 'c6', 'c7', 'c8'].includes(d.id)));

  const noAlias = planDedupe(
    state({ categories: [rec('c1', 'Acuario'), rec('c2', 'Acuarios')] }),
    { aliases: [] },
  );
  assert.equal(noAlias.groups.length, 0);
  assert.equal(noAlias.candidates.length, 1);
});

test('per-tenant report: products and promotion targets to move per tenant', () => {
  const plan = planDedupe(
    state({
      brands: [rec('b1', 'Kong'), rec('b2', 'KONG')],
      productCounts: [
        products('brand', 'b1', 't1', 5),
        products('brand', 'b2', 't1', 2),
        products('brand', 'b2', 't2', 1),
      ],
      targetItems: [target('i1', 't2', 'p9', 'BRANDS', 'b2')],
    }),
  );
  const [centro, norte] = plan.tenants;
  assert.deepEqual(
    centro.moves.map((m) => [m.fromId, m.toId, m.products, m.targetItemsUpdate]),
    [['b2', 'b1', 2, []]],
  );
  assert.deepEqual(
    norte.moves.map((m) => [m.fromId, m.toId, m.products, m.targetItemsUpdate]),
    [['b2', 'b1', 1, ['i1']]],
  );
  assert.deepEqual(plan.totals, {
    groups: 1,
    duplicates: 1,
    products: 3,
    targetsMoved: 1,
    targetsDropped: 0,
  });
});

test('many-to-many conflict: a promotion targeting both the duplicate and the survivor drops the duplicate row', () => {
  const plan = planDedupe(
    state({
      brands: [rec('b1', 'Kong'), rec('b2', 'KONG'), rec('b3', 'kong ')],
      productCounts: [products('brand', 'b1', 't1', 9)],
      targetItems: [
        target('i1', 't1', 'p1', 'BRANDS', 'b1'), // survivor already targeted
        target('i2', 't1', 'p1', 'BRANDS', 'b2'), // → conflict, drop
        target('i3', 't1', 'p1', 'BRANDS', 'b2', 'BUY'), // other side → move
        target('i4', 't1', 'p2', 'BRANDS', 'b2'), // → move
        target('i5', 't1', 'p2', 'BRANDS', 'b3'), // same promo, 2nd dup → drop
        target('i6', 't1', 'p3', 'CATEGORIES', 'b2'), // other type → untouched
      ],
    }),
  );
  const moves = plan.tenants[0].moves;
  const b2 = moves.find((m) => m.fromId === 'b2');
  const b3 = moves.find((m) => m.fromId === 'b3');
  assert.deepEqual(b2.targetItemsDrop, ['i2']);
  assert.deepEqual(b2.targetItemsUpdate.sort(), ['i3', 'i4']);
  assert.deepEqual(b3.targetItemsDrop, ['i5']);
  assert.deepEqual(b3.targetItemsUpdate, []);
  assert.equal(plan.totals.targetsDropped, 2);
});

// ---------------------------------------------------------------------------
// In-memory DB + fake transaction client for executePlan.

function memoryDb(seed) {
  const db = {
    brands: seed.brands.map((r) => ({ ...r })),
    categories: seed.categories.map((r) => ({ ...r })),
    products: seed.products.map((r) => ({ ...r })),
    targets: seed.targetItems.map((r) => ({ ...r })),
    calls: [],
  };
  const match = (row, where) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
      if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
      return row[k] === v;
    });
  const table = (name) => ({
    updateMany: async ({ where, data }) => {
      db.calls.push(`${name}.updateMany`);
      let count = 0;
      for (const row of db[name]) {
        if (match(row, where)) {
          Object.assign(row, data);
          count += 1;
        }
      }
      if (name === 'targets') {
        const keys = db.targets.map(
          (t) => `${t.promotionId}|${t.side}|${t.targetType}|${t.targetId}`,
        );
        assert.equal(new Set(keys).size, keys.length, 'unique violated');
      }
      return { count };
    },
    deleteMany: async ({ where }) => {
      db.calls.push(`${name}.deleteMany`);
      const before = db[name].length;
      db[name] = db[name].filter((row) => !match(row, where));
      return { count: before - db[name].length };
    },
    count: async ({ where }) => db[name].filter((row) => match(row, where)).length,
  });
  db.tx = {
    brand: table('brands'),
    category: table('categories'),
    product: table('products'),
    promotionTargetItem: table('targets'),
  };
  db.state = () => {
    const counts = new Map();
    for (const p of db.products) {
      for (const [kind, field] of [
        ['brand', 'brandId'],
        ['category', 'categoryId'],
      ]) {
        if (!p[field]) continue;
        const k = `${kind}|${p[field]}|${p.tenantId}`;
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
    return {
      tenants: TENANTS,
      brands: db.brands,
      categories: db.categories,
      productCounts: [...counts].map(([k, count]) => {
        const [kind, refId, tenantId] = k.split('|');
        return { kind, refId, tenantId, count };
      }),
      targetItems: db.targets,
    };
  };
  return db;
}

const SEED = {
  brands: [rec('b1', 'Kong', '2025-01-01'), rec('b2', 'KONG', '2024-01-01'), rec('b3', 'Nupec')],
  categories: [rec('c1', 'Acuario'), rec('c2', 'Acuarios'), rec('c3', 'Perro'), rec('c4', 'Perros')],
  products: [
    { id: 'p1', tenantId: 't1', brandId: 'b1', categoryId: 'c1' },
    { id: 'p2', tenantId: 't1', brandId: 'b1', categoryId: 'c2' },
    { id: 'p3', tenantId: 't2', brandId: 'b2', categoryId: 'c2' },
    { id: 'p4', tenantId: 't2', brandId: 'b3', categoryId: 'c3' },
  ],
  targetItems: [
    target('i1', 't1', 'pr1', 'BRANDS', 'b1'),
    target('i2', 't1', 'pr1', 'BRANDS', 'b2'),
    target('i3', 't2', 'pr2', 'CATEGORIES', 'c1'),
  ],
};

test('executePlan: reassigns every reference, respects the unique key and deletes the duplicates; nothing is lost', async () => {
  const db = memoryDb(SEED);
  const plan = planDedupe(db.state());
  await executePlan(db.tx, plan);

  assert.deepEqual(db.brands.map((b) => b.id).sort(), ['b1', 'b3']);
  assert.deepEqual(db.categories.map((c) => c.id).sort(), ['c2', 'c3', 'c4']);
  assert.equal(db.products.length, 4);
  assert.deepEqual(
    db.products.map((p) => [p.id, p.brandId, p.categoryId]),
    [
      ['p1', 'b1', 'c2'],
      ['p2', 'b1', 'c2'],
      ['p3', 'b1', 'c2'],
      ['p4', 'b3', 'c3'],
    ],
  );
  assert.deepEqual(
    db.targets.map((t) => [t.id, t.targetId]),
    [
      ['i1', 'b1'],
      ['i3', 'c2'],
    ],
  );
  // drops before moves, catalog deletes last
  assert.ok(db.calls.indexOf('targets.deleteMany') < db.calls.indexOf('targets.updateMany'));
  assert.equal(db.calls.at(-1), 'categories.deleteMany');
});

test('idempotent: a second run after apply finds nothing', async () => {
  const db = memoryDb(SEED);
  await executePlan(db.tx, planDedupe(db.state()));
  const again = planDedupe(db.state());
  assert.deepEqual(again.groups, []);
  assert.deepEqual(again.deletes, []);
  assert.ok(again.tenants.every((t) => t.moves.length === 0));
  assert.deepEqual(again.totals, {
    groups: 0,
    duplicates: 0,
    products: 0,
    targetsMoved: 0,
    targetsDropped: 0,
  });
  // candidates are informational and stay reported
  assert.equal(again.candidates.length, 1);
  const calls = db.calls.length;
  await executePlan(db.tx, again);
  assert.equal(db.calls.length, calls, 'a no-op plan issues no writes');
});

test('executePlan refuses to delete a duplicate that is still referenced (rolls back)', async () => {
  const db = memoryDb(SEED);
  const plan = planDedupe(db.state());
  // a product created after planning, in a tenant with no planned b2 move
  // (in t2 the tenant-wide updateMany would already reassign it)
  db.products.push({ id: 'p9', tenantId: 't1', brandId: 'b2', categoryId: null });
  await assert.rejects(executePlan(db.tx, plan), { code: 'STILL_REFERENCED' });
  assert.ok(db.brands.some((b) => b.id === 'b2'));
});

test('FK guard: known FKs pass, an unknown FK aborts', async () => {
  const known = [
    { table: 'products', column: 'brandId', references: 'brands' },
    { table: 'products', column: 'categoryId', references: 'categories' },
  ];
  assert.equal(await checkForeignKeys({ $queryRawUnsafe: async () => known }), 2);
  await assert.rejects(
    checkForeignKeys({
      $queryRawUnsafe: async () => [
        ...known,
        { table: 'editorials', column: 'brandId', references: 'brands' },
      ],
    }),
    { code: 'FK_UNKNOWN' },
  );
});

test('parses --apply and rejects unknown flags', () => {
  assert.deepEqual(parseArgs([]), { apply: false, help: false });
  assert.deepEqual(parseArgs(['--apply']), { apply: true, help: false });
  assert.throws(() => parseArgs(['--tenant', 'x']), { code: 'BAD_ARGS' });
});
