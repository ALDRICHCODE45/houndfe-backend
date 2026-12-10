// Chatbot simulator seed › catalog cases in the sim sucursal, all through the
// API as manager@houndfe.com: a plain product, one with variants (one variant
// at 0), a bulk product with presentations (the 5 kg pack exceeds the 3 kg
// on hand), a fully out-of-stock product, a product with a botEligible
// PRODUCT_DISCOUNT promotion and the two backorder products (stock 0).
// Products match by SKU; stock is restored to its target on every run through
// POST /inventory/adjustments (the backorder module owns the backorder ones).
'use strict';

const { PRODUCTS, PROMOTION, simKey, stockDelta, productBody } = require(
  './config.cjs',
);
const { expectStatus, StepError } = require('./common.cjs');

const BULK_SCALE = 1000;

async function categoryId(ctx, name) {
  const row = await ctx.prisma.category.findUnique({ where: { name } });
  if (row) return row.id;
  const created = expectStatus(
    await ctx.api.http('POST', '/categories', {
      token: ctx.tokens.manager,
      body: { name },
    }),
    201,
    `create category ${name}`,
  );
  return created.id;
}

async function stockSnapshot(ctx, productId) {
  return expectStatus(
    await ctx.api.http('GET', `/inventory/products/${productId}/stock`, {
      token: ctx.tokens.manager,
    }),
    200,
    `stock ${productId}`,
  );
}

/** One adjustment of `delta` on the product (or one variant); version from the snapshot. */
async function adjust(ctx, productId, { variantId = null, delta, note }) {
  if (delta === 0) return false;
  const snapshot = await stockSnapshot(ctx, productId);
  const bucket = variantId
    ? snapshot.variants.find((row) => row.id === variantId)
    : snapshot.product.untracked;
  if (!bucket) throw new StepError(`no stock bucket for ${productId}`);
  const target = variantId ? { productId, variantId } : { productId };
  expectStatus(
    await ctx.api.http('POST', '/inventory/adjustments', {
      token: ctx.tokens.manager,
      headers: {
        'idempotency-key': simKey(
          'adjust',
          productId,
          variantId ?? 'p',
          String(bucket.version),
        ),
      },
      body: {
        target,
        expectedVersion: bucket.version,
        delta,
        reason: delta > 0 ? 'PHYSICAL_COUNT' : 'DATA_ENTRY_CORRECTION',
        note,
      },
    }),
    [200, 201],
    `adjust ${productId} ${delta}`,
  );
  return true;
}

/** Sellable stock of the untracked bucket (base units: grams for bulk). */
async function currentQuantity(ctx, productId, variantId = null) {
  const snapshot = await stockSnapshot(ctx, productId);
  const bucket = variantId
    ? snapshot.variants.find((row) => row.id === variantId)
    : snapshot.product.untracked;
  return bucket?.quantity ?? 0;
}

async function ensureProduct(ctx, spec) {
  const { prisma, tenant, api, tokens } = ctx;
  let row = await prisma.product.findFirst({
    where: { tenantId: tenant.id, sku: spec.sku },
    select: { id: true },
  });
  let created = false;
  if (!row) {
    const body = productBody(spec, await categoryId(ctx, spec.category));
    row = expectStatus(
      await api.http('POST', '/products', { token: tokens.manager, body }),
      201,
      `create product ${spec.sku}`,
    );
    created = true;
  }
  const result = { id: row.id, sku: spec.sku, name: spec.name, created };
  if (spec.bulk) Object.assign(result, await ensureBulk(ctx, spec, row.id));
  if (spec.variants) result.variants = await ensureVariantStock(ctx, spec, row.id);
  if (spec.stock) {
    const scale = spec.bulk ? BULK_SCALE : 1;
    const current = await currentQuantity(ctx, row.id);
    const delta = stockDelta(current, {
      ...spec.stock,
      quantity: spec.stock.quantity * scale,
    });
    await adjust(ctx, row.id, {
      delta,
      note: 'Simulador chatbot: stock de prueba',
    });
    result.stock = current + delta;
    if (spec.bulk) result.stockDisplay = `${(current + delta) / scale} kg`;
  }
  result.priceCents = spec.priceCents;
  return result;
}

