// Ops › linked-customers phase 5 role grants, for databases whose factory
// roles predate linked-customers / T12 (doc 76 §8, §9.4, §9.8, S6):
// update:LinkedCustomerMoneySettings (the business-wide shared credit /
// store credit switches; PUT /business-settings/linked-customers needs it
// in EVERY active sucursal), read:InterBranchBalance and
// create:InterBranchSettlement (phase 5b inter-branch account, registered
// now). «The factory Manager gets them» (top factory role, like the other
// money keys). prisma/seed.ts and TenantsService.create use the same
// definitions (src/auth/authorization/domain/default-roles.ts
// LINKED_CUSTOMER_MONEY_GRANTS; default-roles.spec.ts pins this file to it).
//
//   Grants (additive only), per tenant, to the factory role:
//     Manager — update:LinkedCustomerMoneySettings, read:InterBranchBalance,
//               create:InterBranchSettlement
//   Nobody else (not the Cashier): removable / assignable from Admin → Roles.
//
//   Role matching: the system role with the exact name (isSystem = true);
//   otherwise a case-insensitive name match only when it is unique. Several
//   matches are reported as ambiguous and skipped (never guessed).
//
//   No rank propagation: the Manager is the top factory role
//   (account-rank.ts, strict rank), so its new rows are never copied to other
//   roles. Custom roles that held EVERY pre-linked-money Manager permission
//   are only reported with a WARNING line (review them in Roles). The
//   baseline is the FACTORY pre-linked-money Manager set (the wave-1
//   DEFAULT_ROLES + the r2, barcode, receiving, transfer, credit and
//   sale-cancel deltas) PLUS whatever the tenant's current Manager holds
//   besides the new rows. `manage:<Subject>` and `manage:all` count as
//   holding the row (CASL).
//
// Never revokes, never creates roles, never touches Super Admin (tenantless).
// One transaction with --apply; idempotent. Run from the app root AFTER the
// API booted once with this release (the PermissionSeeder upserts the new
// rows; this script fails closed with PERMISSION_MISSING if any is missing)
// and AFTER grant-sale-cancel-permissions.cjs (and the scripts it requires
// first). Without --apply it only reads and prints the plan.
//
//   node scripts/ops/grant-linked-customer-money-permissions.cjs [--tenant <slug>] [--apply]
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');
// Factory roles before this delta = wave-1 DEFAULT_ROLES + the r2, barcode,
// receiving, transfer, credit and sale-cancel deltas (pinned to
// DEFAULT_TENANT_ROLES − linked-money by default-roles.spec.ts). The seven
// files are side-effect free.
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
const {
  ROLE_GRANTS: SALE_CANCEL_GRANTS,
} = require('./grant-sale-cancel-permissions.cjs');

const g = (subject, ...actions) =>
  actions.map((action) => ({ subject, action }));

const ROLE_GRANTS = {
  Manager: [
    ...g('LinkedCustomerMoneySettings', 'update'),
    // Phase 5b (doc 76 §9.8), registered with phase 5a.
    ...g('InterBranchBalance', 'read'),
    ...g('InterBranchSettlement', 'create'),
  ],
};

/** Factory roles as they stand right before this delta (run order). */
const FACTORY_PRE_LINKED_MONEY_ROLES = WAVE1_ROLES.map((r) => ({
  name: r.name,
  grants: [
    ...r.grants,
    ...(R2_GRANTS[r.name] ?? []),
    ...(BARCODE_GRANTS[r.name] ?? []),
    ...(RECEIVING_GRANTS[r.name] ?? []),
    ...(TRANSFER_GRANTS[r.name] ?? []),
    ...(CREDIT_GRANTS[r.name] ?? []),
    ...(SALE_CANCEL_GRANTS[r.name] ?? []),
  ],
}));

/** Top factory role: its new rows are never propagated (only reported). */
const TOP_ROLE = 'Manager';

const USAGE =
  'node scripts/ops/grant-linked-customer-money-permissions.cjs [--tenant <slug>] [--apply]';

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

/**
 * The factory role: isSystem + exact name; else a unique
 * case-insensitive match. Returns { role } | { ambiguous: names } | {}.
 */
function findTargetRole(roles, name) {
  const system = roles.filter((r) => r.isSystem && r.name === name);
  if (system.length === 1) return { role: system[0] };
  if (system.length > 1) return { ambiguous: system.map((r) => r.name) };
  const lower = name.toLowerCase();
  const byName = roles.filter((r) => r.name.toLowerCase() === lower);
  if (byName.length === 1) return { role: byName[0] };
  if (byName.length > 1) return { ambiguous: byName.map((r) => r.name) };
  return {};
}

/**
 * Pure planning.
 *
 * @param {{ tenants: { id: string, slug: string,
 *             roles: { id: string, name: string, isSystem: boolean,
 *                      permissionIds: string[] }[] }[],
 *           permissions: { id: string, subject: string, action: string }[] }} input
 *   `permissions` must include every row the roles hold (rank comparison).
 */
