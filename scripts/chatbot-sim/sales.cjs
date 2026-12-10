// Chatbot simulator seed › the test customer's orders, created by the bot
// (POST /chatbot-api/checkouts with the sim credential and the bot cashier):
//
//   delivery-unpaid        DELIVERY (FREE zone quote), waiting for the transfer
//   pickup-unpaid          PICKUP, waiting for the transfer (no intent)
//   pickup-pay-in-store    PICKUP + PATCH payment-intent IN_STORE (live hold)
//   paid-pending-delivery  DELIVERY, paid by staff (POST /sales/:id/payments)
//   receipt-under-review   PICKUP + a transfer receipt PENDING review
//                          (skipped with a warning without local storage)
//
// Re-runs keep a sale while it still shows its scenario (saleStillFits);
// otherwise a new run key `chatbot-sim:sale:<slug>:<n>` creates a fresh one.
'use strict';

const {
  CUSTOMER,
  SALES,
  simKey,
  nextRunKey,
  saleStillFits,
  cartTotal,
  receiptPng,
} = require('./config.cjs');
const { expectStatus, StepError } = require('./common.cjs');

const SALE_FIELDS = {
  id: true,
  folio: true,
  status: true,
  fulfillmentMode: true,
  deliveryStatus: true,
  paymentStatus: true,
  paidCents: true,
  totalCents: true,
  paymentIntent: true,
  holdExpiresAt: true,
};

async function latestSale(ctx, slug) {
  const { prisma, tenant } = ctx;
  const prefix = simKey('sale', slug, '');
  const keys = await prisma.saleIdempotency.findMany({
    where: { tenantId: tenant.id, key: { startsWith: prefix } },
    orderBy: { createdAt: 'desc' },
    select: { key: true, saleId: true, status: true },
  });
  const done = keys.find((row) => row.saleId && row.status === 'SUCCEEDED');
  let sale = null;
  if (done) {
    sale = await prisma.sale.findFirst({
      where: { id: done.saleId, tenantId: tenant.id },
      select: SALE_FIELDS,
    });
    if (sale) {
      sale.pendingReceipts = await prisma.receiptEvidence.count({
        where: { saleId: sale.id, status: 'PENDING' },
      });
    }
  }
  return { sale, keys: keys.map((row) => row.key) };
}

async function quote(ctx, item, customer) {
  return expectStatus(
    await ctx.bot.call('POST', '/chatbot-api/shipping/quotes', {
      body: {
        phoneCountryCode: CUSTOMER.phoneCountryCode,
        phone: CUSTOMER.phone,
        items: [{ productId: item.productId, quantity: item.quantity }],
        destination: { shippingAddressId: customer.address.id },
      },
    }),
    [200, 201],
    'shipping quote',
  );
}

async function checkout(ctx, spec, key, { customer, cashierUserId, product }) {
  const item = {
    productId: product.id,
    productName: product.name,
    quantity: 1,
    unitPriceCents: product.priceCents,
  };
  const evaluation = expectStatus(
    await ctx.bot.call('POST', '/chatbot-api/pricing/evaluate-cart', {
      body: {
        phoneCountryCode: CUSTOMER.phoneCountryCode,
        phone: CUSTOMER.phone,
        items: [
          {
            productId: item.productId,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents,
          },
        ],
      },
    }),
    [200, 201],
    'evaluate-cart',
  );
  const body = {
    phoneCountryCode: CUSTOMER.phoneCountryCode,
    phone: CUSTOMER.phone,
    customer: { mode: 'existing', customerId: customer.id },
    sale: { cashierUserId, items: [item], expectedTotalCents: 0 },
  };
  let shippingCents = 0;
  if (spec.mode === 'delivery') {
    const q = await quote(ctx, item, customer);
    shippingCents = q.customerChargeCents ?? 0;
    body.deliveryAddress = {
      mode: 'existing',
      addressId: customer.address.id,
      expectedVersion: customer.address.version,
    };
    body.sale.shipping = { quoteId: q.quoteId };
  } else {
    body.sale.shipping = { mode: 'pickup' };
  }
  body.sale.expectedTotalCents = cartTotal(evaluation, shippingCents);
  const res = await ctx.bot.call('POST', '/chatbot-api/checkouts', {
    headers: { 'x-idempotency-key': key },
    body,
  });
  return expectStatus(res, [200, 201], `checkout ${spec.slug}`).sale;
}