async function ensureVariantStock(ctx, spec, productId) {
  const rows = await ctx.prisma.variant.findMany({
    where: { productId },
    select: { id: true, name: true },
  });
  const out = [];
  for (const variant of spec.variants) {
    const row = rows.find((r) => r.name === variant.name);
    if (!row) throw new StepError(`variant missing: ${spec.sku} ${variant.name}`);
    const current = await currentQuantity(ctx, productId, row.id);
    const target =
      variant.quantity === 0
        ? { mode: 'exact', quantity: 0 }
        : { mode: 'min', quantity: variant.quantity };
    const delta = stockDelta(current, target);
    await adjust(ctx, productId, {
      variantId: row.id,
      delta,
      note: 'Simulador chatbot: stock de variante',
    });
    out.push({ id: row.id, name: variant.name, quantity: current + delta });
  }
  return out;
}

async function ensureBulk(ctx, spec, productId) {
  const { api, tokens, prisma } = ctx;
  const product = await prisma.product.findUniqueOrThrow({
    where: { id: productId },
    select: { soldInBulk: true },
  });
  if (!product.soldInBulk) {
    expectStatus(
      await api.http('POST', `/products/${productId}/bulk`, {
        token: tokens.manager,
        body: { soldInBulk: true },
      }),
      200,
      `bulk ${spec.sku}`,
    );
  }
  const listed = expectStatus(
    await api.http(
      'GET',
      `/products/${productId}/presentations?archived=include`,
      { token: tokens.manager },
    ),
    200,
    `presentations ${spec.sku}`,
  );
  const rows = Array.isArray(listed) ? listed : (listed.items ?? []);
  const presentations = [];
  for (const [position, wanted] of spec.presentations.entries()) {
    let row = rows.find((r) => r.name === wanted.name);
    if (!row) {
      row = expectStatus(
        await api.http('POST', `/products/${productId}/presentations`, {
          token: tokens.manager,
          body: { ...wanted, position },
        }),
        201,
        `presentation ${wanted.name}`,
      );
    } else if (row.archivedAt) {
      row = expectStatus(
        await api.http(
          'PATCH',
          `/products/${productId}/presentations/${row.id}`,
          { token: tokens.manager, body: { archived: false } },
        ),
        200,
        `restore presentation ${wanted.name}`,
      );
    }
    presentations.push({
      id: row.id,
      name: row.name,
      baseQuantity: row.baseQuantity,
      priceCents: row.priceCents,
    });
  }
  return { soldInBulk: true, presentations };
}

async function ensurePromotion(ctx, productId) {
  const { prisma, tenant, api, tokens } = ctx;
  const existing = await prisma.promotion.findFirst({
    where: { tenantId: tenant.id, title: PROMOTION.title },
    select: { id: true, botEligible: true },
  });
  if (existing) {
    if (!existing.botEligible) {
      expectStatus(
        await api.http('PATCH', `/promotions/${existing.id}`, {
          token: tokens.manager,
          body: { botEligible: true },
        }),
        200,
        'promotion botEligible',
      );
    }
    return { id: existing.id, title: PROMOTION.title, created: false };
  }
  const created = expectStatus(
    await api.http('POST', '/promotions', {
      token: tokens.manager,
      body: {
        ...PROMOTION,
        targetItems: [{ targetType: 'PRODUCTS', targetId: productId }],
        startDate: new Date(Date.now() - 24 * 3_600_000).toISOString(),
      },
    }),
    201,
    'create promotion',
  );
  return { id: created.id, title: PROMOTION.title, created: true };
}

async function run(ctx) {
  const products = {};
  for (const spec of PRODUCTS) {
    products[spec.key] = await ensureProduct(ctx, spec);
  }
  const promotion = await ensurePromotion(ctx, products.promo.id);
  return { products, promotion };
}

module.exports = { run, adjust, currentQuantity };
