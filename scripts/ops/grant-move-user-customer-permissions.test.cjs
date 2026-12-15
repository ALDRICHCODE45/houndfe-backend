// Offline: `node --test scripts/ops/grant-move-user-customer-permissions.test.cjs`
// (pure planning part; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FACTORY_PRE_MOVE_USER_CUSTOMER_ROLES,
  ROLE_GRANTS,
  parseArgs,
  planGrants,
} = require('./grant-move-user-customer-permissions.cjs');
const {
  FACTORY_PRE_MOVE_SALE_ROLES,
  ROLE_GRANTS: MOVE_SALE_GRANTS,
} = require('./grant-move-sale-permissions.cjs');

const NEW_KEYS = ['move:User', 'move:Customer'];

const factory = (name) =>
  FACTORY_PRE_MOVE_USER_CUSTOMER_ROLES.find((r) => r.name === name).grants;
const idOf = (p) => `perm-${p.subject}-${p.action}`;
const all = [
  ...Object.values(ROLE_GRANTS).flat(),
  ...FACTORY_PRE_MOVE_USER_CUSTOMER_ROLES.flatMap((r) => r.grants),
  { subject: 'User', action: 'manage' },
  { subject: 'Customer', action: 'manage' },
];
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
const keysOf = (rows) => rows.map((r) => `${r.action}:${r.subject}`);

const MANAGER_PRE = factory('Manager').map(idOf);
const CASHIER_PRE = factory('Cashier').map(idOf);

test('the delta is exactly move:User and move:Customer, Manager only (S6)', () => {
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(ROLE_GRANTS).map(([k, v]) => [k, keysOf(v)]),
    ),
    { Manager: NEW_KEYS },
  );
});

test('factory pre-move-user-customer roles = pre-move-sale roles + the move-sale delta', () => {
  for (const r of FACTORY_PRE_MOVE_USER_CUSTOMER_ROLES) {
    const before = FACTORY_PRE_MOVE_SALE_ROLES.find(
      (w) => w.name === r.name,
    ).grants;
    const expected = new Set([
      ...keysOf(before),
      ...keysOf(MOVE_SALE_GRANTS[r.name] ?? []),
    ]);
    assert.deepEqual(new Set(keysOf(r.grants)), expected, r.name);
    for (const key of NEW_KEYS) {
      assert.equal(keysOf(r.grants).includes(key), false, `${r.name} ${key}`);
    }
  }
});

test('the Manager gets move:User and move:Customer; the Cashier is untouched; a re-run adds nothing', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', MANAGER_PRE, true),
        role('Cashier', CASHIER_PRE, true),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(
    plan.tenants[0].roles.map((r) => [r.role, keysOf(r.add)]),
    [['Manager', NEW_KEYS]],
  );
  assert.equal(plan.totals.add, 2);
  assert.equal(plan.totals.rank, 0);

  const again = planGrants({
    tenants: [
      tenant('centro', [
        role(
          'Manager',
          [
            ...MANAGER_PRE,
            idOf({ subject: 'User', action: 'move' }),
            idOf({ subject: 'Customer', action: 'move' }),
          ],
          true,
        ),
      ]),
    ],
    permissions,
  });
  assert.equal(again.totals.add, 0);
});

test('a custom role holding every pre-move-user-customer Manager permission is only reported (top role, no propagation)', () => {
  const plan = planGrants({
    tenants: [
      tenant('norte', [
        role('Manager', MANAGER_PRE, true),
        role('Dueño', MANAGER_PRE, false),
      ]),
    ],
    permissions,
  });
  assert.equal(plan.totals.rank, 0);
  assert.equal(plan.tenants[0].rankGrants.length, 0);
  assert.ok(
    plan.tenants[0].warnings.some((w) =>
      /Dueño held every pre-move-user-customer permission of Manager/.test(w),
    ),
  );
});

test('a role with manage:User and manage:Customer counts as covering those rows (CASL)', () => {
  const plan = planGrants({
    tenants: [
      tenant('oeste', [
        role('Manager', MANAGER_PRE, true),
        role(
          'Supervisor',
          [
            ...MANAGER_PRE.filter(
              (id) =>
                !id.startsWith('perm-User-') &&
                !id.startsWith('perm-Customer-'),
            ),
            idOf({ subject: 'User', action: 'manage' }),
            idOf({ subject: 'Customer', action: 'manage' }),
          ],
          false,
        ),
      ]),
    ],
    permissions,
  });
  assert.ok(
    plan.tenants[0].warnings.some((w) =>
      /Supervisor held every pre-move-user-customer permission of Manager/.test(
        w,
      ),
    ),
  );
  assert.equal(plan.totals.rank, 0);
});

test('a missing or ambiguous Manager is reported and skipped (never guessed)', () => {
  const plan = planGrants({
    tenants: [
      tenant('sur', [role('Cashier', CASHIER_PRE, true)]),
      tenant('este', [role('manager', [], false), role('MANAGER', [], false)]),
    ],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].missingRoles, ['Manager']);
  assert.deepEqual(plan.tenants[1].ambiguous, [
    { name: 'Manager', candidates: ['manager', 'MANAGER'] },
  ]);
  assert.equal(plan.totals.add, 0);
});

test('fails closed (PERMISSION_MISSING) when move:User or move:Customer was not seeded yet', () => {
  for (const subject of ['User', 'Customer']) {
    assert.throws(
      () =>
        planGrants({
          tenants: [],
          permissions: permissions.filter(
            (p) => !(p.subject === subject && p.action === 'move'),
          ),
        }),
      (err) =>
        err.code === 'PERMISSION_MISSING' &&
        new RegExp(`${subject}:move not seeded`).test(err.message),
    );
  }
});

test('parseArgs: dry run by default, --tenant and --apply', () => {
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
  assert.throws(() => parseArgs(['--tenant']), /--tenant needs a value/);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
});
