// Ops › S10 «Limpiar marcas y categorías duplicadas viejas (Kong/KONG,
// Nupec/NUPEC, Acuario/Acuarios): fusionar y reasignar productos, sin perder
// datos.» odd/tasks/audit-decisions-r2.md T4.
//
// Brand and Category are GLOBAL catalogs (no tenantId; `name` is unique but
// case/accent-sensitive), so duplicate groups are global; the references to
// move are tenant rows and are reported per tenant.
//
// Duplicates (per kind):
//   - names equal after trim + whitespace collapse + case fold + accent fold
//     («ñ» stays a distinct letter): Kong/KONG, Nupec/NUPEC, Ácuario/Acuario;
//   - plus the explicit ALIASES below (singular/plural pairs: Acuario/Acuarios).
//   Other near-duplicates (a plain «s»/«es» plural, or names equal once
//   punctuation/spaces are dropped) are only REPORTED as candidates; to merge
//   one, add it to ALIASES.
//
// Per group the survivor is the record with the most products (all tenants),
// then the oldest (createdAt), then the lowest id. The survivor keeps its name.
//
// References moved to the survivor (every reference in prisma/schema.prisma;
// the script also checks pg_constraint and aborts on an unknown FK):
//   - products.brandId / products.categoryId (FK, ON DELETE SET NULL);
//   - promotion_target_items.targetId where targetType = BRANDS / CATEGORIES
//     (polymorphic, no FK). Unique (promotionId, side, targetType, targetId):
//     when the promotion already targets the survivor on that side, the
//     duplicate's row is DROPPED (the promotion keeps exactly the same scope).
// Then the duplicate brands/categories are deleted (the schema hard-deletes
// them — BrandsService/CategoriesService.remove; there is no soft delete). The
// apply re-reads and re-plans inside ONE Serializable transaction and verifies
// that nothing references a duplicate before deleting it, so a product created
// meanwhile is never silently nulled by ON DELETE SET NULL.
//
// Idempotent: a second run finds nothing. Without --apply it only reads and
// prints the plan. Run from the app root.
//
//   node scripts/ops/dedupe-brands-categories.cjs [--apply]
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');

/** Explicit alias groups (merged across both kinds). First name = key. */
const ALIASES = [['Acuario', 'Acuarios']];

const KINDS = [
  {
    kind: 'brand',
    label: 'brands',
    model: 'brand',
    productField: 'brandId',
    targetType: 'BRANDS',
  },
  {
    kind: 'category',
    label: 'categories',
    model: 'category',
    productField: 'categoryId',
    targetType: 'CATEGORIES',
  },
];

/** The only FKs to brands/categories this script knows how to move. */
const KNOWN_FKS = [
  { table: 'products', column: 'brandId', references: 'brands' },
  { table: 'products', column: 'categoryId', references: 'categories' },
];

const USAGE = 'node scripts/ops/dedupe-brands-categories.cjs [--apply]';

class OpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const args = { apply: false, help: false };
  for (const arg of argv) {
    if (arg === '--apply' || arg === '--help') args[arg.slice(2)] = true;
    else throw new OpsError('BAD_ARGS', `unknown argument ${arg}`);
  }
  return args;
}

/** trim + collapse spaces + case fold + accent fold; «ñ» is kept. */
function foldName(name) {
  return String(name)
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/ñ/g, '\u0000')
    .replace(/Ñ/g, '\u0000')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .normalize('NFC')
    .toLocaleLowerCase('es-MX')
    .replace(/\u0000/g, 'ñ');
}

function aliasMap(aliases) {
  const map = new Map();
  for (const names of aliases) {
    const key = foldName(names[0]);
    for (const name of names) {
      const folded = foldName(name);
      if (map.has(folded) && map.get(folded) !== key) {
        throw new OpsError('BAD_ALIASES', `«${name}» is in two alias groups`);
      }
      map.set(folded, key);
    }
  }
  return map;
}

const groupKey = (name, aliases) => {
  const folded = foldName(name);
  return aliases.get(folded) ?? folded;
};

const time = (d) => new Date(d).getTime();

