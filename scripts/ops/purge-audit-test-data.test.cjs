// Offline: `node --test scripts/ops/purge-audit-test-data.test.cjs`
// (safety guard, selection predicates, schema parsing, closure and planning;
// no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyStockRestore,
  assertSafeTarget,
  auditDayStart,
  classifySoftRef,
  collectClosure,
  deletionSteps,
  followSetNull,
  isAuditEmail,
  isAuditName,
  isAuditUser,
  makeProtection,
  makeRowKey,
  matchesNamedRoot,
  nonAuditUserMentions,
  parseArgs,
  parsePrismaSchema,
  planPurge,
  planStockRestore,
  reconcileEdges,
  survivingProductMovements,
  tupleWhere,
} = require('./purge-audit-test-data.cjs');

// --------------------------------------------------------------------------
// Arguments and safety guard
// --------------------------------------------------------------------------

test('parseArgs: dry run by default, --apply opt-in, unknown flags rejected', () => {
  assert.deepEqual(parseArgs([]), { apply: false, help: false });
  assert.deepEqual(parseArgs(['--apply']), { apply: true, help: false });
  assert.throws(() => parseArgs(['--force']), { code: 'BAD_ARGS' });
  assert.throws(() => parseArgs(['--apply=yes']), { code: 'BAD_ARGS' });
});

test('assertSafeTarget: accepts localhost and 127.0.0.1 outside production, never echoes credentials', () => {
  const t1 = assertSafeTarget({
    databaseUrl: 'postgresql://u:secret@localhost:5434/nest-practice?schema=public',
    nodeEnv: 'development',
  });
  assert.equal(t1, 'localhost:5434/nest-practice');
  assert.ok(!t1.includes('secret'));
  assert.equal(
    assertSafeTarget({ databaseUrl: 'postgresql://u:p@127.0.0.1/db', nodeEnv: undefined }),
    '127.0.0.1:5432/db',
  );
});

test('assertSafeTarget: refuses remote hosts, production and a host query override', () => {
  for (const databaseUrl of [
    'postgresql://u:p@db.example.com:5432/app',
    'postgresql://u:p@10.0.0.5:5432/app',
    'postgresql://u:p@localhost.evil.com/app',
    'postgresql://u:p@localhost/app?host=prod-db.internal',
  ]) {
    assert.throws(() => assertSafeTarget({ databaseUrl, nodeEnv: 'development' }), {
      code: 'REFUSED',
    });
  }
  for (const nodeEnv of ['production', ' Production ', 'prod']) {
    assert.throws(
      () => assertSafeTarget({ databaseUrl: 'postgresql://u:p@localhost/app', nodeEnv }),
      { code: 'REFUSED' },
    );
  }
  assert.throws(() => assertSafeTarget({ databaseUrl: '', nodeEnv: 'dev' }), {
    code: 'ENV_MISSING',
  });
  assert.throws(() => assertSafeTarget({ databaseUrl: 'not a url', nodeEnv: 'dev' }), {
    code: 'ENV_INVALID',
  });
});

// --------------------------------------------------------------------------
// Selection predicates
// --------------------------------------------------------------------------

test('audit users need the «+audit-» plus tag AND a name starting with the word «Audit»', () => {
  assert.equal(isAuditUser({ email: 'owner+audit-caja-1@gmail.com', name: 'Audit Cajero' }), true);
  assert.equal(isAuditUser({ email: 'OWNER+AUDIT-roles-6@gmail.com', name: 'audit multirol' }), true);
  // The owner's own account and look-alikes are never selected.
  assert.equal(isAuditUser({ email: 'owner@gmail.com', name: 'Super Admin' }), false);
  assert.equal(isAuditUser({ email: 'owner+audit-caja-1@gmail.com', name: 'Cajero Real' }), false);
  assert.equal(isAuditUser({ email: 'audit@gmail.com', name: 'Audit Cajero' }), false);
  assert.equal(isAuditUser({ email: 'owner+auditoria@gmail.com', name: 'Audit X' }), false);
});

