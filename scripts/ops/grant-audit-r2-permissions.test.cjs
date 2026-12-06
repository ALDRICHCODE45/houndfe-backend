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
// Factory pre-r2 roles (pinned to DEFAULT_TENANT_ROLES − r2 delta by
// default-roles.spec.ts).
const { DEFAULT_ROLES } = require('./grant-audit-wave1-permissions.cjs');

const factory = (name) => DEFAULT_ROLES.find((r) => r.name === name).grants;
const all = [
  ...Object.values(ROLE_GRANTS).flat(),
  ...DEFAULT_ROLES.flatMap((r) => r.grants),
];
const idOf = (p) => `perm-${p.subject}-${p.action}`;
const perm = (subject, action) => ({ id: idOf({ subject, action }), subject, action });
// Pre-r2 rows the fixtures use, plus the r2 delta and the CASL wildcards.
const extra = [
  perm('DeliveryRoute', 'read'),
  perm('DeliveryRoute', 'update'),
  perm('DeliveryRoute', 'create'),
  perm('DeliveryRoute', 'manage'),
  perm('Sale', 'read'),
  perm('Sale', 'create'),
  perm('Product', 'read'),
  perm('Analytics', 'read'),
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

test('S3/S4/S9: Repartidor gets start + phone + hand over, Cashier receive, Manager start + catalog + driver cash (rank)', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager'),
        role('repartidor'),
        role('Cashier'),
        role('Bodega'),
      ]),
    ],
    permissions,
  });
  const byRole = Object.fromEntries(plan.tenants[0].roles.map((r) => [r.role, r]));
  assert.deepEqual(keysOf(byRole.repartidor.add), [
    'start:DeliveryRoute',
    'read:CustomerPhone',
    'create:DriverCashHandover',
  ]);
  assert.deepEqual(keysOf(byRole.Cashier.add), ['update:DriverCashHandover']);
  assert.deepEqual(keysOf(byRole.Manager.add), [
    'start:DeliveryRoute',
    'read:TenantCatalogSettings',
    'update:TenantCatalogSettings',
    'create:DriverCashHandover',
    'update:DriverCashHandover',
    'read:DriverCashCustody',
  ]);
  // Roles outside the delta are never touched.
  assert.equal(byRole.Bodega, undefined);
  assert.equal(plan.totals.add, 10);
});

test('S9: the driver cash grants (Repartidor hands over, Cashier receives, Manager all)', () => {
  assert.deepEqual(keysOf(ROLE_GRANTS.Repartidor).slice(-1), [
    'create:DriverCashHandover',
  ]);
  assert.deepEqual(keysOf(ROLE_GRANTS.Cashier), ['update:DriverCashHandover']);
  assert.deepEqual(keysOf(ROLE_GRANTS.Manager).slice(-3), [
    'create:DriverCashHandover',
    'update:DriverCashHandover',
    'read:DriverCashCustody',
  ]);
});

test('S9: a custom role that held every pre-r2 Cashier permission also gets update:DriverCashHandover (rank)', () => {
  const CASHIER_PRE = factory('Cashier').map(idOf);
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Cashier', CASHIER_PRE, true),
        role('Caja turno noche', CASHIER_PRE),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(
    plan.tenants[0].rankGrants
      .filter((r) => r.role === 'Caja turno noche')
      .map((r) => [r.via, keysOf(r.add)]),
    [['Cashier', ['update:DriverCashHandover']]],
  );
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
  assert.equal(driver.alreadyHeld.length, 3);
  assert.equal(plan.totals.add, 0);
  assert.deepEqual(plan.tenants[0].missingRoles, ['Manager', 'Cashier', 'Vendedor']);
});

test('L12: the factory Manager gets read/update:TenantCatalogSettings', () => {
  assert.deepEqual(keysOf(ROLE_GRANTS.Manager).slice(0, 3), [
    'start:DeliveryRoute',
    'read:TenantCatalogSettings',
    'update:TenantCatalogSettings',
  ]);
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
    'Cashier',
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

// ── MEDIUM-1: rank preservation ────────────────────────────────────────────
// The factory pre-r2 sets (wave-1 DEFAULT_ROLES).
const DRIVER_PRE = factory('Repartidor').map(idOf);
const SELLER_PRE = factory('Vendedor').map(idOf);
const MANAGER_PRE = factory('Manager').map(idOf);
const rankOf = (plan, roleName) =>
  plan.tenants[0].rankGrants.filter((r) => r.role === roleName);

test('MEDIUM-1: a custom role that held all pre-r2 Repartidor/Vendedor permissions gets their new ones', () => {
  const without = (...drop) => {
    const gone = new Set(ids(...drop));
    return MANAGER_PRE.filter((id) => !gone.has(id));
  };
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        // A production Manager that lost the phone row (pre-r2 drift).
        role('Manager', without('read:CustomerPhone'), true),
        role('Repartidor', DRIVER_PRE, true),
        role('Vendedor', SELLER_PRE, true),
        // «Gerente» copied the Manager grants (minus read:SaleComment and the
        // phone row).
        role('Gerente', without('read:SaleComment', 'read:CustomerPhone')),
      ]),
    ],
    permissions,
  });
  const gerente = rankOf(plan, 'Gerente');
  assert.deepEqual(
    gerente.map((r) => [r.via, keysOf(r.add)]),
    [
      [
        'Repartidor',
        ['start:DeliveryRoute', 'read:CustomerPhone', 'create:DriverCashHandover'],
      ],
      ['Vendedor', ['read:SaleComment']],
    ],
  );
  // The factory Manager already gets start and create:DriverCashHandover
  // directly; via Repartidor it only still needs read:CustomerPhone (no
  // duplicated row).
  assert.deepEqual(
    rankOf(plan, 'Manager').map((r) => [r.via, keysOf(r.add)]),
    [['Repartidor', ['read:CustomerPhone']]],
  );
  assert.equal(plan.totals.rank, 5);
});

