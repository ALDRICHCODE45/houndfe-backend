// Chatbot simulator seed › shared I/O helpers: the API process, HTTP calls
// with the bot credential and with staff logins. Reuses the showcase's
// loadEnv / assertSafeTarget / makeApi / devPasswords.
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const showcase = require('../dev-showcase/seed.cjs');

const ROOT = path.resolve(__dirname, '../..');
const APP_LOG = '.tmp/chatbot-sim/app.log';

class StepError extends Error {}

/** Throws with the method, route, status and a short body when not wanted. */
function expectStatus(res, wanted, label) {
  const ok = Array.isArray(wanted)
    ? wanted.includes(res.status)
    : res.status === wanted;
  if (!ok) {
    const detail =
      typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
    throw new StepError(
      `${label}: HTTP ${res.status} ${String(detail).slice(0, 400)}`,
    );
  }
  return res.body;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Starts dist/main.js on a free port with extra env; resolves when it answers. */
async function startApp(extraEnv = {}) {
  if (!fs.existsSync(path.join(ROOT, 'dist/main.js'))) {
    throw new Error('dist/main.js missing: run `pnpm build` first');
  }
  const port = await freePort();
  fs.mkdirSync(path.join(ROOT, path.dirname(APP_LOG)), { recursive: true });
  const log = fs.openSync(path.join(ROOT, APP_LOG), 'w');
  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...extraEnv,
      PORT: String(port),
      NODE_ENV: 'development',
    },
    stdio: ['ignore', log, log],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`API exited during startup; see ${APP_LOG}`);
    }
    try {
      await fetch(baseUrl, { signal: AbortSignal.timeout(2000) });
      return { child, baseUrl };
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  child.kill();
  throw new Error(`API did not become ready in 120 s; see ${APP_LOG}`);
}

/** HTTP helpers bound to the bot credential (`svc_…`). */
function makeBot(api, rawKey) {
  const auth = { authorization: `Bearer ${rawKey}` };
  return {
    call: (method, route, { body, headers = {} } = {}) =>
      api.http(method, route, { body, headers: { ...auth, ...headers } }),
    /** multipart/form-data upload (receipts). */
    async upload(route, form, headers = {}) {
      const response = await fetch(`${api.baseUrl}${route}`, {
        method: 'POST',
        headers: { ...auth, ...headers },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      let parsed = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        /* raw */
      }
      return { status: response.status, body: parsed };
    },
  };
}

function claimsOf(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  } catch {
    throw new StepError('unreadable access token');
  }
}

/**
 * Staff login into one sucursal. Unlike the showcase helper it also handles a
 * user with several memberships (`requiresTenantSelection` → select-tenant)
 * and a token issued for another sucursal (→ switch-tenant). Dev only: with
 * NODE_ENV=development the password login skips the e-mail OTP.
 */
async function staffLogin(api, email, password, tenantId) {
  const res = await api.http('POST', '/auth/login', {
    body: { email, password },
  });
  if (res.status !== 200) throw new StepError(`login ${email}: HTTP ${res.status}`);
  let token = res.body?.accessToken;
  if (res.body?.requiresTenantSelection) {
    const selected = await api.http('POST', '/auth/select-tenant', {
      body: { tempToken: res.body.tempToken, tenantId },
    });
    if (selected.status !== 200 && selected.status !== 201) {
      throw new StepError(`select-tenant ${email}: HTTP ${selected.status}`);
    }
    token = selected.body.accessToken;
  }
  if (!token) throw new StepError(`login ${email}: no access token`);
  if (claimsOf(token).tenantId !== tenantId) {
    const switched = await api.http('POST', '/auth/switch-tenant', {
      token,
      body: { tenantId },
    });
    if (switched.status !== 200 && switched.status !== 201) {
      throw new StepError(`switch-tenant ${email}: HTTP ${switched.status}`);
    }
    token = switched.body.accessToken;
  }
  return token;
}

function writeJson(file, data) {
  const full = path.resolve(ROOT, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(full, 0o600);
  return full;
}

module.exports = {
  ROOT,
  APP_LOG,
  StepError,
  expectStatus,
  startApp,
  makeBot,
  staffLogin,
  claimsOf,
  writeJson,
  loadEnv: showcase.loadEnv,
  assertSafeTarget: showcase.assertSafeTarget,
  makeApi: showcase.makeApi,
  devPasswords: showcase.devPasswords,
};