test('isAuditName matches the word «Audit» at the start only (system strings excluded)', () => {
  for (const v of ['Audit Producto 1', 'audit: nota', 'AUDIT-PROD-1', ' Audit Caja A']) {
    assert.equal(isAuditName(v), true, v);
  }
  for (const v of [
    'Auditoría',
    'Calle Auditoría 1',
    'CashSessionAudit',
    'read:CashSessionAudit',
    'UX Audit (dev)',
    'sale_manual_price_audit',
    null,
  ]) {
    assert.equal(isAuditName(v), false, String(v));
  }
  assert.equal(isAuditEmail('a+audit-smoke-1@x.com'), true);
  assert.equal(isAuditEmail('a+audit-smoke-1@x.com extra'), false);
});

test('matchesNamedRoot: only the configured display/email columns of top-level tables', () => {
  assert.equal(matchesNamedRoot('products', { name: 'Audit Producto 2' }), true);
  assert.equal(matchesNamedRoot('products', { name: 'Auditoría de stock' }), false);
  assert.equal(matchesNamedRoot('customers', { firstName: 'Ana', email: 'o+audit-x-1@g.com' }), true);
  assert.equal(matchesNamedRoot('roles', { name: 'Audit Rol Cajero Caja' }), true);
  assert.equal(matchesNamedRoot('permissions', { subject: 'Audit' }), false);
  assert.equal(matchesNamedRoot('sale_items', { productName: 'Audit Producto 1' }), false);
});

// --------------------------------------------------------------------------
// Schema → FK graph
// --------------------------------------------------------------------------

const SCHEMA = `
model Tenant {
  id    String @id
  slug  String @unique
  roles Role[]
  @@map("tenants")
}
model Role {
  id       String  @id
  tenantId String? // optional: default SetNull
  name     String
  tenant   Tenant? @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  perms    RolePermission[]
  @@map("roles")
}
model RolePermission {
  id     String @id
  roleId String @map("role_id")
  role   Role   @relation(fields: [roleId], references: [id])
  @@map("role_permissions")
}
model Line {
  tenantId String
  orderId  String
  lineId   String
  order    Order  @relation(fields: [tenantId, orderId], references: [tenantId, id], onDelete: Cascade, map: "x")
  @@id([tenantId, orderId, lineId], map: "pk")
  @@map("lines")
}
model Order {
  id       String  @id
  tenantId String
  noteBy   String?
  author   Tenant? @relation("OrderAuthor", fields: [noteBy], references: [id])
  lines    Line[]
  @@map("orders")
}
`;

test('parsePrismaSchema: tables, @map columns, composite keys and default onDelete', () => {
  const { tables, edges } = parsePrismaSchema(SCHEMA);
  assert.deepEqual(tables.lines.pk, ['tenantId', 'orderId', 'lineId']);
  assert.deepEqual(tables.role_permissions.columns, ['id', 'role_id']);
  const byRel = Object.fromEntries(edges.map((e) => [e.relation, e]));
  assert.deepEqual(
    {
      child: byRel['Role.tenant'].child,
      parent: byRel['Role.tenant'].parent,
      onDelete: byRel['Role.tenant'].onDelete,
    },
    { child: 'roles', parent: 'tenants', onDelete: 'Cascade' },
  );
  assert.deepEqual(byRel['RolePermission.role'].childCols, ['role_id']);
  assert.equal(byRel['RolePermission.role'].onDelete, 'Restrict'); // required → Restrict
  assert.equal(byRel['Order.author'].onDelete, 'SetNull'); // optional → SetNull
  assert.deepEqual(byRel['Line.order'].childCols, ['tenantId', 'orderId']);
  assert.deepEqual(byRel['Line.order'].parentCols, ['tenantId', 'id']);
});

