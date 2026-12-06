// Ops › S12 «Borrar los datos de prueba «Audit» SOLO de dev. Producción no se
// toca.» (odd/tasks/audit-decisions-r2.md, T5). DEV ONLY.
//
// The frontend audit (2026-12-05) created test data in the dev database: the
// «audit-sucursal» tenant, 28 «Audit …» users (plus-addressed emails
// «<local>+audit-<area>-<n>@<domain>») and rows in other tenants (mostly
// «centro») created by those users or named «Audit …».
//
// Selection (evidence based, never a bare "audit" substring):
//   R1  the tenant with slug «audit-sucursal» (name «Audit …») and everything
//       scoped to it;
//   R2  users whose email local part carries the plus tag «+audit-» AND whose
//       name starts with the word «Audit»;
//   R3  rows in other tenants whose display column starts with the word
//       «Audit» (NAMED_ROOTS) or whose email carries the «+audit-» tag;
//   R4  rows in other tenants whose «created by» column (FK or plain text)
//       holds an R2 user id (CREATED_BY_COLUMNS).
// Every dependent row is found by walking the FK graph parsed from
// prisma/schema.prisma (cross-checked against pg_constraint): Cascade,
// Restrict and NoAction children must go with their parent; SetNull children
// survive with the column nulled (listed). A root is NOT deleted — it moves to
// «excluded / needs decision» — when anything it would take with it is
// protected: another tenant, a non-audit user, a global/system role, a
// permission or system catalog row, or a row of another tenant created before
// the audit day (00:00 UTC of the first audit user's creation). Deleted rows
// that mention a non-audit user (the admin account that drove part of the
// audit) are listed for review.
// Every other row whose text contains "audit" and is not selected is listed
// too, so nothing is dropped silently.
//
// R7 (owner L11 «Devolver el stock»): kardex rows of SURVIVING products that
// R4/R5 select are deleted too, and their delta is given back to the stock
// counters (planStockRestore). A counter that would go negative or a bucket
// that no longer exists refuses --apply.
//
// Default: dry run (read only). --apply deletes children first, in one
// Serializable transaction, checks every table lost exactly the planned rows,
// then adjusts each counter (compare-and-set on the planned value) and checks
// each moved by exactly the planned delta.
// Refuses unless the DATABASE_URL host is localhost/127.0.0.1 and NODE_ENV is
// not production.
//
//   node scripts/ops/purge-audit-test-data.cjs [--apply] [--help]
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const USAGE = 'node scripts/ops/purge-audit-test-data.cjs [--apply] [--help]';

const AUDIT_TENANT_SLUG = 'audit-sucursal';
/** «<local>+audit-<tag>@domain» — the plus tag the audit used for every account. */
const AUDIT_EMAIL_RE = /^[^@\s+]+\+audit-[a-z0-9-]+@[^@\s]+$/i;
/** Display value starting with the word «Audit» (not «Auditoría», not «…Audit»). */
const AUDIT_NAME_RE = /^audit(?![\p{L}\p{N}_])/iu;
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1']);

/** R3: tenant-scoped display columns that name a top-level test record. */
const NAMED_ROOTS = [
  { table: 'customers', column: 'firstName', test: 'name' },
  { table: 'customers', column: 'email', test: 'email' },
  { table: 'products', column: 'name', test: 'name' },
  { table: 'promotions', column: 'title', test: 'name' },
  { table: 'roles', column: 'name', test: 'name' },
  { table: 'cash_registers', column: 'name', test: 'name' },
  { table: 'employees', column: 'firstName', test: 'name' },
  { table: 'employees', column: 'email', test: 'email' },
  { table: 'procurement_suppliers', column: 'displayName', test: 'name' },
  { table: 'procurement_suppliers', column: 'email', test: 'email' },
  { table: 'payment_methods', column: 'name', test: 'name' },
  { table: 'delivery_zones', column: 'neighborhood', test: 'name' },
];

/** R4: columns that record who CREATED the row (FK or plain text). */
const CREATED_BY_COLUMNS = new Set([
  'createdBy',
  'createdById',
  'createdByUserId',
]);

/** Never deleted, whatever references them. */
const PROTECTED_TABLES = new Set([
  'permissions',
  '_prisma_migrations',
  'sat_product_service_keys',
  'sat_units',
]);
/** Text matches in these tables are system strings, not test data. */
const SYSTEM_STRING_TABLES = new Set([
  ...PROTECTED_TABLES,
  'role_permissions',
]);

const LABEL_COLUMNS = [
  'name',
  'displayName',
  'title',
  'firstName',
  'neighborhood',
  'email',
  'slug',
  'folio',
  'number',
  'code',
  'sku',
  'productName',
  'reason',
  'note',
  'notes',
  'body',
  'reference',
  'type',
  'status',
];

class OpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Arguments and safety guard
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { apply: false, help: false };
  for (const arg of argv) {
    if (arg === '--apply') args.apply = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new OpsError('BAD_ARGS', `unknown argument ${arg}`);
  }
  return args;
}

/**
 * Refuses anything that is not a local, non-production database.
 * Returns «host:port/db» (never the credentials).
 */
function assertSafeTarget({ databaseUrl, nodeEnv }) {
  if (!databaseUrl) throw new OpsError('ENV_MISSING', 'DATABASE_URL is not set');
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new OpsError('ENV_INVALID', 'DATABASE_URL is not a valid URL');
  }
  const env = String(nodeEnv ?? '').trim().toLowerCase();
  if (env === 'production' || env === 'prod') {
    throw new OpsError('REFUSED', 'NODE_ENV is production — dev only');
  }
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    throw new OpsError(
      'REFUSED',
      `database host "${host}" is not localhost/127.0.0.1 — dev only`,
    );
  }
  // A libpq «host» query parameter would override the URL host.
  const override = url.searchParams.get('host');
  if (override && !ALLOWED_HOSTS.has(override.toLowerCase())) {
    throw new OpsError(
      'REFUSED',
      `database host parameter "${override}" is not localhost/127.0.0.1`,
    );
  }
  return `${host}:${url.port || '5432'}${url.pathname}`;
}

// ---------------------------------------------------------------------------
// Selection predicates
// ---------------------------------------------------------------------------

const isAuditEmail = (v) => typeof v === 'string' && AUDIT_EMAIL_RE.test(v.trim());
const isAuditName = (v) => typeof v === 'string' && AUDIT_NAME_RE.test(v.trim());
/** R2: both the plus-tagged email and the «Audit …» name. */
const isAuditUser = (u) => isAuditEmail(u.email) && isAuditName(u.name);

function matchesNamedRoot(table, row) {
  return NAMED_ROOTS.filter((r) => r.table === table).some((r) =>
    r.test === 'email' ? isAuditEmail(row[r.column]) : isAuditName(row[r.column]),
  );
}

// ---------------------------------------------------------------------------
// prisma/schema.prisma → FK graph
// ---------------------------------------------------------------------------

const listOf = (s) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * Parses models, table names, columns, primary keys and every relation that
 * owns an FK (`@relation(fields: …, references: …)`).
 * Edge: { child, childCols, parent, parentCols, onDelete, relation }.
 * Prisma's default onDelete: SetNull when the relation is optional, else
 * Restrict.
 */
