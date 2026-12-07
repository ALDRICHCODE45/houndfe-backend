// Offline: `node --test scripts/ops/check-barcode-duplicates.test.cjs`
// Pure analysis, report and exit code (no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EXIT_IN_TABLE_DUPLICATES,
  analyzeBarcodes,
  exitCodeFor,
  parseArgs,
  printReport,
  twinKey,
} = require('./check-barcode-duplicates.cjs');

const product = (id, barcode, name = `P ${id}`, tenantId = 't1') => ({
  id,
  tenantId,
  name,
  barcode,
});
const variant = (id, barcode, productId = 'px', tenantId = 't1') => ({
  id,
  tenantId,
  name: `V ${id}`,
  barcode,
  productId,
  productName: `P ${productId}`,
});

test('twinKey mirrors GET /search exact (barcodeCandidates): UPC-A ↔ EAN-13 with one leading zero', () => {
  assert.equal(twinKey('036000291452'), '0036000291452');
  assert.equal(twinKey('0036000291452'), '0036000291452');
  assert.equal(twinKey('4006381333931'), '4006381333931');
  // UPC-E is NOT expanded (search does not expand it), free codes are themselves.
  assert.equal(twinKey('04252614'), '04252614');
  assert.equal(twinKey('ABC-123'), 'ABC-123');
  assert.equal(twinKey('12345678901'), '12345678901');
});

test('in-table duplicates per table (what aborts the migration), with ids and names', () => {
  const result = analyzeBarcodes({
    products: [product('p1', 'A'), product('p2', 'A'), product('p3', 'B')],
    variants: [variant('v1', 'C'), variant('v2', 'C'), variant('v3', 'B')],
  });
  const t1 = result.get('t1');
  assert.deepEqual(
    t1.inTable.map((g) => [g.table, g.barcode, g.holders.map((h) => h.id)]),
    [
      ['products', 'A', ['p1', 'p2']],
      ['variants', 'C', ['v1', 'v2']],
    ],
  );
  assert.equal(t1.inTable[0].holders[0].label, 'P p1');
  assert.equal(t1.inTable[1].holders[0].label, 'P px / V v1');
  // B: one product + one variant → cross-table, not in-table.
  assert.deepEqual(
    t1.crossTable.map((g) => [g.barcode, g.holders.map((h) => h.id)]),
    [['B', ['p3', 'v3']]],
  );
  assert.equal(exitCodeFor({ inTable: t1.inTable.length }), EXIT_IN_TABLE_DUPLICATES);
});

test('UPC-A ↔ EAN-13 twins across or within tables; exact values only (no trimming); per tenant', () => {
  const result = analyzeBarcodes({
    products: [
      product('p1', '036000291452'),
      product('p2', ' X'),
      product('p3', 'X'),
      product('p9', '036000291452', 'Other tenant', 't2'),
    ],
    variants: [variant('v1', '0036000291452'), variant('v9', '036000291452', 'py', 't2')],
  });
  const t1 = result.get('t1');
  assert.deepEqual(t1.inTable, []);
  assert.deepEqual(t1.crossTable, []);
  assert.deepEqual(
    t1.twins.map((g) => [g.forms, g.holders.map((h) => h.id)]),
    [[['0036000291452', '036000291452'], ['p1', 'v1']]],
  );
  // t2: the same exact code on a product and a variant → cross-table only.
  const t2 = result.get('t2');
  assert.deepEqual(t2.twins, []);
  assert.deepEqual(t2.crossTable.map((g) => g.barcode), ['036000291452']);
  assert.equal(exitCodeFor({ inTable: 0, crossTable: 1, twins: 1 }), 0);
});

test('a clean tenant has no entry; the report prints every finding with ids and returns the totals', () => {
  const findings = analyzeBarcodes({
    products: [product('p1', 'A'), product('p2', 'A'), product('p3', 'OK', 'Ok', 't2')],
    variants: [variant('v1', '0036000291452'), variant('v2', '036000291452', 'pz')],
  });
  assert.equal(findings.has('t2'), false);
  const lines = [];
  const totals = printReport(
    [
      { id: 't1', slug: 'centro' },
      { id: 't2', slug: 'norte' },
    ],
    findings,
    (line) => lines.push(line),
  );
  assert.deepEqual(totals, { inTable: 1, crossTable: 0, twins: 1 });
  assert.deepEqual(lines, [
    'tenant centro',
    '  in-table duplicates (the migration ABORTS on these): 1',
    '    products "A":',
    '      product p1 "P p1"',
    '      product p2 "P p2"',
    '  cross-table product↔variant duplicates: 0',
    '  UPC-A↔EAN-13 twin duplicates: 1',
    '    "0036000291452" ~ "036000291452":',
    '      variant v1 "P px / V v1" (product px) [0036000291452]',
    '      variant v2 "P pz / V v2" (product pz) [036000291452]',
    'tenant norte',
    '  no duplicates',
    'Total: 1 in-table duplicate(s) (abort the migration), 0 cross-table duplicate(s), 1 twin duplicate(s) across 2 tenant(s).',
  ]);
  assert.equal(exitCodeFor(totals), 2);
});

test('parseArgs: --tenant (both forms), --help; anything else (e.g. --apply) is rejected', () => {
  assert.deepEqual(parseArgs([]), { tenant: null, help: false });
  assert.deepEqual(parseArgs(['--tenant', ' centro ']), { tenant: 'centro', help: false });
  assert.deepEqual(parseArgs(['--tenant=norte']), { tenant: 'norte', help: false });
  assert.deepEqual(parseArgs(['--help']), { tenant: null, help: true });
  assert.throws(() => parseArgs(['--apply']), { code: 'BAD_ARGS' });
  assert.throws(() => parseArgs(['--tenant']), { code: 'BAD_ARGS' });
});

test('R3-005: a whitespace-only --tenant is rejected with the usage (never a silent all-tenant scan)', () => {
  for (const argv of [['--tenant', '   '], ['--tenant=  '], ['--tenant', '\t'], ['--tenant=']]) {
    assert.throws(() => parseArgs(argv), (err) => {
      assert.equal(err.code, 'BAD_ARGS');
      assert.match(err.message, /--tenant needs a value/);
      assert.match(err.message, /Usage: node scripts\/ops\/check-barcode-duplicates\.cjs \[--tenant <slug>\]/);
      return true;
    });
  }
});

test('R3-005: the CLI exits non-zero with the usage on a whitespace-only --tenant, before touching any database', () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, 'check-barcode-duplicates.cjs'), '--tenant', '  '],
    // No DATABASE_URL and a cwd without .env: argument parsing must fail first.
    { cwd: __dirname, env: { PATH: process.env.PATH }, encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /FAILED BAD_ARGS: --tenant needs a value/);
  assert.match(result.stderr, /Usage: node scripts\/ops\/check-barcode-duplicates\.cjs/);
});
