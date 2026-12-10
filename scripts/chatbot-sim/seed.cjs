// Chatbot simulator seed: everything the real chatbot needs to run locally
// against a LOCAL houndfe-backend, in Sucursal Centro (slug `centro`) on top
// of the showcase. Idempotent; requires `pnpm seed` + `pnpm seed:showcase`
// and a fresh `pnpm build` (it starts dist/main.js on a free port).
//
//   pnpm seed:chatbot-sim
//
// Env (all optional): CHATBOT_SIM_KEY (raw `svc_…` key, default a fixed dev
// key), CHATBOT_SIM_STORAGE=off (skip the receipt upload), CHATBOT_SIM_MINIO_PORT
// (default 9010). Same local-database guard as the showcase. Writes
// .tmp/chatbot-sim.json (0600). See scripts/chatbot-sim/README.md.
'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');

const config = require('./config.cjs');
const common = require('./common.cjs');
const setup = require('./setup.cjs');
const catalog = require('./catalog.cjs');
const customerModule = require('./customer.cjs');
const backorders = require('./backorders.cjs');
const sales = require('./sales.cjs');

const MANAGER = 'manager@houndfe.com';
const ADMIN = 'admin@houndfe.com';

function minioHealthy(port, caFile) {
  return new Promise((resolve) => {
    const req = https.get(
      {
        host: 'localhost',
        port,
        path: '/minio/health/live',
        ca: fs.readFileSync(caFile),
        timeout: 3000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * Where receipts go. Never a remote bucket: the local MinIO of the compose
 * profile when it answers, else SPACES_ENDPOINT only if it is local, else the
 * receipt scenario is skipped.
 */
async function storagePlan(env = process.env) {
  if (env.CHATBOT_SIM_STORAGE === 'off') {
    return { receipts: false, reason: 'CHATBOT_SIM_STORAGE=off', appEnv: {} };
  }
  const port = Number(env.CHATBOT_SIM_MINIO_PORT || config.MINIO.port);
  const caFile = path.join(common.ROOT, config.MINIO.caFile);
  if (fs.existsSync(caFile) && (await minioHealthy(port, caFile))) {
    // Buckets first (child process: NODE_EXTRA_CA_CERTS is read at start-up).
    const buckets = execFileSync(
      process.execPath,
      [path.join(__dirname, 'minio-buckets.cjs'), String(port)],
      {
        cwd: common.ROOT,
        env: { ...process.env, NODE_EXTRA_CA_CERTS: caFile },
        encoding: 'utf8',
      },
    ).trim();
    return {
      buckets: JSON.parse(buckets),
      receipts: true,
      kind: 'minio',
      port,
      appEnv: config.minioEnv(caFile, port),
    };
  }
  if (config.isLocalEndpoint(env.SPACES_ENDPOINT ?? '')) {
    return { receipts: true, kind: 'local SPACES_ENDPOINT', appEnv: {} };
  }
  return {
    receipts: false,
    reason:
      'no local object storage: start it with `docker compose --profile chatbot-sim up -d` (receipt scenario skipped; uploads never go to a remote bucket)',
    appEnv: {},
  };
}

async function main() {
  common.loadEnv();
  common.assertSafeTarget();
  const rawKey = config.resolveRawKey();
  const prisma = new PrismaClient();
  let app;
  try {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: config.TENANT_SLUG },
    });
    if (!tenant) {
      throw new Error('tenant centro missing: run `pnpm prisma db seed` first');
    }
    const showcase = await prisma.product.count({
      where: { tenantId: tenant.id },
    });
    if (showcase === 0) {
      throw new Error('showcase data missing: run `pnpm seed:showcase` first');
    }
    const storage = await storagePlan();
    if (!storage.receipts) console.warn(`⚠ ${storage.reason}`);

    const cashier = await setup.ensureBotCashier(prisma, tenant);
    const credential = await setup.ensureCredential(prisma, tenant, rawKey);
    // Two staff logins per run; reset the login buckets (dev DB only, guarded).
    await prisma.authRateBucket.deleteMany({});
    app = await common.startApp({
      SHIPPING_FAKE_CARRIER_ENABLED:
        process.env.SHIPPING_FAKE_CARRIER_ENABLED ?? 'true',
      ...storage.appEnv,
    });
    const api = common.makeApi(app.baseUrl, common.devPasswords());
    const passwords = common.devPasswords();
    const login = (email) =>
      common.staffLogin(api, email, passwords.get(email), tenant.id);
    const ctx = {
      prisma,
      tenant,
      api,
      storage,
      bot: common.makeBot(api, rawKey),
      tokens: {
        manager: await login(MANAGER),
        admin: await login(ADMIN),
      },
    };
    const report = { cashier, credential: { ...credential, name: config.CREDENTIAL_NAME } };
    const step = async (name, fn) => {
      const started = Date.now();
      report[name] = await fn();
      console.log(`✓ ${name} (${Math.round((Date.now() - started) / 1000)} s)`);
      return report[name];
    };
    await step('branch', () => setup.ensureBranch(ctx));
    const { products, promotion } = await step('catalog', () => catalog.run(ctx));
    const customer = await step('customer', () => customerModule.run(ctx));
    await step('backorders', () => backorders.run(ctx, { products, customer }));
    await step('sales', () =>
      sales.run(ctx, {
        customer,
        cashierUserId: cashier.id,
        product: products.simple,
      }),
    );

    const output = {
      generatedAt: new Date().toISOString(),
      note: 'Local dev only. The raw key is a fixed dev key unless CHATBOT_SIM_KEY was set.',
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      branchName: tenant.name,
      credential: {
        id: credential.id,
        name: config.CREDENTIAL_NAME,
        rawKey,
        scopes: credential.scopes,
      },
      cashierUserId: cashier.id,
      cashierEmail: cashier.email,
      customer,
      products,
      promotion,
      paymentDetailId: report.branch.paymentDetail.id,
      backorders: report.backorders,
      sales: report.sales,
      storage: storage.receipts
        ? {
            kind: storage.kind,
            ...(storage.port ? { port: storage.port } : {}),
            ...(storage.buckets ? { buckets: storage.buckets } : {}),
          }
        : { kind: 'none', reason: storage.reason },
    };
    const file = common.writeJson(config.OUTPUT_FILE, output);
    console.log(JSON.stringify(report, null, 2));
    console.log(`\nSim credential raw key (local only): ${rawKey}`);
    console.log(`Tenant ${tenant.slug}: ${tenant.id}`);
    console.log(`Customer phone: +${customer.phoneCountryCode} ${customer.phone}`);
    console.log(`Wrote ${path.relative(common.ROOT, file)}`);
  } finally {
    app?.child.kill();
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { storagePlan };
