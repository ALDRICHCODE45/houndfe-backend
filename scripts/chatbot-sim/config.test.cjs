// Offline: `node --test 'scripts/chatbot-sim/*.test.cjs'` (no database, no network).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('./config.cjs');

const ROOT = path.resolve(__dirname, '../..');

test('SIM_BOT_SCOPES is the 26 confirmed literals, no duplicates, no wildcards', () => {
  assert.equal(config.SIM_BOT_SCOPES.length, 26);
  assert.equal(new Set(config.SIM_BOT_SCOPES).size, 26);
  for (const scope of config.SIM_BOT_SCOPES) {
    assert.match(scope, /^[a-z-]+:[a-z]+$/, scope);
  }
  assert.ok(Object.isFrozen(config.SIM_BOT_SCOPES));
});

test('every sim scope is required by some route in src/, and every bot route scope is in the list', () => {
  // Literal scopes in @RequiredScopes('…') plus the scope constant files.
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
        files.push(full);
      }
    }
  };
  walk(path.join(ROOT, 'src'));
  const literals = new Set();
  const constants = new Map();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [, args] of text.matchAll(/@RequiredScopes\(([^)]*)\)/g)) {
      for (const [, scope] of args.matchAll(/'([^']+)'/g)) literals.add(scope);
      for (const [, ref] of args.matchAll(/([A-Z_]+_SCOPES\.\w+)/g)) {
        literals.add(ref);
      }
    }
    for (const [, name, body] of text.matchAll(
      /export const ([A-Z_]+_SCOPES) = \{([^}]*)\}/g,
    )) {
      for (const [, key, value] of body.matchAll(/(\w+):\s*'([^']+)'/g)) {
        constants.set(`${name}.${key}`, value);
      }
    }
  }
  const required = new Set(
    [...literals].map((scope) => constants.get(scope) ?? scope),
  );
  const unresolved = [...required].filter((scope) => /_SCOPES\./.test(scope));
  assert.deepEqual(unresolved, [], 'scope constants that could not be read');
  const sim = new Set(config.SIM_BOT_SCOPES);
  assert.deepEqual(
    [...required].filter((scope) => !sim.has(scope)).sort(),
    [],
    'routes need scopes the sim credential lacks',
  );
  assert.deepEqual(
    [...sim].filter((scope) => !required.has(scope)).sort(),
    [],
    'sim scopes no route requires',
  );
});

test('simKey / stableUuid / nextRunKey are stable', () => {
  assert.equal(config.simKey('sale', 'pickup-unpaid', 3), 'chatbot-sim:sale:pickup-unpaid:3');
  const a = config.stableUuid('restock:waiting');
  assert.equal(a, config.stableUuid('restock:waiting'));
  assert.notEqual(a, config.stableUuid('restock:reserved'));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(config.nextRunKey('sale', 'x', []), 'chatbot-sim:sale:x:1');
  assert.equal(
    config.nextRunKey('sale', 'x', [
      'chatbot-sim:sale:x:1',
      'chatbot-sim:sale:x:4',
      'chatbot-sim:sale:xy:9',
      'chatbot-sim:sale:x:abc',
    ]),
    'chatbot-sim:sale:x:5',
  );
});

test('resolveRawKey: default dev key, env override, svc_ prefix enforced', () => {
  assert.equal(config.resolveRawKey({}), config.DEFAULT_RAW_KEY);
  assert.ok(config.DEFAULT_RAW_KEY.startsWith('svc_'));
  assert.equal(
    config.resolveRawKey({ CHATBOT_SIM_KEY: 'svc_abcdefghijklmnopqrstu' }),
    'svc_abcdefghijklmnopqrstu',
  );
  assert.throws(() => config.resolveRawKey({ CHATBOT_SIM_KEY: 'abc_1234567890123456789' }), /svc_/);
  assert.throws(() => config.resolveRawKey({ CHATBOT_SIM_KEY: 'svc_short' }), /20/);
  assert.equal(
    config.hashToken('svc_x'),
    require('node:crypto').createHash('sha256').update('svc_x').digest('hex'),
  );
});

