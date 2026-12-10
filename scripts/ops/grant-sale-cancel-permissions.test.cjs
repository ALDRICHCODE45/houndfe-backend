// Offline: `node --test scripts/ops/grant-sale-cancel-permissions.test.cjs`
// (pure planning part; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FACTORY_PRE_SALE_CANCEL_ROLES,
  ROLE_GRANTS,
  parseArgs,
  planGrants,
} = require('./grant-sale-cancel-permissions.cjs');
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
const {
  ROLE_GRANTS: TRANSFER_GRANTS,
} = require('./grant-branch-transfer-permissions.cjs');
const {
  ROLE_GRANTS: CREDIT_GRANTS,
} = require('./grant-customer-credit-permissions.cjs');

const NEW_KEYS = [
  'update:RefundDeduction',
  'approve:SaleCancellation',
  // bot-sale-cancel / T3 (doc 74 §10).
  'read:SaleRefund',
  'update:SaleRefund',
  'read:RefundBankDetails',
  // bot-sale-cancel / T4 (doc 74 §10, owner L5).
  'read:CustomerStoreCredit',
  'update:CustomerStoreCredit',
];

const factory = (name) =>
  FACTORY_PRE_SALE_CANCEL_ROLES.find((r) => r.name === name).grants;
const idOf = (p) => `perm-${p.subject}-${p.action}`;
const all = [
  ...Object.values(ROLE_GRANTS).flat(),
  ...FACTORY_PRE_SALE_CANCEL_ROLES.flatMap((r) => r.grants),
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

test('the delta is exactly the seven sale-cancel permissions, Manager only (S9, S10, S11, S12, S13)', () => {
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(ROLE_GRANTS).map(([k, v]) => [k, keysOf(v)]),
    ),
    { Manager: NEW_KEYS },
  );
});

test('factory pre-sale-cancel roles = wave-1 + r2 + barcode + receiving + transfer + credit deltas', () => {
  for (const r of FACTORY_PRE_SALE_CANCEL_ROLES) {
    const wave1 = WAVE1_ROLES.find((w) => w.name === r.name).grants;
    const expected = new Set([
      ...keysOf(wave1),
      ...keysOf(R2_GRANTS[r.name] ?? []),
      ...keysOf(BARCODE_GRANTS[r.name] ?? []),
      ...keysOf(RECEIVING_GRANTS[r.name] ?? []),
      ...keysOf(TRANSFER_GRANTS[r.name] ?? []),
      ...keysOf(CREDIT_GRANTS[r.name] ?? []),
    ]);
    assert.deepEqual(new Set(keysOf(r.grants)), expected, r.name);
    for (const key of NEW_KEYS) {
      assert.equal(keysOf(r.grants).includes(key), false, `${r.name} ${key}`);
    }
  }
});

test('the Manager gets every new row; the Cashier is untouched; a re-run adds nothing', () => {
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
  assert.equal(plan.totals.add, NEW_KEYS.length);
  assert.equal(plan.totals.rank, 0);

  const again = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', [...MANAGER_PRE, ...NEW_KEYS.map((k) => {
          const [action, subject] = k.split(':');
          return idOf({ subject, action });
        })], true),
      ]),
    ],
    permissions,
  });
  assert.equal(again.totals.add, 0);
});

test('fails closed (PERMISSION_MISSING) when a new row was not seeded yet', () => {
  assert.throws(
    () =>
      planGrants({
        tenants: [],
        permissions: permissions.filter(
          (p) => !(p.subject === 'SaleCancellation' && p.action === 'approve'),
        ),
      }),
    (err) =>
      err.code === 'PERMISSION_MISSING' &&
      /SaleCancellation:approve not seeded/.test(err.message),
  );
});

test('parseArgs: --tenant and --apply', () => {
  assert.deepEqual(parseArgs(['--tenant', 'centro', '--apply']), {
    apply: true,
    help: false,
    tenant: 'centro',
  });
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
});