/** most products, then oldest, then lowest id. */
function compareSurvivor(a, b) {
  if (a.products !== b.products) return b.products - a.products;
  if (time(a.createdAt) !== time(b.createdAt)) {
    return time(a.createdAt) - time(b.createdAt);
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const compact = (key) => key.replace(/[^\p{L}\p{N}]/gu, '');

/** Near-duplicates between distinct groups: reported, never merged. */
function findCandidates(kind, byKey) {
  const keys = [...byKey.keys()].sort();
  const out = [];
  const seen = new Set();
  const add = (a, b, reason) => {
    const id = [a, b].sort().join('\u0001');
    if (seen.has(id)) return;
    seen.add(id);
    out.push({
      kind,
      names: [byKey.get(a)[0].name, byKey.get(b)[0].name],
      reason,
    });
  };
  for (const key of keys) {
    for (const suffix of ['s', 'es']) {
      if (byKey.has(key + suffix)) add(key, key + suffix, 'plural');
    }
  }
  const byCompact = new Map();
  for (const key of keys) {
    const c = compact(key);
    if (!c) continue;
    if (byCompact.has(c)) add(byCompact.get(c), key, 'punctuation/spacing');
    else byCompact.set(c, key);
  }
  return out;
}

/**
 * Pure planning.
 *
 * @param {{
 *   tenants: { id: string, slug: string }[],
 *   brands: { id: string, name: string, createdAt: Date|string }[],
 *   categories: { id: string, name: string, createdAt: Date|string }[],
 *   productCounts: { kind: 'brand'|'category', refId: string, tenantId: string, count: number }[],
 *   targetItems: { id: string, tenantId: string, promotionId: string, side: string,
 *     targetType: 'BRANDS'|'CATEGORIES', targetId: string }[],
 * }} state
 * @param {{ aliases?: string[][] }} [options]
 */
function planDedupe(state, options = {}) {
  const aliases = aliasMap(options.aliases ?? ALIASES);
  const groups = [];
  const candidates = [];
  const moves = []; // { kind, from, to }

  for (const def of KINDS) {
    const records = state[def.label] ?? [];
    const totals = new Map();
    for (const row of state.productCounts ?? []) {
      if (row.kind !== def.kind) continue;
      totals.set(row.refId, (totals.get(row.refId) ?? 0) + row.count);
    }
    const byKey = new Map();
    for (const r of records) {
      const key = groupKey(r.name, aliases);
      const entry = {
        id: r.id,
        name: r.name,
        createdAt: r.createdAt,
        products: totals.get(r.id) ?? 0,
      };
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(entry);
    }
    for (const [key, members] of [...byKey.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      members.sort(compareSurvivor);
      if (members.length < 2) continue;
      const [survivor, ...duplicates] = members;
      groups.push({ kind: def.kind, key, survivor, duplicates });
      for (const dup of duplicates) {
        moves.push({ kind: def.kind, from: dup, to: survivor });
      }
    }
    candidates.push(...findCandidates(def.kind, byKey));
  }

  // Promotion targets: one global key set so the unique constraint
  // (promotionId, side, targetType, targetId) is respected even when two
  // duplicates of one group are targeted by the same promotion.
  const itemKey = (i, targetId) =>
    `${i.promotionId}|${i.side}|${i.targetType}|${targetId}`;
  const items = [...(state.targetItems ?? [])].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const keys = new Set(items.map((i) => itemKey(i, i.targetId)));
  const itemPlan = new Map(); // dupId → { update: item[], drop: item[] }
  for (const move of moves) {
    const def = KINDS.find((k) => k.kind === move.kind);
    const plan = { update: [], drop: [] };
    for (const item of items) {
      if (item.targetType !== def.targetType || item.targetId !== move.from.id)
        continue;
      const next = itemKey(item, move.to.id);
      if (keys.has(next)) {
        plan.drop.push(item);
      } else {
        plan.update.push(item);
        keys.add(next);
      }
      keys.delete(itemKey(item, item.targetId));
    }
    itemPlan.set(move.from.id, plan);
  }

  const totals = {
    groups: groups.length,
    duplicates: moves.length,
    products: 0,
    targetsMoved: 0,
    targetsDropped: 0,
  };
  const tenants = (state.tenants ?? []).map((tenant) => {
    const rows = [];
    for (const move of moves) {
      const products = (state.productCounts ?? [])
        .filter(
          (p) =>
            p.kind === move.kind &&
            p.refId === move.from.id &&
            p.tenantId === tenant.id,
        )
        .reduce((sum, p) => sum + p.count, 0);
      const plan = itemPlan.get(move.from.id);
      const update = plan.update.filter((i) => i.tenantId === tenant.id);
      const drop = plan.drop.filter((i) => i.tenantId === tenant.id);
      if (products === 0 && update.length === 0 && drop.length === 0) continue;
      totals.products += products;
      totals.targetsMoved += update.length;
      totals.targetsDropped += drop.length;
      rows.push({
        kind: move.kind,
        fromId: move.from.id,
        fromName: move.from.name,
        toId: move.to.id,
        toName: move.to.name,
        products,
        targetItemsUpdate: update.map((i) => i.id),
        targetItemsDrop: drop.map((i) => i.id),
      });
    }
    return { tenantId: tenant.id, slug: tenant.slug, moves: rows };
  });

  const deletes = moves.map((m) => ({
    kind: m.kind,
    id: m.from.id,
    name: m.from.name,
    survivorId: m.to.id,
  }));
  return { groups, candidates, tenants, deletes, totals };
}

/** host:port/database of DATABASE_URL — never the credentials. */
function databaseTarget() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new OpsError('ENV_MISSING', 'DATABASE_URL is not set');
  try {
    const url = new URL(raw);
    return `${url.hostname}:${url.port || '5432'}${url.pathname}`;
  } catch {
    throw new OpsError('ENV_INVALID', 'DATABASE_URL is not a valid URL');
  }
}

/** Aborts when the DB has an FK to brands/categories this script ignores. */
async function checkForeignKeys(db) {
  const rows = await db.$queryRawUnsafe(`
    SELECT c.conrelid::regclass::text AS "table",
           a.attname AS "column",
           c.confrelid::regclass::text AS "references"
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.contype = 'f'
       AND c.confrelid IN ('brands'::regclass, 'categories'::regclass)`);
  const strip = (s) => String(s).replace(/"/g, '');
  const unknown = rows.filter(
    (r) =>
      !KNOWN_FKS.some(
        (k) =>
          strip(r.table) === k.table &&
          strip(r.column) === k.column &&
          strip(r.references) === k.references,
      ),
  );
  if (unknown.length > 0) {
    throw new OpsError(
      'FK_UNKNOWN',
      `unhandled FK(s) to brands/categories: ${unknown
        .map((r) => `${strip(r.table)}.${strip(r.column)}`)
        .join(', ')} — extend the script before running it`,
    );
  }
  return rows.length;
}

async function readState(db) {
  const [tenants, brands, categories, byBrand, byCategory, targetItems] =
    await Promise.all([
      db.tenant.findMany({
        orderBy: { slug: 'asc' },
        select: { id: true, slug: true },
      }),
      db.brand.findMany({ select: { id: true, name: true, createdAt: true } }),
      db.category.findMany({
        select: { id: true, name: true, createdAt: true },
      }),
      db.product.groupBy({
        by: ['tenantId', 'brandId'],
        where: { brandId: { not: null } },
        _count: { _all: true },
      }),
      db.product.groupBy({
        by: ['tenantId', 'categoryId'],
        where: { categoryId: { not: null } },
        _count: { _all: true },
      }),
      db.promotionTargetItem.findMany({
        where: { targetType: { in: ['BRANDS', 'CATEGORIES'] } },
        select: {
          id: true,
          tenantId: true,
          promotionId: true,
          side: true,
          targetType: true,
          targetId: true,
        },
      }),
    ]);
  return {
    tenants,
    brands,
    categories,
    productCounts: [
      ...byBrand.map((r) => ({
        kind: 'brand',
        refId: r.brandId,
        tenantId: r.tenantId,
        count: r._count._all,
      })),
      ...byCategory.map((r) => ({
        kind: 'category',
        refId: r.categoryId,
        tenantId: r.tenantId,
        count: r._count._all,
      })),
    ],
    targetItems,
  };
}

/** Executes a plan inside the given transaction client. */
async function executePlan(tx, plan) {
  for (const tenant of plan.tenants) {
    for (const move of tenant.moves) {
      const def = KINDS.find((k) => k.kind === move.kind);
      if (move.targetItemsDrop.length > 0) {
        await tx.promotionTargetItem.deleteMany({
          where: {
            id: { in: move.targetItemsDrop },
            tenantId: tenant.tenantId,
            targetType: def.targetType,
            targetId: move.fromId,
          },
        });
      }
      if (move.targetItemsUpdate.length > 0) {
        await tx.promotionTargetItem.updateMany({
          where: {
            id: { in: move.targetItemsUpdate },
            tenantId: tenant.tenantId,
            targetType: def.targetType,
            targetId: move.fromId,
          },
          data: { targetId: move.toId },
        });
      }
      if (move.products > 0) {
        await tx.product.updateMany({
          where: { tenantId: tenant.tenantId, [def.productField]: move.fromId },
          data: { [def.productField]: move.toId },
        });
      }
    }
  }
  for (const def of KINDS) {
    const ids = plan.deletes.filter((d) => d.kind === def.kind).map((d) => d.id);
    if (ids.length === 0) continue;
    const [products, targets] = await Promise.all([
      tx.product.count({ where: { [def.productField]: { in: ids } } }),
      tx.promotionTargetItem.count({
        where: { targetType: def.targetType, targetId: { in: ids } },
      }),
    ]);
    if (products > 0 || targets > 0) {
      throw new OpsError(
        'STILL_REFERENCED',
        `${def.label}: ${products} product(s) / ${targets} promotion target(s) still reference a duplicate — rolled back`,
      );
    }
    await tx[def.model].deleteMany({ where: { id: { in: ids } } });
  }
}

const short = (id) => String(id).slice(0, 8);
const day = (d) => new Date(d).toISOString().slice(0, 10);
const describe = (r) =>
  `«${r.name}» (${short(r.id)}, ${r.products} product(s), ${day(r.createdAt)})`;

function printPlan(plan, apply) {
  const w = (dry, done) => (apply ? done : dry);
  for (const def of KINDS) {
    const groups = plan.groups.filter((g) => g.kind === def.kind);
    console.log(`${def.label} (global): ${groups.length} duplicate group(s)`);
    for (const g of groups) {
      console.log(`  survivor ${describe(g.survivor)}`);
      for (const d of g.duplicates) {
        console.log(`    ${w('merges', 'merged')} ${describe(d)}`);
      }
    }
  }
  if (plan.candidates.length > 0) {
    console.log('candidates (NOT merged — add to ALIASES to merge):');
    for (const c of plan.candidates) {
      console.log(`  ${c.kind} «${c.names[0]}» ~ «${c.names[1]}» (${c.reason})`);
    }
  } else {
    console.log('candidates (NOT merged): none');
  }
  for (const tenant of plan.tenants) {
    if (tenant.moves.length === 0) {
      console.log(`tenant ${tenant.slug}: nothing to move`);
      continue;
    }
    console.log(`tenant ${tenant.slug}`);
    for (const m of tenant.moves) {
      const table = m.kind === 'brand' ? 'brandId' : 'categoryId';
      console.log(
        `  ${m.kind} «${m.fromName}» → «${m.toName}»: products.${table} ${m.products}, ` +
          `promotion_target_items ${m.targetItemsUpdate.length} ${w('to move', 'moved')}` +
          (m.targetItemsDrop.length > 0
            ? `, ${m.targetItemsDrop.length} ${w('to drop', 'dropped')} (promotion already targets the survivor)`
            : ''),
      );
    }
  }
  for (const def of KINDS) {
    const rows = plan.deletes.filter((d) => d.kind === def.kind);
    if (rows.length === 0) continue;
    console.log(
      `${def.label} ${w('to delete', 'deleted')}: ${rows
        .map((d) => `«${d.name}» (${short(d.id)})`)
        .join(', ')}`,
    );
  }
  const t = plan.totals;
  console.log(
    `${apply ? 'Done' : 'Would do'}: ${t.groups} group(s), ${t.duplicates} duplicate(s) deleted, ` +
      `${t.products} product reference(s) reassigned, ${t.targetsMoved} promotion target(s) moved, ` +
      `${t.targetsDropped} dropped, across ${plan.tenants.length} tenant(s).`,
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const appRoot = process.cwd();
  if (!process.env.DATABASE_URL) {
    // Dev convenience; production gets DATABASE_URL from the container env.
    try {
      process.loadEnvFile(path.join(appRoot, '.env'));
    } catch {
      // No .env: databaseTarget() reports the missing variable.
    }
  }
  console.log(
    `${args.apply ? 'APPLY' : 'DRY RUN'} on ${databaseTarget()} (NODE_ENV=${process.env.NODE_ENV ?? 'unset'})`,
  );

  const appRequire = createRequire(path.join(appRoot, 'package.json'));
  const { PrismaClient } = appRequire('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const fks = await checkForeignKeys(prisma);
    console.log(
      `FK guard: ok (${fks} FK(s): products.brandId, products.categoryId; promotion_target_items.targetId is polymorphic and handled)`,
    );
    let plan;
    if (args.apply) {
      // Re-read and re-plan inside the transaction: the plan that is printed
      // is the one that was executed.
      await prisma.$transaction(
        async (tx) => {
          plan = planDedupe(await readState(tx));
          await executePlan(tx, plan);
        },
        { isolationLevel: 'Serializable', timeout: 120_000, maxWait: 10_000 },
      );
    } else {
      plan = planDedupe(await readState(prisma));
    }
    printPlan(plan, args.apply);
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = {
  ALIASES,
  KNOWN_FKS,
  parseArgs,
  foldName,
  planDedupe,
  executePlan,
  checkForeignKeys,
};

if (require.main === module) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (err) => {
      const code = err?.code ?? err?.name ?? 'ERROR';
      console.error(
        `FAILED ${code}: ${String(err?.message ?? err).slice(0, 4000)}`,
      );
      process.exit(1);
    },
  );
}