test('planCredential: create, none, update (rotate key / scopes / deactivate duplicates)', () => {
  const scopes = config.SIM_BOT_SCOPES;
  const hash = 'h1';
  assert.equal(config.planCredential([], hash, scopes).action, 'create');
  const ok = { id: 'a', hashedKey: hash, scopes: [...scopes].reverse(), isActive: true, revokedAt: null };
  assert.deepEqual(config.planCredential([ok], hash, scopes).action, 'none');
  const stale = { ...ok, hashedKey: 'old' };
  assert.deepEqual(config.planCredential([stale], hash, scopes), {
    action: 'update',
    id: 'a',
    scopes: [...scopes].sort(),
    deactivate: [],
  });
  const fewer = { ...ok, scopes: ['catalog:read'] };
  assert.equal(config.planCredential([fewer], hash, scopes).action, 'update');
  const dup = { ...stale, id: 'b' };
  const plan = config.planCredential([dup, ok], hash, scopes);
  assert.equal(plan.id, 'a');
  assert.deepEqual(plan.deactivate, ['b']);
  assert.throws(
    () => config.planCredential([], hash, scopes, { name: 'other' }),
    /already used/,
  );
});

test('phones: last10 and collisions ignore formatting', () => {
  assert.equal(config.last10('+52 55 9001 7701'), '5590017701');
  assert.equal(config.last10('5215590017701'), '5590017701');
  const rows = [
    { kind: 'employee', phone: '+52 (55) 9001-7701' },
    { kind: 'tenant', phone: '+52 55 5543 2100' },
    { kind: 'supplier', phone: null },
  ];
  assert.deepEqual(
    config.phoneCollisions('5590017701', rows).map((row) => row.kind),
    ['employee'],
  );
  assert.equal(config.CUSTOMER.phoneCountryCode, '52');
  assert.match(config.CUSTOMER.phone, /^\d{10}$/);
});

test('settingsUpdate: only when hours/subtypes/scheduling differ; keeps everything else', () => {
  const current = {
    version: 4,
    openingHours: {
      timeZone: 'America/Mexico_City',
      days: [{ day: 'MONDAY', ranges: [{ open: '09:00', close: '19:00' }] }],
    },
    closedDates: ['2026-12-25'],
    closedDateReasons: { '2026-12-25': 'Navidad' },
    slas: [
      { subtype: 'RESTOCK', claimMinutes: 60, resolveMinutes: 240 },
      { subtype: 'TALK_TO_HUMAN', claimMinutes: 10, resolveMinutes: 60 },
    ],
    windowWarningMinutes: 120,
    templateName: null,
    templateCostText: 'x',
    enabledSubtypes: ['RESTOCK'],
    receiptCloseMarginMinutes: 60,
    startTimeoutSeconds: 120,
    templateLanguageCode: 'es_MX',
    scheduling: { enabled: false, slotMinutes: 30, slotsOffered: 3, maxScheduledPerSlot: 3 },
    paymentDeadlineHours: 48,
    paymentRemindersEnabled: false,
  };
  const body = config.settingsUpdate(current);
  assert.equal(body.expectedVersion, 4);
  assert.equal(body.openingHours.days.length, 7);
  assert.deepEqual(body.openingHours.days[6], {
    day: 'SUNDAY',
    ranges: [{ open: '08:00', close: '22:00' }],
  });
  assert.deepEqual(body.enabledSubtypes, ['RESTOCK', 'TALK_TO_HUMAN']);
  assert.equal(body.scheduling.enabled, true);
  assert.deepEqual(body.closedDates, ['2026-12-25']);
  assert.equal(body.paymentDeadlineHours, 48);
  const already = {
    ...current,
    openingHours: { ...current.openingHours, days: config.attentionDays() },
    enabledSubtypes: ['TALK_TO_HUMAN', 'RESTOCK'],
    scheduling: { ...current.scheduling, enabled: true },
  };
  assert.equal(config.settingsUpdate(already), null);
});