function parsePrismaSchema(text) {
  const models = {};
  const blockRe = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  let m;
  while ((m = blockRe.exec(text))) {
    const [, name, body] = m;
    const lines = body
      .split('\n')
      .map((l) => l.replace(/(^|\s)\/\/.*$/, '').trim())
      .filter(Boolean);
    const model = { name, table: name, columns: {}, pk: [], relations: [] };
    for (const line of lines) {
      if (line.startsWith('@@')) {
        const map = /^@@map\("([^"]+)"\)/.exec(line);
        if (map) model.table = map[1];
        const id = /^@@id\(\s*(?:fields:\s*)?\[([^\]]*)\]/.exec(line);
        if (id) model.pk = listOf(id[1]).map((f) => f.replace(/\(.*$/, ''));
        continue;
      }
      const f = /^(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/.exec(line);
      if (!f) continue;
      const [, field, type, list, optional, attrs] = f;
      const colMap = /@map\("([^"]+)"\)/.exec(attrs);
      const rel = /@relation\(([^)]*)\)/.exec(attrs);
      if (rel && /fields:/.test(rel[1])) {
        const fields = /fields:\s*\[([^\]]*)\]/.exec(rel[1]);
        const refs = /references:\s*\[([^\]]*)\]/.exec(rel[1]);
        const onDelete = /onDelete:\s*(\w+)/.exec(rel[1]);
        model.relations.push({
          field,
          type,
          optional: Boolean(optional),
          fields: listOf(fields[1]),
          references: listOf(refs[1]),
          onDelete: onDelete ? onDelete[1] : null,
        });
      } else if (!list && !rel) {
        model.columns[field] = colMap ? colMap[1] : field;
        if (/(^|\s)@id\b/.test(attrs)) model.pk = [field];
      }
    }
    models[name] = model;
  }
  const edges = [];
  for (const model of Object.values(models)) {
    for (const r of model.relations) {
      const parent = models[r.type];
      if (!parent) continue;
      edges.push({
        child: model.table,
        childCols: r.fields.map((x) => model.columns[x] ?? x),
        parent: parent.table,
        parentCols: r.references.map((x) => parent.columns[x] ?? x),
        onDelete: r.onDelete ?? (r.optional ? 'SetNull' : 'Restrict'),
        relation: `${model.name}.${r.field}`,
      });
    }
  }
  const tables = {};
  for (const model of Object.values(models)) {
    tables[model.table] = {
      model: model.name,
      columns: Object.values(model.columns),
      pk: model.pk.map((x) => model.columns[x] ?? x),
    };
  }
  return { tables, edges };
}

const edgeId = (e) =>
  `${e.child}(${e.childCols.join(',')})->${e.parent}(${e.parentCols.join(',')})`;

const PG_DELETE_ACTION = {
  a: 'NoAction',
  r: 'Restrict',
  c: 'Cascade',
  n: 'SetNull',
  d: 'SetDefault',
};

/**
 * Merges the schema edges with the live FK constraints. The database wins on
 * onDelete (it is what will run); edges only in the database are added.
 */
function reconcileEdges(schemaEdges, dbConstraints) {
  const byId = new Map(schemaEdges.map((e) => [edgeId(e), { ...e }]));
  const onlyInDb = [];
  const onDeleteMismatch = [];
  const seen = new Set();
  for (const c of dbConstraints) {
    const e = {
      child: c.child,
      childCols: c.childCols,
      parent: c.parent,
      parentCols: c.parentCols,
      onDelete: PG_DELETE_ACTION[c.confdeltype] ?? 'NoAction',
      relation: `db:${c.name}`,
    };
    const id = edgeId(e);
    seen.add(id);
    const existing = byId.get(id);
    if (!existing) {
      onlyInDb.push(id);
      byId.set(id, e);
    } else if (existing.onDelete !== e.onDelete) {
      onDeleteMismatch.push(`${id}: schema ${existing.onDelete}, db ${e.onDelete}`);
      existing.onDelete = e.onDelete;
    }
  }
  const onlyInSchema = schemaEdges.map(edgeId).filter((id) => !seen.has(id));
  return { edges: [...byId.values()], onlyInDb, onlyInSchema, onDeleteMismatch };
}

// ---------------------------------------------------------------------------
// Closure over the FK graph (pure; the fetcher is injected)
// ---------------------------------------------------------------------------

const valueKey = (v) =>
  v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v);
const tupleKey = (row, cols) => {
  const parts = cols.map((c) => valueKey(row[c]));
  return parts.includes(null) ? null : JSON.stringify(parts);
};

function makeRowKey(tables) {
  return (table, row) => {
    const pk = tables[table]?.pk?.length ? tables[table].pk : ['id'];
    return `${table}:${pk.map((c) => valueKey(row[c])).join('|')}`;
  };
}

/**
 * Walks every FK pointing at the seed rows, transitively.
 *   fetchReferencing(edge, parentTuples) → child rows whose edge.childCols
 *   equal one of the tuples (each tuple = edge.parentCols values, as strings).
 * Returns nodes (key → {table,row}), delete links (parent → child, any
 * onDelete except SetNull) and null links (SetNull children).
 */
async function collectClosure({ edges, rowKey, seeds, fetchReferencing }) {
  const nodes = new Map();
  const links = [];
  const nullLinks = [];
  let frontier = [];
  for (const s of seeds) {
    const key = rowKey(s.table, s.row);
    if (!nodes.has(key)) {
      nodes.set(key, { table: s.table, row: s.row });
      frontier.push(key);
    }
  }
  const byParent = new Map();
  for (const e of edges) {
    if (!byParent.has(e.parent)) byParent.set(e.parent, []);
    byParent.get(e.parent).push(e);
  }
  while (frontier.length) {
    const next = [];
    const byTable = new Map();
    for (const key of frontier) {
      const n = nodes.get(key);
      if (!byTable.has(n.table)) byTable.set(n.table, []);
      byTable.get(n.table).push(key);
    }
    for (const [table, keys] of byTable) {
      for (const edge of byParent.get(table) ?? []) {
        const parentsByTuple = new Map();
        for (const key of keys) {
          const t = tupleKey(nodes.get(key).row, edge.parentCols);
          if (t === null) continue;
          if (!parentsByTuple.has(t)) parentsByTuple.set(t, []);
          parentsByTuple.get(t).push(key);
        }
        if (!parentsByTuple.size) continue;
        const tuples = [...parentsByTuple.keys()].map((t) => JSON.parse(t));
        const children = await fetchReferencing(edge, tuples);
        for (const child of children) {
          const t = tupleKey(child, edge.childCols);
          const childKey = rowKey(edge.child, child);
          for (const parentKey of parentsByTuple.get(t) ?? []) {
            if (edge.onDelete === 'SetNull') {
              nullLinks.push({ edge, parentKey, childKey, table: edge.child, row: child });
            } else {
              links.push({ edge, parentKey, childKey });
            }
          }
          if (edge.onDelete !== 'SetNull' && !nodes.has(childKey)) {
            nodes.set(childKey, { table: edge.child, row: child });
            next.push(childKey);
          }
        }
      }
    }
    frontier = next;
  }
  return { nodes, links, nullLinks };
}

// ---------------------------------------------------------------------------
// Protection rules and planning (pure)
// ---------------------------------------------------------------------------

/**
 * Returns (table, row) → reason | null. A reason means the row must not be
 * deleted, so whichever root needs it moves to «needs decision».
 */
function makeProtection({ auditTenantId, windowStart, auditUserIds }) {
  return (table, row) => {
    if (PROTECTED_TABLES.has(table)) return `system table ${table}`;
    if (table === 'tenants' && row.id !== auditTenantId) return 'another tenant';
    if (table === 'users' && !auditUserIds.has(row.id)) return 'not an audit user';
    if (table === 'roles' && (row.tenantId === null || row.tenantId === undefined)) {
      return 'global role';
    }
    const otherTenant =
      row.tenantId !== undefined && row.tenantId !== null && row.tenantId !== auditTenantId;
    if (!otherTenant) return null;
    if (table === 'roles' && row.isSystem) return 'system role of another tenant';
    if (row.createdAt instanceof Date && windowStart && row.createdAt < windowStart) {
      return `created ${row.createdAt.toISOString()}, before the audit day`;
    }
    return null;
  };
}

