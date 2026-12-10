// Offline: `node --test 'scripts/chatbot-sim/*.test.cjs'` (no database, no network).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseCommand,
  requestState,
  apiUrl,
  cachedTokenUsable,
} = require('./staff.cjs');

test('parseCommand: resolve-restock defaults to 7 days, accepts unavailable, rejects bad days', () => {
  assert.deepEqual(parseCommand(['resolve-restock', 'd1']), {
    command: 'resolve-restock',
    decisionId: 'd1',
    days: 7,
  });
  assert.deepEqual(parseCommand(['resolve-restock', 'd1', 'unavailable']), {
    command: 'resolve-restock',
    decisionId: 'd1',
    unavailable: true,
  });
  assert.throws(() => parseCommand(['resolve-restock', 'd1', '0']), /1 a 365/);
  assert.throws(() => parseCommand(['resolve-restock']), /decisionId/);
});

test('parseCommand: arrive with optional --variant; positive quantity', () => {
  assert.deepEqual(parseCommand(['arrive', 'p1', '2.5']), {
    command: 'arrive',
    productId: 'p1',
    quantity: 2.5,
    variantId: null,
  });
  assert.equal(parseCommand(['arrive', 'p1', '3', '--variant', 'v1']).variantId, 'v1');
  assert.throws(() => parseCommand(['arrive', 'p1', '-1']), /mayor que 0/);
});

test('parseCommand: receipts, requests and free text', () => {
  assert.deepEqual(parseCommand(['confirm-receipt', 's', 'r']), {
    command: 'confirm-receipt',
    saleId: 's',
    receiptId: 'r',
    amountCents: null,
  });
  assert.equal(parseCommand(['confirm-receipt', 's', 'r', '45900']).amountCents, 45900);
  assert.throws(() => parseCommand(['confirm-receipt', 's', 'r', '1.5']), /entero/);
  assert.match(parseCommand(['reject-receipt', 's', 'r']).customerReason, /comprobante/);
  assert.equal(
    parseCommand(['reject-receipt', 's', 'r', 'No', 'se', 'lee']).customerReason,
    'No se lee',
  );
  assert.deepEqual(parseCommand(['finish', 'q', 'Listo', 'gracias']), {
    command: 'finish',
    requestId: 'q',
    text: 'Listo gracias',
  });
  assert.equal(parseCommand(['message', 'q', 'Hola']).text, 'Hola');
  assert.equal(parseCommand(['reply', 'q', 'Sí']).command, 'reply');
  assert.throws(() => parseCommand(['message', 'q']), /texto/);
  assert.throws(() => parseCommand(['nope']), /Uso/);
  assert.throws(() => parseCommand([]), /Uso/);
});

test('requestState reads version and the live-session epoch', () => {
  assert.deepEqual(
    requestState({ version: 3, status: 'IN_PROGRESS', liveSession: { handoffEpoch: 2 } }),
    { version: 3, epoch: 2, status: 'IN_PROGRESS' },
  );
  assert.deepEqual(requestState({ request: { version: 1, status: 'NEW' } }), {
    version: 1,
    epoch: null,
    status: 'NEW',
  });
});

test('apiUrl defaults to the local PORT and refuses remote hosts', () => {
  assert.equal(apiUrl({}), 'http://127.0.0.1:3000');
  assert.equal(apiUrl({ PORT: '3010' }), 'http://127.0.0.1:3010');
  assert.equal(apiUrl({ CHATBOT_SIM_API_URL: 'http://localhost:4000/' }), 'http://localhost:4000');
  assert.throws(() => apiUrl({ CHATBOT_SIM_API_URL: 'https://api.example.com' }), /local/);
  assert.equal(
    apiUrl({ CHATBOT_SIM_API_URL: 'https://api.example.com', SHOWCASE_ALLOW: '1' }),
    'https://api.example.com',
  );
});

test('cachedTokenUsable: same API/user/sucursal and more than 60 s left', () => {
  const jwt = (exp) =>
    `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`;
  const now = 1_000_000_000_000;
  const wanted = { apiUrl: 'http://127.0.0.1:3000', email: 'm', tenantId: 't' };
  const cache = { ...wanted, token: jwt(now / 1000 + 600) };
  assert.equal(cachedTokenUsable(cache, wanted, now), true);
  assert.equal(cachedTokenUsable({ ...cache, token: jwt(now / 1000 + 30) }, wanted, now), false);
  assert.equal(cachedTokenUsable({ ...cache, tenantId: 'other' }, wanted, now), false);
  assert.equal(cachedTokenUsable(null, wanted, now), false);
  assert.equal(cachedTokenUsable({ ...cache, token: 'garbage' }, wanted, now), false);
});