test('MEDIUM-1: never grants to a role that did not hold the full pre-r2 set', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Repartidor', DRIVER_PRE, true),
        role('Vendedor', SELLER_PRE, true),
        role('Ayudante', ids('read:DeliveryRoute')),
        role('Caja chica', ids('read:Product', 'read:Sale')),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].rankGrants, []);
  assert.equal(plan.totals.rank, 0);
});

test('MEDIUM-1: an exact peer (equal set) keeps the tie; manage:X counts as holding X', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Repartidor', DRIVER_PRE, true),
        role('Chofer', DRIVER_PRE),
        role('Jefe de rutas', ids('manage:DeliveryRoute', 'read:CustomerPhone')),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(
    rankOf(plan, 'Chofer').map((r) => keysOf(r.add)),
    [['start:DeliveryRoute', 'read:CustomerPhone', 'create:DriverCashHandover']],
  );
  // Outranks via manage:DeliveryRoute, which already covers start; it holds
  // the phone row: only the S9 hand-over row is added.
  assert.deepEqual(
    rankOf(plan, 'Jefe de rutas').map((r) => keysOf(r.add)),
    [['create:DriverCashHandover']],
  );
});

test('MEDIUM-1: idempotent — a second run after apply plans nothing', () => {
  const r2 = (name) => ROLE_GRANTS[name].map(idOf);
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Repartidor', [...DRIVER_PRE, ...r2('Repartidor')], true),
        role('Chofer', [...DRIVER_PRE, ...r2('Repartidor')]),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].rankGrants, []);
  assert.equal(plan.totals.add + plan.totals.rank, 0);
});

test('MEDIUM-1: an empty pre-r2 set never propagates (it would match every role)', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('Repartidor', [], true), role('Otro', SELLER_PRE)])],
    permissions,
  });
  assert.deepEqual(plan.tenants[0].rankGrants, []);
  assert.ok(
    plan.tenants[0].warnings.some((w) => /Repartidor.*no pre-r2 permissions/.test(w)),
  );
});

test('L12: Manager grants never propagate; custom roles above it are only reported', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Manager', MANAGER_PRE, true),
        role('Gerente', MANAGER_PRE),
      ]),
    ],
    permissions,
  });
  const gerente = rankOf(plan, 'Gerente');
  assert.equal(
    gerente.some((r) => r.via === 'Manager'),
    false,
  );
  assert.ok(
    plan.tenants[0].warnings.some((w) =>
      /Gerente held every pre-r2 permission of Manager/.test(w),
    ),
  );
});

// ── R1-001: the rank baseline includes the FACTORY pre-r2 set ─────────────
test('R1-001: a trimmed tenant Repartidor never lets a smaller helper role qualify', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        // The tenant trimmed its Repartidor down to read:DeliveryRoute only.
        role('Repartidor', ids('read:DeliveryRoute'), true),
        // Holds the trimmed set, but not the factory pre-r2 Repartidor set
        // (read + update:DeliveryRoute): it never outranked the factory role.
        role('Ayudante', ids('read:DeliveryRoute')),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(rankOf(plan, 'Ayudante'), []);
  assert.equal(plan.totals.rank, 0);
});

test('R1-001: a trimmed tenant Vendedor still propagates to a role holding the full factory set', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Vendedor', ids('read:Product'), true),
        role('Mostrador', SELLER_PRE),
        role('Consulta', ids('read:Product', 'read:Sale')),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(
    rankOf(plan, 'Mostrador').map((r) => keysOf(r.add)),
    [['read:SaleComment']],
  );
  assert.deepEqual(rankOf(plan, 'Consulta'), []);
});

test('R1-001: a role must also hold what the tenant added to its target role pre-r2', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('Repartidor', [...DRIVER_PRE, ...ids('read:Sale')], true),
        role('Chofer', DRIVER_PRE),
      ]),
    ],
    permissions,
  });
  assert.deepEqual(rankOf(plan, 'Chofer'), []);
});

// ── LOW-3: role matching ───────────────────────────────────────────────────
test('LOW-3: prefers the system role with the exact name over a case variant', () => {
  const plan = planGrants({
    tenants: [
      tenant('centro', [
        role('REPARTIDOR', DRIVER_PRE),
        role('Repartidor', DRIVER_PRE, true),
      ]),
    ],
    permissions,
  });
  const driver = plan.tenants[0].roles.find((r) => r.target === 'Repartidor');
  assert.equal(driver.roleId, 'r-Repartidor');
  assert.deepEqual(plan.tenants[0].ambiguous, []);
});

test('LOW-3: several case-insensitive matches and no system role → ambiguous, skipped', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('repartidor'), role('REPARTIDOR')])],
    permissions,
  });
  assert.equal(
    plan.tenants[0].roles.some((r) => r.target === 'Repartidor'),
    false,
  );
  assert.deepEqual(plan.tenants[0].ambiguous, [
    { name: 'Repartidor', candidates: ['repartidor', 'REPARTIDOR'] },
  ]);
  assert.equal(plan.totals.add, 0);
});

test('LOW-3: a unique case-insensitive match is still used (non-system)', () => {
  const plan = planGrants({
    tenants: [tenant('centro', [role('vendedor', SELLER_PRE)])],
    permissions,
  });
  const [seller] = plan.tenants[0].roles;
  assert.equal(seller.role, 'vendedor');
  assert.deepEqual(keysOf(seller.add), ['read:SaleComment']);
});