/**
 * Rows in the delete set that mention a non-audit user id in any column (the
 * accounts that operated the audit, e.g. the seeded admin). Not a blocker —
 * those rows depend on an audit root — but reported for review.
 */
function nonAuditUserMentions(deleteByTable, nonAuditUserIds) {
  const out = [];
  for (const [table, rows] of deleteByTable) {
    for (const r of rows) {
      for (const [col, v] of Object.entries(r.row)) {
        if (typeof v === 'string' && nonAuditUserIds.has(v)) {
          out.push({ table, column: col, userId: v, key: r.key, row: r.row });
        }
      }
    }
  }
  return out;
}

/**
 * R5: a surviving row whose plain-text column (no FK) holds the id of a row
 * the purge deletes. Selected when it was created on/after the audit day.
 * R7: a stock movement of a product that survives is selected the same way,
 * and its delta is given back to the stock counter (owner, L11: «Devolver el
 * stock» — as if the audit's test sales never happened); see
 * planStockRestore.
 *
 * @returns {{seed: true, rule: string} | {seed: false, reason: string}}
 */
function classifySoftRef(table, column, row, ctx) {
  const targetTable = ctx.deletedIds.get(row[column]) ?? '?';
  const otherTenant =
    row.tenantId !== undefined && row.tenantId !== null && row.tenantId !== ctx.auditTenantId;
  if (
    otherTenant &&
    row.createdAt instanceof Date &&
    ctx.windowStart &&
    row.createdAt < ctx.windowStart
  ) {
    return {
      seed: false,
      reason: `created ${row.createdAt.toISOString()}, before the audit day; ${column} would point at a deleted ${targetTable} row`,
    };
  }
  if (table === 'stock_movements' && !ctx.deletedIds.has(row.productId)) {
    return {
      seed: true,
      rule: `R7 ${column} → deleted ${targetTable} (kardex of a surviving product; stock restored)`,
    };
  }
  const rule =
    targetTable === 'users' && CREATED_BY_COLUMNS.has(column)
      ? `R4 ${column} = audit user (no FK)`
      : `R5 ${column} → deleted ${targetTable} (no FK)`;
  return { seed: true, rule };
}

/**
 * R6: SetNull relations whose child is itself a test record when it was
 * created on/after the audit day: a sale or quotation of a deleted test
 * customer, an idempotency row of a deleted sale. Other SetNull children
 * survive with the column nulled (listed).
 */
const SETNULL_FOLLOW = new Set([
  'sales.customerId',
  'quotations.customerId',
  'sale_idempotency.saleId',
]);

function followSetNull(table, childCols, row, ctx) {
  const id = `${table}.${childCols.join(',')}`;
  if (!SETNULL_FOLLOW.has(id)) return null;
  if (!(row.createdAt instanceof Date) || !ctx.windowStart || row.createdAt < ctx.windowStart) {
    return null;
  }
  return `R6 ${id} → deleted row (SetNull FK; created on the audit day)`;
}

// ---------------------------------------------------------------------------
// Stock restoration (owner L11: «Devolver el stock»)
// ---------------------------------------------------------------------------
//
// Stock model (src/inventory/domain/stock-plan.ts, the single writer
// src/inventory/infrastructure/stock-journal.writer.ts persist()):
//   PRODUCT_UNTRACKED  products.quantity += delta (products.stockVersion + 1)
//   LOT                lots.quantity += delta AND products.quantity += delta
//                      (lot stockVersion + 1; the product total includes lots)
//   VARIANT            variants.quantity += delta (variant stockVersion + 1);
//                      products.quantity is not touched
// Undoing a movement applies -delta to the same counter(s).

/**
 * Kardex rows in the delete set whose product survives the purge. With
 * `existingProductIds`, rows of a product that no longer exists (R3b: the
 * audit already deleted it) are left out: they have no counter to restore.
 */
function survivingProductMovements(deleteByTable, existingProductIds = null) {
  const deletedProducts = new Set((deleteByTable.get('products') ?? []).map((r) => r.row.id));
  return (deleteByTable.get('stock_movements') ?? [])
    .map((r) => r.row)
    .filter(
      (m) =>
        !deletedProducts.has(m.productId) &&
        (!existingProductIds || existingProductIds.has(m.productId)),
    );
}

/**
 * Sums -delta per counter. Never clamps: a counter that would go negative, a
 * bucket that no longer exists or a shape that is not a plain counter is a
 * problem (the caller refuses to apply).
 *
 * @returns {{counters: object[], problems: string[]}} counters sorted by
 *   table then id: {table, id, tenantId, productId, label, current, adjust,
 *   next, bumpVersion, movementIds}
 */
function planStockRestore({ movements, products, variants, lots }) {
  const product = new Map(products.map((p) => [p.id, p]));
  const variant = new Map(variants.map((v) => [v.id, v]));
  const lot = new Map(lots.map((l) => [l.id, l]));
  const counters = new Map();
  const problems = [];
  const bump = (table, row, label, m, bumpVersion) => {
    const key = `${table}:${row.id}`;
    if (!counters.has(key)) {
      counters.set(key, {
        table,
        id: row.id,
        tenantId: row.tenantId,
        productId: table === 'products' ? row.id : row.productId,
        label,
        current: Number(row.quantity),
        adjust: 0,
        bumpVersion: false,
        movementIds: [],
      });
    }
    const c = counters.get(key);
    c.adjust -= Number(m.delta);
    c.bumpVersion = c.bumpVersion || bumpVersion;
    c.movementIds.push(m.id);
  };
  const bad = new Set();
  for (const m of movements) {
    const where = `stock movement ${m.id} (${m.bucketKind}, delta ${m.delta})`;
    const fail = (why) => {
      problems.push(`${where}: ${why}`);
      bad.add(m.id);
    };
    if (!Number.isInteger(Number(m.delta))) {
      fail('delta is not an integer');
      continue;
    }
    const p = product.get(m.productId);
    if (!p) {
      fail(`product ${m.productId} not found`);
      continue;
    }
    if (p.tenantId !== m.tenantId) {
      fail(`product ${p.id} belongs to another tenant`);
      continue;
    }
    if (m.bucketKind === 'PRODUCT_UNTRACKED') {
      if (p.hasVariants) fail(`product ${p.id} now has variants (no untracked bucket)`);
      else if (!p.useStock) fail(`product ${p.id} does not track stock`);
    } else if (m.bucketKind === 'LOT') {
      const l = lot.get(m.lotId);
      if (!l || l.productId !== p.id) fail(`lot ${m.lotId} of product ${p.id} not found`);
      else if (p.hasVariants) fail(`product ${p.id} now has variants (no lot bucket)`);
    } else if (m.bucketKind === 'VARIANT') {
      const v = variant.get(m.variantId);
      if (!v || v.productId !== p.id) fail(`variant ${m.variantId} of product ${p.id} not found`);
    } else {
      fail(`unknown bucket kind ${m.bucketKind} — not a simple counter`);
    }
  }
  for (const m of movements) {
    if (bad.has(m.id)) continue;
    const p = product.get(m.productId);
    if (m.bucketKind === 'PRODUCT_UNTRACKED') {
      bump('products', p, p.name, m, true);
    } else if (m.bucketKind === 'LOT') {
      const l = lot.get(m.lotId);
      bump('lots', l, `${p.name} · lote ${l.lotNumber}`, m, true);
      bump('products', p, p.name, m, false);
    } else {
      const v = variant.get(m.variantId);
      bump('variants', v, `${p.name} · ${v.name}`, m, true);
    }
  }
  const out = [...counters.values()]
    .map((c) => ({ ...c, next: c.current + c.adjust }))
    .sort((a, b) => a.table.localeCompare(b.table) || a.id.localeCompare(b.id));
  for (const c of out) {
    if (c.next < 0) {
      problems.push(`${c.table} ${c.id} «${c.label}» would go negative: ${c.current} → ${c.next}`);
    }
    // Untracked portion of a product = quantity minus its lots (stock-plan.ts).
    // Without lots it equals the counter, already checked above.
    const lotsOf = c.table === 'products' ? lots.filter((l) => l.productId === c.id) : [];
    if (lotsOf.length) {
      const lotsNow = lotsOf.reduce((s, l) => s + Number(l.quantity), 0);
      const lotsNext = lotsOf.reduce(
        (s, l) => s + Number(l.quantity) + (counters.get(`lots:${l.id}`)?.adjust ?? 0),
        0,
      );
      const before = c.current - lotsNow;
      const after = c.next - lotsNext;
      if (after < 0) {
        problems.push(`untracked portion of products ${c.id} «${c.label}» would go negative: ${before} → ${after}`);
      }
    }
  }
  return { counters: out, problems };
}

