// Chatbot simulator › staff steps from the terminal, as manager@houndfe.com,
// against the LOCAL API the chatbot is talking to (the real staff routes, so
// the bot receives the same feed items as with the POS):
//
//   pnpm chatbot-sim:staff resolve-restock <decisionId> [days|unavailable]
//   pnpm chatbot-sim:staff arrive <productId> <qty> [--variant <variantId>]
//   pnpm chatbot-sim:staff confirm-receipt <saleId> <receiptId> [amountCents]
//   pnpm chatbot-sim:staff reject-receipt <saleId> <receiptId> [customer reason…]
//   pnpm chatbot-sim:staff show <requestId>
//   pnpm chatbot-sim:staff claim <requestId>
//   pnpm chatbot-sim:staff release <requestId>
//   pnpm chatbot-sim:staff message <requestId> <text…>
//   pnpm chatbot-sim:staff reply <requestId> <text…>
//   pnpm chatbot-sim:staff finish <requestId> <note…>
//
// Env: CHATBOT_SIM_API_URL (default http://127.0.0.1:${PORT:-3000}; local
// hosts only), CHATBOT_SIM_MANAGER_EMAIL / CHATBOT_SIM_MANAGER_PASSWORD
// (default manager@houndfe.com with the base-seed password). The sucursal
// comes from .tmp/chatbot-sim.json (run `pnpm seed:chatbot-sim` first).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const common = require('./common.cjs');
const { OUTPUT_FILE, isLocalEndpoint } = require('./config.cjs');

const USAGE = `Uso: pnpm chatbot-sim:staff <comando> …
  resolve-restock <decisionId> [días|unavailable]   responde una solicitud de reposición (por defecto 7 días)
  arrive <productId> <cantidad> [--variant <id>]    llegada de mercancía (ajuste +cantidad; kg en granel)
  confirm-receipt <saleId> <receiptId> [centavos]   confirma un comprobante (por defecto, el saldo de la venta)
  reject-receipt <saleId> <receiptId> [motivo…]     rechaza un comprobante (motivo para el cliente)
  show <requestId>                                  muestra una solicitud del bot
  claim <requestId> | release <requestId>           tomar / soltar una solicitud (soltar: no aplica a una conversación en vivo)
  message <requestId> <texto…>                      mensaje del personal en la conversación en vivo
  reply <requestId> <texto…>                        responder una duda (UNKNOWN_QUESTION) y cerrarla
  finish <requestId> <nota…>                        cerrar la conversación / queja`;

/** Pure: command + args → validated plan (throws on bad input). */
function parseCommand(argv) {
  const [command, ...rest] = argv;
  const need = (n, what) => {
    if (rest.length < n) throw new Error(`${command}: falta ${what}\n\n${USAGE}`);
  };
  switch (command) {
    case 'resolve-restock': {
      need(1, '<decisionId>');
      const answer = rest[1] ?? '7';
      if (answer === 'unavailable') {
        return { command, decisionId: rest[0], unavailable: true };
      }
      const days = Number(answer);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        throw new Error('resolve-restock: días debe ser un entero de 1 a 365 o "unavailable"');
      }
      return { command, decisionId: rest[0], days };
    }
    case 'arrive': {
      need(2, '<productId> <cantidad>');
      const quantity = Number(rest[1]);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new Error('arrive: la cantidad debe ser mayor que 0');
      }
      const v = rest.indexOf('--variant');
      return {
        command,
        productId: rest[0],
        quantity,
        variantId: v >= 0 ? rest[v + 1] : null,
      };
    }
    case 'confirm-receipt': {
      need(2, '<saleId> <receiptId>');
      const amountCents = rest[2] === undefined ? null : Number(rest[2]);
      if (amountCents !== null && (!Number.isInteger(amountCents) || amountCents < 1)) {
        throw new Error('confirm-receipt: centavos debe ser un entero ≥ 1');
      }
      return { command, saleId: rest[0], receiptId: rest[1], amountCents };
    }
    case 'reject-receipt':
      need(2, '<saleId> <receiptId>');
      return {
        command,
        saleId: rest[0],
        receiptId: rest[1],
        customerReason:
          rest.slice(2).join(' ').trim() ||
          'No pudimos validar tu comprobante. ¿Nos lo envías de nuevo?',
      };
    case 'show':
    case 'claim':
    case 'release':
      need(1, '<requestId>');
      return { command, requestId: rest[0] };
    case 'message':
    case 'reply':
    case 'finish': {
      need(2, command === 'finish' ? '<requestId> <nota>' : '<requestId> <texto>');
      return { command, requestId: rest[0], text: rest.slice(1).join(' ') };
    }
    default:
      throw new Error(USAGE);
  }
}

/** Pure: `version` / `handoffEpoch` from a GET /chatbot-requests/:id answer. */
function requestState(body) {
  const row = body?.request ?? body ?? {};
  return {
    version: row.version,
    epoch: row.liveSession?.handoffEpoch ?? row.handoffEpoch ?? null,
    status: row.status,
  };
}

function apiUrl(env = process.env) {
  const url = env.CHATBOT_SIM_API_URL || `http://127.0.0.1:${env.PORT || 3000}`;
  if (!isLocalEndpoint(url) && env.SHOWCASE_ALLOW !== '1') {
    throw new Error(`CHATBOT_SIM_API_URL must be a local URL (got host of ${url})`);
  }
  return url.replace(/\/$/, '');
}

const TOKEN_CACHE = '.tmp/chatbot-sim/staff-token.json';

