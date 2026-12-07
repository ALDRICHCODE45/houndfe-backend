// Offline: `node --test scripts/ops/grant-barcode-permissions.test.cjs`
// (pure planning part; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FACTORY_PRE_BARCODE_ROLES,
  ROLE_GRANTS,
  parseArgs,
  planGrants,
} = require('./grant-barcode-permissions.cjs');
const { DEFAULT_ROLES: WAVE1_ROLES } = require('./grant-audit-wave1-permissions.cjs');
const { ROLE_GRANTS: R2_GRANTS } = require('./grant-audit-r2-permissions.cjs');

const factory = (name) =>
  FACTORY_PRE_BARCODE_ROLES.find((r) => r.name === name).grants;
const idOf = (p) => `perm-${p.subject}-${p.action}`;
const perm = (subject, action) => ({ id: idOf({ subject, action }), subject, action });
const all = [
  ...Object.values(ROLE_GRANTS).flat(),
  ...FACTORY_PRE_BARCODE_ROLES.flatMap((r) => r.grants),
];
const extra = [
  perm('Product', 'read'),
  perm('Product', 'update'),
  perm('Product', 'manage'),
  perm('Sale', 'read'),
  perm('ProductBarcode', 'manage'),
  perm('all', 'manage'),
];
const permissions = [
  ...new Map(
    [...all.map((p) => ({ id: idOf(p), ...p })), ...extra].map((p) => [p.id, p]),
  ).values(),
];
const ids = (...keys) =>
  keys.map((k) => {
    const [action, subject] = k.split(':');
    return idOf({ subject, action });
  });
const role = (name, held = [], isSystem = false) => ({
  id: `r-${name}`,
  name,
  isSystem,
  permissionIds: held,
});
const tenant = (slug, roles) => ({ id: `t-${slug}`, slug, roles });
const keysOf = (rows) => rows.map((r) => `${r.action}:${r.subject}`);
const rankOf = (plan, roleName) =>
  plan.tenants[0].rankGrants.filter((r) => r.role === roleName);

const CASHIER_PRE = factory('Cashier').map(idOf);
const MANAGER_PRE = factory('Manager').map(idOf);

test('S1: the delta is exactly update:ProductBarcode for Manager and Cashier', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(ROLE_GRANTS).map(([k, v]) => [k, keysOf(v)])),
    {
      Manager: ['update:ProductBarcode'],
      Cashier: ['update:ProductBarcode'],
    },
  );
});

test('factory pre-barcode roles = wave-1 DEFAULT_ROLES + the r2 delta (run order wave 1, r2, barcode)', () => {
  for (const r of FACTORY_PRE_BARCODE_ROLES) {
    const wave1 = WAVE1_ROLES.find((w) => w.name === r.name).grants;
    const expected = new Set([...keysOf(wave1), ...keysOf(R2_GRANTS[r.name] ?? [])]);
    assert.deepEqual(new Set(keysOf(r.grants)), expected, r.name);
    assert.equal(keysOf(r.grants).includes('update:ProductBarcode'), false);
  }
});

test('S1: Manager and Cashier get it (system roles, case-insensitive fallback); others untouched', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', MANAGER_PRE, true),
        role('cajero'),
        role('CASHIER', CASHIER_PRE),
        role('Vendedor', ids('read:Product')),
      ]),
    ],
    permissions,
  });
  const byRole = Object.fromEntries(plan.tenants[0].roles.map((r) => [r.role, r]));
  assert.deepEqual(keysOf(byRole.Manager.add), ['update:ProductBarcode']);
  assert.deepEqual(keysOf(byRole.CASHIER.add), ['update:ProductBarcode']);
  assert.equal(byRole.Vendedor, undefined);
  assert.equal(byRole.cajero, undefined);
  assert.equal(plan.totals.add, 2);
});

