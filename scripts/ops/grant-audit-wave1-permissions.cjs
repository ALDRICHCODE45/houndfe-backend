// Ops › audit wave 1 roles & permissions, for databases whose roles predate
// the owner decisions of 2026-12-05 (odd/tasks/audit-fixes-backend.md U4).
// prisma/seed.ts and TenantsService.create use the same definitions
// (src/auth/authorization/domain/default-roles.ts; default-roles.spec.ts pins
// this file to it).
//
//   1. Grants (additive) — roles matched by name per tenant, case-insensitive:
//        Manager  — D1: read:Analytics; create/read/update/delete:User;
//                   «abrir caja» (read:CashRegister, create/read:CashSession,
//                   create:CashCount); cash supervision production Managers
//                   already hold (create/update:CashRegister, read/update:
//                   CashHandover, create:CashVerification, create/read:
//                   CashClosing, read:CashSessionAudit); guías (Shipment
//                   read/create/delete/manage); comprobantes (read/update:
//                   ReceiptEvidence); D5/VENTAS-12: SaleComment c/r/u/d;
//                   D-1 rank (Manager ⊇ the roles it manages): create:
//                   CashIn/CashOut/CashHandover, DeliveryRoute c/r/u/d;
//                   D3: read:ProductCost (product cost and margins)
//        Cashier  — update:Sale and register operation (read:CashRegister,
//                   create/read:CashSession, create:CashCount/CashIn/CashOut,
//                   create/read:CashHandover), which production Cashiers
//                   already hold; D5/VENTAS-12: create/read:SaleComment
//      (= new defaults − the pre-wave-1 seed; default-roles.spec.ts pins it)
//        Vendedor — D2: create/update:Sale (sell)
//   2. ROLES-19 — revokes the dead `Order` grants from every tenant role
//      (no route checks Order; the role editor hides it, so its counter
//      showed permissions nobody could see or remove).
//   3. ROLES-18 — marks the factory roles (the four names above + Repartidor)
//      as isSystem so they can't be deleted. Permissions stay editable.
//   4. ADMIN-SISTEMA-02 — a sucursal with NO roles gets the four default roles
//      with their default permissions.
//
// Super Admin keeps manage:all and is never touched. Run from the app root
// AFTER the API booted once with this release (the PermissionSeeder upserts
// the Permission rows; this script fails closed if one is missing). Without
// --apply it only reads and prints the plan.
//
//   node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>] [--apply]
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');

const g = (subject, ...actions) =>
  actions.map((action) => ({ subject, action }));

const CASH_OPERATION = [
  ...g('CashRegister', 'read'),
  ...g('CashSession', 'create', 'read'),
  ...g('CashCount', 'create'),
  ...g('CashIn', 'create'),
  ...g('CashOut', 'create'),
  ...g('CashHandover', 'create', 'read'),
];

const ROLE_GRANTS = {
  Manager: [
    ...g('Analytics', 'read'),
    ...g('User', 'create', 'read', 'update', 'delete'),
    ...g('CashRegister', 'create', 'read', 'update'),
    ...g('CashSession', 'create', 'read'),
    ...g('CashCount', 'create'),
    ...g('CashHandover', 'read', 'update'),
    ...g('CashVerification', 'create'),
    ...g('CashClosing', 'create', 'read'),
    ...g('CashSessionAudit', 'read'),
    // D-1 rank (Manager ⊇ Cashier, Repartidor).
    ...g('CashIn', 'create'),
    ...g('CashOut', 'create'),
    ...g('CashHandover', 'create'),
    ...g('DeliveryRoute', 'create', 'read', 'update', 'delete'),
    ...g('Shipment', 'read', 'create', 'delete', 'manage'),
    ...g('ReceiptEvidence', 'read', 'update'),
    ...g('SaleComment', 'create', 'read', 'update', 'delete'),
    ...g('ProductCost', 'read'),
  ],
  Cashier: [
    ...g('Sale', 'update'),
    ...CASH_OPERATION,
    ...g('SaleComment', 'create', 'read'),
  ],
  Vendedor: [...g('Sale', 'create', 'update')],
};

const OBSOLETE_GRANTS = g(
  'Order',
  'create',
  'read',
  'update',
  'delete',
  'manage',
);

