// Offline: `node --test scripts/ops/grant-branch-transfer-permissions.test.cjs`
// (pure planning part; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FACTORY_PRE_TRANSFER_ROLES,
  ROLE_GRANTS,
  parseArgs,
  planGrants,
} = require('./grant-branch-transfer-permissions.cjs');
const {
  DEFAULT_ROLES: WAVE1_ROLES,
} = require('./grant-audit-wave1-permissions.cjs');
const { ROLE_GRANTS: R2_GRANTS } = require('./grant-audit-r2-permissions.cjs');
const {
  ROLE_GRANTS: BARCODE_GRANTS,
} = require('./grant-barcode-permissions.cjs');
const {
  ROLE_GRANTS: RECEIVING_GRANTS,
} = require('./grant-procurement-receiving-permissions.cjs');

const TRANSFER_KEYS = [
  'read:BranchTransfer',
  'create:BranchTransfer',
  'send:BranchTransfer',
  'receive:BranchTransfer',
  'cancel:BranchTransfer',
  'resolve:BranchTransfer',
  'read:BranchTransferSettings',
  'update:BranchTransferSettings',
];

const factory = (name) =>
  FACTORY_PRE_TRANSFER_ROLES.find((r) => r.name === name).grants;
const idOf = (p) => `perm-${p.subject}-${p.action}`;
const perm = (subject, action) => ({
  id: idOf({ subject, action }),
  subject,
  action,
});
const all = [
  ...Object.values(ROLE_GRANTS).flat(),
  ...FACTORY_PRE_TRANSFER_ROLES.flatMap((r) => r.grants),
];
const extra = [
  perm('Product', 'read'),
  perm('Sale', 'read'),
  perm('BranchTransfer', 'manage'),
  perm('all', 'manage'),
];
const permissions = [
  ...new Map(
    [...all.map((p) => ({ id: idOf(p), ...p })), ...extra].map((p) => [
      p.id,
      p,
    ]),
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

const MANAGER_PRE = factory('Manager').map(idOf);
const CASHIER_PRE = factory('Cashier').map(idOf);

test('the delta is exactly the eight transfer permissions, Manager only (S11)', () => {
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(ROLE_GRANTS).map(([k, v]) => [k, keysOf(v)]),
    ),
    { Manager: TRANSFER_KEYS },
  );
});

test('factory pre-transfer roles = wave-1 DEFAULT_ROLES + r2 + barcode + receiving deltas (run order wave 1, r2, barcode, receiving, transfers)', () => {
  for (const r of FACTORY_PRE_TRANSFER_ROLES) {
    const wave1 = WAVE1_ROLES.find((w) => w.name === r.name).grants;
    const expected = new Set([
      ...keysOf(wave1),
      ...keysOf(R2_GRANTS[r.name] ?? []),
      ...keysOf(BARCODE_GRANTS[r.name] ?? []),
      ...keysOf(RECEIVING_GRANTS[r.name] ?? []),
    ]);
    assert.deepEqual(new Set(keysOf(r.grants)), expected, r.name);
    for (const key of TRANSFER_KEYS) {
      assert.equal(keysOf(r.grants).includes(key), false, `${r.name} ${key}`);
    }
  }
});

test('the Manager (system role, case-insensitive fallback) gets all eight; Cashier and others untouched', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('MANAGER', MANAGER_PRE),
        role('Cashier', CASHIER_PRE, true),
        role('Vendedor', ids('read:Product')),
      ]),
      tenant('norte', [role('Manager', MANAGER_PRE, true), role('manager')]),
    ],
    permissions,
  });
  const [centro, norte] = plan.tenants;
  assert.deepEqual(
    centro.roles.map((r) => [r.role, keysOf(r.add)]),
    [['MANAGER', TRANSFER_KEYS]],
  );
  assert.deepEqual(
    norte.roles.map((r) => [r.role, r.roleId]),
    [['Manager', 'r-Manager']],
  );
  assert.deepEqual(centro.rankGrants, []);
  assert.equal(plan.totals.add, 16);
  assert.equal(plan.totals.rank, 0);
});