test('rank preservation: a custom role holding every pre-barcode Cashier permission also gets it', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Cashier', CASHIER_PRE, true),
        role('Caja turno noche', CASHIER_PRE),
        // Missing one Cashier permission: never outranked it.
        role('Caja chica', CASHIER_PRE.slice(1)),
        // manage:ProductBarcode already covers the row.
        role('Super caja', [...CASHIER_PRE, ...ids('manage:ProductBarcode')]),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(
    rankOf(plan, 'Caja turno noche').map((r) => [r.via, keysOf(r.add)]),
    [['Cashier', ['update:ProductBarcode']]],
  );
  assert.deepEqual(rankOf(plan, 'Caja chica'), []);
  assert.deepEqual(rankOf(plan, 'Super caja'), []);
  assert.equal(plan.totals.rank, 1);
});

test('rank preservation: the baseline includes the FACTORY pre-barcode Cashier set (a trimmed Cashier never lets a helper qualify)', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Cashier', ids('read:Sale'), true),
        role('Ayudante', ids('read:Sale')),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(rankOf(plan, 'Ayudante'), []);
});

test('Manager rows never propagate; custom roles above it are only reported', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [role('Manager', MANAGER_PRE, true), role('Gerente', MANAGER_PRE)]),
    ],
    permissions,
  });
  // «Gerente» also holds the whole pre-barcode Cashier set (Manager ⊇ Cashier),
  // so it gets the row via Cashier — never via Manager.
  assert.equal(rankOf(plan, 'Gerente').some((r) => r.via === 'Manager'), false);
  assert.ok(
    plan.tenants[0].warnings.some((w) =>
      /Gerente held every pre-barcode permission of Manager/.test(w),
    ),
  );
});

test('is idempotent: held grants are reported, not re-added; a second run plans nothing', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', [...MANAGER_PRE, ...ids('update:ProductBarcode')], true),
        role('Cashier', [...CASHIER_PRE, ...ids('update:ProductBarcode')], true),
        role('Caja 2', [...CASHIER_PRE, ...ids('update:ProductBarcode')]),
      ]),
    ],
    permissions,
  });
  assert.equal(plan.totals.add + plan.totals.rank, 0);
  assert.deepEqual(
    plan.tenants[0].roles.map((r) => [r.role, r.alreadyHeld.length]),
    [
      ['Manager', 1],
      ['Cashier', 1],
    ],
  );
});

test('is additive only: never revokes nor creates roles', () => {
  const plan = planGrants({ tenants: [tenant('vacia', [])], permissions });
  assert.deepEqual(plan.tenants[0].roles, []);
  assert.deepEqual(plan.tenants[0].missingRoles, ['Manager', 'Cashier']);
  assert.equal(plan.totals.add, 0);
});

test('several case-insensitive matches and no system role → ambiguous, skipped', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('cashier'), role('CASHIER')])],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].ambiguous, [
    { name: 'Cashier', candidates: ['cashier', 'CASHIER'] },
  ]);
  assert.equal(plan.totals.add, 0);
});

test('an empty pre-barcode set never propagates (it would match every role)', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('Cashier', [], true), role('Otro', ids('read:Sale'))])],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].rankGrants, []);
  assert.ok(
    plan.tenants[0].warnings.some((w) => /Cashier.*no pre-barcode permissions/.test(w)),
  );
});

test('fails closed when update:ProductBarcode was not seeded yet', () => {
  assert.throws(
    () =>
      planGrants({
        tenants: [tenant('centro', [role('Cashier', CASHIER_PRE, true)])],
        permissions: permissions.filter((p) => p.subject !== 'ProductBarcode'),
      }),
    /ProductBarcode:update not seeded/,
  );
});

test('parses flags; dry run by default', () => {
  assert.deepEqual(parseArgs([]), { apply: false, help: false, tenant: null });
  assert.deepEqual(parseArgs(['--tenant', 'centro', '--apply']), {
    apply: true,
    help: false,
    tenant: 'centro',
  });
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--tenant']), /needs a value/);
});
