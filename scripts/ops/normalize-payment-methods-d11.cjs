// Ops › D11 «Efectivo, Tarjeta, Transferencia y Vales» (VENTAS-16) on the
// tenant payment-method catalog (Admin › Métodos de cobro, table
// payment_methods). odd/tasks/audit-fixes-backend.md W3b2b; handoff 58 §D11.
//
// Per tenant:
//   1. Ensures the four canonical methods exist and are active:
//        Efectivo (cash) · Tarjeta (card_debit) · Transferencia (transfer) ·
//        Vales (voucher)
//      Matched by name, trimmed and case-insensitive. Missing → created;
//      inactive → reactivated. A row with that name but another category is
//      a CONFLICT: reported and left untouched (an operator decides).
//      «Tarjeta» accepts card_debit or card_credit.
//   2. DEACTIVATES (isActive = false — never deletes; past payments keep their
//      snapshot) the duplicates «Efectivo en mostrador», «Tarjeta de débito y
//      crédito», «Transferencia SPEI», ONLY when their canonical equivalent is
//      active after step 1 (no conflict).
//
// Idempotent: a second run plans nothing. Without --apply it only reads and
// prints the plan. Run from the app root AFTER `prisma migrate deploy` of
// this release (the VOUCHER category comes from migration
// 20261215000000_payment_method_voucher_other).
//
//   node scripts/ops/normalize-payment-methods-d11.cjs [--tenant <slug>] [--apply]
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');

/** Canonical D11 methods. `accepts` = categories that count as equivalent. */
const CANONICAL_METHODS = [
  { name: 'Efectivo', category: 'CASH', accepts: ['CASH'] },
  {
    name: 'Tarjeta',
    category: 'CARD_DEBIT',
    accepts: ['CARD_DEBIT', 'CARD_CREDIT'],
  },
  { name: 'Transferencia', category: 'TRANSFER', accepts: ['TRANSFER'] },
  { name: 'Vales', category: 'VOUCHER', accepts: ['VOUCHER'] },
];

/** Duplicates (VENTAS-16) → the canonical method that replaces them. */
const DUPLICATES = [
  { name: 'Efectivo en mostrador', canonical: 'Efectivo' },
  { name: 'Tarjeta de débito y crédito', canonical: 'Tarjeta' },
  { name: 'Transferencia SPEI', canonical: 'Transferencia' },
];

const USAGE =
  'node scripts/ops/normalize-payment-methods-d11.cjs [--tenant <slug>] [--apply]';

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

const norm = (name) => String(name).trim().toLocaleLowerCase('es-MX');
const findByName = (methods, name) =>
  methods.find((m) => norm(m.name) === norm(name));

/**
 * Pure planning.
 *
 * @param {{ tenants: { id: string, slug: string,
 *   methods: { id: string, name: string, category: string, isActive: boolean }[] }[] }} input
 */