const DEFAULT_ROLES = [
  {
    name: 'Manager',
    description: 'Gerente: acceso completo a la sucursal',
    grants: [
      ...g('Product', 'create', 'read', 'update', 'delete'),
      ...g('ProductCost', 'read'),
      ...g('ShippingSettings', 'read', 'update'),
      ...g('Sale', 'create', 'read', 'update', 'delete'),
      ...g('Customer', 'create', 'read', 'update', 'delete'),
      ...g('Role', 'read'),
      ...g('Brand', 'create', 'read', 'update', 'delete'),
      ...g('Category', 'create', 'read', 'update', 'delete'),
      ...g('TenantMembership', 'create', 'read', 'update', 'delete'),
      ...g('File', 'create', 'read', 'delete'),
      ...g('Employee', 'create', 'read', 'update', 'delete'),
      ...g('EmployeeSalary', 'create', 'read'),
      ...g('EmployeeDocument', 'create', 'read', 'delete'),
      ...g('EmployeeTimeOff', 'create', 'read', 'update', 'delete'),
      ...g('EmployeeTimeOffMedical', 'read'),
      ...g('EmployeeEmergencyContact', 'create', 'read', 'update', 'delete'),
      ...g('GlobalPriceList', 'read'),
      ...g('SatKey', 'read'),
      ...g('HumanDecision', 'read', 'update'),
      ...g('DeliveryZone', 'read', 'validate', 'manage'),
      ...g('ChatbotRequest', 'read', 'update'),
      ...g('ChatbotRequestAssignment', 'update'),
      ...g('ChatbotConversation', 'read'),
      ...g('ChatbotEscalation', 'read'),
      ...g('CustomerPhone', 'read'),
      ...g('ChatbotSettings', 'read', 'update'),
      ...g('Backorder', 'read', 'update'),
      ...g('Shipment', 'read', 'create', 'delete', 'manage'),
      ...g('ShippingCharge', 'update'),
      ...g('PosSettings', 'read', 'update'),
      ...g('PriceOverride', 'validate'),
      ...g('SalePromotion', 'delete'),
      ...g('Analytics', 'read'),
      ...g('User', 'create', 'read', 'update', 'delete'),
      ...g('CashRegister', 'read'),
      ...g('CashSession', 'create', 'read'),
      ...g('CashCount', 'create'),
      ...g('CashRegister', 'create', 'update'),
      ...g('CashHandover', 'read', 'update'),
      ...g('CashVerification', 'create'),
      ...g('CashClosing', 'create', 'read'),
      ...g('CashSessionAudit', 'read'),
      ...g('CashIn', 'create'),
      ...g('CashOut', 'create'),
      ...g('CashHandover', 'create'),
      ...g('DeliveryRoute', 'create', 'read', 'update', 'delete'),
      ...g('ReceiptEvidence', 'read', 'update'),
      ...g('SaleComment', 'create', 'read', 'update', 'delete'),
    ],
  },
  {
    name: 'Cashier',
    description: 'Cajero: ventas, cobros y caja',
    grants: [
      ...g('Sale', 'create', 'read', 'update'),
      ...g('Product', 'read'),
      ...g('Customer', 'read'),
      ...g('Brand', 'read'),
      ...g('Category', 'read'),
      ...g('GlobalPriceList', 'read'),
      ...g('HumanDecision', 'read'),
      ...g('ChatbotRequest', 'read', 'update'),
      ...g('ChatbotConversation', 'read'),
      ...g('Backorder', 'read'),
      ...g('Shipment', 'read', 'create'),
      ...CASH_OPERATION,
      ...g('SaleComment', 'create', 'read'),
    ],
  },
  {
    name: 'Vendedor',
    description:
      'Vendedor de mostrador: vende y consulta catálogo, sin inventario ni caja',
    grants: [
      ...g('Product', 'read'),
      ...g('Category', 'read'),
      ...g('Brand', 'read'),
      ...g('Customer', 'read'),
      ...g('Sale', 'create', 'read', 'update'),
      ...g('GlobalPriceList', 'read'),
    ],
  },
  {
    name: 'Repartidor',
    description: 'Repartidor: rutas y entregas asignadas',
    grants: [...g('DeliveryRoute', 'read', 'update')],
  },
];

