// Offline: `node --test scripts/ops/grant-audit-r2-permissions.test.cjs`
// (pure planning part; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ROLE_GRANTS,
  parseArgs,
  planGrants,
} = require('./grant-audit-r2-permissions.cjs');

const all = Object.values(ROLE_GRANTS).flat();
const idOf = (p) => `perm-${p.subject}-${p.action}`;
const permissions = [
  ...new Map(all.map((p) => [idOf(p), { id: idOf(p), ...p }])).values(),
];
const role = (name, held = []) => ({ id: `r-${name}`, name, permissionIds: held });
const tenant = (slug, roles) => ({ id: `t-${slug}`, slug, roles });
const keysOf = (rows) => rows.map((r) => `${r.action}:${r.subject}`);

test('S3/S4: Repartidor gets start:DeliveryRoute + read:CustomerPhone, Manager start (rank)', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('Manager'), role('repartidor'), role('Cashier')])],
    permissions,
  });
  const byRole = Object.fromEntries(plan.tenants[0].roles.map((r) => [r.role, r]));
  assert.deepEqual(keysOf(byRole.repartidor.add), [
    'start:DeliveryRoute',
    'read:CustomerPhone',
  ]);
  assert.deepEqual(keysOf(byRole.Manager.add), ['start:DeliveryRoute']);
  // Roles outside the delta are never touched.
  assert.equal(byRole.Cashier, undefined);
  assert.equal(plan.totals.add, 3);
});

test('S1: Vendedor gets read:SaleComment (comments are now gated by it)', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('VENDEDOR')])],
    permissions,
  });
  const [seller] = plan.tenants[0].roles;
  assert.equal(seller.role, 'VENDEDOR');
  assert.deepEqual(keysOf(seller.add), ['read:SaleComment']);
});

test('is idempotent: held grants are reported, not re-added', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('Repartidor', ROLE_GRANTS.Repartidor.map(idOf))])],
    permissions,
  });
  const [driver] = plan.tenants[0].roles;
  assert.equal(driver.add.length, 0);
  assert.equal(driver.alreadyHeld.length, 2);
  assert.equal(plan.totals.add, 0);
  assert.deepEqual(plan.tenants[0].missingRoles, ['Manager', 'Vendedor']);
});

test('is additive only: never revokes nor creates roles', () => {
  const plan = planGrants({
    tenants: [tenant('vacia', [])],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].roles, []);
  assert.deepEqual(plan.tenants[0].missingRoles, [
    'Manager',
    'Repartidor',
    'Vendedor',
  ]);
  assert.equal(plan.totals.add, 0);
});

test('fails closed when start:DeliveryRoute was not seeded yet', () => {
  assert.throws(
    () =>
      planGrants({
        tenants: [tenant('centro', [role('Repartidor')])],
        permissions: permissions.filter((p) => p.action !== 'start'),
      }),
    /DeliveryRoute:start not seeded/,
  );
});

test('parses flags; dry run by default', () => {
  assert.deepEqual(parseArgs([]), { apply: false, help: false, tenant: null });
  assert.deepEqual(parseArgs(['--tenant=centro', '--apply']), {
    apply: true,
    help: false,
    tenant: 'centro',
  });
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--tenant']), /needs a value/);
});