/** The audit day: 00:00 UTC of the day the first audit user was created. */
function auditDayStart(auditUsers) {
  if (!auditUsers.length) return null;
  const first = Math.min(...auditUsers.map((u) => u.createdAt.getTime()));
  const d = new Date(first);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Splits the seeds into clean roots and «needs decision» roots, and derives
 * the delete set, the SetNull side effects and the delete order.
 */
function planPurge({ closure, seeds, rowKey, protect }) {
  const children = new Map();
  for (const l of closure.links) {
    if (!children.has(l.parentKey)) children.set(l.parentKey, new Set());
    children.get(l.parentKey).add(l.childKey);
  }
  const reach = (start) => {
    const seen = new Set([start]);
    const stack = [start];
    while (stack.length) {
      for (const c of children.get(stack.pop()) ?? []) {
        if (!seen.has(c)) {
          seen.add(c);
          stack.push(c);
        }
      }
    }
    return seen;
  };
  const roots = [];
  const excludedRoots = [];
  const doomed = new Set();
  const seenSeed = new Set();
  for (const seed of seeds) {
    const key = rowKey(seed.table, seed.row);
    if (seenSeed.has(key)) continue;
    seenSeed.add(key);
    const reached = reach(key);
    const blockers = [];
    for (const k of reached) {
      const n = closure.nodes.get(k);
      const reason = protect(n.table, n.row);
      if (reason) blockers.push({ key: k, table: n.table, row: n.row, reason });
    }
    const entry = { ...seed, key, size: reached.size };
    if (blockers.length) excludedRoots.push({ ...entry, blockers });
    else {
      roots.push(entry);
      for (const k of reached) doomed.add(k);
    }
  }
  const deleteByTable = new Map();
  for (const k of doomed) {
    const n = closure.nodes.get(k);
    if (!deleteByTable.has(n.table)) deleteByTable.set(n.table, []);
    deleteByTable.get(n.table).push({ key: k, row: n.row });
  }
  const setNull = [];
  const nullSeen = new Set();
  for (const l of closure.nullLinks) {
    if (!doomed.has(l.parentKey) || doomed.has(l.childKey)) continue;
    const id = `${l.childKey}#${l.edge.childCols.join(',')}`;
    if (nullSeen.has(id)) continue;
    nullSeen.add(id);
    setNull.push(l);
  }
  const rowTable = new Map([...doomed].map((k) => [k, closure.nodes.get(k).table]));
  const steps = deletionSteps(
    rowTable,
    [...closure.links, ...closure.nullLinks]
      .filter((l) => doomed.has(l.parentKey) && doomed.has(l.childKey))
      .map((l) => ({ parentKey: l.parentKey, childKey: l.childKey, onDelete: l.edge.onDelete })),
  );
  return { roots, excludedRoots, deleteByTable, setNull, steps, doomed };
}

const EDGE_STRENGTH = { SetNull: 0, SetDefault: 0, Cascade: 1, NoAction: 2, Restrict: 2 };

/**
 * Row-level FK-safe order: every row is deleted after all the rows that
 * reference it. Rows are layered (Kahn); each layer becomes one DELETE per
 * table. Working on rows, not tables, handles table cycles that are acyclic
 * per row (cash_sessions ↔ cash_handovers: a handover from session A funds
 * session B). A real row cycle is broken on its weakest link (SetNull, then
 * Cascade); a row cycle of Restrict/NoAction links is an error.
 *
 * @param {Map<string,string>} rowTable  row key → table
 * @param {{parentKey:string, childKey:string, onDelete:string}[]} links
 * @returns {{table:string, keys:string[]}[][]} steps (layers)
 */
function deletionSteps(rowTable, links) {
  let pending = links.filter(
    (l) => l.parentKey !== l.childKey && rowTable.has(l.parentKey) && rowTable.has(l.childKey),
  );
  const left = new Set(rowTable.keys());
  const steps = [];
  while (left.size) {
    const blocked = new Set(pending.map((l) => l.parentKey));
    const ready = [...left].filter((k) => !blocked.has(k));
    if (ready.length) {
      const byTable = new Map();
      for (const k of ready.sort()) {
        const t = rowTable.get(k);
        if (!byTable.has(t)) byTable.set(t, []);
        byTable.get(t).push(k);
        left.delete(k);
      }
      steps.push(
        [...byTable.keys()].sort().map((table) => ({ table, keys: byTable.get(table) })),
      );
      pending = pending.filter((l) => left.has(l.childKey) && left.has(l.parentKey));
      continue;
    }
    // Stuck: only links inside a cycle (same strongly connected component)
    // are candidates; drop the weakest of those and retry.
    const comp = stronglyConnected([...left], pending);
    const inCycle = pending.filter((l) => comp.get(l.parentKey) === comp.get(l.childKey));
    const weakest = Math.min(...inCycle.map((l) => EDGE_STRENGTH[l.onDelete] ?? 2));
    if (!(weakest < 2)) {
      throw new OpsError(
        'FK_CYCLE',
        `Restrict row cycle among ${inCycle.map((l) => l.childKey).sort().slice(0, 10).join(', ')}`,
      );
    }
    const drop = new Set(inCycle.filter((l) => (EDGE_STRENGTH[l.onDelete] ?? 2) === weakest));
    pending = pending.filter((l) => !drop.has(l));
  }
  return steps;
}

/** Tarjan: row key → component id, over child → parent links. */
function stronglyConnected(keys, links) {
  const out = new Map(keys.map((k) => [k, []]));
  for (const l of links) out.get(l.childKey)?.push(l.parentKey);
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const comp = new Map();
  let counter = 0;
  const visit = (v) => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of out.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.set(w, v);
      } while (w !== v);
    }
  };
  for (const k of keys) if (!index.has(k)) visit(k);
  return comp;
}

function labelOf(row) {
  const parts = [];
  for (const c of LABEL_COLUMNS) {
    const v = row[c];
    if (v === null || v === undefined || v === '') continue;
    if (c === 'firstName' && row.lastName) parts.push(`${v} ${row.lastName}`);
    else parts.push(String(v));
    if (parts.length >= 2) break;
  }
  return parts.join(' · ').replace(/\s+/g, ' ').slice(0, 80);
}

// ---------------------------------------------------------------------------
// Database access
// ---------------------------------------------------------------------------

const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;