test('parsePrismaSchema parses the real schema: every table has a primary key', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const text = fs.readFileSync(path.join(__dirname, '..', '..', 'prisma', 'schema.prisma'), 'utf8');
  const { tables, edges } = parsePrismaSchema(text);
  assert.ok(Object.keys(tables).length > 100);
  assert.deepEqual(
    Object.entries(tables)
      .filter(([, t]) => !t.pk.length)
      .map(([n]) => n),
    [],
  );
  const membership = edges.find((e) => e.relation === 'TenantMembership.user');
  assert.equal(membership.onDelete, 'Cascade');
  const sale = edges.find((e) => e.relation === 'Sale.customer');
  assert.equal(sale.onDelete, 'SetNull');
});

test('reconcileEdges: database wins on onDelete and DB-only FKs are added', () => {
  const schemaEdges = [
    { child: 'a', childCols: ['b_id'], parent: 'b', parentCols: ['id'], onDelete: 'Restrict', relation: 'A.b' },
    { child: 'a', childCols: ['x'], parent: 'c', parentCols: ['id'], onDelete: 'Cascade', relation: 'A.c' },
  ];
  const r = reconcileEdges(schemaEdges, [
    { name: 'fk1', child: 'a', childCols: ['b_id'], parent: 'b', parentCols: ['id'], confdeltype: 'c' },
    { name: 'fk2', child: 'd', childCols: ['a_id'], parent: 'a', parentCols: ['id'], confdeltype: 'a' },
  ]);
  assert.equal(r.edges.find((e) => e.relation === 'A.b').onDelete, 'Cascade');
  assert.equal(r.edges.find((e) => e.relation === 'db:fk2').onDelete, 'NoAction');
  assert.equal(r.onlyInDb.length, 1);
  assert.deepEqual(r.onlyInSchema, ['a(x)->c(id)']);
  assert.equal(r.onDeleteMismatch.length, 1);
});

test('tupleWhere: parameterized, text-cast and composite-aware', () => {
  assert.deepEqual(tupleWhere(['id'], [['1'], ['2']]), {
    sql: '"id"::text = ANY($1::text[])',
    params: [['1', '2']],
  });
  const w = tupleWhere(['tenantId', 'id'], [['t', '1']]);
  assert.equal(w.sql, '("tenantId"::text, "id"::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))');
  assert.deepEqual(w.params, [['t'], ['1']]);
});

// --------------------------------------------------------------------------
// Closure and planning on an in-memory database
// --------------------------------------------------------------------------

const T_AUDIT = 't-audit';
const T_CENTRO = 't-centro';
const DAY = new Date('2026-12-05T00:00:00Z');
const AFTER = new Date('2026-12-05T15:00:00Z');
const BEFORE = new Date('2026-11-01T00:00:00Z');

function fakeDb(data) {
  return async (edge, tuples) => {
    const wanted = new Set(tuples.map((t) => JSON.stringify(t)));
    return (data[edge.child] ?? []).filter((row) =>
      wanted.has(JSON.stringify(edge.childCols.map((c) => (row[c] === null ? null : String(row[c]))))),
    );
  };
}

const E = (child, childCols, parent, onDelete, parentCols = ['id']) => ({
  child,
  childCols,
  parent,
  parentCols,
  onDelete,
  relation: `${child}.${childCols.join(',')}`,
});

const EDGES = [
  E('roles', ['tenantId'], 'tenants', 'Cascade'),
  E('role_permissions', ['roleId'], 'roles', 'Cascade'),
  E('tenant_memberships', ['userId'], 'users', 'Cascade'),
  E('tenant_memberships', ['roleId'], 'roles', 'Cascade'),
  E('sales', ['userId'], 'users', 'Restrict'),
  E('sales', ['customerId'], 'customers', 'SetNull'),
  E('sale_items', ['tenantId', 'saleId'], 'sales', 'Cascade', ['tenantId', 'id']),
];