test('originUpdate: adds the pin, keeps the address, null when pinned', () => {
  const fallback = {
    addressLine1: 'Av. X 1',
    neighborhood: 'N',
    municipality: 'M',
    state: 'S',
    postalCode: '03100',
    contactPhone: '5555432100',
  };
  const body = config.originUpdate({ configured: false, origin: null }, fallback);
  assert.equal(body.addressLine1, 'Av. X 1');
  assert.equal(body.latitude, config.ORIGIN_PIN.latitude);
  assert.equal(body.longitude, config.ORIGIN_PIN.longitude);
  const pinned = { configured: true, origin: { ...fallback, ...config.ORIGIN_PIN } };
  assert.equal(config.originUpdate(pinned, fallback), null);
  const stored = { configured: true, origin: { ...fallback, addressLine1: 'Otra 2', latitude: null, longitude: null } };
  assert.equal(config.originUpdate(stored, fallback).addressLine1, 'Otra 2');
});

test('stockDelta: exact and refill-below modes', () => {
  assert.equal(config.stockDelta(5, undefined), 0);
  assert.equal(config.stockDelta(5, { mode: 'exact', quantity: 0 }), -5);
  assert.equal(config.stockDelta(3000, { mode: 'exact', quantity: 3000 }), 0);
  assert.equal(config.stockDelta(39, { mode: 'min', quantity: 40, refillBelow: 10 }), 0);
  assert.equal(config.stockDelta(9, { mode: 'min', quantity: 40, refillBelow: 10 }), 31);
  assert.equal(config.stockDelta(3, { mode: 'min', quantity: 8 }), 5);
});

test('catalog cases cover every scenario the chatbot asked for', () => {
  const by = Object.fromEntries(config.PRODUCTS.map((p) => [p.key, p]));
  assert.ok(!by.simple.variants && !by.simple.presentations);
  assert.ok(by.variants.variants.some((v) => v.quantity === 0));
  assert.ok(by.variants.variants.some((v) => v.quantity > 0));
  const kg = by.bulk.stock.quantity;
  const packs = by.bulk.presentations.map((p) => Number(p.baseQuantityKg));
  assert.ok(packs.some((q) => q > kg), 'one pack exceeds the bulk stock');
  assert.ok(packs.some((q) => q <= kg), 'other packs fit');
  assert.deepEqual(by.outOfStock.stock, { mode: 'exact', quantity: 0 });
  assert.equal(config.PROMOTION.type, 'PRODUCT_DISCOUNT');
  assert.equal(config.PROMOTION.botEligible, true);
  assert.deepEqual(
    config.PRODUCTS.filter((p) => p.backorder).map((p) => p.backorder.status).sort(),
    ['RESERVED', 'WAITING'],
  );
  for (const p of config.PRODUCTS) {
    assert.match(p.sku, /^SIM-/);
    assert.match(p.image, /^https:\/\//);
    assert.ok(p.priceCents > 0);
  }
  assert.equal(new Set(config.PRODUCTS.map((p) => p.sku)).size, config.PRODUCTS.length);
});

test('productBody: variants vs stock, bulk unit, image', () => {
  const by = Object.fromEntries(config.PRODUCTS.map((p) => [p.key, p]));
  const variants = config.productBody(by.variants, 'cat');
  assert.equal(variants.hasVariants, true);
  assert.equal(variants.variants.length, 3);
  assert.equal(variants.quantity, undefined);
  const bulk = config.productBody(by.bulk, 'cat');
  assert.equal(bulk.unit, 'KILOGRAMO');
  assert.equal(bulk.quantity, 3);
  assert.equal(bulk.soldInBulk, undefined, 'bulk is switched through POST /products/:id/bulk');
  const bo = config.productBody(by.backorderWaiting, 'cat');
  assert.equal(bo.quantity, 0);
  assert.deepEqual(bo.images, [{ url: by.backorderWaiting.image, isMain: true }]);
});

test('saleStillFits: each scenario', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const base = {
    status: 'CONFIRMED',
    fulfillmentMode: 'PICKUP',
    deliveryStatus: 'PENDING',
    paymentStatus: 'CREDIT',
    paidCents: 0,
    paymentIntent: null,
    holdExpiresAt: null,
    pendingReceipts: 0,
  };
  const spec = Object.fromEntries(config.SALES.map((s) => [s.slug, s]));
  assert.equal(config.saleStillFits(spec['pickup-unpaid'], base, now), true);
  assert.equal(config.saleStillFits(spec['pickup-unpaid'], null, now), false);
  assert.equal(config.saleStillFits(spec['pickup-unpaid'], { ...base, status: 'CANCELLED' }, now), false);
  assert.equal(config.saleStillFits(spec['delivery-unpaid'], base, now), false);
  assert.equal(
    config.saleStillFits(spec['delivery-unpaid'], { ...base, fulfillmentMode: 'DELIVERY' }, now),
    true,
  );
  const live = { ...base, paymentIntent: 'IN_STORE', holdExpiresAt: new Date('2026-12-11T12:00:00Z') };
  assert.equal(config.saleStillFits(spec['pickup-pay-in-store'], live, now), true);
  assert.equal(
    config.saleStillFits(
      spec['pickup-pay-in-store'],
      { ...live, holdExpiresAt: new Date('2026-12-10T12:30:00Z') },
      now,
    ),
    false,
    'less than 1 h left',
  );
  assert.equal(config.saleStillFits(spec['pickup-unpaid'], live, now), false);
  const paid = { ...base, fulfillmentMode: 'DELIVERY', paymentStatus: 'PAID', paidCents: 100 };
  assert.equal(config.saleStillFits(spec['paid-pending-delivery'], paid, now), true);
  assert.equal(
    config.saleStillFits(spec['paid-pending-delivery'], { ...paid, deliveryStatus: 'DELIVERED' }, now),
    false,
  );
  assert.equal(config.saleStillFits(spec['receipt-under-review'], base, now), false);
  assert.equal(
    config.saleStillFits(spec['receipt-under-review'], { ...base, pendingReceipts: 1 }, now),
    true,
  );
});

