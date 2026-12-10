// Chatbot simulator seed › sucursal setup: bot cashier user + role and the
// «chatbot-sim» service credential (Prisma: there is no HTTP flow for
// either), then through the API the shipping origin pin, the opening hours,
// the «Atención del chatbot» settings and a test transfer account.
'use strict';

const { randomBytes, randomUUID } = require('node:crypto');
const bcrypt = require('bcrypt');
const { grant } = require('../dev-showcase/org.cjs');
const {
  ORIGIN: SHOWCASE_ORIGIN,
  OPENING_HOURS: SHOWCASE_HOURS,
} = require('../dev-showcase/shipping.cjs');
const {
  BOT_CASHIER,
  CREDENTIAL_NAME,
  PAYMENT_DETAIL,
  SIM_BOT_SCOPES,
  hashToken,
  planCredential,
  settingsUpdate,
  originUpdate,
} = require('./config.cjs');
const { expectStatus } = require('./common.cjs');

async function ensureBotCashier(prisma, tenant) {
  const role = await prisma.role.upsert({
    where: { tenantId_name: { tenantId: tenant.id, name: BOT_CASHIER.role } },
    update: {},
    create: {
      tenantId: tenant.id,
      name: BOT_CASHIER.role,
      description: BOT_CASHIER.roleDescription,
      isSystem: false,
    },
  });
  await grant(prisma, role, BOT_CASHIER.grants);
  let user = await prisma.user.findUnique({
    where: { email: BOT_CASHIER.email },
  });
  let created = false;
  if (!user) {
    // Technical user: nobody logs in with it (random password, never shown).
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: BOT_CASHIER.email,
        name: BOT_CASHIER.name,
        hashedPassword: await bcrypt.hash(randomBytes(24).toString('hex'), 10),
        isActive: true,
      },
    });
    created = true;
  }
  await prisma.tenantMembership.upsert({
    where: {
      userId_tenantId_roleId: {
        userId: user.id,
        tenantId: tenant.id,
        roleId: role.id,
      },
    },
    update: {},
    create: { userId: user.id, tenantId: tenant.id, roleId: role.id },
  });
  return { id: user.id, email: user.email, role: role.name, created };
}

async function ensureCredential(prisma, tenant, rawKey) {
  const hashedKey = hashToken(rawKey);
  const rows = await prisma.serviceCredential.findMany({
    where: { tenantId: tenant.id, name: CREDENTIAL_NAME },
    select: {
      id: true,
      name: true,
      hashedKey: true,
      scopes: true,
      isActive: true,
      revokedAt: true,
    },
  });
  const owner = await prisma.serviceCredential.findUnique({
    where: { hashedKey },
    select: { id: true, name: true, tenantId: true },
  });
  const foreignOwner =
    owner && (owner.tenantId !== tenant.id || owner.name !== CREDENTIAL_NAME)
      ? owner
      : null;
  const plan = planCredential(rows, hashedKey, SIM_BOT_SCOPES, foreignOwner);
  if (plan.action === 'create') {
    const row = await prisma.serviceCredential.create({
      data: {
        tenantId: tenant.id,
        name: CREDENTIAL_NAME,
        hashedKey,
        scopes: plan.scopes,
        rateLimit: 300,
      },
      select: { id: true },
    });
    return { id: row.id, action: 'created', scopes: plan.scopes };
  }
  if (plan.action === 'update') {
    await prisma.$transaction([
      prisma.serviceCredential.updateMany({
        where: { id: { in: plan.deactivate } },
        data: { isActive: false, revokedAt: new Date() },
      }),
      prisma.serviceCredential.update({
        where: { id: plan.id },
        data: {
          hashedKey,
          scopes: plan.scopes,
          isActive: true,
          revokedAt: null,
        },
      }),
    ]);
  }
  return {
    id: plan.id,
    action: plan.action === 'none' ? 'existing' : 'updated',
    scopes: plan.scopes,
  };
}

async function ensureBranch(ctx) {
  const { api, tenant, tokens } = ctx;
  const result = {};
  const originRoute = `/tenants/${tenant.id}/shipping-origin`;
  const origin = expectStatus(
    await api.http('GET', originRoute, { token: tokens.manager }),
    200,
    'GET shipping-origin',
  );
  const originBody = originUpdate(origin, SHOWCASE_ORIGIN);
  if (originBody) {
    expectStatus(
      await api.http('PUT', originRoute, {
        token: tokens.manager,
        body: originBody,
      }),
      200,
      'PUT shipping-origin',
    );
  }
  result.origin = originBody ? 'pinned' : 'existing';

  const hoursRoute = `/tenants/${tenant.id}/opening-hours`;
  const hours = expectStatus(
    await api.http('GET', hoursRoute, { token: tokens.manager }),
    200,
    'GET opening-hours',
  );
  if (!hours.configured) {
    expectStatus(
      await api.http('PUT', hoursRoute, {
        token: tokens.manager,
        body: SHOWCASE_HOURS,
      }),
      200,
      'PUT opening-hours',
    );
  }
  result.openingHours = hours.configured ? 'existing' : 'created';

  const settings = expectStatus(
    await api.http('GET', '/chatbot-settings', { token: tokens.admin }),
    200,
    'GET chatbot-settings',
  );
  const settingsBody = settingsUpdate(settings);
  if (settingsBody) {
    expectStatus(
      await api.http('PUT', '/chatbot-settings', {
        token: tokens.admin,
        body: settingsBody,
      }),
      200,
      'PUT chatbot-settings',
    );
  }
  result.chatbotSettings = settingsBody ? 'updated' : 'existing';
  result.paymentDetail = await ensurePaymentDetail(ctx);
  return result;
}

async function ensurePaymentDetail(ctx) {
  const { api, tokens } = ctx;
  const listed = expectStatus(
    await api.http('GET', '/admin/payment-details', { token: tokens.admin }),
    200,
    'GET admin/payment-details',
  );
  const rows = Array.isArray(listed) ? listed : (listed.items ?? []);
  const existing = rows.find((row) => row.clabe === PAYMENT_DETAIL.clabe);
  if (existing) {
    if (existing.isActive === false) {
      expectStatus(
        await api.http('PATCH', `/admin/payment-details/${existing.id}`, {
          token: tokens.admin,
          body: { isActive: true },
        }),
        200,
        'reactivate payment detail',
      );
      return { id: existing.id, action: 'reactivated' };
    }
    return { id: existing.id, action: 'existing' };
  }
  const created = expectStatus(
    await api.http('POST', '/admin/payment-details', {
      token: tokens.admin,
      body: PAYMENT_DETAIL,
    }),
    201,
    'create payment detail',
  );
  return { id: created.id, action: 'created' };
}

module.exports = { ensureBotCashier, ensureCredential, ensureBranch };