const DATA = {
  tenants: [{ id: T_AUDIT, slug: 'audit-sucursal', name: 'Audit Sucursal' }],
  users: [
    { id: 'u-audit', email: 'o+audit-caja-1@g.com', name: 'Audit Cajero' },
    { id: 'u-old', email: 'o+audit-old-1@g.com', name: 'Audit Viejo' },
  ],
  roles: [
    { id: 'r-audit-tenant', tenantId: T_AUDIT, name: 'Cashier', isSystem: true, createdAt: AFTER },
    { id: 'r-centro-audit', tenantId: T_CENTRO, name: 'Audit Rol', isSystem: false, createdAt: AFTER },
  ],
  role_permissions: [
    { id: 'rp1', roleId: 'r-audit-tenant' },
    { id: 'rp2', roleId: 'r-centro-audit' },
  ],
  tenant_memberships: [
    { id: 'm1', userId: 'u-audit', roleId: 'r-centro-audit', tenantId: T_CENTRO, createdAt: AFTER },
    { id: 'm-real', userId: 'u-real', roleId: 'r-centro-audit', tenantId: T_CENTRO, createdAt: AFTER },
  ],
  sales: [
    { id: 's1', tenantId: T_CENTRO, userId: 'u-audit', customerId: null, createdAt: AFTER },
    // A real sale from before the audit day, by a user that matches the pattern.
    { id: 's-old', tenantId: T_CENTRO, userId: 'u-old', customerId: null, createdAt: BEFORE },
    { id: 's-real', tenantId: T_CENTRO, userId: 'u-real', customerId: 'c-audit', createdAt: AFTER },
  ],
  sale_items: [{ id: 'i1', tenantId: T_CENTRO, saleId: 's1' }],
};

const TABLES = {
  tenants: { pk: ['id'] },
  users: { pk: ['id'] },
  roles: { pk: ['id'] },
  role_permissions: { pk: ['id'] },
  tenant_memberships: { pk: ['id'] },
  sales: { pk: ['id'] },
  sale_items: { pk: ['id'] },
  customers: { pk: ['id'] },
};

async function plan(seeds) {
  const rowKey = makeRowKey(TABLES);
  const closure = await collectClosure({
    edges: EDGES,
    rowKey,
    seeds,
    fetchReferencing: fakeDb(DATA),
  });
  const protect = makeProtection({
    auditTenantId: T_AUDIT,
    windowStart: DAY,
    auditUserIds: new Set(['u-audit', 'u-old']),
  });
  return { closure, result: planPurge({ closure, seeds, rowKey, protect }) };
}

test('closure follows Cascade/Restrict children transitively (composite FK included) and keeps SetNull apart', async () => {
  const { closure } = await plan([
    { table: 'users', row: DATA.users[0], rule: 'R2' },
    { table: 'customers', row: { id: 'c-audit', tenantId: T_CENTRO, firstName: 'Audit Cliente' }, rule: 'R3' },
  ]);
  const keys = [...closure.nodes.keys()].sort();
  assert.deepEqual(keys, [
    'customers:c-audit',
    'sale_items:i1',
    'sales:s1',
    'tenant_memberships:m1',
    'users:u-audit',
  ]);
  assert.deepEqual(
    closure.nullLinks.map((l) => [l.childKey, l.edge.childCols[0]]),
    [['sales:s-real', 'customerId']],
  );
});

test('planPurge: clean roots go with their dependents; SetNull children survive and are listed', async () => {
  const { result } = await plan([
    { table: 'tenants', row: DATA.tenants[0], rule: 'R1' },
    { table: 'users', row: DATA.users[0], rule: 'R2' },
    { table: 'customers', row: { id: 'c-audit', tenantId: T_CENTRO }, rule: 'R3' },
  ]);
  assert.equal(result.excludedRoots.length, 0);
  assert.deepEqual([...result.doomed].sort(), [
    'customers:c-audit',
    'role_permissions:rp1',
    'roles:r-audit-tenant',
    'sale_items:i1',
    'sales:s1',
    'tenant_memberships:m1',
    'tenants:t-audit',
    'users:u-audit',
  ]);
  assert.deepEqual(result.setNull.map((l) => l.childKey), ['sales:s-real']);
});

