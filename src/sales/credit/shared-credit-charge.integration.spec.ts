/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON */
/**
 * linked-customers / T12 (S6, doc 76 §9.6) — shared credit against REAL
 * PostgreSQL through the production routes (JWT → tenant → CASL):
 *
 *  - with `sharedCredit` on, a charge in Norte is refused (BLOCK) / asks for
 *    the PIN (ALLOW_WITH_PIN) because of the open debt of the SAME customer
 *    in Centro; with the switch off it passes (per-branch, as before);
 *  - an overdue sale in Centro applies Norte's overdue policy;
 *  - two concurrent charges, one in Norte and one in Centro, against a shared
 *    limit: at most one passes (the group advisory locks serialize them);
 *  - `credit.shared` on GET /customers/:id: totals always, the breakdown only
 *    of sucursales the person may read, the rest «Otras sucursales».
 *
 * The business settings row is global: every test restores both switches
 * off.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BackordersModule } from '../../backorders/backorders.module';
import { SharedMoneyModule } from '../../customer-links/shared-money/shared-money.module';
import { CustomersModule } from '../../customers/customers.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../../delivery-zones/test-support/delivery-zone-world';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const DAY = 86_400_000;
const GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Product:read',
  'PosSettings:read',
  'PosSettings:update',
  'Customer:read',
  'Customer:create',
  'Customer:update',
];

describeIfDb('shared credit across linked customers (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const createdPriceListIds: string[] = [];
  const groupIds: string[] = [];
  let app: INestApplication;
  let publicListId: string;
  const server = () => app.getHttpServer() as App;

  beforeAll(async () => {
    const existingDefault = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      publicListId = existingDefault.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-shared-${randomUUID()}`, isDefault: true },
      });
      createdPriceListIds.push(created.id);
      publicListId = created.id;
    }
    app = await createZoneTestApp({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
              JWT_SECRET: TEST_JWT_SECRET,
              JWT_REFRESH_SECRET: 'shared-credit-refresh',
              SPACES_BUCKET: 'unused',
              SPACES_ENDPOINT: 'https://unused.invalid',
              SPACES_REGION: 'unused',
              SPACES_ACCESS_KEY_ID: 'unused',
              SPACES_SECRET_ACCESS_KEY: 'unused',
              SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
              SPACES_UPLOAD_MAX_MB: '5',
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        BackordersModule,
        CustomersModule,
        // Global: SaleCreditService / CustomersService get it injected.
        SharedMoneyModule,
      ],
    });
  });

  afterEach(async () => {
    await setShared(false);
    await world.cleanup();
    if (groupIds.length > 0) {
      await prisma.customerLinkGroup.deleteMany({
        where: { id: { in: groupIds } },
      });
      groupIds.length = 0;
    }
  });

  afterAll(async () => {
    await app?.close();
    if (createdPriceListIds.length > 0) {
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: createdPriceListIds } },
      });
    }
    await disconnectWorldPrisma();
  });

  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  interface Branch {
    tenantId: string;
    name: string;
    member: SeededMember;
    customerId: string;
    productId: string;
  }

  async function setShared(sharedCredit: boolean) {
    await prisma.businessSettings.upsert({
      where: { id: 'default' },
      update: { sharedCredit, sharedStoreCredit: false },
      create: { id: 'default', sharedCredit, sharedStoreCredit: false },
    });
  }

  async function branch(name: string): Promise<Branch> {
    const tenantId = await world.tenant(name);
    const member = await world.member(tenantId, `Cajera ${name}`, GRANTS);
    const customerId = randomUUID();
    await prisma.customer.create({
      data: { id: customerId, tenantId, firstName: 'Ana' },
    });
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        name: 'Croquetas',
        useStock: true,
        quantity: 1000,
      },
    });
    await prisma.priceList.create({
      data: {
        tenantId,
        productId,
        globalPriceListId: publicListId,
        priceCents: 1000,
      },
    });
    return { tenantId, name, member, customerId, productId };
  }

  async function link(...branches: Branch[]) {
    const group = await prisma.customerLinkGroup.create({ data: {} });
    groupIds.push(group.id);
    for (const b of branches) {
      await prisma.customerLinkMember.create({
        data: {
          groupId: group.id,
          tenantId: b.tenantId,
          customerId: b.customerId,
          origin: 'LINK',
        },
      });
    }
  }

  const auth = (b: Branch) => `Bearer ${b.member.token}`;

  async function settings(b: Branch, body: Record<string, unknown>) {
    const res = await request(server())
      .put(`/tenants/${b.tenantId}/pos-settings`)
      .set('Authorization', auth(b))
      .send({ manualPriceManagerApprovalPercent: null, ...body });
    expect(res.status).toBe(200);
  }

  /** A DRAFT of the branch customer with `quantity` units ($10.00 each). */
  async function draft(b: Branch, quantity: number): Promise<string> {
    const created = await request(server())
      .post('/sales/drafts')
      .set('Authorization', auth(b));
    expect(created.status).toBe(201);
    const saleId = created.body.id as string;
    const added = await request(server())
      .post(`/sales/drafts/${saleId}/items`)
      .set('Authorization', auth(b))
      .send({ productId: b.productId, quantity });
    expect(added.status).toBe(200);
    await prisma.sale.update({
      where: { id: saleId },
      data: { customerId: b.customerId },
    });
    return saleId;
  }

  /** Charge all on credit. */
  const charge = (b: Branch, saleId: string) =>
    request(server())
      .post(`/sales/drafts/${saleId}/charge`)
      .set('Authorization', auth(b))
      .set('Idempotency-Key', randomUUID())
      .send({ method: 'credit', amountCents: 0 });

  /** A charged credit sale (debt) of `quantity` units in `b`. */
  async function debt(b: Branch, quantity: number, overdueDays?: number) {
    const saleId = await draft(b, quantity);
    const res = await charge(b, saleId);
    expect(res.status).toBe(201);
    if (overdueDays !== undefined) {
      await prisma.sale.update({
        where: { id: saleId },
        data: { dueDate: new Date(Date.now() - overdueDays * DAY) },
      });
    }
    return saleId;
  }

  const status = (saleId: string) =>
    prisma.sale
      .findUniqueOrThrow({ where: { id: saleId } })
      .then((s) => s.status);

  // ---------------------------------------------------------------------------

  it('switch on: Centro open debt makes a Norte charge exceed Norte limit (BLOCK → 422); switch off: it passes', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro');
    await link(norte, centro);
    await debt(centro, 2); // $20.00 open in Centro
    await settings(norte, {
      defaultCreditLimitCents: 3000,
      creditOverLimitPolicy: 'BLOCK',
    });

    await setShared(true);
    const refused = await draft(norte, 2);
    const res = await charge(norte, refused);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'CREDIT_LIMIT_EXCEEDED',
      reason: 'OVER_LIMIT',
      limitCents: 3000,
      openDebtCents: 2000,
      requestedCents: 2000,
      availableCents: 1000,
      pinOverrideAllowed: false,
    });
    expect(await status(refused)).toBe('DRAFT');

    await setShared(false);
    const passes = await charge(norte, refused);
    expect(passes.status).toBe(201);
    expect(await status(refused)).toBe('CONFIRMED');
  });

  it('ALLOW_WITH_PIN: the combined debt asks for the manager PIN', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro');
    await link(norte, centro);
    await debt(centro, 2);
    await settings(norte, {
      defaultCreditLimitCents: 3000,
      creditOverLimitPolicy: 'ALLOW_WITH_PIN',
    });
    await setShared(true);
    const res = await charge(norte, await draft(norte, 2));
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'CREDIT_LIMIT_EXCEEDED',
      pinOverrideAllowed: true,
    });
  });

  it('an overdue sale in Centro applies Norte overdue policy only with the switch on', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro');
    await link(norte, centro);
    await debt(centro, 1, 5);
    await settings(norte, { creditOverduePolicy: 'BLOCK' });

    await setShared(true);
    const saleId = await draft(norte, 1);
    const res = await charge(norte, saleId);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'CREDIT_OVERDUE',
      overdueDebtCents: 1000,
    });

    await setShared(false);
    expect((await charge(norte, saleId)).status).toBe(201);
  });

  it('customers that are not linked never share (switch on)', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro');
    await debt(centro, 2);
    await settings(norte, {
      defaultCreditLimitCents: 3000,
      creditOverLimitPolicy: 'BLOCK',
    });
    await setShared(true);
    expect((await charge(norte, await draft(norte, 2))).status).toBe(201);
  });

  it('two concurrent charges in Norte and Centro against a shared limit: at most one passes', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro');
    await link(norte, centro);
    for (const b of [norte, centro]) {
      await settings(b, {
        defaultCreditLimitCents: 3000,
        creditOverLimitPolicy: 'BLOCK',
      });
    }
    await setShared(true);
    const n = await draft(norte, 2);
    const c = await draft(centro, 2);
    const results = await Promise.all([charge(norte, n), charge(centro, c)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses).toEqual([201, 422]);
    const refused = results.find((r) => r.status === 422)!;
    expect(refused.body).toMatchObject({
      error: 'CREDIT_LIMIT_EXCEEDED',
      openDebtCents: 2000,
    });
    const confirmed = await prisma.sale.aggregate({
      where: {
        customerId: { in: [norte.customerId, centro.customerId] },
        status: 'CONFIRMED',
      },
      _sum: { debtCents: true },
    });
    expect(confirmed._sum.debtCents).toBe(2000);
  });

  it('control: with the switch off the same concurrent pair both pass (per-branch limits)', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro');
    await link(norte, centro);
    for (const b of [norte, centro]) {
      await settings(b, {
        defaultCreditLimitCents: 3000,
        creditOverLimitPolicy: 'BLOCK',
      });
    }
    const results = await Promise.all([
      charge(norte, await draft(norte, 2)),
      charge(centro, await draft(centro, 2)),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
  });

  it('GET /customers/:id credit.shared: totals always; Centro shown only with read access there, else «Otras sucursales»', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro');
    await link(norte, centro);
    await debt(centro, 2, 3);
    await debt(norte, 1);
    await settings(norte, { defaultCreditLimitCents: 5000 });

    const read = () =>
      request(server())
        .get(`/customers/${norte.customerId}`)
        .set('Authorization', auth(norte));

    const off = await read();
    expect(off.status).toBe(200);
    expect(off.body.credit).not.toHaveProperty('shared');

    await setShared(true);
    const hidden = await read();
    expect(hidden.body.credit).toMatchObject({
      openDebtCents: 1000,
      availableCents: 4000,
      shared: {
        openDebtCents: 3000,
        overdueDebtCents: 2000,
        availableCents: 2000,
        branches: [
          {
            tenantId: null,
            name: 'Otras sucursales',
            openDebtCents: 2000,
            overdueDebtCents: 2000,
          },
        ],
      },
    });

    // the same person, now a member of Centro with read:CustomerCredit
    const role = await prisma.role.create({
      data: { tenantId: centro.tenantId, name: `Lectura-${randomUUID()}` },
    });
    const permission = await prisma.permission.upsert({
      where: { subject_action: { subject: 'CustomerCredit', action: 'read' } },
      update: {},
      create: {
        subject: 'CustomerCredit',
        action: 'read',
        description: 'read CustomerCredit',
      },
    });
    await prisma.rolePermission.create({
      data: { roleId: role.id, permissionId: permission.id },
    });
    await prisma.tenantMembership.create({
      data: {
        userId: norte.member.userId,
        tenantId: centro.tenantId,
        roleId: role.id,
      },
    });
    const visible = await read();
    expect(visible.body.credit.shared.branches).toEqual([
      {
        tenantId: centro.tenantId,
        name: 'Centro',
        openDebtCents: 2000,
        overdueDebtCents: 2000,
      },
    ]);
  });
});
