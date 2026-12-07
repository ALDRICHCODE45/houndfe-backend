// Ops › S14 «quotations.totalCents is always 0. Fix it and backfill existing
// quotations» (owner: «Sí, arreglo y relleno los totales»).
// odd/tasks/audit-decisions-r2.md T9.
//
// Since aad6e4dd the root columns quotations.subtotalCents / discountCents /
// totalCents were never written (always 0) while the API computed the totals
// from the lines (`Quotation.recomputeTotals()`), so the list min/max total
// filter, the sort by total and global search read 0. The app now writes them
// on every save; this script fills the rows written before the fix.
//
// Computation — the SAME arithmetic as `Quotation.recomputeTotals()`
// (src/quotations/domain/quotation.entity.ts) over the STORED line values,
// never a re-pricing (a SENT quotation keeps its frozen lines; a DRAFT keeps
// the lines of its last save):
//   gross line  = reward line ? unit × qty : (unit + discountAmount) × qty
//   net line    = reward line ? unit × qty − discountAmount : unit × qty
//   subtotal    = Σ gross
//   total       = max(0, Σ net − order promotion discountAmountCents)
//   discount    = max(0, subtotal − total)
// (a reward line is a line with `rewardKind` set; its `discountAmountCents` is
// the whole-line saving, otherwise it is the per-unit saving).
// Parity is pinned by src/quotations/infrastructure/
// quotation-totals-backfill.parity.spec.ts, which loads THIS file and compares
// `computeTotals` with the entity's `recomputeTotals()` on edge cases and on
// generated rows (per-unit discounts, rewards, ORDER promotions, clamping).
//
// Only rows whose stored totals differ are updated, with a compare-and-set on
// the old values, by raw SQL so `updatedAt` (and the list sort by it) does not
// move. The apply re-reads and re-plans inside ONE Serializable transaction:
// the printed plan is the executed one. Idempotent: a second run finds nothing.
// Without --apply it only reads and prints the plan, per tenant. Run from the
// app root, AFTER deploying the fix (a pre-fix app does not update the columns
// on line edits; re-running the script after the deploy repairs that).
//
//   node scripts/ops/backfill-quotation-totals.cjs [--apply]
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');

const USAGE = 'node scripts/ops/backfill-quotation-totals.cjs [--apply]';

class OpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const args = { apply: false, help: false };
  for (const arg of argv) {
    if (arg === '--apply' || arg === '--help') args[arg.slice(2)] = true;
    else throw new OpsError('BAD_ARGS', `unknown argument ${arg}`);
  }
  return args;
}

/**
 * `Quotation.recomputeTotals()` over persisted facts.
 * @param {{ items: Array<{ quantity: number, unitPriceCents: number,
 *   discountAmountCents: number | null, rewardKind: string | null }>,
 *   orderDiscountCents: number | null }} q
 */
function computeTotals(q) {
  let subtotalCents = 0;
  let netLinesCents = 0;
  for (const item of q.items) {
    const discount = item.discountAmountCents ?? 0;
    const isReward = item.rewardKind !== null && item.rewardKind !== undefined;
    const lineCents = item.unitPriceCents * item.quantity;
    subtotalCents += isReward
      ? lineCents
      : (item.unitPriceCents + discount) * item.quantity;
    netLinesCents += isReward ? lineCents - discount : lineCents;
  }
  const totalCents = Math.max(0, netLinesCents - (q.orderDiscountCents ?? 0));
  const discountCents = Math.max(0, subtotalCents - totalCents);
  return { subtotalCents, discountCents, totalCents };
}

/** Reads every tenant and every quotation with its pricing facts. */
async function readState(client) {
  const [tenants, rows] = await Promise.all([
    client.tenant.findMany({
      select: { id: true, slug: true },
      orderBy: { slug: 'asc' },
    }),
    client.quotation.findMany({
      select: {
        id: true,
        tenantId: true,
        folio: true,
        status: true,
        subtotalCents: true,
        discountCents: true,
        totalCents: true,
        items: {
          select: {
            quantity: true,
            unitPriceCents: true,
            discountAmountCents: true,
            rewardKind: true,
          },
        },
        appliedOrderPromotion: { select: { discountAmountCents: true } },
      },
      orderBy: [{ tenantId: 'asc' }, { folio: 'asc' }, { id: 'asc' }],
    }),
  ]);
  return {
    tenants,
    quotations: rows.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      folio: r.folio,
      status: r.status,
      stored: {
        subtotalCents: r.subtotalCents,
        discountCents: r.discountCents,
        totalCents: r.totalCents,
      },
      items: r.items,
      orderDiscountCents: r.appliedOrderPromotion?.discountAmountCents ?? null,
    })),
  };
}

