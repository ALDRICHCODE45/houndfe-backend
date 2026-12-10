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
//   pnpm chatbot-sim:staff set-cancel-mode <INSTANT|IMMEDIATE|ALWAYS_APPROVAL|APPROVAL_ABOVE_THRESHOLD> [thresholdCents|null] [--reminder-hours N]
//   pnpm chatbot-sim:staff approve-cancellation <requestId|S-folio|saleFolio> [--reason …]
//   pnpm chatbot-sim:staff reject-cancellation <requestId|S-folio|saleFolio> "<customerReason>" [--reason …]
//   pnpm chatbot-sim:staff remind-cancellation <requestId|S-folio>   (API lookup + local DB write)
//   pnpm chatbot-sim:staff settle-refund <refundId|saleFolio> [--amount cents] [--method m] [--reference text]
//   pnpm chatbot-sim:staff cancel-sale <saleId|folio> [--reason CUSTOMER_REQUEST|…] [--note …]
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
  finish <requestId> <nota…>                        cerrar la conversación / queja
  set-cancel-mode <modo> [umbralCentavos|null] [--reminder-hours N]
                                                    modo de cancelación del bot (INSTANT = IMMEDIATE, ALWAYS_APPROVAL,
                                                    APPROVAL_ABOVE_THRESHOLD); imprime el comando para restaurar el previo
  approve-cancellation <requestId|S-folio|folioVenta> [--reason <nota>]
                                                    aprueba una solicitud CANCELLATION (la venta se cancela)
  reject-cancellation <requestId|S-folio|folioVenta> "<motivo cliente>" [--reason <nota>]
                                                    la rechaza (el motivo le llega al cliente; la venta sigue)
  remind-cancellation <requestId|S-folio>           fuerza el recordatorio (BD local): sale.cancel_still_pending en ≤30 s
  settle-refund <refundId|folioVenta> [--amount <centavos>] [--method <método>] [--reference <texto>]
                                                    liquida un reembolso (por defecto todo lo pendiente, bank_transfer);
                                                    refund.settled al bot si la venta es del bot
  cancel-sale <saleId|folio> [--reason <motivo>] [--note <nota>]
                                                    cancela la venta desde el POS (sale.canceled_by_staff si es del bot)`;

const CANCEL_MODES = ['INSTANT', 'APPROVAL_ABOVE_THRESHOLD', 'ALWAYS_APPROVAL'];
const MODE_ALIASES = { IMMEDIATE: 'INSTANT' };
const CANCEL_REASONS = [
  'CUSTOMER_REQUEST',
  'ORDER_ERROR',
  'OUT_OF_STOCK',
  'DUPLICATE_SALE',
  'OTHER',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_FOLIO = /^S-0*(\d{1,9})$/i;
/** The reminder sweep rides the hold sweep (`HOLD_SWEEP_INTERVAL_MS`). */
const REMINDER_SWEEP_SECONDS = 30;
const DEFAULT_REJECT_REASON = 'Rechazado desde el simulador del chatbot';
/** `SettleRefundDto.method` (REFUND_SETTLEMENT_METHODS; store_credit is 400). */
const SETTLEMENT_METHODS = [
  'bank_transfer',
  'cash',
  'card_credit',
  'card_debit',
  'transfer',
  'voucher',
  'other',
  'credit',
];
/** SaleRefund ids are Prisma cuid() values (ParseCuidPipe). */
const CUID = /^c[a-z0-9]{24}$/;
/** `SettleRefundDto.amountCents` ceiling (PostgreSQL Int). */
const MAX_CENTS = 2147483647;

/**
 * Pure: pulls `--name value` flags out of `args`; returns the flag values and
 * the remaining positional args. A flag without a value throws.
 */
function extractFlags(args, names, command) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const name = args[i].startsWith('--') ? args[i].slice(2) : null;
    if (name !== null && names.includes(name)) {
      if (args[i + 1] === undefined) {
        throw new Error(`${command}: --${name} necesita un valor`);
      }
      flags[name] = args[i + 1];
      i += 1;
    } else if (name !== null) {
      throw new Error(`${command}: opción desconocida --${name}\n\n${USAGE}`);
    } else {
      positional.push(args[i]);
    }
  }
  return { flags, positional };
}

/** Pure: `<requestId|S-folio|saleFolio>` → how to find the request. */
function classifyRequestRef(ref) {
  const value = String(ref).trim();
  if (UUID.test(value)) return { kind: 'id', id: value };
  const folio = REQUEST_FOLIO.exec(value);
  if (folio && Number(folio[1]) > 0) {
    return { kind: 'requestFolio', folio: Number(folio[1]), q: value };
  }
  return { kind: 'saleFolio', saleFolio: value };
}

/** Pure: `<saleId|folio>` → id or folio. */
function classifySaleRef(ref) {
  const value = String(ref).trim();
  return UUID.test(value) ? { kind: 'id', id: value } : { kind: 'folio', folio: value };
}

/** Pure: `<refundId|saleFolio>` → refund id (cuid) or sale folio. */
function classifyRefundRef(ref) {
  const value = String(ref).trim();
  return CUID.test(value) ? { kind: 'id', id: value } : { kind: 'saleFolio', saleFolio: value };
}

/**
 * Pure: the refund of `saleFolio` in a `GET /sales/refunds?q=` page (`data[]`).
 * A sale can have several refunds (legacy: one per payment): the open one is
 * picked; more than one open → throws (use the refund id).
 */
function pickRefundForSale(rows, saleFolio) {
  const mine = (rows ?? []).filter((row) => row?.sale?.folio === saleFolio);
  if (mine.length === 0) {
    throw new Error(`settle-refund: no hay reembolso para la venta ${saleFolio} en esta sucursal`);
  }
  const open = mine.filter((row) => (row.remainingCents ?? 0) > 0);
  if (open.length === 0) {
    throw new Error(
      `settle-refund: el reembolso de ${saleFolio} ya está liquidado (${mine.map((r) => `${r.id} ${r.status}`).join(', ')})`,
    );
  }
  if (open.length > 1) {
    throw new Error(
      `settle-refund: la venta ${saleFolio} tiene ${open.length} reembolsos abiertos; usa el id: ${open
        .map((r) => `${r.id} (${r.remainingCents} c)`)
        .join(', ')}`,
    );
  }
  return open[0];
}

/** Pure: body of POST /sales/refunds/:id/settlements (amount default = remaining). */
function settlementBody(plan, refund, now = new Date()) {
  const remaining = refund?.remainingCents ?? 0;
  if (remaining <= 0) {
    throw new Error(`settle-refund: el reembolso ${refund?.id} ya está ${refund?.status ?? 'SETTLED'} (nada pendiente)`);
  }
  const amountCents = plan.amountCents ?? remaining;
  if (amountCents > remaining) {
    throw new Error(`settle-refund: --amount ${amountCents} excede lo pendiente (${remaining} centavos)`);
  }
  return {
    amountCents,
    method: plan.method,
    ...(plan.reference ? { reference: plan.reference } : {}),
    settledAt: now.toISOString(),
  };
}

/** Pure: a refund view in one line. */
function refundSummary(refund) {
  const sale = refund.sale?.folio
    ? ` (venta ${refund.sale.folio}, canceledVia ${refund.canceledVia ?? '—'})`
    : '';
  return (
    `${refund.id} ${refund.status}: neto ${refund.netCents ?? refund.amountCents} c, ` +
    `liquidado ${refund.settledCents} c, pendiente ${refund.remainingCents} c${sale}`
  );
}

/** Pure: host:port/database of a postgres URL — never the credentials. */
function describeDbUrl(url) {
  try {
    const u = new URL(url);
    const schema = u.searchParams.get('schema');
    return `${u.hostname}:${u.port || 5432}${u.pathname}${schema ? `?schema=${schema}` : ''}`;
  } catch {
    return '(DATABASE_URL ilegible)';
  }
}

/**
 * Pure: which database `remind-cancellation` writes to. The API of this repo
 * reads the repo env file, so its DATABASE_URL (`repoUrl`) wins over one
 * inherited from the shell (a shell of another project — e.g. the chatbot's
 * own Postgres — leaks its DATABASE_URL); CHATBOT_SIM_DATABASE_URL overrides
 * both.
 */
function resolveDatabaseUrl(env, repoUrl) {
  if (env.CHATBOT_SIM_DATABASE_URL) {
    return { url: env.CHATBOT_SIM_DATABASE_URL, source: 'CHATBOT_SIM_DATABASE_URL', ignored: null };
  }
  if (repoUrl) {
    const ignored = env.DATABASE_URL && env.DATABASE_URL !== repoUrl ? env.DATABASE_URL : null;
    return { url: repoUrl, source: 'archivo env del repo', ignored };
  }
  if (env.DATABASE_URL) return { url: env.DATABASE_URL, source: 'DATABASE_URL del entorno', ignored: null };
  throw new Error('remind-cancellation: no hay DATABASE_URL; usa CHATBOT_SIM_DATABASE_URL=…');
}

/** Pure: a request folio as a number (`S-000102`, `102` or 102). */
function folioNumber(value) {
  if (typeof value === 'number') return value;
  const text = String(value ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text);
  return classifyRequestRef(text).folio ?? null;
}

/** Pure: the rows (`requests[]`) of a `GET /chatbot-requests/groups` page. */
function groupRows(body) {
  return (body?.items ?? []).flatMap((group) => group.requests ?? []);
}

/** Pure: `decision` of a `GET /chatbot-requests/:id` answer. */
function requestDecision(body) {
  return body?.decision ?? body?.request?.decision ?? null;
}

/**
 * Pure: PUT /pos-settings body from a set-cancel-mode plan and the current
 * settings. The other keys are "absent = keep", except
 * `manualPriceManagerApprovalPercent` (doc 70: full replace, must be present;
 * `null` is a value), which is sent back unchanged.
 */
function cancelSettingsBody(plan, current = {}) {
  return {
    manualPriceManagerApprovalPercent: current.manualPriceManagerApprovalPercent ?? null,
    botCancelMode: plan.mode,
    ...(plan.thresholdCents !== undefined
      ? { botCancelApprovalThresholdCents: plan.thresholdCents }
      : {}),
    ...(plan.reminderHours !== undefined
      ? { botCancelApprovalReminderHours: plan.reminderHours }
      : {}),
  };
}

/** Pure: a ready-to-run command that puts the previous settings back. */
function restoreCommand(previous, env = process.env) {
  const prefix = env.CHATBOT_SIM_API_URL
    ? `CHATBOT_SIM_API_URL=${env.CHATBOT_SIM_API_URL} `
    : '';
  const threshold =
    previous.botCancelApprovalThresholdCents === null ||
    previous.botCancelApprovalThresholdCents === undefined
      ? 'null'
      : String(previous.botCancelApprovalThresholdCents);
  const hours = previous.botCancelApprovalReminderHours;
  return `${prefix}pnpm chatbot-sim:staff set-cancel-mode ${previous.botCancelMode} ${threshold}${
    hours === undefined || hours === null ? '' : ` --reminder-hours ${hours}`
  }`;
}

/** Pure: body of POST /chatbot-requests/:id/resolve for a cancellation plan. */
function cancellationResolveBody(plan, expectedVersion) {
  if (plan.command === 'approve-cancellation') {
    return {
      expectedVersion,
      action: 'APPROVE_CANCELLATION',
      ...(plan.reason ? { reason: plan.reason } : {}),
    };
  }
  return {
    expectedVersion,
    action: 'REJECT_CANCELLATION',
    reason: plan.reason || DEFAULT_REJECT_REASON,
    customerReason: plan.customerReason,
  };
}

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
    case 'set-cancel-mode': {
      const { flags, positional } = extractFlags(rest, ['reminder-hours'], command);
      if (positional.length < 1) {
        throw new Error(`${command}: falta <modo> (${CANCEL_MODES.join(' | ')} | IMMEDIATE)\n\n${USAGE}`);
      }
      const raw = positional[0].toUpperCase();
      const mode = MODE_ALIASES[raw] ?? raw;
      if (!CANCEL_MODES.includes(mode)) {
        throw new Error(`${command}: modo desconocido "${positional[0]}" (${CANCEL_MODES.join(' | ')} | IMMEDIATE)`);
      }
      const plan = { command, mode };
      if (positional[1] !== undefined) {
        if (positional[1] === 'null') {
          plan.thresholdCents = null;
        } else {
          const cents = Number(positional[1]);
          if (!Number.isInteger(cents) || cents < 0) {
            throw new Error(`${command}: umbralCentavos debe ser un entero ≥ 0 o "null"`);
          }
          plan.thresholdCents = cents;
        }
      }
      if (flags['reminder-hours'] !== undefined) {
        const hours = Number(flags['reminder-hours']);
        if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
          throw new Error(`${command}: --reminder-hours debe ser un entero de 1 a 168`);
        }
        plan.reminderHours = hours;
      }
      if (positional.length > 2) throw new Error(`${command}: sobran argumentos\n\n${USAGE}`);
      return plan;
    }
    case 'approve-cancellation':
    case 'reject-cancellation': {
      const { flags, positional } = extractFlags(rest, ['reason'], command);
      const approve = command === 'approve-cancellation';
      if (positional.length < (approve ? 1 : 2)) {
        throw new Error(
          `${command}: falta ${approve ? '<requestId|folio>' : '<requestId|folio> "<motivo para el cliente>"'}\n\n${USAGE}`,
        );
      }
      const reason = flags.reason?.trim();
      if (reason !== undefined && (reason.length < 1 || reason.length > 1000)) {
        throw new Error(`${command}: --reason debe tener de 1 a 1000 caracteres`);
      }
      const plan = { command, ref: classifyRequestRef(positional[0]) };
      if (reason) plan.reason = reason;
      if (approve) {
        if (positional.length > 1) throw new Error(`${command}: sobran argumentos (¿querías --reason?)`);
        return plan;
      }
      const customerReason = positional.slice(1).join(' ').trim();
      if (customerReason.length < 1 || customerReason.length > 300) {
        throw new Error(`${command}: el motivo para el cliente debe tener de 1 a 300 caracteres`);
      }
      return { ...plan, customerReason };
    }
    case 'remind-cancellation': {
      need(1, '<requestId|S-folio>');
      const ref = classifyRequestRef(rest[0]);
      if (ref.kind === 'saleFolio') {
        throw new Error(`${command}: usa el id de la solicitud o su folio S-000123`);
      }
      return { command, ref };
    }
    case 'settle-refund': {
      const { flags, positional } = extractFlags(rest, ['amount', 'method', 'reference'], command);
      if (positional.length < 1) throw new Error(`${command}: falta <refundId|folioVenta>\n\n${USAGE}`);
      if (positional.length > 1) throw new Error(`${command}: sobran argumentos\n\n${USAGE}`);
      const plan = {
        command,
        ref: classifyRefundRef(positional[0]),
        method: (flags.method ?? 'bank_transfer').trim().toLowerCase(),
      };
      if (!SETTLEMENT_METHODS.includes(plan.method)) {
        throw new Error(`${command}: --method debe ser ${SETTLEMENT_METHODS.join(' | ')}`);
      }
      if (flags.amount !== undefined) {
        const cents = Number(flags.amount);
        if (!/^\d+$/.test(flags.amount) || cents < 1 || cents > MAX_CENTS) {
          throw new Error(`${command}: --amount debe ser un entero de centavos de 1 a ${MAX_CENTS}`);
        }
        plan.amountCents = cents;
      }
      if (flags.reference !== undefined) {
        const reference = flags.reference.trim();
        if (reference.length < 1) throw new Error(`${command}: --reference no puede ir vacío`);
        plan.reference = reference;
      }
      return plan;
    }
    case 'cancel-sale': {
      const { flags, positional } = extractFlags(rest, ['reason', 'note'], command);
      if (positional.length < 1) throw new Error(`${command}: falta <saleId|folio>\n\n${USAGE}`);
      const reason = (flags.reason ?? 'CUSTOMER_REQUEST').toUpperCase();
      if (!CANCEL_REASONS.includes(reason)) {
        throw new Error(`${command}: --reason debe ser ${CANCEL_REASONS.join(' | ')}`);
      }
      const note = flags.note?.trim();
      if (note && note.length > 500) throw new Error(`${command}: --note admite hasta 500 caracteres`);
      return {
        command,
        ref: classifySaleRef(positional[0]),
        reason,
        ...(note ? { note } : {}),
      };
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
  const call = await staffSession(tenantId);
  if (plan.command === 'remind-cancellation') return remindCancellation(plan, tenantId, call);
  return runApi(plan, tenantId, call);
}

/** Manager login (cached) → `call(method, route, opts)` against the local API. */
async function staffSession(tenantId) {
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
  return async (method, route, { body, headers, ok = [200, 201] } = {}) =>
    common.expectStatus(
      await api.http(method, route, { token, body, headers }),
      ok,
      `${method} ${route}`,
    );
}

async function runApi(plan, tenantId, call) {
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
    case 'set-cancel-mode': {
      const route = `/tenants/${tenantId}/pos-settings`;
      const before = await call('GET', route);
      const previous = {
        botCancelMode: before.botCancelMode,
        botCancelApprovalThresholdCents: before.botCancelApprovalThresholdCents ?? null,
        botCancelApprovalReminderHours: before.botCancelApprovalReminderHours,
      };
      const after = await call('PUT', route, { body: cancelSettingsBody(plan, before) });
      const current = {
        botCancelMode: after.botCancelMode,
        botCancelApprovalThresholdCents: after.botCancelApprovalThresholdCents ?? null,
        botCancelApprovalReminderHours: after.botCancelApprovalReminderHours,
      };
      console.log(`Antes:   ${JSON.stringify(previous)}`);
      console.log(`Ahora:   ${JSON.stringify(current)}`);
      console.log(`Restaurar con:\n  ${restoreCommand(previous)}`);
      return undefined;
    }
    case 'approve-cancellation':
    case 'reject-cancellation': {
      const requestId = await findCancellationRequest(call, plan.ref);
      const detail = await call('GET', `/chatbot-requests/${requestId}`);
      const { version, status } = requestState(detail);
      const decision = requestDecision(detail);
      if (decision?.subtype && decision.subtype !== 'CANCELLATION') {
        throw new Error(`${plan.command}: la solicitud ${requestId} es ${decision.subtype}, no CANCELLATION`);
      }
      if (status && status !== 'NEW' && status !== 'IN_PROGRESS') {
        throw new Error(`${plan.command}: la solicitud ${requestId} ya está ${status}`);
      }
      // Resolve claims a NEW request implicitly (doc 12); Idempotency-Key is mandatory.
      return call('POST', `/chatbot-requests/${requestId}/resolve`, {
        headers: { 'idempotency-key': randomUUID() },
        body: cancellationResolveBody(plan, version),
      });
    }
    case 'cancel-sale': {
      let saleId = plan.ref.id;
      if (plan.ref.kind === 'folio') {
        const page = await call('GET', `/sales?folio=${encodeURIComponent(plan.ref.folio)}`);
        const row = (page?.data ?? page?.items ?? []).find((s) => s.folio === plan.ref.folio);
        if (!row) throw new Error(`cancel-sale: no hay venta con folio ${plan.ref.folio} en esta sucursal`);
        saleId = row.id;
      }
      // The server keeps its own fixed idempotency slot per sale; the header is harmless.
      return call('POST', `/sales/${saleId}/cancel`, {
        headers: { 'idempotency-key': randomUUID() },
        body: { reason: plan.reason, ...(plan.note ? { cancelNote: plan.note } : {}) },
      });
    }
    case 'settle-refund': {
      let refund;
      if (plan.ref.kind === 'id') {
        refund = await call('GET', `/sales/refunds/${plan.ref.id}`);
      } else {
        const query = new URLSearchParams({ q: plan.ref.saleFolio, status: 'ALL', limit: '100' });
        const page = await call('GET', `/sales/refunds?${query}`);
        refund = pickRefundForSale(page?.data, plan.ref.saleFolio);
      }
      console.log(`Antes:   ${refundSummary(refund)}`);
      const body = settlementBody(plan, refund);
      await call('POST', `/sales/refunds/${refund.id}/settlements`, {
        headers: { 'idempotency-key': randomUUID() },
        body,
      });
      const after = await call('GET', `/sales/refunds/${refund.id}`);
      console.log(
        `Liquidado: ${body.amountCents} c por ${body.method}${body.reference ? ` (ref. ${body.reference})` : ''}`,
      );
      console.log(`Ahora:   ${refundSummary(after)}`);
      if (after.canceledVia === 'BOT') {
        console.log(
          after.status === 'SETTLED'
            ? 'Venta del bot: el feed lleva refund.settled.'
            : 'Venta del bot: refund.settled llega cuando el pendiente quede en 0.',
        );
      }
      return undefined;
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

/**
 * `<requestId|S-folio|saleFolio>` → the id of an open CANCELLATION request.
 * S-folio: the inbox search (`q`). Sale folio: the open CANCELLATION rows,
 * confirmed against `decision.saleFolio` of each detail.
 */
async function findCancellationRequest(call, ref) {
  if (ref.kind === 'id') return ref.id;
  const rows = [];
  for (const status of ['open', 'resolved', 'cancelled']) {
    let cursor = null;
    do {
      const query = new URLSearchParams({ status, subtype: 'CANCELLATION', limit: '50' });
      if (ref.kind === 'requestFolio') query.set('q', ref.q);
      if (cursor) query.set('cursor', cursor);
      const page = await call('GET', `/chatbot-requests/groups?${query}`);
      rows.push(...groupRows(page));
      cursor = page?.nextCursor ?? null;
    } while (cursor && rows.length < 500);
    if (ref.kind === 'requestFolio') {
      const hit = rows.find((row) => classifyRequestRef(row.folio).folio === ref.folio);
      if (hit) return hit.id;
    } else {
      for (const row of rows.filter((r) => String(r.summary ?? '').includes(ref.saleFolio))) {
        const decision = requestDecision(await call('GET', `/chatbot-requests/${row.id}`));
        if (decision?.saleFolio === ref.saleFolio) return row.id;
      }
    }
    // Only the open tab matters for a sale folio (closed ones cannot be resolved).
    if (ref.kind === 'saleFolio') break;
  }
  throw new Error(
    ref.kind === 'requestFolio'
      ? `no hay solicitud CANCELLATION con folio ${ref.q}`
      : `no hay solicitud CANCELLATION abierta para la venta ${ref.saleFolio}`,
  );
}

/**
 * No staff route forces a reminder, so (LOCAL ONLY, same guard as the seed:
 * refuses NODE_ENV=production and non-local DATABASE_URL hosts) it moves the
 * wrapped `sale_cancellation_requests."nextReminderAt"` to the past (the
 * inbox row `chatbot_requests` links it through "saleCancellationRequestId").
 * The API's reminder sweep (on the hold-sweep clock, every 30 s) sends it on
 * its next tick: staff notice always, `sale.cancel_still_pending` to the bot
 * only on the FIRST reminder.
 *
 * Same database as the API: the request is looked up through the API first
 * (id, folio) and the DB row must match it; otherwise the CLI stops before
 * writing and names the database (host:port/db, no credentials) it used.
 */
async function remindCancellation(plan, tenantId, call) {
  const requestId = await findCancellationRequest(call, plan.ref);
  const detail = await call('GET', `/chatbot-requests/${requestId}`);
  const apiFolio = folioNumber((detail?.request ?? detail ?? {}).folio);

  const target = resolveDatabaseUrl(process.env, repoDatabaseUrl());
  if (target.ignored) {
    console.log(
      `Aviso: se ignora DATABASE_URL del entorno (${describeDbUrl(target.ignored)}); ` +
        `se usa la del repo (${describeDbUrl(target.url)}), la misma que lee la API.`,
    );
  }
  const where = `${describeDbUrl(target.url)} (${target.source})`;
  withDatabaseUrl(target.url, () => common.assertSafeTarget());
  const mismatch = (why) =>
    new Error(
      `remind-cancellation: la base ${where} no es la de la API ${apiUrl()} (${why}). ` +
        'Apunta a la base del backend del simulador (README: Postgres local :5434) con CHATBOT_SIM_DATABASE_URL=…',
    );

  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasources: { db: { url: target.url } } });
  try {
    let rows;
    try {
      rows = await prisma.$queryRaw`
        SELECT cr."id", cr."folio", cr."status"::text AS "status", cr."subtype"::text AS "subtype",
               cr."saleCancellationRequestId" AS "scrId"
        FROM "chatbot_requests" cr
        WHERE cr."tenantId" = ${tenantId} AND cr."id" = ${requestId}`;
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/does not exist|Can't reach|Authentication failed|P1001|P1003|P2010/i.test(message)) {
        const last = message.split('\n').map((l) => l.trim()).filter(Boolean).pop();
        throw mismatch(`no tiene el esquema de HoundFE: ${last}`);
      }
      throw error;
    }
    const request = rows[0];
    if (!request) throw mismatch(`no tiene la solicitud ${requestId} de la sucursal ${tenantId}`);
    if (apiFolio !== null && request.folio !== apiFolio) {
      throw mismatch(`folio S-${request.folio} en la base vs S-${apiFolio} en la API`);
    }
    if (!request.scrId) {
      throw new Error(`remind-cancellation: la solicitud es ${request.subtype}, no CANCELLATION`);
    }
    if (request.status !== 'NEW' && request.status !== 'IN_PROGRESS') {
      throw new Error(`remind-cancellation: la solicitud ya está ${request.status} (no hay recordatorios)`);
    }
    const [wrapped] = await prisma.$queryRaw`
      UPDATE "sale_cancellation_requests"
      SET "nextReminderAt" = now() - interval '1 second'
      WHERE "tenantId" = ${tenantId} AND "id" = ${request.scrId}
      RETURNING "reminderCount", "nextReminderAt"`;
    if (!wrapped) throw new Error('remind-cancellation: no se encontró la fila sale_cancellation_requests');
    const folio = `S-${String(request.folio).padStart(6, '0')}`;
    console.log(`Base: ${where}`);
    console.log(
      `${folio}: nextReminderAt → ${wrapped.nextReminderAt.toISOString()} (recordatorios enviados: ${wrapped.reminderCount}).`,
    );
    console.log(
      `El barrido de recordatorios de la API (cada ${REMINDER_SWEEP_SECONDS} s, con el de apartados) lo envía en su próximo ciclo: ` +
        (wrapped.reminderCount === 0
          ? 'aviso al equipo + sale.cancel_still_pending al bot.'
          : 'solo aviso al equipo (el bot recibe sale.cancel_still_pending únicamente con el primer recordatorio).'),
    );
    return undefined;
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * DATABASE_URL of the repo env file (what the API reads), ignoring an
 * inherited one: the showcase `loadEnv` never overrides a set variable, so
 * the inherited value is lifted for the read and put back after.
 */
function repoDatabaseUrl() {
  const inherited = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    common.loadEnv();
    return process.env.DATABASE_URL || null;
  } finally {
    if (inherited === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = inherited;
  }
}

/** Runs `fn` with DATABASE_URL = `url` (assertSafeTarget reads the env). */
function withDatabaseUrl(url, fn) {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}

if (require.main === module) {
  (async () => {
    const plan = parseCommand(process.argv.slice(2));
    const result = await run(plan);
    if (result === undefined) return; // the command printed its own summary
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
  USAGE,
};
