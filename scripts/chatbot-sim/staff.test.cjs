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

const {
  extractFlags,
  classifyRequestRef,
  classifySaleRef,
  groupRows,
  requestDecision,
  cancelSettingsBody,
  restoreCommand,
  cancellationResolveBody,
  classifyRefundRef,
  pickRefundForSale,
  settlementBody,
  refundSummary,
  describeDbUrl,
  resolveDatabaseUrl,
  folioNumber,
} = require('./staff.cjs');

const RID = '0b6f1c1e-3a4b-4c5d-8e9f-0a1b2c3d4e5f';

test('parseCommand: set-cancel-mode modes, IMMEDIATE alias, threshold and reminder hours', () => {
  assert.deepEqual(parseCommand(['set-cancel-mode', 'IMMEDIATE']), {
    command: 'set-cancel-mode',
    mode: 'INSTANT',
  });
  assert.deepEqual(parseCommand(['set-cancel-mode', 'always_approval']), {
    command: 'set-cancel-mode',
    mode: 'ALWAYS_APPROVAL',
  });
  assert.deepEqual(
    parseCommand(['set-cancel-mode', 'APPROVAL_ABOVE_THRESHOLD', '50000', '--reminder-hours', '2']),
    {
      command: 'set-cancel-mode',
      mode: 'APPROVAL_ABOVE_THRESHOLD',
      thresholdCents: 50000,
      reminderHours: 2,
    },
  );
  assert.equal(parseCommand(['set-cancel-mode', 'INSTANT', 'null']).thresholdCents, null);
  assert.equal(
    parseCommand(['set-cancel-mode', '--reminder-hours', '168', 'INSTANT']).reminderHours,
    168,
  );
  assert.throws(() => parseCommand(['set-cancel-mode']), /modo/);
  assert.throws(() => parseCommand(['set-cancel-mode', 'NEVER']), /desconocido/);
  assert.throws(() => parseCommand(['set-cancel-mode', 'INSTANT', '-1']), /entero/);
  assert.throws(() => parseCommand(['set-cancel-mode', 'INSTANT', '1.5']), /entero/);
  assert.throws(
    () => parseCommand(['set-cancel-mode', 'INSTANT', '--reminder-hours', '169']),
    /1 a 168/,
  );
  assert.throws(() => parseCommand(['set-cancel-mode', 'INSTANT', '--reminder-hours']), /valor/);
  assert.throws(() => parseCommand(['set-cancel-mode', 'INSTANT', '--nope', 'x']), /desconocida/);
});

test('parseCommand: approve / reject cancellation by id, S-folio or sale folio', () => {
  assert.deepEqual(parseCommand(['approve-cancellation', RID]), {
    command: 'approve-cancellation',
    ref: { kind: 'id', id: RID },
  });
  assert.deepEqual(parseCommand(['approve-cancellation', 's-241', '--reason', 'ok']), {
    command: 'approve-cancellation',
    ref: { kind: 'requestFolio', folio: 241, q: 's-241' },
    reason: 'ok',
  });
  assert.throws(() => parseCommand(['approve-cancellation']), /falta/);
  assert.throws(() => parseCommand(['approve-cancellation', RID, 'extra']), /sobran/);
  assert.deepEqual(
    parseCommand(['reject-cancellation', 'A-202612-000041', 'Ya salió a ruta', '--reason', 'interno']),
    {
      command: 'reject-cancellation',
      ref: { kind: 'saleFolio', saleFolio: 'A-202612-000041' },
      reason: 'interno',
      customerReason: 'Ya salió a ruta',
    },
  );
  assert.equal(
    parseCommand(['reject-cancellation', RID, 'Tu', 'pedido', 'sigue']).customerReason,
    'Tu pedido sigue',
  );
  assert.throws(() => parseCommand(['reject-cancellation', RID]), /motivo/);
  assert.throws(() => parseCommand(['reject-cancellation', RID, 'x'.repeat(301)]), /1 a 300/);
});