test('planPurge: a root that would take a row of another tenant created before the audit day needs a decision', async () => {
  const { result } = await plan([
    { table: 'users', row: DATA.users[1], rule: 'R2' },
    { table: 'users', row: DATA.users[0], rule: 'R2' },
  ]);
  assert.deepEqual(result.roots.map((r) => r.row.id), ['u-audit']);
  assert.equal(result.excludedRoots.length, 1);
  const [ex] = result.excludedRoots;
  assert.equal(ex.row.id, 'u-old');
  assert.deepEqual(
    ex.blockers.map((b) => [b.key, b.reason.replace(/created .*, /, 'created …, ')]),
    [['sales:s-old', 'created …, before the audit day']],
  );
  assert.ok(!result.doomed.has('users:u-old'));
  assert.ok(!result.doomed.has('sales:s-old'));
});

test('makeProtection: other tenants, non-audit users, permissions, global and foreign system roles are protected', () => {
  const protect = makeProtection({
    auditTenantId: T_AUDIT,
    windowStart: DAY,
    auditUserIds: new Set(['u-audit']),
  });
  assert.match(protect('tenants', { id: T_CENTRO }), /another tenant/);
  assert.equal(protect('tenants', { id: T_AUDIT }), null);
  assert.match(protect('users', { id: 'u-real' }), /not an audit user/);
  assert.equal(protect('users', { id: 'u-audit' }), null);
  assert.match(protect('permissions', { id: 'p', subject: 'CashSessionAudit' }), /system table/);
  assert.match(protect('roles', { id: 'r', tenantId: null }), /global role/);
  assert.match(protect('roles', { id: 'r', tenantId: T_CENTRO, isSystem: true, createdAt: AFTER }), /system role/);
  assert.equal(protect('roles', { id: 'r', tenantId: T_AUDIT, isSystem: true, createdAt: BEFORE }), null);
  assert.match(protect('sales', { id: 's', tenantId: T_CENTRO, createdAt: BEFORE }), /before the audit day/);
  assert.equal(protect('sales', { id: 's', tenantId: T_CENTRO, createdAt: AFTER }), null);
});

test('nonAuditUserMentions lists deleted rows that carry another user id (for review)', () => {
  const del = new Map([
    ['cash_closings', [{ key: 'cash_closings:c1', row: { id: 'c1', closedByUserId: 'u-admin' } }]],
    ['sales', [{ key: 'sales:s1', row: { id: 's1', userId: 'u-audit' } }]],
  ]);
  assert.deepEqual(
    nonAuditUserMentions(del, new Set(['u-admin'])).map((m) => [m.table, m.column]),
    [['cash_closings', 'closedByUserId']],
  );
});

// --------------------------------------------------------------------------
// Delete order
// --------------------------------------------------------------------------

test('deletionSteps: children first, and table cycles that are acyclic per row are layered', () => {
  // session A → handover H (sourceSession A) → session B (openingHandover H)
  const rowTable = new Map([
    ['cash_sessions:A', 'cash_sessions'],
    ['cash_handovers:H', 'cash_handovers'],
    ['cash_sessions:B', 'cash_sessions'],
    ['cash_registers:R', 'cash_registers'],
  ]);
  const links = [
    { parentKey: 'cash_sessions:A', childKey: 'cash_handovers:H', onDelete: 'Restrict' },
    { parentKey: 'cash_handovers:H', childKey: 'cash_sessions:B', onDelete: 'Restrict' },
    { parentKey: 'cash_registers:R', childKey: 'cash_sessions:A', onDelete: 'Restrict' },
    { parentKey: 'cash_registers:R', childKey: 'cash_sessions:B', onDelete: 'Restrict' },
  ];
  const steps = deletionSteps(rowTable, links).map((s) =>
    s.map((x) => `${x.table}:${x.keys.length}`),
  );
  assert.deepEqual(steps, [
    ['cash_sessions:1'], // B
    ['cash_handovers:1'], // H
    ['cash_sessions:1'], // A
    ['cash_registers:1'], // R
  ]);
});

