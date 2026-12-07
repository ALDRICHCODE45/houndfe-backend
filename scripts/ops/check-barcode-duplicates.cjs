// Ops › check barcode duplicates (odd/tasks/barcode-assignment.md T1, S2),
// required BEFORE deploying the release with migration
// 20261219000000_product_barcode_assignment. READ ONLY: it never writes and
// has no --apply.
//
// A barcode is now unique per tenant across products AND variants, and a
// UPC-A (12 digits) and its EAN-13 (the same 12 digits with one leading zero)
// count as the same code, because `GET /search` exact treats them so. Per
// tenant, it lists with ids and names:
//
//   - in-table duplicates: the same stored barcode on two products, or on two
//     variants. The migration's pre-flight ABORTS the deploy on these
//     (BARCODE_DUPLICATES) — fix them first;
//   - cross-table duplicates: the same stored barcode on a product and on a
//     variant. The migration does not see them (no single index spans both
//     tables), but the app now rejects writing either code again and
//     `GET /search` exact can only return one of them;
//   - UPC-A ↔ EAN-13 twins: two stored forms of one code (any table). Same
//     consequence as cross-table.
//
// Archived products count (they keep their code). Values are compared
// exactly as stored (the unique index does no trimming either). The twin
// rule mirrors src/search/domain/search-text.ts barcodeCandidates (pinned by
// check-barcode-duplicates.test.cjs).
//
// Exit code: 2 when there is any in-table duplicate (the migration would
// abort), 0 otherwise (cross-table and twins are reported, not fatal), 1 on
// error. Run from the app root (the directory holding node_modules/ and
// prisma/; /app inside the container):
//
//   node scripts/ops/check-barcode-duplicates.cjs [--tenant <slug>]
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');

const USAGE = 'node scripts/ops/check-barcode-duplicates.cjs [--tenant <slug>]';
const PAGE_SIZE = 5000;
const EXIT_IN_TABLE_DUPLICATES = 2;

class OpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const args = { tenant: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const [key, inline] = argv[i].split(/=(.*)/s, 2);
    if (key === '--help' && inline === undefined) {
      args.help = true;
    } else if (key === '--tenant') {
      // Trimmed first: a blank slug must never fall back to scanning every
      // tenant.
      const value = (inline ?? argv[(i += 1)] ?? '').trim();
      if (!value || value.startsWith('--')) {
        throw new OpsError('BAD_ARGS', `--tenant needs a value. Usage: ${USAGE}`);
      }
      args.tenant = value;
    } else {
      throw new OpsError(
        'BAD_ARGS',
        `unknown argument ${argv[i]}. Usage: ${USAGE}`,
      );
    }
  }
  return args;
}

/**
 * The form a code shares with its twin: a 12-digit UPC-A gets its leading
 * zero (= the 13-digit EAN-13), everything else is itself.
 */
function twinKey(barcode) {
  return /^\d{12}$/.test(barcode) ? `0${barcode}` : barcode;
}

const groupBy = (rows, keyOf) => {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  return groups;
};

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Pure analysis per tenant.
 *
 * @param {{ products: { id: string, tenantId: string, name: string, barcode: string }[],
 *           variants: { id: string, tenantId: string, name: string, barcode: string,
 *                       productId: string, productName: string }[] }} input
 * @returns {Map<string, { inTable: object[], crossTable: object[], twins: object[] }>}
 *   tenantId -> findings (tenants without findings are absent)
 */
