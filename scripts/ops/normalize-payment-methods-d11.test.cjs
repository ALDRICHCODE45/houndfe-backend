// Offline: `node --test scripts/ops/normalize-payment-methods-d11.test.cjs`
// (pure planning part; no DB).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseArgs,
  planNormalization,
} = require('./normalize-payment-methods-d11.cjs');

const pm = (name, category, isActive = true) => ({
  id: `pm-${name}`,
  name,
  category,
  isActive,
});
const tenant = (slug, methods) => ({ id: `t-${slug}`, slug, methods });
const actions = (rows) => rows.map((r) => [r.name, r.action]);

test('audit tenant: creates the missing canonicals and deactivates the three duplicates', () => {
  const plan = planNormalization({
    tenants: [
      tenant('centro', [
        pm('Efectivo en mostrador', 'CASH'),
        pm('Tarjeta de débito y crédito', 'CARD_DEBIT'),
        pm('Transferencia SPEI', 'TRANSFER'),
      ]),
    ],
  });
  const [centro] = plan.tenants;
  assert.deepEqual(actions(centro.canonical), [
    ['Efectivo', 'create'],
    ['Tarjeta', 'create'],
    ['Transferencia', 'create'],
    ['Vales', 'create'],
  ]);
  assert.deepEqual(
    centro.canonical.map((r) => r.category),
    ['CASH', 'CARD_DEBIT', 'TRANSFER', 'VOUCHER'],
  );
  assert.deepEqual(actions(centro.duplicates), [
    ['Efectivo en mostrador', 'deactivate'],
    ['Tarjeta de débito y crédito', 'deactivate'],
    ['Transferencia SPEI', 'deactivate'],
  ]);
  assert.deepEqual(plan.totals, {
    create: 4,
    reactivate: 0,
    deactivate: 3,
    conflicts: 0,
  });
});

test('matches names case-insensitively, reactivates inactive canonicals and accepts a credit-card «Tarjeta»', () => {
  const plan = planNormalization({
    tenants: [
      tenant('norte', [
        pm(' efectivo ', 'CASH', false),
        pm('TARJETA', 'CARD_CREDIT'),
        pm('Transferencia', 'TRANSFER'),
        pm('vales', 'VOUCHER', false),
      ]),
    ],
  });
  const [norte] = plan.tenants;
  assert.deepEqual(actions(norte.canonical), [
    [' efectivo ', 'reactivate'],
    ['TARJETA', 'keep'],
    ['Transferencia', 'keep'],
    ['vales', 'reactivate'],
  ]);
  assert.equal(plan.totals.create, 0);
  assert.equal(plan.totals.reactivate, 2);
});

test('is idempotent: the state after an apply plans nothing', () => {
  const plan = planNormalization({
    tenants: [
      tenant('centro', [
        pm('Efectivo', 'CASH'),
        pm('Tarjeta', 'CARD_DEBIT'),
        pm('Transferencia', 'TRANSFER'),
        pm('Vales', 'VOUCHER'),
        pm('Efectivo en mostrador', 'CASH', false),
        pm('Tarjeta de débito y crédito', 'CARD_DEBIT', false),
        pm('Transferencia SPEI', 'TRANSFER', false),
      ]),
    ],
  });
  assert.deepEqual(plan.totals, {
    create: 0,
    reactivate: 0,
    deactivate: 0,
    conflicts: 0,
  });
  assert.ok(
    plan.tenants[0].duplicates.every((r) => r.action === 'already-inactive'),
  );
});

test('a canonical name with another category is a conflict: untouched, and its duplicate stays active', () => {
  const plan = planNormalization({
    tenants: [
      tenant('sur', [
        pm('Transferencia', 'CASH'),
        pm('Transferencia SPEI', 'TRANSFER'),
      ]),
    ],
  });
  const [sur] = plan.tenants;
  const transfer = sur.canonical.find((r) => r.name === 'Transferencia');
  assert.equal(transfer.action, 'conflict');
  assert.deepEqual(actions(sur.duplicates), [
    ['Transferencia SPEI', 'kept-no-equivalent'],
  ]);
  assert.equal(plan.totals.conflicts, 1);
  assert.equal(plan.totals.deactivate, 0);
});

test('never plans a delete and keeps tenants separate', () => {
  const plan = planNormalization({
    tenants: [
      tenant('a', [pm('Transferencia SPEI', 'TRANSFER')]),
      tenant('b', []),
    ],
  });
  const all = plan.tenants.flatMap((t) => [...t.canonical, ...t.duplicates]);
  assert.ok(all.every((r) => r.action !== 'delete'));
  assert.equal(plan.tenants[1].duplicates.length, 0);
  assert.equal(plan.totals.create, 8);
  assert.equal(plan.totals.deactivate, 1);
});

test('parses --tenant / --apply and rejects unknown flags', () => {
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
  assert.throws(() => parseArgs(['--delete']), { code: 'BAD_ARGS' });
  assert.throws(() => parseArgs(['--tenant']), { code: 'BAD_ARGS' });
});