test('parseCommand: remind-cancellation and cancel-sale', () => {
  assert.deepEqual(parseCommand(['remind-cancellation', 'S-000007']), {
    command: 'remind-cancellation',
    ref: { kind: 'requestFolio', folio: 7, q: 'S-000007' },
  });
  assert.throws(() => parseCommand(['remind-cancellation', 'A-202612-000041']), /S-000123/);
  assert.throws(() => parseCommand(['remind-cancellation']), /requestId/);
  assert.deepEqual(parseCommand(['cancel-sale', 'A-202612-000041']), {
    command: 'cancel-sale',
    ref: { kind: 'folio', folio: 'A-202612-000041' },
    reason: 'CUSTOMER_REQUEST',
  });
  assert.deepEqual(parseCommand(['cancel-sale', RID, '--reason', 'out_of_stock', '--note', ' sin stock ']), {
    command: 'cancel-sale',
    ref: { kind: 'id', id: RID },
    reason: 'OUT_OF_STOCK',
    note: 'sin stock',
  });
  assert.throws(() => parseCommand(['cancel-sale', RID, '--reason', 'HOLD_EXPIRED']), /CUSTOMER_REQUEST/);
  assert.throws(() => parseCommand(['cancel-sale']), /saleId/);
});

test('helpers: refs, flags, groups and decision', () => {
  assert.equal(classifyRequestRef(' S-0 ').kind, 'saleFolio');
  assert.equal(classifyRequestRef(RID.toUpperCase()).kind, 'id');
  assert.deepEqual(classifySaleRef('A-1'), { kind: 'folio', folio: 'A-1' });
  assert.deepEqual(extractFlags(['a', '--reason', 'r', 'b'], ['reason'], 'x'), {
    flags: { reason: 'r' },
    positional: ['a', 'b'],
  });
  assert.deepEqual(
    groupRows({ items: [{ requests: [{ id: 1 }] }, { requests: [{ id: 2 }, { id: 3 }] }, {}] }).map(
      (r) => r.id,
    ),
    [1, 2, 3],
  );
  assert.deepEqual(groupRows(null), []);
  assert.equal(requestDecision({ decision: { saleFolio: 'A' } }).saleFolio, 'A');
  assert.equal(requestDecision({ request: { decision: { saleFolio: 'B' } } }).saleFolio, 'B');
  assert.equal(requestDecision({}), null);
});

test('cancelSettingsBody keeps absent fields; restoreCommand prints the previous values', () => {
  assert.deepEqual(cancelSettingsBody({ mode: 'ALWAYS_APPROVAL' }), {
    manualPriceManagerApprovalPercent: null,
    botCancelMode: 'ALWAYS_APPROVAL',
  });
  // manualPriceManagerApprovalPercent is mandatory on the PUT: sent back as read.
  assert.deepEqual(
    cancelSettingsBody(
      { mode: 'INSTANT', thresholdCents: null, reminderHours: 24 },
      { manualPriceManagerApprovalPercent: 15, botCancelMode: 'ALWAYS_APPROVAL' },
    ),
    {
      manualPriceManagerApprovalPercent: 15,
      botCancelMode: 'INSTANT',
      botCancelApprovalThresholdCents: null,
      botCancelApprovalReminderHours: 24,
    },
  );
  const previous = {
    botCancelMode: 'INSTANT',
    botCancelApprovalThresholdCents: null,
    botCancelApprovalReminderHours: 24,
  };
  assert.equal(
    restoreCommand(previous, {}),
    'pnpm chatbot-sim:staff set-cancel-mode INSTANT null --reminder-hours 24',
  );
  assert.equal(
    restoreCommand(
      { ...previous, botCancelMode: 'APPROVAL_ABOVE_THRESHOLD', botCancelApprovalThresholdCents: 50000 },
      { CHATBOT_SIM_API_URL: 'http://localhost:3013' },
    ),
    'CHATBOT_SIM_API_URL=http://localhost:3013 pnpm chatbot-sim:staff set-cancel-mode APPROVAL_ABOVE_THRESHOLD 50000 --reminder-hours 24',
  );
  // The restore command parses back to the same settings.
  const plan = parseCommand(restoreCommand(previous, {}).split(' ').slice(2));
  assert.deepEqual(cancelSettingsBody(plan), {
    manualPriceManagerApprovalPercent: null,
    botCancelMode: 'INSTANT',
    botCancelApprovalThresholdCents: null,
    botCancelApprovalReminderHours: 24,
  });
});