function planNormalization({ tenants }) {
  const totals = { create: 0, reactivate: 0, deactivate: 0, conflicts: 0 };
  const planned = tenants.map((tenant) => {
    const canonical = [];
    const activeCanonical = new Set();
    for (const def of CANONICAL_METHODS) {
      const row = findByName(tenant.methods, def.name);
      if (!row) {
        canonical.push({
          name: def.name,
          action: 'create',
          category: def.category,
        });
        activeCanonical.add(def.name);
        totals.create += 1;
      } else if (!def.accepts.includes(row.category)) {
        canonical.push({
          name: row.name,
          action: 'conflict',
          id: row.id,
          category: row.category,
          expected: def.category,
        });
        totals.conflicts += 1;
      } else if (!row.isActive) {
        canonical.push({
          name: row.name,
          action: 'reactivate',
          id: row.id,
          category: row.category,
        });
        activeCanonical.add(def.name);
        totals.reactivate += 1;
      } else {
        canonical.push({
          name: row.name,
          action: 'keep',
          id: row.id,
          category: row.category,
        });
        activeCanonical.add(def.name);
      }
    }
    const duplicates = [];
    for (const dup of DUPLICATES) {
      const row = findByName(tenant.methods, dup.name);
      if (!row) continue;
      if (!row.isActive) {
        duplicates.push({
          name: row.name,
          action: 'already-inactive',
          id: row.id,
          canonical: dup.canonical,
        });
      } else if (activeCanonical.has(dup.canonical)) {
        duplicates.push({
          name: row.name,
          action: 'deactivate',
          id: row.id,
          canonical: dup.canonical,
        });
        totals.deactivate += 1;
      } else {
        duplicates.push({
          name: row.name,
          action: 'kept-no-equivalent',
          id: row.id,
          canonical: dup.canonical,
        });
      }
    }
    return { tenantId: tenant.id, slug: tenant.slug, canonical, duplicates };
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
    select: { id: true, slug: true },
  });
  if (args.tenant && tenants.length === 0) {
    throw new OpsError('TENANT_NOT_FOUND', `tenant "${args.tenant}"`);
  }
  const methods = await prisma.paymentMethod.findMany({
    where: { tenantId: { in: tenants.map((t) => t.id) } },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      tenantId: true,
      name: true,
      category: true,
      isActive: true,
    },
  });
  return {
    tenants: tenants.map((t) => ({
      id: t.id,
      slug: t.slug,
      methods: methods.filter((m) => m.tenantId === t.id),
    })),
  };
}

const lower = (category) => String(category).toLowerCase();

function printPlan(plan, apply) {
  const w = (dry, done) => (apply ? done : dry);
  for (const tenant of plan.tenants) {
    console.log(`tenant ${tenant.slug}`);
    for (const row of tenant.canonical) {
      if (row.action === 'create') {
        console.log(
          `  ${row.name}: ${w('would create', 'created')} (${lower(row.category)})`,
        );
      } else if (row.action === 'reactivate') {
        console.log(
          `  ${row.name}: ${w('would reactivate', 'reactivated')} (${lower(row.category)})`,
        );
      } else if (row.action === 'keep') {
        console.log(`  ${row.name}: already active (${lower(row.category)})`);
      } else {
        console.log(
          `  ${row.name}: CONFLICT category ${lower(row.category)}, expected ${lower(row.expected)} — left untouched`,
        );
      }
    }
    for (const row of tenant.duplicates) {
      if (row.action === 'deactivate') {
        console.log(
          `  ${row.name}: ${w('would deactivate', 'deactivated')} (duplicate of ${row.canonical})`,
        );
      } else if (row.action === 'already-inactive') {
        console.log(
          `  ${row.name}: already inactive (duplicate of ${row.canonical})`,
        );
      } else {
        console.log(
          `  ${row.name}: kept active — ${row.canonical} is not available (conflict)`,
        );
      }
    }
  }
  const t = plan.totals;
  console.log(
    `${apply ? 'Done' : 'Would do'}: ${t.create} created, ${t.reactivate} reactivated, ${t.deactivate} deactivated, ${t.conflicts} conflict(s), across ${plan.tenants.length} tenant(s).`,
  );
}

async function applyPlan(prisma, plan) {
  await prisma.$transaction(async (tx) => {
    for (const tenant of plan.tenants) {
      for (const row of tenant.canonical) {
        if (row.action === 'create') {
          await tx.paymentMethod.create({
            data: {
              tenantId: tenant.tenantId,
              name: row.name,
              category: row.category,
              isActive: true,
            },
          });
        } else if (row.action === 'reactivate') {
          await tx.paymentMethod.updateMany({
            where: { id: row.id, tenantId: tenant.tenantId },
            data: { isActive: true },
          });
        }
      }
      for (const row of tenant.duplicates) {
        if (row.action === 'deactivate') {
          await tx.paymentMethod.updateMany({
            where: { id: row.id, tenantId: tenant.tenantId },
            data: { isActive: false },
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
    const plan = planNormalization(await readState(prisma, args));
    if (args.apply) await applyPlan(prisma, plan);
    printPlan(plan, args.apply);
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = {
  CANONICAL_METHODS,
  DUPLICATES,
  parseArgs,
  planNormalization,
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