function analyzeBarcodes({ products, variants }) {
  const holders = [
    ...products.map((p) => ({
      kind: 'product',
      id: p.id,
      tenantId: p.tenantId,
      barcode: p.barcode,
      label: p.name,
    })),
    ...variants.map((v) => ({
      kind: 'variant',
      id: v.id,
      tenantId: v.tenantId,
      barcode: v.barcode,
      label: `${v.productName} / ${v.name}`,
      productId: v.productId,
    })),
  ];
  const result = new Map();
  for (const [tenantId, rows] of groupBy(holders, (h) => h.tenantId)) {
    const inTable = [];
    const crossTable = [];
    for (const [barcode, same] of groupBy(rows, (h) => h.barcode)) {
      const products = same.filter((h) => h.kind === 'product');
      const variants = same.filter((h) => h.kind === 'variant');
      if (products.length > 1) {
        inTable.push({ table: 'products', barcode, holders: products });
      }
      if (variants.length > 1) {
        inTable.push({ table: 'variants', barcode, holders: variants });
      }
      if (products.length > 0 && variants.length > 0) {
        crossTable.push({ barcode, holders: same });
      }
    }
    const twins = [];
    for (const [key, same] of groupBy(rows, (h) => twinKey(h.barcode))) {
      const forms = [...new Set(same.map((h) => h.barcode))].sort(byText);
      if (forms.length > 1) twins.push({ key, forms, holders: same });
    }
    const sortBy = (field) => (a, b) => byText(a[field], b[field]);
    inTable.sort(sortBy('barcode'));
    crossTable.sort(sortBy('barcode'));
    twins.sort(sortBy('key'));
    if (inTable.length + crossTable.length + twins.length > 0) {
      result.set(tenantId, { inTable, crossTable, twins });
    }
  }
  return result;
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

async function readPaged(delegate, args) {
  const rows = [];
  let cursor;
  for (;;) {
    const page = await delegate.findMany({
      ...args,
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
    cursor = page[page.length - 1].id;
  }
}

async function readBarcodes(prisma, tenantIds) {
  const where = { tenantId: { in: tenantIds }, barcode: { not: null } };
  const products = await readPaged(prisma.product, {
    where,
    select: { id: true, tenantId: true, name: true, barcode: true },
  });
  const variants = await readPaged(prisma.variant, {
    where,
    select: {
      id: true,
      tenantId: true,
      name: true,
      barcode: true,
      productId: true,
      product: { select: { name: true } },
    },
  });
  return {
    products,
    variants: variants.map(({ product, ...v }) => ({
      ...v,
      productName: product.name,
    })),
  };
}

const describeHolder = (h) =>
  h.kind === 'product'
    ? `product ${h.id} "${h.label}"`
    : `variant ${h.id} "${h.label}" (product ${h.productId})`;

/** Prints the report; returns the totals. */
function printReport(tenants, findings, log = console.log) {
  const totals = { inTable: 0, crossTable: 0, twins: 0 };
  for (const tenant of tenants) {
    const f = findings.get(tenant.id);
    log(`tenant ${tenant.slug}`);
    if (!f) {
      log('  no duplicates');
      continue;
    }
    totals.inTable += f.inTable.length;
    totals.crossTable += f.crossTable.length;
    totals.twins += f.twins.length;
    log(
      `  in-table duplicates (the migration ABORTS on these): ${f.inTable.length}`,
    );
    for (const group of f.inTable) {
      log(`    ${group.table} "${group.barcode}":`);
      for (const h of group.holders) log(`      ${describeHolder(h)}`);
    }
    log(`  cross-table product↔variant duplicates: ${f.crossTable.length}`);
    for (const group of f.crossTable) {
      log(`    "${group.barcode}":`);
      for (const h of group.holders) log(`      ${describeHolder(h)}`);
    }
    log(`  UPC-A↔EAN-13 twin duplicates: ${f.twins.length}`);
    for (const group of f.twins) {
      log(`    ${group.forms.map((form) => `"${form}"`).join(' ~ ')}:`);
      for (const h of group.holders) {
        log(`      ${describeHolder(h)} [${h.barcode}]`);
      }
    }
  }
  log(
    `Total: ${totals.inTable} in-table duplicate(s) (abort the migration), ${totals.crossTable} cross-table duplicate(s), ${totals.twins} twin duplicate(s) across ${tenants.length} tenant(s).`,
  );
  return totals;
}

/** 2 when the migration would abort, else 0. */
function exitCodeFor(totals) {
  return totals.inTable > 0 ? EXIT_IN_TABLE_DUPLICATES : 0;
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
  console.log(`READ ONLY on ${databaseTarget()}`);

  const appRequire = createRequire(path.join(appRoot, 'package.json'));
  const { PrismaClient } = appRequire('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const tenants = await prisma.tenant.findMany({
      where: args.tenant ? { slug: args.tenant } : {},
      orderBy: { slug: 'asc' },
      select: { id: true, slug: true },
    });
    if (args.tenant && tenants.length === 0) {
      throw new OpsError('TENANT_NOT_FOUND', `tenant "${args.tenant}"`);
    }
    const rows = await readBarcodes(
      prisma,
      tenants.map((tenant) => tenant.id),
    );
    const totals = printReport(tenants, analyzeBarcodes(rows));
    process.exitCode = exitCodeFor(totals);
  } finally {
    await prisma.$disconnect();
  }
}

module.exports = {
  EXIT_IN_TABLE_DUPLICATES,
  analyzeBarcodes,
  exitCodeFor,
  parseArgs,
  printReport,
  twinKey,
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