const FACTORY_NAMES = DEFAULT_ROLES.map((r) => r.name);
const USAGE =
  'node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>] [--apply]';

class OpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const args = { apply: false, help: false, tenant: null };
  for (let i = 0; i < argv.length; i += 1) {
    const [key, inline] = argv[i].split(/=(.*)/s, 2);
    if ((key === '--apply' || key === '--help') && inline === undefined) {
      args[key.slice(2)] = true;
    } else if (key === '--tenant') {
      const value = inline ?? argv[(i += 1)];
      if (!value || value.startsWith('--')) {
        throw new OpsError('BAD_ARGS', '--tenant needs a value');
      }
      args.tenant = value.trim();
    } else {
      throw new OpsError('BAD_ARGS', `unknown argument ${argv[i]}`);
    }
  }
  return args;
}

const keyOf = (p) => `${p.subject}:${p.action}`;
const findRole = (roles, name) =>
  roles.find((r) => r.name.toLowerCase() === name.toLowerCase());

/**
 * Pure planning.
 *
 * @param {{ tenants: { id: string, slug: string,
 *             roles: { id: string, name: string, isSystem: boolean, permissionIds: string[] }[] }[],
 *           permissions: { id: string, subject: string, action: string }[] }} input
 */
function planGrants({ tenants, permissions }) {
  const idByKey = new Map(permissions.map((p) => [keyOf(p), p.id]));
  const required = [
    ...Object.values(ROLE_GRANTS).flat(),
    ...DEFAULT_ROLES.flatMap((r) => r.grants),
  ].map(keyOf);
  const missing = [...new Set(required)].filter((key) => !idByKey.has(key));
  if (missing.length > 0) {
    throw new OpsError(
      'PERMISSION_MISSING',
      `${missing.join(', ')} not seeded; boot the API with this release first`,
    );
  }
  const obsoleteIds = new Set(
    OBSOLETE_GRANTS.map(keyOf)
      .filter((k) => idByKey.has(k))
      .map((k) => idByKey.get(k)),
  );
  const keyById = new Map(permissions.map((p) => [p.id, keyOf(p)]));

  const totals = { add: 0, revoke: 0, markSystem: 0, createRoles: 0 };
  const planned = tenants.map((tenant) => {
    if (tenant.roles.length === 0) {
      const createRoles = DEFAULT_ROLES.map((role) => ({
        name: role.name,
        description: role.description,
        permissionIds: [
          ...new Set(role.grants.map((gr) => idByKey.get(keyOf(gr)))),
        ],
      }));
      totals.createRoles += createRoles.length;
      return {
        tenantId: tenant.id,
        slug: tenant.slug,
        createRoles,
        roles: [],
        revoke: [],
        markSystem: [],
        missingRoles: [],
      };
    }
    const roles = [];
    const missingRoles = [];
    for (const [roleName, grants] of Object.entries(ROLE_GRANTS)) {
      const role = findRole(tenant.roles, roleName);
      if (!role) {
        missingRoles.push(roleName);
        continue;
      }
      const held = new Set(role.permissionIds);
      const add = [];
      const alreadyHeld = [];
      for (const grant of grants) {
        const row = { ...grant, permissionId: idByKey.get(keyOf(grant)) };
        (held.has(row.permissionId) ? alreadyHeld : add).push(row);
      }
      totals.add += add.length;
      roles.push({ role: role.name, roleId: role.id, add, alreadyHeld });
    }
    const revoke = tenant.roles.flatMap((role) =>
      role.permissionIds
        .filter((id) => obsoleteIds.has(id))
        .map((permissionId) => ({
          role: role.name,
          roleId: role.id,
          permissionId,
          key: keyById.get(permissionId),
        })),
    );
    totals.revoke += revoke.length;
    const markSystem = FACTORY_NAMES.map((name) => findRole(tenant.roles, name))
      .filter((role) => role && !role.isSystem)
      .map((role) => ({ role: role.name, roleId: role.id }));
    totals.markSystem += markSystem.length;
    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      createRoles: [],
      roles,
      revoke,
      markSystem,
      missingRoles,
    };
  });
  return { tenants: planned, totals };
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