test('a role that only partially holds the rows gets just the missing ones', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role(
          'Manager',
          [
            ...MANAGER_PRE,
            ...ids('read:BranchTransfer', 'read:BranchTransferSettings'),
          ],
          true,
        ),
      ]),
    ],
    permissions,
  });
  const [manager] = plan.tenants[0].roles;
  assert.deepEqual(
    keysOf(manager.add),
    TRANSFER_KEYS.filter(
      (k) => k !== 'read:BranchTransfer' && k !== 'read:BranchTransferSettings',
    ),
  );
  assert.deepEqual(keysOf(manager.alreadyHeld), [
    'read:BranchTransfer',
    'read:BranchTransferSettings',
  ]);
  assert.equal(plan.totals.add, 6);
});

test('Manager rows never propagate; custom roles above it are only reported', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', MANAGER_PRE, true),
        role('Gerente', MANAGER_PRE),
        role('Cajero plus', CASHIER_PRE),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].rankGrants, []);
  assert.equal(plan.totals.rank, 0);
  assert.ok(
    plan.tenants[0].warnings.some((w) =>
      /Gerente held every pre-transfer permission of Manager/.test(w),
    ),
  );
  assert.equal(
    plan.tenants[0].warnings.some((w) => /Cajero plus/.test(w)),
    false,
  );
});

test('the report baseline includes the FACTORY pre-transfer Manager set (a trimmed Manager never flags a smaller role)', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', ids('read:Sale'), true),
        role('Ayudante', ids('read:Sale')),
      ]),
    ],
    permissions,
  });
  assert.equal(
    plan.tenants[0].warnings.some((w) => /Ayudante/.test(w)),
    false,
  );
});

test('is idempotent: held grants are reported, not re-added; a second run plans nothing', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', [...MANAGER_PRE, ...ids(...TRANSFER_KEYS)], true),
      ]),
    ],
    permissions,
  });
  assert.equal(plan.totals.add + plan.totals.rank, 0);
  assert.deepEqual(
    plan.tenants[0].roles.map((r) => [r.role, r.alreadyHeld.length]),
    [['Manager', 8]],
  );
});

test('is additive only: never revokes nor creates roles', () => {
  const plan = planGrants({ tenants: [tenant('vacia', [])], permissions });
  assert.deepEqual(plan.tenants[0].roles, []);
  assert.deepEqual(plan.tenants[0].missingRoles, ['Manager']);
  assert.equal(plan.totals.add, 0);
});

test('several case-insensitive matches and no system role → ambiguous, skipped', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('manager'), role('MANAGER')])],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].ambiguous, [
    { name: 'Manager', candidates: ['manager', 'MANAGER'] },
  ]);
  assert.equal(plan.totals.add, 0);
});

test('an empty pre-transfer Manager set is warned and never reports other roles', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', [], true),
        role('Otro', ids('read:Sale')),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].rankGrants, []);
  assert.ok(
    plan.tenants[0].warnings.some((w) =>
      /Manager.*no pre-transfer permissions/.test(w),
    ),
  );
  assert.equal(
    plan.tenants[0].warnings.some((w) => /Otro/.test(w)),
    false,
  );
});

test('fails closed (PERMISSION_MISSING) when a transfer row was not seeded yet', () => {
  assert.throws(
    () =>
      planGrants({
        tenants: [tenant('centro', [role('Manager', MANAGER_PRE, true)])],
        permissions: permissions.filter(
          (p) => !(p.subject === 'BranchTransfer' && p.action === 'resolve'),
        ),
      }),
    (err) =>
      err.code === 'PERMISSION_MISSING' &&
      /BranchTransfer:resolve not seeded/.test(err.message),
  );
});

test('parses flags; dry run by default', () => {
  assert.deepEqual(parseArgs([]), { apply: false, help: false, tenant: null });
  assert.deepEqual(parseArgs(['--tenant', 'centro', '--apply']), {
    apply: true,
    help: false,
    tenant: 'centro',
  });
  assert.deepEqual(parseArgs(['--tenant=norte']), {
    apply: false,
    help: false,
    tenant: 'norte',
  });
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--tenant']), /needs a value/);
  assert.throws(() => parseArgs(['--apply=yes']), /unknown argument/);
});
