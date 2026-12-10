// Chatbot simulator seed › the test customer's backorders through the real
// flow: the bot files a RESTOCK decision (POST /chatbot-api/human-decisions),
// the manager answers it with an estimate (POST /human-decisions/:id/resolve),
// the bot schedules the backorder (POST /chatbot-api/backorders, WAITING) and,
// for the RESERVED case, the manager adds stock (POST /inventory/adjustments)
// so the allocator reserves it in the same transaction (24 h live hold).
//
// Re-runs keep a backorder while it still shows its scenario (RESERVED with
// more than 1 h left). Otherwise the old one is cancelled when still active,
// the product's sellable stock is zeroed and a new run key is used
// (`chatbot-sim:backorder:<slug>:<n>`), so the scenario is always fresh.
'use strict';

const {
  CUSTOMER,
  PRODUCTS,
  simKey,
  stableUuid,
  nextRunKey,
  backorderStillFits,
} = require('./config.cjs');
const { expectStatus, StepError } = require('./common.cjs');
const { adjust, currentQuantity } = require('./catalog.cjs');

const RESTOCK_DAYS = 7;

async function ensureDecision(ctx, spec, product) {
  const { bot, prisma, api, tokens } = ctx;
  const slug = spec.backorder.slug;
  // The intake's X-Idempotency-Key must equal sourceRequestId (a stable UUID
  // here, so a re-run replays the same decision).
  const sourceRequestId = stableUuid(`restock:${slug}`);
  const intake = expectStatus(
    await bot.call('POST', '/chatbot-api/human-decisions', {
      headers: { 'x-idempotency-key': sourceRequestId },
      body: {
        sourceRequestId,
        type: 'RESTOCK',
        productId: product.id,
        productName: spec.name,
        sku: spec.sku,
        requestedQuantity: spec.backorder.quantity,
      },
    }),
    [200, 201],
    `restock decision ${slug}`,
  );
  const decisionId = intake.id ?? intake.decision?.id;
  const row = await prisma.humanDecision.findUniqueOrThrow({
    where: { id: decisionId },
    select: { status: true, version: true },
  });
  if (row.status === 'PENDING') {
    expectStatus(
      await api.http('POST', `/human-decisions/${decisionId}/resolve`, {
        token: tokens.manager,
        body: {
          action: 'PROVIDE_RESTOCK_ESTIMATE',
          restockDays: RESTOCK_DAYS,
          expectedVersion: row.version,
          resolutionRequestId: stableUuid(`resolve:${slug}`),
        },
      }),
      200,
      `resolve decision ${slug}`,
    );
  }
  return decisionId;
}

async function ensureBackorder(ctx, spec, product, customer, decisionId) {
  const { bot, prisma, tenant } = ctx;
  const { slug, status, quantity } = spec.backorder;
  const prefix = simKey('backorder', slug, '');
  const previous = await prisma.backorder.findMany({
    where: { tenantId: tenant.id, idempotencyKey: { startsWith: prefix } },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      folio: true,
      status: true,
      reservedUntil: true,
      idempotencyKey: true,
    },
  });
  const latest = previous[0] ?? null;
  if (backorderStillFits(spec.backorder, latest)) {
    return { ...summary(latest), action: 'existing' };
  }
  if (latest && ['WAITING', 'RESERVED'].includes(latest.status)) {
    expectStatus(
      await bot.call('POST', `/chatbot-api/backorders/${latest.id}/cancel`, {
        body: { reason: 'Simulador: se reinicia el escenario' },
      }),
      200,
      `cancel backorder ${latest.folio}`,
    );
  }
  // Scheduling refuses while stock covers the quantity (STOCK_AVAILABLE_NOW).
  const onHand = await currentQuantity(ctx, product.id);
  await adjust(ctx, product.id, {
    delta: -onHand,
    note: 'Simulador chatbot: producto agotado para el pedido por reposición',
  });
  const key = nextRunKey(
    'backorder',
    slug,
    previous.map((row) => row.idempotencyKey),
  );
  const created = expectStatus(
    await bot.call('POST', '/chatbot-api/backorders', {
      headers: { 'x-idempotency-key': key },
      body: {
        phoneCountryCode: CUSTOMER.phoneCountryCode,
        phone: CUSTOMER.phone,
        customer: { mode: 'existing', customerId: customer.id },
        productId: product.id,
        quantity,
        sourceDecisionId: decisionId,
      },
    }),
    [200, 201],
    `schedule backorder ${slug}`,
  ).backorder;
  if (status === 'RESERVED') {
    // The arrival: exactly the backorder's units, so the shelf shows 0 left.
    await adjust(ctx, product.id, {
      delta: quantity,
      note: 'Simulador chatbot: llegó la mercancía del pedido por reposición',
    });
  }
  const row = await prisma.backorder.findUniqueOrThrow({
    where: { id: created.id },
    select: { id: true, folio: true, status: true, reservedUntil: true },
  });
  if (row.status !== status) {
    throw new StepError(
      `backorder ${row.folio} is ${row.status}, expected ${status} (another WAITING backorder of the product may have been served first)`,
    );
  }
  return { ...summary(row), action: 'created' };
}

function summary(row) {
  return {
    id: row.id,
    folio: row.folio,
    status: row.status,
    reservedUntil: row.reservedUntil ? row.reservedUntil.toISOString() : null,
  };
}

async function run(ctx, { products, customer }) {
  const out = {};
  for (const spec of PRODUCTS.filter((p) => p.backorder)) {
    const product = products[spec.key];
    const decisionId = await ensureDecision(ctx, spec, product);
    out[spec.backorder.slug] = {
      productId: product.id,
      decisionId,
      ...(await ensureBackorder(ctx, spec, product, customer, decisionId)),
    };
  }
  return out;
}

module.exports = { run };