test('backorderStillFits: WAITING as is, RESERVED needs > 1 h of hold', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const waiting = { status: 'WAITING' };
  const reserved = { status: 'RESERVED' };
  assert.equal(config.backorderStillFits(waiting, { status: 'WAITING' }, now), true);
  assert.equal(config.backorderStillFits(waiting, { status: 'RESERVED' }, now), false);
  assert.equal(config.backorderStillFits(waiting, null, now), false);
  assert.equal(
    config.backorderStillFits(reserved, { status: 'RESERVED', reservedUntil: new Date('2026-12-11T00:00:00Z') }, now),
    true,
  );
  assert.equal(
    config.backorderStillFits(reserved, { status: 'RESERVED', reservedUntil: new Date('2026-12-10T12:30:00Z') }, now),
    false,
  );
  assert.equal(config.backorderStillFits(reserved, { status: 'EXPIRED' }, now), false);
});

test('cartTotal sums the evaluated line totals plus shipping', () => {
  const evaluation = { items: [{ finalPriceCents: 10320 }, { finalPriceCents: 45900 }] };
  assert.equal(config.cartTotal(evaluation), 56220);
  assert.equal(config.cartTotal(evaluation, 4500), 60720);
});

test('receiptPng carries the PNG magic bytes', () => {
  const png = config.receiptPng();
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test('storage: MinIO env is https + local; remote endpoints are never local', () => {
  const env = config.minioEnv('/abs/ca.crt', 9010);
  assert.equal(env.PRIVATE_MEDIA_ENDPOINT, 'https://localhost:9010');
  assert.equal(env.SPACES_ENDPOINT, 'https://localhost:9010');
  assert.equal(env.RECEIPTS_SPACES_BUCKET, 'houndfe-sim-receipts');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/abs/ca.crt');
  assert.equal(config.isLocalEndpoint(env.SPACES_ENDPOINT), true);
  assert.equal(config.isLocalEndpoint('https://houndfe-sim.localhost:9010'), true);
  assert.equal(config.isLocalEndpoint('http://127.0.0.1:3000'), true);
  assert.equal(config.isLocalEndpoint('https://nyc3.digitaloceanspaces.com'), false);
  assert.equal(config.isLocalEndpoint('https://localhost.evil.com'), false);
  assert.equal(config.isLocalEndpoint('not a url'), false);
});