test('deletionSteps: a Cascade link inside a real row cycle is broken; a Restrict-only cycle is refused', () => {
  const rowTable = new Map([
    ['sales:S', 'sales'],
    ['shipping_quotes:Q', 'shipping_quotes'],
  ]);
  const steps = deletionSteps(rowTable, [
    { parentKey: 'shipping_quotes:Q', childKey: 'sales:S', onDelete: 'NoAction' },
    { parentKey: 'sales:S', childKey: 'shipping_quotes:Q', onDelete: 'Cascade' },
  ]);
  assert.deepEqual(steps.map((s) => s.map((x) => x.table)), [['sales'], ['shipping_quotes']]);
  assert.throws(
    () =>
      deletionSteps(rowTable, [
        { parentKey: 'shipping_quotes:Q', childKey: 'sales:S', onDelete: 'Restrict' },
        { parentKey: 'sales:S', childKey: 'shipping_quotes:Q', onDelete: 'Restrict' },
      ]),
    { code: 'FK_CYCLE' },
  );
  // Self references never block (one DELETE per table covers them).
  assert.equal(
    deletionSteps(new Map([['c:1', 'c']]), [{ parentKey: 'c:1', childKey: 'c:1', onDelete: 'Restrict' }]).length,
    1,
  );
});

// --------------------------------------------------------------------------
// Plain-text references (R4/R5) and followed SetNull children (R6)
// --------------------------------------------------------------------------

test('classifySoftRef: rows of the audit day follow (kardex of surviving products too, with stock restored); older rows need a decision', () => {
  const ctx = {
    auditTenantId: T_AUDIT,
    windowStart: DAY,
    auditUserIds: new Set(['u-audit']),
    deletedIds: new Map([
      ['u-audit', 'users'],
      ['p-audit', 'products'],
      ['s1', 'sales'],
    ]),
  };
  assert.deepEqual(
    classifySoftRef('shipments', 'createdByUserId', { id: 'x', tenantId: T_CENTRO, createdByUserId: 'u-audit', createdAt: AFTER }, ctx),
    { seed: true, rule: 'R4 createdByUserId = audit user (no FK)' },
  );
  assert.equal(
    classifySoftRef('outbox_events', 'aggregateId', { id: 'o', tenantId: T_CENTRO, aggregateId: 's1', createdAt: AFTER }, ctx).rule,
    'R5 aggregateId → deleted sales (no FK)',
  );
  const old = classifySoftRef('delivery_zones', 'approvedById', { id: 'z', tenantId: T_CENTRO, approvedById: 'u-audit', createdAt: BEFORE }, ctx);
  assert.equal(old.seed, false);
  assert.match(old.reason, /before the audit day/);
  const kardex = classifySoftRef(
    'stock_movements',
    'actorId',
    { id: 'm', tenantId: T_CENTRO, productId: 'p-real', actorId: 'u-audit', delta: -2, createdAt: AFTER },
    ctx,
  );
  // Owner (L11): «Devolver el stock» — deleted and its delta given back.
  assert.equal(kardex.seed, true);
  assert.match(kardex.rule, /^R7 actorId → deleted users .*stock restored/);
  const oldKardex = classifySoftRef(
    'stock_movements',
    'groupId',
    { id: 'm0', tenantId: T_CENTRO, productId: 'p-real', groupId: 's1', delta: -1, createdAt: BEFORE },
    ctx,
  );
  assert.equal(oldKardex.seed, false);
  assert.match(oldKardex.reason, /before the audit day/);
  assert.equal(
    classifySoftRef('stock_movements', 'productId', { id: 'm2', tenantId: T_CENTRO, productId: 'p-audit', createdAt: AFTER }, ctx).seed,
    true,
  );
});

// --------------------------------------------------------------------------
// Stock restoration (owner L11: «Devolver el stock»)
// --------------------------------------------------------------------------