/** Pure: whether a cached login can be reused (same API/user/sucursal, > 60 s left). */
function cachedTokenUsable(cache, wanted, now = Date.now()) {
  if (!cache || !cache.token) return false;
  if (
    cache.apiUrl !== wanted.apiUrl ||
    cache.email !== wanted.email ||
    cache.tenantId !== wanted.tenantId
  ) {
    return false;
  }
  try {
    const { exp } = common.claimsOf(cache.token);
    return typeof exp === 'number' && exp * 1000 > now + 60_000;
  } catch {
    return false;
  }
}

/**
 * The login is cached in a 0600 file under the gitignored .tmp/ so a burst of
 * CLI calls does not trip the login rate limit (429).
 */
async function managerToken(api, wanted, password) {
  const file = path.join(common.ROOT, TOKEN_CACHE);
  let cache = null;
  try {
    cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* no cache */
  }
  if (cachedTokenUsable(cache, wanted)) return cache.token;
  const token = await common.staffLogin(
    api,
    wanted.email,
    password,
    wanted.tenantId,
  );
  common.writeJson(TOKEN_CACHE, { ...wanted, token });
  return token;
}

async function run(plan) {
  const file = path.join(common.ROOT, OUTPUT_FILE);
  if (!fs.existsSync(file)) {
    throw new Error(`${OUTPUT_FILE} missing: run \`pnpm seed:chatbot-sim\` first`);
  }
  const { tenantId } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const email = process.env.CHATBOT_SIM_MANAGER_EMAIL || 'manager@houndfe.com';
  const password =
    process.env.CHATBOT_SIM_MANAGER_PASSWORD || common.devPasswords().get(email);
  if (!password) throw new Error(`no password for ${email}`);
  const baseUrl = apiUrl();
  const api = common.makeApi(baseUrl, new Map());
  const token = await managerToken(
    api,
    { apiUrl: baseUrl, email, tenantId },
    password,
  );
  const call = async (method, route, { body, headers, ok = [200, 201] } = {}) =>
    common.expectStatus(
      await api.http(method, route, { token, body, headers }),
      ok,
      `${method} ${route}`,
    );

  switch (plan.command) {
    case 'resolve-restock': {
      const decision = await call('GET', `/human-decisions/${plan.decisionId}`);
      const body = plan.unavailable
        ? { action: 'REPORT_RESTOCK_ESTIMATE_UNAVAILABLE' }
        : { action: 'PROVIDE_RESTOCK_ESTIMATE', restockDays: plan.days };
      return call('POST', `/human-decisions/${plan.decisionId}/resolve`, {
        body: {
          ...body,
          expectedVersion: decision.version,
          resolutionRequestId: randomUUID(),
        },
      });
    }
    case 'arrive': {
      const product = await call('GET', `/products/${plan.productId}`);
      const stock = await call('GET', `/inventory/products/${plan.productId}/stock`);
      const bucket = plan.variantId
        ? stock.variants.find((row) => row.id === plan.variantId)
        : stock.product?.untracked;
      if (!bucket) throw new Error('arrive: no stock bucket (product with variants needs --variant)');
      const amount = product.soldInBulk
        ? { deltaKg: String(plan.quantity) }
        : { delta: Math.round(plan.quantity) };
      return call('POST', '/inventory/adjustments', {
        headers: { 'idempotency-key': randomUUID() },
        body: {
          target: plan.variantId
            ? { productId: plan.productId, variantId: plan.variantId }
            : { productId: plan.productId },
          expectedVersion: bucket.version,
          ...amount,
          reason: 'PHYSICAL_COUNT',
          note: 'Simulador chatbot: llegó mercancía',
        },
      });
    }
    case 'confirm-receipt': {
      let amountCents = plan.amountCents;
      if (amountCents === null) {
        const sale = await call('GET', `/sales/${plan.saleId}`);
        amountCents = sale.debtCents ?? sale.totalCents;
      }
      return call(
        'POST',
        `/sales/${plan.saleId}/receipts/${plan.receiptId}/confirm`,
        { headers: { 'idempotency-key': randomUUID() }, body: { amountCents } },
      );
    }
    case 'reject-receipt':
      return call('POST', `/sales/${plan.saleId}/receipts/${plan.receiptId}/reject`, {
        body: {
          reason: 'Rechazado desde el simulador del chatbot',
          customerReason: plan.customerReason,
        },
        ok: [200, 201, 204],
      });
    case 'show':
      return call('GET', `/chatbot-requests/${plan.requestId}`);
    case 'claim':
    case 'release':
    case 'reply':
    case 'finish': {
      const { version } = requestState(
        await call('GET', `/chatbot-requests/${plan.requestId}`),
      );
      const extra =
        plan.command === 'finish'
          ? { note: plan.text }
          : plan.command === 'reply'
            ? { text: plan.text }
            : {};
      // Staff commands carry an Idempotency-Key (UUID) like the POS does.
      return call('POST', `/chatbot-requests/${plan.requestId}/${plan.command}`, {
        headers: { 'idempotency-key': randomUUID() },
        body: { expectedVersion: version, ...extra },
      });
    }
    case 'message': {
      const { epoch } = requestState(
        await call('GET', `/chatbot-requests/${plan.requestId}`),
      );
      if (epoch === null) {
        throw new Error('message: no live session on this request (claim it first; the bot must ack the session)');
      }
      const clientMessageId = randomUUID();
      return call('POST', `/chatbot-requests/${plan.requestId}/messages`, {
        headers: { 'idempotency-key': clientMessageId },
        body: { clientMessageId, expectedEpoch: epoch, type: 'TEXT', text: plan.text },
      });
    }
    default:
      throw new Error(USAGE);
  }
}

if (require.main === module) {
  (async () => {
    const plan = parseCommand(process.argv.slice(2));
    const result = await run(plan);
    console.log(result === null || result === '' ? 'OK' : JSON.stringify(result, null, 2));
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  parseCommand,
  requestState,
  apiUrl,
  cachedTokenUsable,
  USAGE,
};