/** WHERE (cols)::text tuple IN tuples — type agnostic, parameterized. */
function tupleWhere(cols, tuples, offset = 0) {
  if (cols.length === 1) {
    return {
      sql: `${q(cols[0])}::text = ANY($${offset + 1}::text[])`,
      params: [tuples.map((t) => t[0])],
    };
  }
  const lhs = `(${cols.map((c) => `${q(c)}::text`).join(', ')})`;
  const unnest = cols.map((_, i) => `$${offset + i + 1}::text[]`).join(', ');
  return {
    sql: `${lhs} IN (SELECT * FROM unnest(${unnest}))`,
    params: cols.map((_, i) => tuples.map((t) => t[i])),
  };
}

const CHUNK = 5000;

async function fetchWhere(db, table, cols, tuples) {
  const out = [];
  for (let i = 0; i < tuples.length; i += CHUNK) {
    const w = tupleWhere(cols, tuples.slice(i, i + CHUNK));
    out.push(
      ...(await db.$queryRawUnsafe(`SELECT * FROM ${q(table)} WHERE ${w.sql}`, ...w.params)),
    );
  }
  return out;
}

async function readDbConstraints(db) {
  const rows = await db.$queryRawUnsafe(`
    SELECT c.conname AS name, cl.relname AS child, pcl.relname AS parent,
           c.confdeltype::text AS confdeltype,
           (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) AS "childCols",
           (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(c.confkey) WITH ORDINALITY k(n, ord)
              JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n) AS "parentCols"
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_class pcl ON pcl.oid = c.confrelid
      JOIN pg_namespace ns ON ns.oid = cl.relnamespace
     WHERE c.contype = 'f' AND ns.nspname = current_schema()`);
  return rows;
}

async function readTextColumns(db) {
  return db.$queryRawUnsafe(`
    SELECT table_name AS "table", column_name AS "column"
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND data_type IN ('text', 'character varying', 'uuid')
     ORDER BY table_name, ordinal_position`);
}

/** Loads everything the planner needs. Read only. */
async function readState(db, schemaText) {
  const schema = parsePrismaSchema(schemaText);
  const fk = reconcileEdges(schema.edges, await readDbConstraints(db));
  const rowKey = makeRowKey(schema.tables);

  const users = await db.$queryRawUnsafe(
    `SELECT id, email, name, "createdAt" FROM users ORDER BY "createdAt", id`,
  );
  const auditUsers = users.filter(isAuditUser);
  const auditUserIds = new Set(auditUsers.map((u) => u.id));
  const nonAuditUserIds = new Set(users.filter((u) => !auditUserIds.has(u.id)).map((u) => u.id));
  const windowStart = auditDayStart(auditUsers);

  const [tenant] = await db.$queryRawUnsafe(
    `SELECT * FROM tenants WHERE slug = $1`,
    AUDIT_TENANT_SLUG,
  );
  const auditTenant = tenant && isAuditName(tenant.name) ? tenant : null;
  const tenants = await db.$queryRawUnsafe(`SELECT id, slug FROM tenants`);
  const tenantSlug = new Map(tenants.map((t) => [t.id, t.slug]));

  const seeds = [];
  if (auditTenant) seeds.push({ table: 'tenants', row: auditTenant, rule: 'R1 audit tenant' });
  const fullUsers = auditUsers.length
    ? await fetchWhere(db, 'users', ['id'], auditUsers.map((u) => [u.id]))
    : [];
  for (const u of fullUsers) seeds.push({ table: 'users', row: u, rule: 'R2 audit user' });
  // Memberships of the audit users, to show where they had access. A
  // membership created before the audit day would be a protected row of
  // another tenant, so its user would land in «needs decision».
  const membershipRows = fullUsers.length
    ? await db.$queryRawUnsafe(
        `SELECT m."userId", m."createdAt", t.slug, r.name AS role
           FROM tenant_memberships m
           JOIN tenants t ON t.id = m."tenantId"
           JOIN roles r ON r.id = m."roleId"
          WHERE m."userId" = ANY($1::text[])
          ORDER BY t.slug, r.name`,
        fullUsers.map((u) => u.id),
      )
    : [];
  const memberships = new Map();
  for (const m of membershipRows) {
    if (!memberships.has(m.userId)) memberships.set(m.userId, []);
    memberships.get(m.userId).push(m);
  }

  // R3: named rows outside the audit tenant (inside it R1 covers them).
  const namedTables = [...new Set(NAMED_ROOTS.map((r) => r.table))];
  for (const table of namedTables) {
    const rules = NAMED_ROOTS.filter((r) => r.table === table);
    const where = rules.map((r) => `${q(r.column)} ~* 'audit'`).join(' OR ');
    const rows = await db.$queryRawUnsafe(
      `SELECT * FROM ${q(table)} WHERE (${where}) AND "tenantId" IS DISTINCT FROM $1`,
      auditTenant?.id ?? null,
    );
    for (const row of rows) {
      if (matchesNamedRoot(table, row)) seeds.push({ table, row, rule: 'R3 named «Audit»' });
    }
  }

  // R3 (kardex): stock movements named «Audit …» whose product no longer
  // exists (the audit created and deleted it; movements have no product FK).
  for (const row of await db.$queryRawUnsafe(
    `SELECT * FROM stock_movements sm
      WHERE sm."productName" ~* '^audit'
        AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = sm."productId")`,
  )) {
    if (isAuditName(row.productName)) {
      seeds.push({ table: 'stock_movements', row, rule: 'R3 named «Audit» (kardex of an already deleted test product)' });
    }
  }

  // R4 (FK): created-by relations pointing at audit users.
  const ids = [...auditUserIds].map((id) => [id]);
  for (const e of fk.edges) {
    if (e.parent !== 'users' || e.childCols.length !== 1) continue;
    if (!CREATED_BY_COLUMNS.has(e.childCols[0]) || !ids.length) continue;
    for (const row of await fetchWhere(db, e.child, e.childCols, ids)) {
      seeds.push({ table: e.child, row, rule: `R4 ${e.childCols[0]} = audit user` });
    }
  }

  // Closure, then plain-text references (no FK) to any deleted row id, until
  // nothing new is selected.
  const textColumns = await readTextColumns(db);
  const fkCols = new Set(
    fk.edges.filter((e) => e.childCols.length === 1).map((e) => `${e.child}.${e.childCols[0]}`),
  );
  const scanColumns = textColumns.filter(
    (c) => schema.tables[c.table] && c.column !== 'id' && !fkCols.has(`${c.table}.${c.column}`),
  );
  const protect = makeProtection({
    auditTenantId: auditTenant?.id ?? null,
    windowStart,
    auditUserIds,
  });
  const softRefs = [];
  const softSeen = new Set();
  const scanned = new Set();
  const seeded = new Set(seeds.map((s) => rowKey(s.table, s.row)));
  const addSeed = (seed) => {
    const key = rowKey(seed.table, seed.row);
    if (seeded.has(key)) return 0;
    seeded.add(key);
    seeds.push(seed);
    return 1;
  };
  let closure;
  for (let round = 0; round < 20; round += 1) {
    closure = await collectClosure({
      edges: fk.edges,
      rowKey,
      seeds,
      fetchReferencing: (edge, tuples) => fetchWhere(db, edge.child, edge.childCols, tuples),
    });
    const plan = planPurge({ closure, seeds, rowKey, protect });
    const deletedIds = new Map();
    for (const k of plan.doomed) {
      const n = closure.nodes.get(k);
      if (typeof n.row.id === 'string') deletedIds.set(n.row.id, n.table);
    }
    let added = 0;
    // R6: SetNull children that are whole test records of the audit day.
    for (const l of closure.nullLinks) {
      if (!plan.doomed.has(l.parentKey) || plan.doomed.has(l.childKey)) continue;
      const rule = followSetNull(l.table, l.edge.childCols, l.row, {
        auditTenantId: auditTenant?.id ?? null,
        windowStart,
      });
      if (rule) added += addSeed({ table: l.table, row: l.row, rule });
    }
    const fresh = [...deletedIds.keys()].filter((id) => !scanned.has(id));
    for (const id of fresh) scanned.add(id);
    const ctx = {
      auditTenantId: auditTenant?.id ?? null,
      windowStart,
      auditUserIds,
      deletedIds,
    };
    for (const c of fresh.length ? scanColumns : []) {
      for (const row of await fetchWhere(db, c.table, [c.column], fresh.map((x) => [x]))) {
        const key = rowKey(c.table, row);
        if (plan.doomed.has(key)) continue;
        const verdict = classifySoftRef(c.table, c.column, row, ctx);
        if (verdict.seed) {
          added += addSeed({ table: c.table, row, rule: verdict.rule });
        } else if (!softSeen.has(`${key}#${c.column}`)) {
          softSeen.add(`${key}#${c.column}`);
          softRefs.push({ table: c.table, column: c.column, row, reason: verdict.reason });
        }
      }
    }
    if (!added) break;
  }

  // Stock counters touched by the kardex rows of surviving products (R7).
  const finalPlan = planPurge({ closure, seeds, rowKey, protect });
  const candidates = survivingProductMovements(finalPlan.deleteByTable);
  const candidateIds = [...new Set(candidates.map((m) => m.productId))].map((id) => [id]);
  const stock = { products: [], variants: [], lots: [], laterMovements: [], existingProductIds: new Set() };
  stock.products = candidateIds.length ? await fetchWhere(db, 'products', ['id'], candidateIds) : [];
  stock.existingProductIds = new Set(stock.products.map((p) => p.id));
  const restoreMovements = candidates.filter((m) => stock.existingProductIds.has(m.productId));
  const productIds = [...stock.existingProductIds].map((id) => [id]);
  if (productIds.length) {
    stock.variants = await fetchWhere(db, 'variants', ['productId'], productIds);
    stock.lots = await fetchWhere(db, 'lots', ['productId'], productIds);
    // Surviving kardex rows written after a removed one: their balanceAfter
    // snapshots still include the removed delta (reported, not rewritten).
    const removed = new Set(restoreMovements.map((m) => m.id));
    const firstRemoved = new Map();
    for (const m of restoreMovements) {
      const t = m.createdAt.getTime();
      if (!firstRemoved.has(m.productId) || t < firstRemoved.get(m.productId)) {
        firstRemoved.set(m.productId, t);
      }
    }
    stock.laterMovements = (await fetchWhere(db, 'stock_movements', ['productId'], productIds)).filter(
      (m) => !removed.has(m.id) && m.createdAt.getTime() > firstRemoved.get(m.productId),
    );
  }

  // Every row mentioning "audit" anywhere, to report what stays.
  const auditText = [];
  for (const c of textColumns) {
    const rows = await db.$queryRawUnsafe(
      `SELECT * FROM ${q(c.table)} WHERE ${q(c.column)}::text ~* 'audit'`,
    );
    for (const row of rows) auditText.push({ table: c.table, column: c.column, row });
  }

  return {
    schema,
    fk,
    rowKey,
    users,
    auditUsers: fullUsers,
    memberships,
    auditUserIds,
    nonAuditUserIds,
    windowStart,
    auditTenant,
    tenantSlug,
    seeds,
    softRefs,
    closure,
    protect,
    auditText,
    stock,
  };
}

