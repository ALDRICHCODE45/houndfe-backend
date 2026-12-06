// Ops › audit-decisions-r2 role grants, for databases whose factory roles
// predate the second round of owner decisions (odd/tasks/audit-decisions-r2.md
// T1, S1 + S3 + S4). prisma/seed.ts and TenantsService.create use the same
// definitions (src/auth/authorization/domain/default-roles.ts
// AUDIT_R2_GRANTS; default-roles.spec.ts pins this file to it).
//
//   Grants (additive only) — roles matched by name per tenant,
//   case-insensitive:
//     Repartidor — S3: start:DeliveryRoute («Iniciar mis rutas asignadas»,
//                  own routes only); S4: read:CustomerPhone
//     Manager    — start:DeliveryRoute (D-1 rank: the Manager holds every
//                  permission of the roles it manages)
//     Vendedor   — S1: read:SaleComment (it now gates the sale comments; the
//                  Vendedor saw them before. Manager and Cashier hold it.)
//
// Never revokes, never creates roles, never touches Super Admin or custom
// roles. Run from the app root AFTER the API booted once with this release
// (the PermissionSeeder upserts the start:DeliveryRoute row; this script
// fails closed if it is missing) and AFTER grant-audit-wave1-permissions.cjs
// (which creates the factory roles of a roleless sucursal). Without --apply it
// only reads and prints the plan.
//
//   node scripts/ops/grant-audit-r2-permissions.cjs [--tenant <slug>] [--apply]
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');

const g = (subject, ...actions) =>
  actions.map((action) => ({ subject, action }));

const ROLE_GRANTS = {
  Manager: [...g('DeliveryRoute', 'start')],
  Repartidor: [...g('DeliveryRoute', 'start'), ...g('CustomerPhone', 'read')],
  Vendedor: [...g('SaleComment', 'read')],
};

const USAGE =
  'node scripts/ops/grant-audit-r2-permissions.cjs [--tenant <slug>] [--apply]';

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
 *             roles: { id: string, name: string, permissionIds: string[] }[] }[],
 *           permissions: { id: string, subject: string, action: string }[] }} input
 */
function planGrants({ tenants, permissions }) {
  const idByKey = new Map(permissions.map((p) => [keyOf(p), p.id]));
  const required = [...new Set(Object.values(ROLE_GRANTS).flat().map(keyOf))];
  const missing = required.filter((key) => !idByKey.has(key));
  if (missing.length > 0) {
    throw new OpsError(
      'PERMISSION_MISSING',
      `${missing.join(', ')} not seeded; boot the API with this release first`,
    );
  }

  const totals = { add: 0 };
  const planned = tenants.map((tenant) => {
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
    return { tenantId: tenant.id, slug: tenant.slug, roles, missingRoles };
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
          permissions: { select: { permissionId: true } },
        },
      },
    },
  });
  if (args.tenant && tenants.length === 0) {
    throw new OpsError('TENANT_NOT_FOUND', `tenant "${args.tenant}"`);
  }
  const keys = Object.values(ROLE_GRANTS).flat();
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
    for (const name of tenant.missingRoles) {
      console.log(`  ${name}: role not found, skipped`);
    }
  }
  console.log(
    `${apply ? 'Done' : 'Would do'}: +${plan.totals.add} grant(s) across ${plan.tenants.length} tenant(s).`,
  );
}

async function applyPlan(prisma, plan) {
  await prisma.$transaction(async (tx) => {
    for (const tenant of plan.tenants) {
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

module.exports = { ROLE_GRANTS, parseArgs, planGrants };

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