function planGrants({ tenants, permissions }) {
  const idByKey = new Map(permissions.map((p) => [keyOf(p), p.id]));
  const permById = new Map(permissions.map((p) => [p.id, p]));
  const required = [...new Set(Object.values(ROLE_GRANTS).flat().map(keyOf))];
  const missing = required.filter((key) => !idByKey.has(key));
  if (missing.length > 0) {
    throw new OpsError(
      'PERMISSION_MISSING',
      `${missing.join(', ')} not seeded; boot the API with this release first`,
    );
  }

  /** CASL semantics: the exact row, manage:<Subject> or manage:all. */
  const covers = (heldKeys, p) =>
    heldKeys.has(keyOf(p)) ||
    heldKeys.has(`${p.subject}:manage`) ||
    heldKeys.has('all:manage');
  const heldKeysOf = (role) =>
    new Set(
      role.permissionIds
        .map((id) => permById.get(id))
        .filter(Boolean)
        .map(keyOf),
    );

  const totals = { add: 0, rank: 0 };
  const planned = tenants.map((tenant) => {
    const roles = [];
    const missingRoles = [];
    const ambiguous = [];
    const rankGrants = [];
    const warnings = [];
    /** roleId → permissionIds already planned (direct or rank) this tenant. */
    const plannedIds = new Map();
    const plan = (roleId, id) => {
      if (!plannedIds.has(roleId)) plannedIds.set(roleId, new Set());
      plannedIds.get(roleId).add(id);
    };

    const targets = [];
    for (const [target, grants] of Object.entries(ROLE_GRANTS)) {
      const found = findTargetRole(tenant.roles, target);
      if (found.ambiguous) {
        ambiguous.push({ name: target, candidates: found.ambiguous });
        continue;
      }
      if (!found.role) {
        missingRoles.push(target);
        continue;
      }
      const role = found.role;
      const held = new Set(role.permissionIds);
      const add = [];
      const alreadyHeld = [];
      for (const grant of grants) {
        const row = { ...grant, permissionId: idByKey.get(keyOf(grant)) };
        if (held.has(row.permissionId)) {
          alreadyHeld.push(row);
        } else {
          add.push(row);
          plan(role.id, row.permissionId);
        }
      }
      totals.add += add.length;
      roles.push({
        target,
        role: role.name,
        roleId: role.id,
        add,
        alreadyHeld,
      });
      targets.push({ target, role, grants });
    }

    // Rank preservation (Manager only here: report, never propagate).
    for (const { target, role: targetRole, grants } of targets) {
      const delta = new Set(grants.map(keyOf));
      const pre = [...heldKeysOf(targetRole)].filter((k) => !delta.has(k));
      if (pre.length === 0) {
        warnings.push(
          `${targetRole.name} (${target}) has no pre-linked-money permissions; rank preservation skipped for it`,
        );
        continue;
      }
      // Baseline = factory pre-linked-money set ∪ the tenant's current pre-linked-money.
      const factoryPre = (
        FACTORY_PRE_LINKED_MONEY_ROLES.find((r) => r.name === target)?.grants ??
        []
      )
        .map(keyOf)
        .filter((k) => !delta.has(k));
      const preRows = [...new Set([...factoryPre, ...pre])].map((k) => {
        const [subject, action] = k.split(':');
        return { subject, action };
      });
      for (const other of tenant.roles) {
        if (other.id === targetRole.id) continue;
        const otherKeys = heldKeysOf(other);
        if (!preRows.every((p) => covers(otherKeys, p))) continue;
        if (target === TOP_ROLE) {
          warnings.push(
            `${other.name} held every pre-linked-money permission of ${targetRole.name}; not granted (${TOP_ROLE} is the top factory role), review it in Roles`,
          );
          continue;
        }
        const add = [];
        for (const grant of grants) {
          const id = idByKey.get(keyOf(grant));
          if (covers(otherKeys, grant)) continue;
          if (plannedIds.get(other.id)?.has(id)) continue;
          add.push({ ...grant, permissionId: id });
          plan(other.id, id);
        }
        if (add.length === 0) continue;
        totals.rank += add.length;
        rankGrants.push({
          role: other.name,
          roleId: other.id,
          via: target,
          add,
        });
      }
    }

    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      roles,
      rankGrants,
      missingRoles,
      ambiguous,
      warnings,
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
  // Every row: rank preservation compares whole permission sets.
  const permissions = await prisma.permission.findMany({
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
    for (const rank of tenant.rankGrants) {
      console.log(
        `  WARNING rank preservation: ${rank.role} held every pre-linked-money permission of ${rank.via}; it also gets its new rows so it keeps outranking it`,
      );
      for (const row of rank.add) {
        console.log(
          `  ${rank.role}: ${w('would add', 'added')} ${row.action}:${row.subject} (rank, via ${rank.via})`,
        );
      }
    }
    for (const warning of tenant.warnings) {
      console.log(`  WARNING ${warning}`);
    }
    for (const { name, candidates } of tenant.ambiguous) {
      console.log(
        `  ${name}: AMBIGUOUS, no system role and several name matches (${candidates.join(', ')}); skipped`,
      );
    }
    for (const name of tenant.missingRoles) {
      console.log(`  ${name}: role not found, skipped`);
    }
  }
  console.log(
    `${apply ? 'Done' : 'Would do'}: +${plan.totals.add} grant(s) +${plan.totals.rank} rank-preservation grant(s) across ${plan.tenants.length} tenant(s).`,
  );
}

async function applyPlan(prisma, plan) {
  await prisma.$transaction(async (tx) => {
    for (const tenant of plan.tenants) {
      for (const role of [...tenant.roles, ...tenant.rankGrants]) {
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

module.exports = {
  FACTORY_PRE_LINKED_MONEY_ROLES,
  ROLE_GRANTS,
  findTargetRole,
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
