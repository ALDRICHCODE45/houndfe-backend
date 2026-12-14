/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON */
/**
 * linked-customers / T13a (S6, doc 76 §9.7, §9.8) — shared store credit
 * against REAL PostgreSQL through the production routes (JWT → tenant →
 * CASL), with two or three sucursales and the SAME customer linked in each:
 *
 *  - POS charge, «Registrar pago» and «Cobrar todo» in Norte paid with the
 *    balance of the linked customer in Centro: SALE_DEBIT in Centro's
 *    ledger (with Norte's sale), the payment row's source, one USE row; the
 *    cash session only gets the cash;
 *  - refusals write nothing: insufficient (with the sucursal), switch off,
 *    not linked; `sourceTenantId` = own sucursal behaves exactly as today;
 *  - the inter-branch rows: debtor = Centro (the source; its liability to the
 *    customer dropped), creditor = Norte (the sale) — T14 direction fix;
 *  - cancelling gives the part back to Centro (SALE_CANCEL_RESTORE) and
 *    writes the REVERSAL; with Centro's customer deleted meanwhile the share
 *    goes to Norte's customer (no REVERSAL), or stays in the refund (money)
 *    when the sale has no customer either (T14);
 *  - two concurrent charges in Norte and Sur spending Centro's balance never
 *    overdraft it.
 *
 * The business settings row is global: every test restores both switches
 * off.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { createMongoAbility } from '@casl/ability';
import { randomUUID } from 'node:crypto';
import type { ClsService } from 'nestjs-cls';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { AppAbility } from '../auth/authorization/domain/permission';
import { BackordersModule } from '../backorders/backorders.module';
import { PrismaCashRegisterApplication } from '../cash-register/infrastructure/prisma-cash-register';
import { SharedMoneyModule } from '../customer-links/shared-money/shared-money.module';
import { CustomersModule } from '../customers/customers.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const PRICE = 1000;
const GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Sale:delete',
  'Product:read',
  'Customer:read',
  'Customer:update',
];

describeIfDb('shared store credit across linked customers (PostgreSQL)', () => {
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
        data: { name: `PUBLICO-ssc-${randomUUID()}`, isDefault: true },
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
              JWT_REFRESH_SECRET: 'shared-store-credit-refresh',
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
        SharedMoneyModule,
      ],
    });
  });

  afterEach(async () => {
    await setSwitches(false);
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
    member: SeededMember;
    customerId: string;
    productId: string;
  }

  async function setSwitches(sharedStoreCredit: boolean) {
    await prisma.businessSettings.upsert({
      where: { id: 'default' },
      update: { sharedStoreCredit, sharedCredit: false },
      create: { id: 'default', sharedStoreCredit, sharedCredit: false },
    });
  }

  async function branch(name: string, balanceCents = 0): Promise<Branch> {
    const tenantId = await world.tenant(name);
    const member = await world.member(tenantId, `Cajera ${name}`, GRANTS);
    const customerId = randomUUID();
    await prisma.customer.create({
      data: {
        id: customerId,
        tenantId,
        firstName: 'Ana',
        storeCreditBalanceCents: balanceCents,
      },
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
        priceCents: PRICE,
      },
    });
    return { tenantId, member, customerId, productId };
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

  const charge = (b: Branch, saleId: string, body: Record<string, unknown>) =>
    request(server())
      .post(`/sales/drafts/${saleId}/charge`)
      .set('Authorization', auth(b))
      .set('Idempotency-Key', randomUUID())
      .send(body);

  /** A CONFIRMED sale of `quantity` units on credit (open debt). */
  async function creditSale(b: Branch, quantity: number): Promise<string> {
    const saleId = await draft(b, quantity);
    const res = await charge(b, saleId, { method: 'credit', amountCents: 0 });
    expect(res.status).toBe(201);
    return saleId;
  }

  const balanceOf = async (b: Branch) =>
    (
      await prisma.customer.findUniqueOrThrow({
        where: { id: b.customerId },
        select: { storeCreditBalanceCents: true },
      })
    ).storeCreditBalanceCents;

  const ledgerOf = (b: Branch) =>
    prisma.customerStoreCreditMovement.findMany({
      where: { customerId: b.customerId },
      orderBy: { seq: 'asc' },
    });

  const interBranchOf = (saleId: string) =>
    prisma.interBranchStoreCreditMovement.findMany({
      where: { saleId },
      orderBy: { createdAt: 'asc' },
    });

  function cashApp(tenantId: string) {
    const store = new Map<string, unknown>([
      ['tenantId', tenantId],
      ['isSuperAdmin', false],
    ]);
    const cls = {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
    } as unknown as ClsService<TenantClsStore>;
    return new PrismaCashRegisterApplication(
      new TenantPrismaService(
        prisma as unknown as ConstructorParameters<
          typeof TenantPrismaService
        >[0],
        cls,
      ),
    );
  }

  async function openSession(b: Branch) {
    const cash = cashApp(b.tenantId);
    const actor = {
      userId: b.member.userId,
      ability: createMongoAbility<AppAbility>([
        { action: 'manage', subject: 'all' },
      ]),
    };
    const register = await cash.execute(
      actor,
      { kind: 'CREATE_REGISTER', name: `Caja ${randomUUID()}` },
      randomUUID(),
    );
    const opened = await cash.execute(
      actor,
      {
        kind: 'OPEN_SESSION',
        registerId: register.id as string,
        openingCents: 0,
        openingConfirmed: true,
      },
      randomUUID(),
    );
    return (opened.session as { id: string }).id;
  }

  async function linkedPair(norteBalance: number, centroBalance: number) {
    const norte = await branch('Norte', norteBalance);
    const centro = await branch('Centro', centroBalance);
    await link(norte, centro);
    await setSwitches(true);
    return { norte, centro };
  }

  // ---------------------------------------------------------------------------
  // POS charge
  // ---------------------------------------------------------------------------

  it('POS charge in Norte with Centro store credit + Norte store credit + cash: both ledgers, payment sources, USE row; only the cash in the session', async () => {
    const { norte, centro } = await linkedPair(300, 5000);
    const sessionId = await openSession(norte);
    const saleId = await draft(norte, 3); // $30.00
    const res = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 2000,
          sourceTenantId: centro.tenantId,
        },
        { method: 'store_credit', amountCents: 300 },
        { method: 'cash', amountCents: 700 },
      ],
      cashSessionId: sessionId,
    });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(res.body).toMatchObject({ paidCents: 3000, paymentStatus: 'PAID' });

    expect(await balanceOf(centro)).toBe(3000);
    expect(await balanceOf(norte)).toBe(0);
    const centroDebit = (await ledgerOf(centro)).at(-1)!;
    expect(centroDebit).toMatchObject({
      tenantId: centro.tenantId,
      type: 'SALE_DEBIT',
      amountCents: -2000,
      balanceAfterCents: 3000,
      saleId,
      byUserId: norte.member.userId,
    });
    expect((await ledgerOf(norte)).at(-1)).toMatchObject({
      tenantId: norte.tenantId,
      type: 'SALE_DEBIT',
      amountCents: -300,
      saleId,
    });

    const rows = await prisma.salePayment.findMany({ where: { saleId } });
    const crossRow = rows.find((r) => r.storeCreditSourceTenantId !== null)!;
    expect(crossRow).toMatchObject({
      method: 'STORE_CREDIT',
      amountCents: 2000,
      storeCreditSourceTenantId: centro.tenantId,
      storeCreditSourceCustomerId: centro.customerId,
    });
    expect(
      rows
        .filter((r) => r.id !== crossRow.id)
        .map((r) => [r.method, r.amountCents, r.storeCreditSourceTenantId])
        .sort(),
    ).toEqual([
      ['CASH', 700, null],
      ['STORE_CREDIT', 300, null],
    ]);

    expect(await interBranchOf(saleId)).toEqual([
      expect.objectContaining({
        kind: 'USE',
        // T14 — Centro's balance was spent: Centro owes Norte
        debtorTenantId: centro.tenantId,
        creditorTenantId: norte.tenantId,
        amountCents: 2000,
        salePaymentId: crossRow.id,
        sourceCustomerId: centro.customerId,
        sourceMovementId: centroDebit.id,
        createdById: norte.member.userId,
      }),
    ]);

    // the cash cut: only the cash (store credit never enters it)
    const cash = await prisma.cashMovement.findMany({ where: { sessionId } });
    expect(cash.map((m) => [m.method, m.deltaCents])).toEqual([['CASH', 700]]);

    // §9.7 — GET /sales/:id names the source sucursal per part.
    const centroName = (
      await prisma.tenant.findUniqueOrThrow({
        where: { id: centro.tenantId },
        select: { name: true },
      })
    ).name;
    const detail = await request(server())
      .get(`/sales/${saleId}`)
      .set('Authorization', auth(norte));
    expect(detail.status).toBe(200);
    const sources = (
      detail.body.payments as Array<{
        method: string;
        amountCents: number;
        storeCreditSource: unknown;
      }>
    )
      .map((p) => [p.method, p.amountCents, p.storeCreditSource])
      .sort((a, b) => (a[1] as number) - (b[1] as number));
    expect(sources).toEqual([
      ['STORE_CREDIT', 300, null],
      ['CASH', 700, null],
      [
        'STORE_CREDIT',
        2000,
        { tenantId: centro.tenantId, branchName: centroName },
      ],
    ]);
  });

  it('refusals write nothing: insufficient {tenantId, availableCents}, switch off, not linked', async () => {
    const { norte, centro } = await linkedPair(0, 1500);
    const sur = await branch('Sur', 9000); // not linked
    const saleId = await draft(norte, 2);

    const insufficient = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 1501,
          sourceTenantId: centro.tenantId,
        },
        { method: 'cash', amountCents: 499 },
      ],
    });
    expect(insufficient.status).toBe(422);
    expect(insufficient.body).toMatchObject({
      error: 'STORE_CREDIT_INSUFFICIENT',
      tenantId: centro.tenantId,
      availableCents: 1500,
      details: { tenantId: centro.tenantId, availableCents: 1500 },
    });

    const notLinked = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 500,
          sourceTenantId: sur.tenantId,
        },
      ],
    });
    expect(notLinked.status).toBe(422);
    expect(notLinked.body).toMatchObject({
      error: 'STORE_CREDIT_SOURCE_NOT_LINKED',
      tenantId: sur.tenantId,
    });

    await setSwitches(false);
    const off = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 500,
          sourceTenantId: centro.tenantId,
        },
      ],
    });
    expect([off.status, off.body.error]).toEqual([
      422,
      'SHARED_STORE_CREDIT_DISABLED',
    ]);

    const sale = await prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
    expect(sale.status).toBe('DRAFT');
    expect(await balanceOf(centro)).toBe(1500);
    expect(await balanceOf(sur)).toBe(9000);
    expect(await prisma.salePayment.count({ where: { saleId } })).toBe(0);
    expect(await interBranchOf(saleId)).toEqual([]);
    expect(await ledgerOf(centro)).toEqual([]);
  });

  it('sourceTenantId = the own sucursal (switch off, no link) is the own balance, exactly as without it', async () => {
    const norte = await branch('Norte', 1000);
    const saleId = await draft(norte, 1);
    const res = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 1000,
          sourceTenantId: norte.tenantId,
        },
      ],
    });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(await balanceOf(norte)).toBe(0);
    const [row] = await prisma.salePayment.findMany({ where: { saleId } });
    expect(row).toMatchObject({
      method: 'STORE_CREDIT',
      storeCreditSourceTenantId: null,
      storeCreditSourceCustomerId: null,
    });
    expect(await interBranchOf(saleId)).toEqual([]);
  });

  it('two concurrent charges in Norte and Sur spending Centro’s balance never overdraft it', async () => {
    const norte = await branch('Norte');
    const centro = await branch('Centro', 1000);
    const sur = await branch('Sur');
    await link(norte, centro, sur);
    await setSwitches(true);
    const n = await draft(norte, 1);
    const s = await draft(sur, 1);
    const spend = {
      method: 'store_credit',
      amountCents: 700,
      sourceTenantId: centro.tenantId,
    };
    const results = await Promise.all([
      charge(norte, n, {
        payments: [spend, { method: 'cash', amountCents: 300 }],
      }),
      charge(sur, s, {
        payments: [spend, { method: 'cash', amountCents: 300 }],
      }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(201);
    expect([409, 422]).toContain(statuses[1]);
    const refused = results.find((r) => r.status !== 201)!;
    if (refused.status === 422) {
      expect(refused.body).toMatchObject({
        error: 'STORE_CREDIT_INSUFFICIENT',
        tenantId: centro.tenantId,
        availableCents: 300,
      });
    }
    expect(await balanceOf(centro)).toBe(300);
    const uses = await prisma.interBranchStoreCreditMovement.findMany({
      where: { debtorTenantId: centro.tenantId },
    });
    expect(uses.map((u) => u.amountCents)).toEqual([700]);
  });

  // ---------------------------------------------------------------------------
  // «Registrar pago» and «Cobrar todo»
  // ---------------------------------------------------------------------------

  it('«Registrar pago» with Centro store credit: response per source, both ledgers, USE row', async () => {
    const { norte, centro } = await linkedPair(200, 5000);
    const saleId = await creditSale(norte, 3);
    const res = await request(server())
      .post(`/sales/${saleId}/payments`)
      .set('Authorization', auth(norte))
      .set('Idempotency-Key', randomUUID())
      .send({
        payments: [
          {
            method: 'store_credit',
            amountCents: 1500,
            sourceTenantId: centro.tenantId,
          },
          { method: 'store_credit', amountCents: 200 },
        ],
      });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(res.body).toMatchObject({
      paidCents: 1700,
      debtCents: 1300,
      storeCreditAppliedCents: 1700,
      storeCreditBalanceCents: 0,
      storeCreditSources: [
        {
          tenantId: centro.tenantId,
          appliedCents: 1500,
          balanceAfterCents: 3500,
        },
      ],
    });
    expect(await balanceOf(centro)).toBe(3500);
    expect(await balanceOf(norte)).toBe(0);
    expect(await interBranchOf(saleId)).toEqual([
      expect.objectContaining({ kind: 'USE', amountCents: 1500 }),
    ]);
  });

  it('«Cobrar todo» with Centro store credit over two sales: preview, one Centro SALE_DEBIT + USE per sale part, cash session only cash', async () => {
    const { norte, centro } = await linkedPair(0, 2500);
    const older = await creditSale(norte, 2);
    const newer = await creditSale(norte, 2);
    const sessionId = await openSession(norte);
    const payments = [
      {
        method: 'store_credit',
        amountCents: 2500,
        sourceTenantId: centro.tenantId,
      },
      { method: 'cash', amountCents: 1500 },
    ];
    const pv = await request(server())
      .post(`/customers/${norte.customerId}/collections/preview`)
      .set('Authorization', auth(norte))
      .send({ payments });
    expect([pv.status, pv.body.error]).toEqual([200, undefined]);
    expect(pv.body.payments[0]).toMatchObject({
      method: 'store_credit',
      sourceTenantId: centro.tenantId,
    });
    const tooMuch = await request(server())
      .post(`/customers/${norte.customerId}/collections/preview`)
      .set('Authorization', auth(norte))
      .send({
        payments: [{ ...payments[0], amountCents: 2501 }],
      });
    expect(tooMuch.body).toMatchObject({
      error: 'STORE_CREDIT_INSUFFICIENT',
      tenantId: centro.tenantId,
      availableCents: 2500,
    });

    const res = await request(server())
      .post(`/customers/${norte.customerId}/collections`)
      .set('Authorization', auth(norte))
      .set('Idempotency-Key', randomUUID())
      .send({ payments, cashSessionId: sessionId });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(res.body.remainingCustomerDebtCents).toBe(0);
    expect(await balanceOf(centro)).toBe(0);
    const debits = (await ledgerOf(centro)).filter(
      (m) => m.type === 'SALE_DEBIT',
    );
    expect(debits.map((m) => [m.saleId, m.amountCents]).sort()).toEqual(
      [
        [older, -2000],
        [newer, -500],
      ].sort(),
    );
    const uses = await prisma.interBranchStoreCreditMovement.findMany({
      where: { saleId: { in: [older, newer] } },
    });
    expect(uses.map((u) => [u.saleId, u.kind, u.amountCents]).sort()).toEqual(
      [
        [older, 'USE', 2000],
        [newer, 'USE', 500],
      ].sort(),
    );
    const cash = await prisma.cashMovement.findMany({ where: { sessionId } });
    expect(cash.every((m) => m.method === 'CASH')).toBe(true);
    expect(cash.reduce((sum, m) => sum + m.deltaCents, 0)).toBe(1500);
  });

  // ---------------------------------------------------------------------------
  // Cancellation
  // ---------------------------------------------------------------------------

  it('cancelling gives each part back where it came from: Centro SALE_CANCEL_RESTORE + REVERSAL, Norte own part as before; the refund is settled by store credit', async () => {
    const { norte, centro } = await linkedPair(500, 4000);
    const saleId = await draft(norte, 3);
    const charged = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 2500,
          sourceTenantId: centro.tenantId,
        },
        { method: 'store_credit', amountCents: 500 },
      ],
    });
    expect(charged.status).toBe(201);
    expect(await balanceOf(centro)).toBe(1500);

    // switching off after the use does not block giving it back
    await setSwitches(false);
    const res = await request(server())
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', auth(norte))
      .send({ reason: 'OTHER' });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body.refund).toMatchObject({
      grossCents: 3000,
      netCents: 3000,
      remainingCents: 0,
    });

    expect(await balanceOf(centro)).toBe(4000);
    expect(await balanceOf(norte)).toBe(500);
    const restore = (await ledgerOf(centro)).at(-1)!;
    expect(restore).toMatchObject({
      tenantId: centro.tenantId,
      type: 'SALE_CANCEL_RESTORE',
      amountCents: 2500,
      saleId,
    });
    expect((await ledgerOf(norte)).at(-1)).toMatchObject({
      tenantId: norte.tenantId,
      type: 'SALE_CANCEL_RESTORE',
      amountCents: 500,
    });
    const account = await interBranchOf(saleId);
    expect(account.map((r) => [r.kind, r.amountCents])).toEqual([
      ['USE', 2500],
      ['REVERSAL', 2500],
    ]);
    expect(account[1]).toMatchObject({
      debtorTenantId: centro.tenantId,
      creditorTenantId: norte.tenantId,
      salePaymentId: account[0].salePaymentId,
      sourceMovementId: restore.id,
    });
    const refund = await prisma.saleRefund.findFirstOrThrow({
      where: { saleId },
      include: { settlements: true, events: true },
    });
    expect(refund.settledCents).toBe(3000);
    expect(refund.storeCreditedCents).toBe(3000);
    expect(
      refund.settlements.map((x) => [x.method, x.amountCents]).sort(),
    ).toEqual(
      [
        ['STORE_CREDIT', 2500],
        ['STORE_CREDIT', 500],
      ].sort(),
    );
    const credited = refund.events.filter((e) => e.action === 'STORE_CREDITED');
    expect(credited.map((e) => e.after)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          amountCents: 2500,
          movementId: restore.id,
          sourceTenantId: centro.tenantId,
        }),
      ]),
    );

    // a replayed cancel restores nothing twice
    const again = await request(server())
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', auth(norte))
      .send({ reason: 'OTHER' });
    expect(again.status).toBe(200);
    expect(await balanceOf(centro)).toBe(4000);
    expect(
      (await interBranchOf(saleId)).filter((r) => r.kind === 'REVERSAL'),
    ).toHaveLength(1);
  });
  it('T14 — Centro customer deleted after the use: cancelling credits that share to Norte’s customer (SALE_CANCEL_RESTORE), no REVERSAL; the USE stays (Centro keeps owing Norte)', async () => {
    const { norte, centro } = await linkedPair(500, 4000);
    const saleId = await draft(norte, 3);
    const charged = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 2500,
          sourceTenantId: centro.tenantId,
        },
        { method: 'store_credit', amountCents: 500 },
      ],
    });
    expect(charged.status).toBe(201);
    await prisma.customer.delete({ where: { id: centro.customerId } });

    const res = await request(server())
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', auth(norte))
      .send({ reason: 'OTHER' });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body.refund).toMatchObject({
      grossCents: 3000,
      netCents: 3000,
      remainingCents: 0,
    });

    // own 500 + the orphaned 2500, both in Norte's ledger
    expect(await balanceOf(norte)).toBe(3000);
    const restores = (await ledgerOf(norte)).filter(
      (m) => m.type === 'SALE_CANCEL_RESTORE',
    );
    expect(restores.map((m) => m.amountCents).sort()).toEqual([2500, 500]);
    expect(restores.every((m) => m.saleId === saleId)).toBe(true);

    const account = await interBranchOf(saleId);
    expect(account.map((r) => [r.kind, r.amountCents])).toEqual([
      ['USE', 2500],
    ]);
    expect(account[0]).toMatchObject({
      debtorTenantId: centro.tenantId,
      creditorTenantId: norte.tenantId,
      sourceCustomerId: null,
    });
    const refund = await prisma.saleRefund.findFirstOrThrow({
      where: { saleId },
    });
    expect(refund.storeCreditedCents).toBe(3000);
    expect(refund.settledCents).toBe(3000);
  });

  it('T14 — Centro customer deleted and the sale has no customer: that share stays in the refund (money), nothing credited, no REVERSAL', async () => {
    const { norte, centro } = await linkedPair(0, 4000);
    const saleId = await draft(norte, 3);
    const charged = await charge(norte, saleId, {
      payments: [
        {
          method: 'store_credit',
          amountCents: 2500,
          sourceTenantId: centro.tenantId,
        },
        { method: 'cash', amountCents: 500 },
      ],
    });
    expect(charged.status).toBe(201);
    await prisma.customer.delete({ where: { id: centro.customerId } });
    await prisma.sale.update({
      where: { id: saleId },
      data: { customerId: null },
    });

    const res = await request(server())
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', auth(norte))
      .send({ reason: 'OTHER' });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body.refund).toMatchObject({
      grossCents: 3000,
      netCents: 3000,
      remainingCents: 3000,
    });
    expect(await balanceOf(norte)).toBe(0);
    expect(
      (await interBranchOf(saleId)).map((r) => [r.kind, r.amountCents]),
    ).toEqual([['USE', 2500]]);
    const refund = await prisma.saleRefund.findFirstOrThrow({
      where: { saleId },
    });
    expect(refund.storeCreditedCents).toBe(0);
  });
});