test('cancellationResolveBody: approve (optional note) and reject (reason defaulted)', () => {
  assert.deepEqual(cancellationResolveBody({ command: 'approve-cancellation' }, 3), {
    expectedVersion: 3,
    action: 'APPROVE_CANCELLATION',
  });
  assert.equal(
    cancellationResolveBody({ command: 'approve-cancellation', reason: 'ok' }, 3).reason,
    'ok',
  );
  const reject = cancellationResolveBody(
    { command: 'reject-cancellation', customerReason: 'Ya va en camino' },
    4,
  );
  assert.equal(reject.action, 'REJECT_CANCELLATION');
  assert.equal(reject.expectedVersion, 4);
  assert.equal(reject.customerReason, 'Ya va en camino');
  assert.match(reject.reason, /simulador/);
});

const REFUND_ID = 'cmj0abcdefghijklmnopqrstu';

test('parseCommand: settle-refund defaults, flags and validation', () => {
  assert.deepEqual(parseCommand(['settle-refund', REFUND_ID]), {
    command: 'settle-refund',
    ref: { kind: 'id', id: REFUND_ID },
    method: 'bank_transfer',
  });
  assert.deepEqual(
    parseCommand([
      'settle-refund', 'A-202612-000044', '--amount', '1500', '--method', 'CASH', '--reference', ' SPEI 123 ',
    ]),
    {
      command: 'settle-refund',
      ref: { kind: 'saleFolio', saleFolio: 'A-202612-000044' },
      method: 'cash',
      amountCents: 1500,
      reference: 'SPEI 123',
    },
  );
  assert.throws(() => parseCommand(['settle-refund']), /refundId/);
  assert.throws(() => parseCommand(['settle-refund', REFUND_ID, 'extra']), /sobran/);
  assert.throws(() => parseCommand(['settle-refund', REFUND_ID, '--method', 'store_credit']), /bank_transfer/);
  for (const bad of ['0', '-5', '1.5', 'abc', '2147483648']) {
    assert.throws(() => parseCommand(['settle-refund', REFUND_ID, '--amount', bad]), /--amount/, bad);
  }
  assert.throws(() => parseCommand(['settle-refund', REFUND_ID, '--reference', '  ']), /vacío/);
  assert.throws(() => parseCommand(['settle-refund', REFUND_ID, '--amount']), /valor/);
  assert.throws(() => parseCommand(['settle-refund', REFUND_ID, '--foo', 'x']), /desconocida/);
});

test('classifyRefundRef: cuid → id, anything else → sale folio', () => {
  assert.deepEqual(classifyRefundRef(` ${REFUND_ID} `), { kind: 'id', id: REFUND_ID });
  assert.equal(classifyRefundRef('A-202612-000044').kind, 'saleFolio');
  // A UUID is not a refund id (refunds are cuid()).
  assert.equal(classifyRefundRef('5c7b8a1e-1111-4222-8333-444455556666').kind, 'saleFolio');
});