async function uploadReceipt(ctx, sale) {
  const form = new FormData();
  form.append(
    'file',
    new Blob([receiptPng()], { type: 'image/png' }),
    'comprobante.png',
  );
  form.append('declaredAmountCents', String(sale.totalCents));
  form.append('declaredReference', 'SIM-TRF-0001');
  form.append(
    'extracted',
    JSON.stringify({
      amountCents: sale.totalCents,
      reference: 'SIM-TRF-0001',
      bank: 'BBVA',
      confidence: 0.9,
    }),
  );
  const res = await ctx.bot.upload(`/chatbot-api/sales/${sale.id}/receipts`, form, {
    'x-idempotency-key': simKey('receipt', sale.id),
  });
  return expectStatus(res, [200, 201], `receipt ${sale.folio}`);
}

async function ensureSale(ctx, spec, refs) {
  const { prisma, tenant, api, tokens, bot } = ctx;
  if (spec.receipt && !ctx.storage.receipts) {
    return { skipped: ctx.storage.reason };
  }
  const { sale: previous, keys } = await latestSale(ctx, spec.slug);
  if (saleStillFits(spec, previous)) {
    return { ...summary(previous), action: 'existing' };
  }
  const key = nextRunKey('sale', spec.slug, keys);
  const created = await checkout(ctx, spec, key, refs);
  const saleId = created.saleId;
  if (spec.payInStore) {
    expectStatus(
      await bot.call('PATCH', `/chatbot-api/sales/${saleId}/payment-intent`, {
        body: { method: 'IN_STORE' },
      }),
      200,
      'payment-intent',
    );
  }
  if (spec.staffPays) {
    expectStatus(
      await api.http('POST', `/sales/${saleId}/payments`, {
        token: tokens.manager,
        headers: { 'idempotency-key': simKey('pay', saleId) },
        body: { method: 'cash', amountCents: created.totalCents },
      }),
      [200, 201],
      'staff payment',
    );
  }
  let receipt = null;
  if (spec.receipt) {
    receipt = await uploadReceipt(ctx, {
      id: saleId,
      folio: created.folio,
      totalCents: created.totalCents,
    });
  }
  const sale = await prisma.sale.findFirstOrThrow({
    where: { id: saleId, tenantId: tenant.id },
    select: SALE_FIELDS,
  });
  sale.pendingReceipts = receipt ? 1 : 0;
  if (!saleStillFits(spec, sale)) {
    throw new StepError(
      `sale ${sale.folio} does not show ${spec.slug}: ${JSON.stringify(summary(sale))}`,
    );
  }
  return {
    ...summary(sale),
    action: 'created',
    ...(receipt ? { receiptId: receipt.receiptId } : {}),
  };
}

function summary(sale) {
  return {
    id: sale.id,
    folio: sale.folio,
    fulfillmentMode: sale.fulfillmentMode,
    paymentStatus: sale.paymentStatus,
    deliveryStatus: sale.deliveryStatus,
    totalCents: sale.totalCents,
    paymentIntent: sale.paymentIntent ?? null,
    holdExpiresAt: sale.holdExpiresAt ? sale.holdExpiresAt.toISOString() : null,
  };
}

async function run(ctx, refs) {
  const out = {};
  for (const spec of SALES) {
    out[spec.slug] = await ensureSale(ctx, spec, refs);
  }
  // Receipt id of an existing review sale, for the staff CLI.
  const review = out['receipt-under-review'];
  if (review?.id && !review.receiptId) {
    const row = await ctx.prisma.receiptEvidence.findFirst({
      where: { saleId: review.id, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    review.receiptId = row?.id ?? null;
  }
  return out;
}

module.exports = { run };
