// Offline: `node --test scripts/ops/grant-audit-wave1-permissions.test.cjs`
// (pure planning part; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ROLE_GRANTS,
  OBSOLETE_GRANTS,
  DEFAULT_ROLES,
  parseArgs,
  planGrants,
} = require('./grant-audit-wave1-permissions.cjs');

const all = [
  ...Object.values(ROLE_GRANTS).flat(),
  ...DEFAULT_ROLES.flatMap((r) => r.grants),
  ...OBSOLETE_GRANTS,
];
const idOf = (p) => `perm-${p.subject}-${p.action}`;
const permissions = [
  ...new Map(all.map((p) => [idOf(p), { id: idOf(p), ...p }])).values(),
];
const role = (name, held = [], isSystem = false) => ({
  id: `r-${name}`,
  name,
  isSystem,
  permissionIds: held,
});
const tenant = (slug, roles) => ({ id: `t-${slug}`, slug, roles });

test('grants the wave-1 deltas, matching role names case-insensitively', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [role('Manager'), role('Cashier'), role('vendedor')]),
    ],
    permissions,
  });
  const [centro] = plan.tenants;
  const byRole = Object.fromEntries(centro.roles.map((r) => [r.role, r]));
  assert.equal(byRole.Manager.add.length, ROLE_GRANTS.Manager.length);
  assert.equal(byRole.Cashier.add.length, ROLE_GRANTS.Cashier.length);
  assert.ok(
    byRole.Cashier.add.some(
      (r) => r.subject === 'SaleComment' && r.action === 'create',
    ),
  );
  assert.ok(byRole.Manager.add.some((r) => r.subject === 'Analytics'));
  // D3 — product cost and margins: Manager only.
  assert.ok(
    byRole.Manager.add.some(
      (r) => r.subject === 'ProductCost' && r.action === 'read',
    ),
  );
  assert.ok(!byRole.Cashier.add.some((r) => r.subject === 'ProductCost'));
  assert.deepEqual(
    byRole.vendedor.add.map((r) => `${r.action}:${r.subject}`),
    ['create:Sale', 'update:Sale'],
  );
  assert.deepEqual(centro.createRoles, []);
});

test('is idempotent: held grants are reported, not re-added', () => {
  const held = ROLE_GRANTS.Cashier.map(idOf);
  const plan = planGrants({
    tenants: [tenant('centro', [role('Cashier', held, true)])],
    permissions,
  });
  const [cashier] = plan.tenants[0].roles;
  assert.equal(cashier.add.length, 0);
  assert.equal(cashier.alreadyHeld.length, held.length);
  assert.equal(plan.totals.add, 0);
  assert.equal(plan.totals.markSystem, 0);
  assert.deepEqual(plan.tenants[0].missingRoles, ['Manager', 'Vendedor']);
});

test('ROLES-19: revokes Order grants from any tenant role', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', [idOf({ subject: 'Order', action: 'read' })]),
        role('Custom', [idOf({ subject: 'Order', action: 'delete' })]),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(
    plan.tenants[0].revoke.map((r) => `${r.role}:${r.key}`),
    ['Manager:Order:read', 'Custom:Order:delete'],
  );
});

test('ROLES-18: marks factory roles as system, never custom roles', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager'),
        role('repartidor'),
        role('Custom'),
        role('Cashier', [], true),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(
    plan.tenants[0].markSystem.map((r) => r.role),
    ['Manager', 'repartidor'],
  );
});

test('ADMIN-SISTEMA-02: a roleless sucursal gets the four default roles', () => {
  const plan = planGrants({
    tenants: [tenant('nueva', [])],
    permissions,
  });
  const [nueva] = plan.tenants;
  assert.deepEqual(
    nueva.createRoles.map((r) => r.name),
    ['Manager', 'Cashier', 'Vendedor', 'Repartidor'],
  );
  assert.equal(nueva.roles.length, 0);
  assert.equal(plan.totals.createRoles, 4);
});

test('fails closed when a permission row is missing', () => {
  assert.throws(
    () =>
      planGrants({
        tenants: [tenant('centro', [role('Manager')])],
        permissions: permissions.filter((p) => p.subject !== 'Analytics'),
      }),
    /PERMISSION_MISSING|read/,
  );
});

test('parses flags', () => {
  assert.deepEqual(parseArgs(['--tenant', 'centro', '--apply']), {
    apply: true,
    help: false,
    tenant: 'centro',
  });
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
});