test('pickRefundForSale: exact sale folio, open refund, ambiguity', () => {
  const r = (id, folio, remainingCents, status = 'PENDING') => ({ id, sale: { folio }, remainingCents, status });
  assert.equal(pickRefundForSale([r('a', 'A-1', 0, 'SETTLED'), r('b', 'A-1', 500), r('c', 'A-10', 9)], 'A-1').id, 'b');
  assert.throws(() => pickRefundForSale([r('c', 'A-10', 9)], 'A-1'), /no hay reembolso/);
  assert.throws(() => pickRefundForSale([], 'A-1'), /no hay reembolso/);
  assert.throws(() => pickRefundForSale([r('a', 'A-1', 0, 'SETTLED')], 'A-1'), /ya está liquidado/);
  assert.throws(() => pickRefundForSale([r('a', 'A-1', 1), r('b', 'A-1', 2)], 'A-1'), /2 reembolsos abiertos.*a \(1 c\)/);
  // Payouts have no sale.
  assert.throws(() => pickRefundForSale([{ id: 'p', sale: null, remainingCents: 5 }], 'A-1'), /no hay/);
});

test('settlementBody: default amount = remaining, cap and settled refund', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');
  const refund = { id: REFUND_ID, status: 'PARTIALLY_SETTLED', remainingCents: 4200 };
  assert.deepEqual(settlementBody({ method: 'bank_transfer' }, refund, now), {
    amountCents: 4200,
    method: 'bank_transfer',
    settledAt: '2026-12-10T12:00:00.000Z',
  });
  assert.deepEqual(settlementBody({ method: 'cash', amountCents: 100, reference: 'r1' }, refund, now), {
    amountCents: 100,
    method: 'cash',
    reference: 'r1',
    settledAt: '2026-12-10T12:00:00.000Z',
  });
  assert.throws(() => settlementBody({ method: 'cash', amountCents: 4201 }, refund, now), /excede/);
  assert.throws(
    () => settlementBody({ method: 'cash' }, { id: 'x', status: 'SETTLED', remainingCents: 0 }, now),
    /SETTLED/,
  );
  assert.match(
    refundSummary({ id: 'x', status: 'SETTLED', netCents: 10, settledCents: 10, remainingCents: 0, sale: { folio: 'A-1' }, canceledVia: 'BOT' }),
    /x SETTLED: neto 10 c, liquidado 10 c, pendiente 0 c \(venta A-1, canceledVia BOT\)/,
  );
});

test('remind-cancellation DB target: repo URL wins over an inherited one, never prints credentials', () => {
  const repo = 'postgresql://u:secret@localhost:5434/nest-practice';
  const leaked = 'postgresql://bot:pw@localhost:55432/chatbot';
  assert.deepEqual(resolveDatabaseUrl({ DATABASE_URL: leaked }, repo), {
    url: repo,
    source: 'archivo env del repo',
    ignored: leaked,
  });
  assert.equal(resolveDatabaseUrl({ DATABASE_URL: repo }, repo).ignored, null);
  assert.equal(
    resolveDatabaseUrl({ DATABASE_URL: leaked, CHATBOT_SIM_DATABASE_URL: 'postgresql://x@127.0.0.1:1/y' }, repo).source,
    'CHATBOT_SIM_DATABASE_URL',
  );
  assert.equal(resolveDatabaseUrl({ DATABASE_URL: leaked }, null).url, leaked);
  assert.throws(() => resolveDatabaseUrl({}, null), /CHATBOT_SIM_DATABASE_URL/);
  assert.equal(describeDbUrl(repo), 'localhost:5434/nest-practice');
  assert.equal(describeDbUrl('postgresql://u:p@db/x?schema=s'), 'db:5432/x?schema=s');
  assert.doesNotMatch(describeDbUrl(repo), /secret|u:/);
  assert.equal(describeDbUrl('nope'), '(DATABASE_URL ilegible)');
});

test('folioNumber reads S-folios, digits and numbers', () => {
  assert.equal(folioNumber('S-000102'), 102);
  assert.equal(folioNumber('102'), 102);
  assert.equal(folioNumber(102), 102);
  assert.equal(folioNumber(undefined), null);
});