async function readState(prisma, args) {
  const tenants = await prisma.tenant.findMany({
    where: args.tenant ? { slug: args.tenant } : {},
    orderBy: { slug: 'asc' },
    select: {
      id: true,
      slug: true,
      roles: {
        select: {
          id: true,
          name: true,
          isSystem: true,
          permissions: { select: { permissionId: true } },
        },
      },
    },
  });
  if (args.tenant && tenants.length === 0) {
    throw new OpsError('TENANT_NOT_FOUND', `tenant "${args.tenant}"`);
  }
  const keys = [
    ...Object.values(ROLE_GRANTS).flat(),
    ...DEFAULT_ROLES.flatMap((r) => r.grants),
    ...OBSOLETE_GRANTS,
  ];
  const permissions = await prisma.permission.findMany({
    where: { OR: keys.map(({ subject, action }) => ({ subject, action })) },
    select: { id: true, subject: true, action: true },
  });
  return {
    tenants: tenants.map((t) => ({
      id: t.id,
      slug: t.slug,
      roles: t.roles.map((r) => ({
        id: r.id,
        name: r.name,
        isSystem: r.isSystem,
        permissionIds: r.permissions.map((p) => p.permissionId),
      })),
    })),
    permissions,
  };
}

function printPlan(plan, apply) {
  const w = (dry, done) => (apply ? done : dry);
  for (const tenant of plan.tenants) {
    console.log(`tenant ${tenant.slug}`);
    for (const role of tenant.createRoles) {
      console.log(
        `  ${w('would create', 'created')} role ${role.name} (${role.permissionIds.length} permissions, system)`,
      );
    }
    for (const role of tenant.roles) {
      for (const row of role.add) {
        console.log(
          `  ${role.role}: ${w('would add', 'added')} ${row.action}:${row.subject}`,
        );
      }
      for (const row of role.alreadyHeld) {
        console.log(`  ${role.role}: already has ${row.action}:${row.subject}`);
      }
    }
    for (const row of tenant.revoke) {
      console.log(
        `  ${row.role}: ${w('would revoke', 'revoked')} obsolete ${row.key}`,
      );
    }
    for (const row of tenant.markSystem) {
      console.log(`  ${row.role}: ${w('would mark', 'marked')} as system role`);
    }
    for (const name of tenant.missingRoles) {
      console.log(`  ${name}: role not found, skipped`);
    }
  }
  const t = plan.totals;
  console.log(
    `${apply ? 'Done' : 'Would do'}: +${t.add} grant(s), -${t.revoke} obsolete grant(s), ${t.markSystem} role(s) marked system, ${t.createRoles} role(s) created, across ${plan.tenants.length} tenant(s).`,
  );
}

async function applyPlan(prisma, plan) {
  const { randomUUID } = require('node:crypto');
  await prisma.$transaction(async (tx) => {
    for (const tenant of plan.tenants) {
      for (const role of tenant.createRoles) {
        const created = await tx.role.create({
          data: {
            id: randomUUID(),
            tenantId: tenant.tenantId,
            name: role.name,
            description: role.description,
            isSystem: true,
          },
        });
        await tx.rolePermission.createMany({
          data: role.permissionIds.map((permissionId) => ({
            roleId: created.id,
            permissionId,
          })),
          skipDuplicates: true,
        });
      }
      for (const role of tenant.roles) {
        for (const row of role.add) {
          const data = { roleId: role.roleId, permissionId: row.permissionId };
          await tx.rolePermission.upsert({
            where: { roleId_permissionId: data },
            update: {},
            create: data,
          });
        }
      }
      for (const row of tenant.revoke) {
        await tx.rolePermission.deleteMany({
          where: { roleId: row.roleId, permissionId: row.permissionId },
        });
      }
      for (const row of tenant.markSystem) {
        await tx.role.update({
          where: { id: row.roleId },
          data: { isSystem: true },
        });
      }
    }
  });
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
    const plan = planGrants(await readState(prisma, args));
    if (args.apply) await applyPlan(prisma, plan);
    printPlan(plan, args.apply);
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = {
  ROLE_GRANTS,
  OBSOLETE_GRANTS,
  DEFAULT_ROLES,
  parseArgs,
  planGrants,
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