function buildPlan(state) {
  const plan = planPurge({
    closure: state.closure,
    seeds: state.seeds,
    rowKey: state.rowKey,
    protect: state.protect,
  });
  const movements = survivingProductMovements(plan.deleteByTable, state.stock.existingProductIds);
  plan.stock = { movements, ...planStockRestore({ movements, ...state.stock }) };
  return plan;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function printReport(state, plan, { apply, target }) {
  const out = [];
  const p = (s = '') => out.push(s);
  const scope = (row) =>
    row.tenantId === undefined
      ? 'no tenant column'
      : row.tenantId === null
        ? 'global'
        : (state.tenantSlug.get(row.tenantId) ?? row.tenantId);
  const pkText = (table, row) => state.rowKey(table, row).slice(table.length + 1);
  const membershipText = (userId) => {
    const ms = state.memberships.get(userId) ?? [];
    if (!ms.length) return 'memberships: none';
    return `memberships: ${ms
      .map((m) => `${m.slug}/${m.role}${m.createdAt < state.windowStart ? ' (BEFORE audit day)' : ''}`)
      .join(', ')}`;
  };

  p(`${apply ? 'APPLY' : 'DRY RUN'} purge of «Audit» test data on ${target} (NODE_ENV=${process.env.NODE_ENV ?? 'unset'})`);
  p(`Audit day starts ${state.windowStart?.toISOString() ?? 'n/a'} (00:00 UTC of the first audit user's creation).`);
  p(
    `FK graph: ${state.fk.edges.length} edges (schema.prisma ∪ pg_constraint); only in DB: ${state.fk.onlyInDb.length}; only in schema: ${state.fk.onlyInSchema.length}; onDelete mismatches: ${state.fk.onDeleteMismatch.length}.`,
  );
  for (const x of [...state.fk.onlyInDb, ...state.fk.onlyInSchema, ...state.fk.onDeleteMismatch]) {
    p(`  ! ${x}`);
  }
  p();
  p('== Selection rules ==');
  p(`R1 tenant slug «${AUDIT_TENANT_SLUG}» whose name starts with «Audit», and every row scoped to it.`);
  p('R2 users: email local part has the plus tag «+audit-<tag>» AND name starts with the word «Audit».');
  p(`R3 rows in other tenants: ${NAMED_ROOTS.map((r) => `${r.table}.${r.column}${r.test === 'email' ? '(+audit- email)' : '(«Audit…»)'}`).join(', ')}.`);
  p(`R4 rows in other tenants whose ${[...CREATED_BY_COLUMNS].join('/')} (FK or plain text) is an R2 user.`);
  p('R3b stock_movements whose productName starts with «Audit» and whose product no longer exists.');
  p(`R6 SetNull children that are whole test records created on/after the audit day: ${[...SETNULL_FOLLOW].join(', ')}.`);
  p('R5 rows created on/after the audit day whose plain-text id column (no FK) points at a deleted row (e.g. stock movements of deleted products, procurement audit/idempotency receipts).');
  p('R7 stock movements of SURVIVING products selected by R4/R5 (created on/after the audit day): deleted, and -delta given back to the stock counter (owner L11 «Devolver el stock»).');
  p('Dependents: every Cascade/Restrict/NoAction FK child, transitively. SetNull children survive (column nulled).');
  p('A root is excluded (needs decision) if it would take a protected row: another tenant, non-audit user, global/system role, permission/system catalog, or a row of another tenant created before the audit day.');
  p();

  p(`== Roots to delete (${plan.roots.length}) ==`);
  const grouped = new Map();
  for (const r of plan.roots) {
    // Top-level records (R1–R3) one per line with name and id; the derived
    // R4–R6 roots grouped by rule and table.
    if (/^R[123]/.test(r.rule) && !(r.table === 'stock_movements')) {
      const extra = r.table === 'users' ? ` <${r.row.email}> ${membershipText(r.row.id)}` : '';
      p(`  [${r.rule}] ${r.table} ${pkText(r.table, r.row)} «${labelOf(r.row)}»${extra} (${scope(r.row)}; ${r.size - 1} dependent row(s))`);
      continue;
    }
    const k = `[${r.rule}] ${r.table}`;
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(r);
  }
  for (const [k, rows] of grouped) {
    const deps = rows.reduce((n, r) => n + r.size - 1, 0);
    p(`  ${k}: ${rows.length} row(s), ${deps} dependent row(s) [${[...new Set(rows.map((r) => scope(r.row)))].join(', ')}]`);
    for (let i = 0; i < rows.length; i += 3) {
      p(`      ${rows.slice(i, i + 3).map((r) => pkText(r.table, r.row)).join('  ')}`);
    }
  }
  p();

  p(`== Delete inventory per table (${plan.doomed.size} rows, ${plan.deleteByTable.size} tables) ==`);
  const rootKeys = new Set(plan.roots.map((r) => r.key));
  for (const table of [...plan.deleteByTable.keys()].sort()) {
    const rows = plan.deleteByTable.get(table);
    const byScope = new Map();
    for (const r of rows) byScope.set(scope(r.row), (byScope.get(scope(r.row)) ?? 0) + 1);
    const scopes = [...byScope].map(([s, n]) => `${s}: ${n}`).join(', ');
    p(`  ${table}: ${rows.length} (${scopes})`);
    const bare = [];
    for (const r of rows.sort((a, b) => a.key.localeCompare(b.key))) {
      const mark = rootKeys.has(r.key) ? 'root' : 'dep ';
      const label = labelOf(r.row);
      if (!label && mark === 'dep ') bare.push(r);
      else p(`    ${mark} ${pkText(table, r.row)} «${label}» [${scope(r.row)}]`);
    }
    // Unlabeled dependents (join rows, receipts…): ids only, several per line.
    for (let i = 0; i < bare.length; i += 3) {
      p(`    dep  ${bare.slice(i, i + 3).map((r) => pkText(table, r.row)).join('  ')}`);
    }
  }
  p();

  p(`== Delete order (children first) ==`);
  plan.steps.forEach((step, i) => {
    p(`  ${i + 1}. ${step.map((s) => `${s.table}(${s.keys.length})`).join(', ')}`);
  });
  p();

  p(`== Surviving rows whose FK would be set NULL (${plan.setNull.length}) ==`);
  for (const l of plan.setNull) {
    p(`  ${l.table} ${pkText(l.table, l.row)} «${labelOf(l.row)}» [${scope(l.row)}] ${l.edge.childCols.join(',')} → NULL (was ${l.edge.parent} ${l.edge.childCols.map((c) => l.row[c]).join(',')})`);
  }
  p();

  const st = plan.stock;
  const tenantOf = (id) => state.tenantSlug.get(id) ?? id;
  p(`== Stock restoration (R7; ${st.movements.length} kardex row(s) of surviving products, ${st.counters.length} counter(s)) ==`);
  p('  Model: PRODUCT_UNTRACKED → products.quantity; LOT → lots.quantity + products.quantity; VARIANT → variants.quantity. Each counter gets -Σdelta; stockVersion +1 as the journal writer does.');
  for (const m of [...st.movements].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
    const bucket = m.variantId ? ` variant ${m.variantId}` : m.lotId ? ` lot ${m.lotId}` : '';
    p(`  - ${m.id} ${m.createdAt.toISOString()} ${m.type} ${m.bucketKind}${bucket} «${m.productName}${m.variantLabel ? ` · ${m.variantLabel}` : ''}» delta ${m.delta} ${m.groupType} ${m.groupId} by «${m.actorDisplayName}» [${tenantOf(m.tenantId)}]`);
  }
  p('  Counters (current → new):');
  for (const c of st.counters) {
    p(`    ${c.table} ${c.id} «${c.label}» [${tenantOf(c.tenantId)}]: ${c.current} → ${c.next} (${c.adjust >= 0 ? '+' : ''}${c.adjust}; ${c.movementIds.length} movement(s))`);
  }
  const later = new Map();
  for (const m of state.stock.laterMovements) later.set(m.productId, (later.get(m.productId) ?? 0) + 1);
  p(`  Surviving kardex rows written after a removed one (their balanceAfter still includes the removed delta; not rewritten): ${state.stock.laterMovements.length}`);
  for (const [productId, n] of [...later].sort()) p(`    product ${productId}: ${n}`);
  p(`  Problems (any problem refuses --apply) (${st.problems.length}):`);
  for (const x of st.problems) p(`    STOP ${x}`);
  p();

  const mentions = nonAuditUserMentions(plan.deleteByTable, state.nonAuditUserIds);
  const userName = new Map(state.users.map((u) => [u.id, u.name]));
  p(`== Deleted rows that mention a non-audit user (review; ${mentions.length}) ==`);
  const mentionGroups = new Map();
  for (const m of mentions) {
    const k = `${m.table}.${m.column} = ${m.userId} «${userName.get(m.userId) ?? '?'}»`;
    if (!mentionGroups.has(k)) mentionGroups.set(k, []);
    mentionGroups.get(k).push(m);
  }
  for (const [k, rows] of [...mentionGroups].sort()) {
    p(`  ${k}: ${rows.length}`);
    for (const m of rows) p(`    ${pkText(m.table, m.row)} «${labelOf(m.row)}» [${scope(m.row)}]`);
  }
  p();

  p('== Excluded / needs decision ==');
  p(`-- Roots NOT deleted because they would take protected rows (${plan.excludedRoots.length}) --`);
  for (const r of plan.excludedRoots) {
    const extra = r.table === 'users' ? ` <${r.row.email}> ${membershipText(r.row.id)}` : '';
    p(`  [${r.rule}] ${r.table} ${pkText(r.table, r.row)} «${labelOf(r.row)}»${extra} (${scope(r.row)})`);
    for (const b of r.blockers.slice(0, 8)) {
      p(`      blocked by ${b.table} ${pkText(b.table, b.row)} «${labelOf(b.row)}» [${scope(b.row)}]: ${b.reason}`);
    }
    if (r.blockers.length > 8) p(`      … ${r.blockers.length - 8} more blocker(s)`);
  }
  const soft = state.softRefs.filter(
    (s) => !plan.doomed.has(state.rowKey(s.table, s.row)),
  );
  p(`-- Surviving rows that keep a deleted row's id in a plain-text column (no FK; would dangle) (${soft.length}) --`);
  const softByCol = new Map();
  for (const s of soft) {
    const k = `${s.table}.${s.column}`;
    if (!softByCol.has(k)) softByCol.set(k, []);
    softByCol.get(k).push(s);
  }
  for (const [k, rows] of [...softByCol].sort()) {
    p(`  ${k}: ${rows.length}`);
    for (const s of rows) {
      p(`    ${pkText(s.table, s.row)} «${labelOf(s.row)}» [${scope(s.row)}] — ${s.reason}`);
    }
  }
  const leftovers = state.auditText.filter((t) => {
    if (SYSTEM_STRING_TABLES.has(t.table)) return false;
    if (!state.schema.tables[t.table]) return false;
    return !plan.doomed.has(state.rowKey(t.table, t.row));
  });
  p(`-- Surviving rows whose text contains "audit" (not selected) (${leftovers.length}) --`);
  for (const t of leftovers) {
    const v = String(t.row[t.column]).replace(/\s+/g, ' ').slice(0, 70);
    p(`  ${t.table} ${pkText(t.table, t.row)} [${scope(t.row)}] ${t.column} = «${v}»`);
  }
  const system = new Map();
  for (const t of state.auditText) {
    if (SYSTEM_STRING_TABLES.has(t.table) || !state.schema.tables[t.table]) {
      const k = `${t.table}.${t.column}`;
      system.set(k, (system.get(k) ?? 0) + 1);
    }
  }
  p(`-- System strings containing "audit", never touched --`);
  for (const [k, n] of [...system].sort()) p(`  ${k}: ${n}`);
  p();
  const usersDel = plan.deleteByTable.get('users')?.length ?? 0;
  p(
    `${apply ? 'Deleted' : 'Would delete'}: ${plan.doomed.size} row(s) in ${plan.deleteByTable.size} table(s) (${usersDel} user(s), tenant ${plan.deleteByTable.has('tenants') ? AUDIT_TENANT_SLUG : 'none'}); ${plan.setNull.length} surviving row(s) nulled; ${plan.excludedRoots.length} root(s) need a decision; ${st.counters.length} stock counter(s) ${apply ? 'restored' : 'to restore'} (${st.movements.length} kardex row(s), ${st.problems.length} stock problem(s)).`,
  );
  console.log(out.join('\n'));
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

async function countTable(db, table) {
  const [r] = await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${q(table)}`);
  return r.n;
}

const COUNTER_TABLES = new Set(['products', 'variants', 'lots']);

async function readCounter(db, table, id) {
  const rows = await db.$queryRawUnsafe(
    `SELECT quantity::int AS quantity FROM ${q(table)} WHERE id = $1`,
    id,
  );
  return rows.length ? rows[0].quantity : null;
}

/**
 * Applies the planned counter adjustments (compare-and-set on the planned
 * current value) and checks every counter moved by exactly the planned delta
 * and the total equals -Σdelta of the removed kardex rows.
 */
async function applyStockRestore(tx, stock) {
  if (stock.problems.length) {
    throw new OpsError('STOCK_RESTORE_REFUSED', stock.problems.join('; '));
  }
  for (const c of stock.counters) {
    if (!COUNTER_TABLES.has(c.table)) throw new OpsError('STOCK_RESTORE_REFUSED', `table ${c.table}`);
    const rows = await tx.$queryRawUnsafe(
      `UPDATE ${q(c.table)}
          SET quantity = quantity + $1::int,
              "stockVersion" = "stockVersion" + $2::int,
              "updatedAt" = now()
        WHERE id = $3 AND "tenantId" = $4 AND quantity = $5::int
        RETURNING quantity::int AS quantity`,
      c.adjust,
      c.bumpVersion ? 1 : 0,
      c.id,
      c.tenantId,
      c.current,
    );
    if (rows.length !== 1 || rows[0].quantity !== c.next) {
      throw new OpsError(
        'COUNTER_MISMATCH',
        `${c.table} ${c.id}: planned ${c.current} → ${c.next}, updated ${rows.length} row(s)${rows.length ? ` to ${rows[0].quantity}` : ''} — rolled back`,
      );
    }
  }
  let applied = 0;
  for (const c of stock.counters) {
    const after = await readCounter(tx, c.table, c.id);
    if (after === null || after - c.current !== c.adjust) {
      throw new OpsError(
        'COUNTER_MISMATCH',
        `${c.table} ${c.id}: moved ${after === null ? 'n/a' : after - c.current}, planned ${c.adjust} — rolled back`,
      );
    }
    applied += after - c.current;
  }
  // Every removed movement counts once per counter it moved (LOT moves two).
  const expected = stock.movements.reduce(
    (s, m) => s - Number(m.delta) * (m.bucketKind === 'LOT' ? 2 : 1),
    0,
  );
  if (applied !== expected) {
    throw new OpsError('COUNTER_MISMATCH', `counters moved ${applied}, planned ${expected} — rolled back`);
  }
}

async function applyPlan(tx, state, plan) {
  if (plan.stock.problems.length) {
    throw new OpsError('STOCK_RESTORE_REFUSED', plan.stock.problems.join('; '));
  }
  const tables = [...plan.deleteByTable.keys()];
  const rowByKey = new Map();
  for (const rows of plan.deleteByTable.values()) for (const r of rows) rowByKey.set(r.key, r.row);
  const before = new Map();
  for (const t of tables) before.set(t, await countTable(tx, t));
  for (const step of plan.steps) {
    for (const { table, keys } of step) {
      const pk = state.schema.tables[table]?.pk?.length ? state.schema.tables[table].pk : ['id'];
      const tuples = keys.map((k) => pk.map((c) => valueKey(rowByKey.get(k)[c])));
      let deleted = 0;
      for (let i = 0; i < tuples.length; i += CHUNK) {
        const w = tupleWhere(pk, tuples.slice(i, i + CHUNK));
        deleted += await tx.$executeRawUnsafe(`DELETE FROM ${q(table)} WHERE ${w.sql}`, ...w.params);
      }
      // Fewer is legitimate when a broken Cascade cycle link already removed
      // planned rows; the per-table delta below is the exact check.
      if (deleted > keys.length) {
        throw new OpsError('COUNT_MISMATCH', `${table}: deleted ${deleted}, planned ${keys.length}`);
      }
    }
  }
  for (const t of tables) {
    const after = await countTable(tx, t);
    const planned = plan.deleteByTable.get(t).length;
    if (before.get(t) - after !== planned) {
      throw new OpsError(
        'COUNT_MISMATCH',
        `${t}: lost ${before.get(t) - after} row(s), planned ${planned} — rolled back`,
      );
    }
  }
  await applyStockRestore(tx, plan.stock);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const appRoot = process.cwd();
  const appRequire = createRequire(path.join(appRoot, 'package.json'));
  const { PrismaClient } = appRequire('@prisma/client');
  // Constructing the client loads the app's env file into process.env when
  // DATABASE_URL is not already set; the guard runs before any query.
  const prisma = new PrismaClient();
  try {
    const target = assertSafeTarget({
      databaseUrl: process.env.DATABASE_URL,
      nodeEnv: process.env.NODE_ENV,
    });
    const schemaText = fs.readFileSync(path.join(appRoot, 'prisma', 'schema.prisma'), 'utf8');
    if (!args.apply) {
      const state = await readState(prisma, schemaText);
      const plan = buildPlan(state);
      printReport(state, plan, { apply: false, target });
      if (plan.stock.problems.length) {
        console.error(`REFUSED: ${plan.stock.problems.length} stock problem(s); --apply would stop.`);
        process.exitCode = 1;
      }
      return;
    }
    await prisma.$transaction(
      async (tx) => {
        const state = await readState(tx, schemaText);
        const plan = buildPlan(state);
        await applyPlan(tx, state, plan);
        printReport(state, plan, { apply: true, target });
      },
      { maxWait: 10_000, timeout: 600_000, isolationLevel: 'Serializable' },
    );
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = {
  AUDIT_EMAIL_RE,
  AUDIT_NAME_RE,
  NAMED_ROOTS,
  OpsError,
  applyStockRestore,
  assertSafeTarget,
  collectClosure,
  deletionSteps,
  classifySoftRef,
  followSetNull,
  nonAuditUserMentions,
  auditDayStart,
  isAuditEmail,
  isAuditName,
  isAuditUser,
  labelOf,
  makeProtection,
  makeRowKey,
  matchesNamedRoot,
  parseArgs,
  parsePrismaSchema,
  planPurge,
  planStockRestore,
  reconcileEdges,
  survivingProductMovements,
  tupleWhere,
};

if (require.main === module) {
  // No process.exit(): it can truncate a long report written to a pipe.
  main().catch((err) => {
    const code = err?.code ?? err?.name ?? 'ERROR';
    console.error(`FAILED ${code}: ${String(err?.message ?? err).slice(0, 4000)}`);
    process.exitCode = 1;
  });
}