const mv = (id, bucketKind, delta, extra = {}) => ({
  id,
  tenantId: T_CENTRO,
  productId: 'p1',
  variantId: null,
  lotId: null,
  bucketKind,
  delta,
  type: 'SALE',
  groupId: 's1',
  ...extra,
});
const STOCK = {
  products: [
    { id: 'p1', tenantId: T_CENTRO, name: 'Croqueta', quantity: 10, useStock: true, hasVariants: false },
    { id: 'p2', tenantId: T_CENTRO, name: 'Collar', quantity: 0, useStock: true, hasVariants: true },
    { id: 'p3', tenantId: T_CENTRO, name: 'Vacuna', quantity: 5, useStock: true, hasVariants: false },
  ],
  variants: [{ id: 'v1', productId: 'p2', tenantId: T_CENTRO, name: 'Rojo', quantity: 3 }],
  lots: [{ id: 'l1', productId: 'p3', tenantId: T_CENTRO, lotNumber: 'A1', quantity: 2 }],
};

test('survivingProductMovements: kardex rows in the delete set whose product is not deleted', () => {
  const del = new Map([
    ['products', [{ key: 'products:p-audit', row: { id: 'p-audit' } }]],
    [
      'stock_movements',
      [
        { key: 'stock_movements:a', row: { id: 'a', productId: 'p-audit' } },
        { key: 'stock_movements:b', row: { id: 'b', productId: 'p1' } },
      ],
    ],
  ]);
  assert.deepEqual(survivingProductMovements(del).map((m) => m.id), ['b']);
  // R3b kardex of a product the audit already deleted: no counter to restore.
  assert.deepEqual(survivingProductMovements(del, new Set(['p2'])).map((m) => m.id), []);
  assert.deepEqual(survivingProductMovements(del, new Set(['p1'])).map((m) => m.id), ['b']);
  assert.deepEqual(survivingProductMovements(new Map()), []);
});

test('planStockRestore: sums -delta per counter (untracked product, variant, lot + its product)', () => {
  const r = planStockRestore({
    movements: [
      mv('m1', 'PRODUCT_UNTRACKED', -2),
      mv('m2', 'PRODUCT_UNTRACKED', -1),
      mv('m3', 'PRODUCT_UNTRACKED', 1, { type: 'SALE_CANCELLATION' }),
      mv('m4', 'VARIANT', -2, { productId: 'p2', variantId: 'v1' }),
      mv('m5', 'LOT', -1, { productId: 'p3', lotId: 'l1' }),
    ],
    ...STOCK,
  });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(
    r.counters.map((c) => [c.table, c.id, c.current, c.adjust, c.next, c.movementIds.length]),
    [
      ['lots', 'l1', 2, 1, 3, 1],
      ['products', 'p1', 10, 2, 12, 3],
      ['products', 'p3', 5, 1, 6, 1],
      ['variants', 'v1', 3, 2, 5, 1],
    ],
  );
  // A variant movement never touches the product counter (the writer leaves it).
  assert.ok(!r.counters.some((c) => c.id === 'p2'));
});

test('planStockRestore: a counter that would go negative is a problem, never clamped', () => {
  const r = planStockRestore({
    movements: [
      mv('m1', 'PRODUCT_UNTRACKED', 15, { type: 'ADJUSTMENT' }),
      mv('m2', 'VARIANT', 4, { productId: 'p2', variantId: 'v1', type: 'ADJUSTMENT' }),
    ],
    ...STOCK,
  });
  assert.equal(r.problems.length, 2);
  assert.match(r.problems.join('\n'), /products p1 .*10 → -5/);
  assert.match(r.problems.join('\n'), /variants v1 .*3 → -1/);
  // The untracked portion (quantity minus lots) is guarded too.
  const u = planStockRestore({
    movements: [mv('m1', 'PRODUCT_UNTRACKED', 4, { productId: 'p3', type: 'ADJUSTMENT' })],
    ...STOCK,
  });
  assert.match(u.problems.join('\n'), /untracked .*p3.*3 → -1/);
});