const sameTotals = (a, b) =>
  a.subtotalCents === b.subtotalCents &&
  a.discountCents === b.discountCents &&
  a.totalCents === b.totalCents;

/** Pure: the per-tenant plan of rows whose stored totals differ. */
function planBackfill(state) {
  const slugs = new Map(state.tenants.map((t) => [t.id, t.slug]));
  const byTenant = new Map();
  for (const q of state.quotations) {
    if (!byTenant.has(q.tenantId)) {
      byTenant.set(q.tenantId, {
        tenantId: q.tenantId,
        slug: slugs.get(q.tenantId) ?? q.tenantId,
        scanned: 0,
        unchanged: 0,
        updates: [],
      });
    }
    const tenant = byTenant.get(q.tenantId);
    tenant.scanned += 1;
    const next = computeTotals(q);
    if (sameTotals(q.stored, next)) {
      tenant.unchanged += 1;
      continue;
    }
    tenant.updates.push({
      id: q.id,
      folio: q.folio,
      status: q.status,
      lines: q.items.length,
      from: q.stored,
      to: next,
    });
  }
  const tenants = [...byTenant.values()].sort((a, b) =>
    a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0,
  );
  const totals = tenants.reduce(
    (acc, t) => ({
      scanned: acc.scanned + t.scanned,
      updates: acc.updates + t.updates.length,
    }),
    { scanned: 0, updates: 0 },
  );
  return { tenants, totals };
}

/**
 * Executes a plan inside the given transaction client. Compare-and-set on
 * the old values; raw SQL so `updatedAt` is untouched.
 */
async function executePlan(tx, plan) {
  for (const tenant of plan.tenants) {
    for (const u of tenant.updates) {
      const count = await tx.$executeRaw`
        UPDATE "quotations"
        SET "subtotalCents" = ${u.to.subtotalCents},
            "discountCents" = ${u.to.discountCents},
            "totalCents" = ${u.to.totalCents}
        WHERE "id" = ${u.id}
          AND "tenantId" = ${tenant.tenantId}
          AND "subtotalCents" = ${u.from.subtotalCents}
          AND "discountCents" = ${u.from.discountCents}
          AND "totalCents" = ${u.from.totalCents}
      `;
      if (Number(count) !== 1) {
        throw new OpsError(
          'CONCURRENT_CHANGE',
          `quotation ${u.folio ?? u.id} changed during the backfill — rolled back`,
        );
      }
    }
  }
}

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const triple = (t) =>
  `${money(t.subtotalCents)} / ${money(t.discountCents)} / ${money(t.totalCents)}`;

function printPlan(plan, apply) {
  console.log('columns: subtotalCents / discountCents / totalCents');
  for (const tenant of plan.tenants) {
    console.log(
      `tenant ${tenant.slug}: ${tenant.scanned} quotation(s), ` +
        `${tenant.updates.length} ${apply ? 'updated' : 'to update'}, ${tenant.unchanged} already correct`,
    );
    for (const u of tenant.updates) {
      console.log(
        `  ${u.folio ?? u.id} ${u.status} (${u.lines} line(s)): ${triple(u.from)} → ${triple(u.to)}`,
      );
    }
  }
  const t = plan.totals;
  console.log(
    `${apply ? 'Done' : 'Would do'}: ${t.updates} of ${t.scanned} quotation(s) ` +
      `across ${plan.tenants.length} tenant(s).`,
  );
}

function databaseTarget() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new OpsError('NO_DATABASE_URL', 'DATABASE_URL is not set');
  try {
    const u = new URL(raw);
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    throw new OpsError('BAD_DATABASE_URL', 'DATABASE_URL is not a valid URL');
  }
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
    let plan;
    if (args.apply) {
      // Re-read and re-plan inside the transaction: the plan that is printed
      // is the one that was executed.
      await prisma.$transaction(
        async (tx) => {
          plan = planBackfill(await readState(tx));
          await executePlan(tx, plan);
        },
        { isolationLevel: 'Serializable', timeout: 120_000, maxWait: 10_000 },
      );
    } else {
      plan = planBackfill(await readState(prisma));
    }
    printPlan(plan, args.apply);
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = {
  parseArgs,
  computeTotals,
  readState,
  planBackfill,
  executePlan,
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
