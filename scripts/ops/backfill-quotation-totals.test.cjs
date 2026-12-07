// Offline: `node --test scripts/ops/backfill-quotation-totals.test.cjs`
// (pure computation, planning and execution against an in-memory fake
// transaction; no DB). Parity with the entity's `recomputeTotals()` is pinned
// separately by src/quotations/infrastructure/
// quotation-totals-backfill.parity.spec.ts (Jest, loads this script).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseArgs,
  computeTotals,
  planBackfill,
  executePlan,
} = require('./backfill-quotation-totals.cjs');

const line = (quantity, unitPriceCents, discountAmountCents = 0, rewardKind = null) => ({
  quantity,
  unitPriceCents,
  discountAmountCents,
  rewardKind,
});
const ZERO = { subtotalCents: 0, discountCents: 0, totalCents: 0 };
const quotation = (id, tenantId, items, over = {}) => ({
  id,
  tenantId,
  folio: `C-202612-${id}`,
  status: 'DRAFT',
  stored: ZERO,
  items,
  orderDiscountCents: null,
  ...over,
});
const TENANTS = [
  { id: 't1', slug: 'centro' },
  { id: 't2', slug: 'norte' },
];

test('parseArgs: dry run by default, --apply, rejects unknown flags', () => {
  assert.deepEqual(parseArgs([]), { apply: false, help: false });
  assert.deepEqual(parseArgs(['--apply']), { apply: true, help: false });
  assert.throws(() => parseArgs(['--force']), { code: 'BAD_ARGS' });
});

test('computeTotals: plain lines', () => {
  assert.deepEqual(computeTotals({ items: [line(3, 1450)], orderDiscountCents: null }), {
    subtotalCents: 4350,
    discountCents: 0,
    totalCents: 4350,
  });
  assert.deepEqual(computeTotals({ items: [], orderDiscountCents: null }), ZERO);
});

test('computeTotals: per-unit discount is added back to the gross', () => {
  // unit already NET (4500) with a per-unit saving of 500, qty 2.
  assert.deepEqual(computeTotals({ items: [line(2, 4500, 500)], orderDiscountCents: null }), {
    subtotalCents: 10000,
    discountCents: 1000,
    totalCents: 9000,
  });
});

test('computeTotals: a reward line keeps the full unit price and saves the whole-line amount', () => {
  // 3x2 on 3 × 1000: gross 3000, whole-line saving 1000.
  assert.deepEqual(
    computeTotals({ items: [line(3, 1000, 1000, 'BUY_X_GET_Y')], orderDiscountCents: null }),
    { subtotalCents: 3000, discountCents: 1000, totalCents: 2000 },
  );
});

test('computeTotals: the ORDER promotion comes off last and the total clamps at 0', () => {
  assert.deepEqual(
    computeTotals({
      items: [line(2, 4500, 500), line(3, 1000, 1000, 'CAPPED_DISCOUNT')],
      orderDiscountCents: 500,
    }),
    { subtotalCents: 13000, discountCents: 2500, totalCents: 10500 },
  );
  assert.deepEqual(computeTotals({ items: [line(1, 300)], orderDiscountCents: 900 }), {
    subtotalCents: 300,
    discountCents: 300,
    totalCents: 0,
  });
});

test('computeTotals: a null discountAmountCents counts as 0', () => {
  assert.deepEqual(computeTotals({ items: [line(2, 700, null)], orderDiscountCents: null }), {
    subtotalCents: 1400,
    discountCents: 0,
    totalCents: 1400,
  });
});

test('planBackfill: only rows whose stored totals differ, grouped per tenant', () => {
  const plan = planBackfill({
    tenants: TENANTS,
    quotations: [
      quotation('000011', 't1', [line(3, 1450)]),
      quotation('000012', 't1', [line(2, 5340)], {
        status: 'SENT',
        stored: { subtotalCents: 10680, discountCents: 0, totalCents: 10680 },
      }),
      quotation('000001', 't2', [], { status: 'CANCELLED' }),
      quotation('000002', 't2', [line(1, 999)]),
    ],
  });

  assert.deepEqual(plan.totals, { scanned: 4, updates: 2 });
  const [centro, norte] = plan.tenants;
  assert.equal(centro.slug, 'centro');
  assert.equal(centro.unchanged, 1);
  assert.deepEqual(
    centro.updates.map((u) => [u.folio, u.to.totalCents]),
    [['C-202612-000011', 4350]],
  );
  assert.deepEqual(centro.updates[0].from, ZERO);
  assert.equal(norte.slug, 'norte');
  assert.equal(norte.unchanged, 1, 'an empty quotation with 0 totals is already correct');
  assert.deepEqual(norte.updates.map((u) => u.to.totalCents), [999]);
});

/** In-memory fake of the `quotations` table for `$executeRaw`. */
function fakeTx(rows) {
  const table = new Map(rows.map((r) => [r.id, { ...r }]));
  return {
    table,
    async $executeRaw(strings, ...values) {
      const sql = strings.join('?');
      assert.match(sql, /UPDATE "quotations"/);
      assert.doesNotMatch(sql, /updatedAt/, 'updatedAt must not move');
      const [sub, disc, total, id, tenantId, oldSub, oldDisc, oldTotal] = values;
      const row = table.get(id);
      if (
        !row ||
        row.tenantId !== tenantId ||
        row.subtotalCents !== oldSub ||
        row.discountCents !== oldDisc ||
        row.totalCents !== oldTotal
      ) {
        return 0;
      }
      Object.assign(row, { subtotalCents: sub, discountCents: disc, totalCents: total });
      return 1;
    },
  };
}

const storedState = (tx, quotations) => ({
  tenants: TENANTS,
  quotations: quotations.map((q) => {
    const row = tx.table.get(q.id);
    return {
      ...q,
      stored: {
        subtotalCents: row.subtotalCents,
        discountCents: row.discountCents,
        totalCents: row.totalCents,
      },
    };
  }),
});

test('executePlan: writes the planned totals; a second plan is empty (idempotent)', async () => {
  const quotations = [
    quotation('a', 't1', [line(3, 1450)]),
    quotation('b', 't2', [line(2, 4500, 500)], { orderDiscountCents: 1000 }),
  ];
  const tx = fakeTx(quotations.map((q) => ({ id: q.id, tenantId: q.tenantId, ...ZERO })));

  const first = planBackfill(storedState(tx, quotations));
  assert.equal(first.totals.updates, 2);
  await executePlan(tx, first);

  assert.deepEqual(
    { ...tx.table.get('a') },
    { id: 'a', tenantId: 't1', subtotalCents: 4350, discountCents: 0, totalCents: 4350 },
  );
  assert.deepEqual(
    { ...tx.table.get('b') },
    { id: 'b', tenantId: 't2', subtotalCents: 10000, discountCents: 2000, totalCents: 8000 },
  );
  const second = planBackfill(storedState(tx, quotations));
  assert.equal(second.totals.updates, 0);
});

test('executePlan: a row changed after planning aborts with CONCURRENT_CHANGE', async () => {
  const quotations = [quotation('a', 't1', [line(1, 500)])];
  const tx = fakeTx([{ id: 'a', tenantId: 't1', ...ZERO }]);
  const plan = planBackfill(storedState(tx, quotations));
  tx.table.get('a').totalCents = 123; // concurrent writer

  await assert.rejects(executePlan(tx, plan), { code: 'CONCURRENT_CHANGE' });
});