test('planStockRestore: a missing bucket or a non-counter shape stops instead of guessing', () => {
  const r = planStockRestore({
    movements: [
      mv('m1', 'VARIANT', -1, { productId: 'p2', variantId: 'v-gone' }),
      mv('m2', 'LOT', -1, { productId: 'p3', lotId: 'l-gone' }),
      mv('m3', 'PRODUCT_UNTRACKED', -1, { productId: 'p-gone' }),
      mv('m4', 'PRODUCT_UNTRACKED', -1, { productId: 'p2' }), // product now has variants
      mv('m5', 'WAREHOUSE', -1),
      mv('m6', 'VARIANT', -1, { productId: 'p1', variantId: 'v1' }), // variant of another product
    ],
    ...STOCK,
  });
  assert.deepEqual(r.counters, []);
  assert.equal(r.problems.length, 6);
  const untracked = planStockRestore({
    movements: [mv('m1', 'PRODUCT_UNTRACKED', -1)],
    ...STOCK,
    products: [{ ...STOCK.products[0], useStock: false }],
  });
  assert.match(untracked.problems[0], /does not track stock/);
});

function fakeCounterTx(quantities, { drift = 0 } = {}) {
  const updates = [];
  return {
    updates,
    async $queryRawUnsafe(sql, ...params) {
      if (sql.trim().startsWith('UPDATE')) {
        const [adjust, , id, , expected] = params;
        updates.push({ id, adjust });
        if (quantities.get(id) !== expected) return [];
        quantities.set(id, quantities.get(id) + adjust + drift);
        return [{ quantity: quantities.get(id) - drift }];
      }
      return [{ quantity: quantities.get(params[0]) }];
    },
  };
}

test('applyStockRestore: compare-and-set per counter and applied deltas must equal the planned ones', async () => {
  const stock = {
    movements: [mv('m1', 'PRODUCT_UNTRACKED', -2), mv('m5', 'LOT', -1, { productId: 'p3', lotId: 'l1' })],
    ...planStockRestore({
      movements: [mv('m1', 'PRODUCT_UNTRACKED', -2), mv('m5', 'LOT', -1, { productId: 'p3', lotId: 'l1' })],
      ...STOCK,
    }),
  };
  const ok = new Map([['p1', 10], ['p3', 5], ['l1', 2]]);
  await applyStockRestore(fakeCounterTx(ok), stock);
  assert.deepEqual([...ok], [['p1', 12], ['p3', 6], ['l1', 3]]);
  // The counter changed since the plan: nothing matches the compare-and-set.
  await assert.rejects(applyStockRestore(fakeCounterTx(new Map([['p1', 9], ['p3', 5], ['l1', 2]])), stock), {
    code: 'COUNTER_MISMATCH',
  });
  // Something else moved the counter inside the transaction.
  await assert.rejects(
    applyStockRestore(fakeCounterTx(new Map([['p1', 10], ['p3', 5], ['l1', 2]]), { drift: 1 }), stock),
    { code: 'COUNTER_MISMATCH' },
  );
  // Planned problems refuse before any write.
  const tx = fakeCounterTx(new Map());
  await assert.rejects(applyStockRestore(tx, { ...stock, problems: ['x'] }), { code: 'STOCK_RESTORE_REFUSED' });
  assert.equal(tx.updates.length, 0);
});

test('followSetNull: only whole test records of the audit day', () => {
  const ctx = { auditTenantId: T_AUDIT, windowStart: DAY };
  assert.match(followSetNull('quotations', ['customerId'], { createdAt: AFTER }, ctx), /^R6 quotations.customerId/);
  assert.equal(followSetNull('quotations', ['customerId'], { createdAt: BEFORE }, ctx), null);
  assert.equal(followSetNull('quotation_items', ['promotionId'], { createdAt: AFTER }, ctx), null);
});

test('auditDayStart: 00:00 UTC of the first audit user', () => {
  assert.equal(
    auditDayStart([
      { createdAt: new Date('2026-12-05T16:01:39Z') },
      { createdAt: new Date('2026-12-05T14:46:28Z') },
    ]).toISOString(),
    '2026-12-05T00:00:00.000Z',
  );
  assert.equal(auditDayStart([]), null);
});
