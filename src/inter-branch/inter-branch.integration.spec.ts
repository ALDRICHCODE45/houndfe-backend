/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON */
/**
 * linked-customers / T13b (S6, doc 76 §9.7 «Lectura», §9.8) against REAL
 * PostgreSQL through the production routes (JWT → tenant → CASL), with the
 * SAME customer linked in two or three sucursales:
 *
 *  - after a cross spend (T13a POS charge: Norte's sale paid with the
 *    customer's Centro balance) the balances show «Centro le debe a Norte»
 *    (T14: Centro's liability to the customer dropped, Norte delivered the
 *    goods), the movements list it with the sale folio and the customer;
 *    Centro's store credit ledger shows Norte's folio and name; cancelling
 *    reduces the net;
 *  - settlements need create:InterBranchSettlement in the debtor or the
 *    creditor, are capped at the net (422) and concurrent ones never exceed
 *    it; visibility needs read:InterBranchBalance (membership);
 *  - `GET access` (menu signal) answers exactly what those routes do
 *    (200 / 403), whatever the session sucursal; inactive ones excluded;
 *  - `linkedStoreCredit` on the customer detail, the draft, the draft list,
 *    the sale detail and the collection preview; absent with the switch off;
 *    the customer list rows unchanged.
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
import { BackordersModule } from '../backorders/backorders.module';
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
import { InterBranchModule } from './inter-branch.module';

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
  'CustomerStoreCredit:read',
];
const READ = 'InterBranchBalance:read';
const SETTLE = 'InterBranchSettlement:create';

describeIfDb('inter-branch store credit account (PostgreSQL)', () => {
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
        data: { name: `PUBLICO-ib-${randomUUID()}`, isDefault: true },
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
              JWT_REFRESH_SECRET: 'inter-branch-refresh',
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
        InterBranchModule,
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
    name: string;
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
        lastName: 'López',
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

  /** Adds a membership of `member` in `tenantId` holding `grants`. */
  async function grantIn(
    member: SeededMember,
    tenantId: string,
    grants: string[],
  ) {
    const role = await prisma.role.create({
      data: { tenantId, name: `extra-${randomUUID()}` },
    });
    for (const grant of grants) {
      const [subject, action] = grant.split(':');
      const permission = await prisma.permission.upsert({
        where: { subject_action: { subject, action } },
        update: {},
        create: { subject, action, description: `${action} ${subject}` },
      });
      await prisma.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    await prisma.tenantMembership.create({
      data: { userId: member.userId, tenantId, roleId: role.id },
    });
  }

  /** A manager whose session sucursal is `home`, with `grants` there. */
  async function manager(home: Branch, grants: string[]) {
    return world.member(home.tenantId, `Gerente ${randomUUID()}`, grants);
  }

  const bearer = (m: SeededMember) => `Bearer ${m.token}`;
  const auth = (b: Branch) => bearer(b.member);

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

  /**
   * A sale in `seller` paid entirely with `source`'s store credit (T14:
   * `source` then owes `seller`).
   */
  async function crossSale(
    seller: Branch,
    source: Branch,
    quantity: number,
  ): Promise<string> {
    const saleId = await draft(seller, quantity);
    const res = await request(server())
      .post(`/sales/drafts/${saleId}/charge`)
      .set('Authorization', auth(seller))
      .set('Idempotency-Key', randomUUID())
      .send({
        payments: [
          {
            method: 'store_credit',
            amountCents: quantity * PRICE,
            sourceTenantId: source.tenantId,
          },
        ],
      });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    return saleId;
  }

  const balances = (m: SeededMember) =>
    request(server())
      .get('/inter-branch/store-credit/balances')
      .set('Authorization', bearer(m));

  const settle = (m: SeededMember, body: Record<string, unknown>) =>
    request(server())
      .post('/inter-branch/store-credit/settlements')
      .set('Authorization', bearer(m))
      .send(body);

  async function linkedPair(norteBalance: number, centroBalance: number) {
    const norte = await branch('Norte', norteBalance);
    const centro = await branch('Centro', centroBalance);
    await link(norte, centro);
    await setSwitches(true);
    return { norte, centro };
  }

  // ---------------------------------------------------------------------------
  // Balances, movements, ledger view, cancellation
  // ---------------------------------------------------------------------------

  it('cross spend in Norte with Centro balance → CENTRO owes NORTE (balances, movements, Centro ledger with Norte folio); cancel reduces it; visibility by key + membership', async () => {
    const { norte, centro } = await linkedPair(0, 5000);
    const sur = await branch('Sur');
    const sale1 = await crossSale(norte, centro, 2); // 2000
    const sale2 = await crossSale(norte, centro, 1); // 1000
    const folios = await prisma.sale.findMany({
      where: { id: { in: [sale1, sale2] } },
      select: { id: true, folio: true },
    });
    const folioOf = new Map(folios.map((s) => [s.id, s.folio]));

    // a manager of Centro (session) with the key there
    const centroManager = await manager(centro, [READ]);
    const res = await balances(centroManager);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    // T14 — Centro's liability to the customer dropped by 3000 and Norte
    // delivered the goods: Centro owes Norte.
    expect(res.body).toEqual({
      items: [
        {
          debtor: { tenantId: centro.tenantId, name: 'Centro' },
          creditor: { tenantId: norte.tenantId, name: 'Norte' },
          netCents: 3000,
        },
      ],
    });

    // session in Sur, key in Sur only → the pair is not visible
    const surManager = await manager(sur, [READ]);
    expect((await balances(surManager)).body).toEqual({ items: [] });
    // the key in Norte through a second membership → visible
    await grantIn(surManager, norte.tenantId, [READ]);
    expect((await balances(surManager)).body.items).toHaveLength(1);
    // no key anywhere → 403
    const noKey = await manager(centro, ['Customer:read']);
    expect((await balances(noKey)).status).toBe(403);

    // movements, newest first, paged
    const page1 = await request(server())
      .get('/inter-branch/store-credit/movements?limit=1')
      .set('Authorization', bearer(centroManager));
    expect(page1.status).toBe(200);
    expect(page1.body.items).toEqual([
      {
        id: expect.any(String),
        kind: 'USE',
        amountCents: 1000,
        debtor: { tenantId: centro.tenantId, name: 'Centro' },
        creditor: { tenantId: norte.tenantId, name: 'Norte' },
        sale: { id: sale2, folio: folioOf.get(sale2) },
        customer: { name: 'Ana López' },
        note: null,
        by: { id: norte.member.userId, name: 'Cajera Norte' },
        at: expect.any(String),
      },
    ]);
    const page2 = await request(server())
      .get(
        `/inter-branch/store-credit/movements?limit=1&cursor=${page1.body.nextCursor}`,
      )
      .set('Authorization', bearer(centroManager));
    expect(page2.body.items.map((m: any) => m.sale.id)).toEqual([sale1]);
    expect(page2.body.nextCursor).toBeNull();
    // a sucursal filter the person cannot read → 403
    const foreign = await request(server())
      .get(`/inter-branch/store-credit/movements?tenantId=${sur.tenantId}`)
      .set('Authorization', bearer(centroManager));
    expect(foreign.status).toBe(403);

    // Centro's ledger: Norte's sale folio and sucursal, not null
    const ledger = await request(server())
      .get(`/customers/${centro.customerId}/store-credit/movements`)
      .set('Authorization', auth(centro));
    expect(ledger.status).toBe(200);
    expect(ledger.body.items.map((m: any) => [m.kind, m.sale])).toEqual([
      [
        'SALE_PAYMENT',
        {
          id: sale2,
          folio: folioOf.get(sale2),
          branch: { tenantId: norte.tenantId, name: 'Norte' },
        },
      ],
      [
        'SALE_PAYMENT',
        {
          id: sale1,
          folio: folioOf.get(sale1),
          branch: { tenantId: norte.tenantId, name: 'Norte' },
        },
      ],
    ]);

    // cancelling sale2 → REVERSAL → net 2000; the restore shows Norte too
    const cancel = await request(server())
      .post(`/sales/${sale2}/cancel`)
      .set('Authorization', auth(norte))
      .send({ reason: 'OTHER' });
    expect([cancel.status, cancel.body.error]).toEqual([200, undefined]);
    expect((await balances(centroManager)).body.items[0].netCents).toBe(2000);
    const after = await request(server())
      .get(`/customers/${centro.customerId}/store-credit/movements`)
      .set('Authorization', auth(centro));
    expect(after.body.items[0]).toMatchObject({
      kind: 'SALE_PAYMENT_RETURN',
      sale: {
        id: sale2,
        branch: { tenantId: norte.tenantId, name: 'Norte' },
      },
    });
  });

  // ---------------------------------------------------------------------------
  // Settlements
  // ---------------------------------------------------------------------------

  it('settlement: key in debtor or creditor, capped at the net (422), records a SETTLEMENT (no cash), concurrent ones never exceed', async () => {
    const { norte, centro } = await linkedPair(0, 5000);
    const sur = await branch('Sur');
    await crossSale(norte, centro, 2); // T14: Centro owes Norte 2000

    const body = (amountCents: number) => ({
      debtorTenantId: centro.tenantId,
      creditorTenantId: norte.tenantId,
      amountCents,
      note: 'transferencia 12/12',
    });

    // permissions: read only → 403; the key in an unrelated sucursal → 403
    const reader = await manager(norte, [READ]);
    expect((await settle(reader, body(100))).status).toBe(403);
    const outsider = await manager(sur, [SETTLE, READ]);
    expect((await settle(outsider, body(100))).status).toBe(403);

    // the creditor's (Norte's) key is enough
    const creditorManager = await manager(norte, [SETTLE, READ]);
    const over = await settle(creditorManager, body(2001));
    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({
      error: 'SETTLEMENT_EXCEEDS_BALANCE',
      netCents: 2000,
    });
    const ok = await settle(creditorManager, body(500));
    expect(ok.status).toBe(201);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body).toEqual({
      movement: {
        id: expect.any(String),
        kind: 'SETTLEMENT',
        amountCents: 500,
        debtor: { tenantId: centro.tenantId, name: 'Centro' },
        creditor: { tenantId: norte.tenantId, name: 'Norte' },
        sale: null,
        customer: null,
        note: 'transferencia 12/12',
        by: { id: creditorManager.userId, name: expect.any(String) },
        at: expect.any(String),
      },
      netCents: 1500,
    });
    // wrong direction (Norte owes nothing) → 422 netCents 0
    const reverse = await settle(creditorManager, {
      ...body(1),
      debtorTenantId: norte.tenantId,
      creditorTenantId: centro.tenantId,
    });
    expect(reverse.status).toBe(422);
    expect(reverse.body.netCents).toBe(0);

    // the debtor's (Centro's) key, concurrently: 5 × 400 against 1500 →
    // exactly 3 pass
    const debtorManager = await manager(centro, [SETTLE]);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => settle(debtorManager, body(400))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([
      201, 201, 201, 422, 422,
    ]);
    expect((await balances(creditorManager)).body.items).toEqual([
      expect.objectContaining({ netCents: 300 }),
    ]);
    const rows = await prisma.interBranchStoreCreditMovement.findMany({
      where: { debtorTenantId: centro.tenantId, kind: 'SETTLEMENT' },
    });
    expect(rows.reduce((s, r) => s + r.amountCents, 0)).toBe(1700);
    expect(rows.every((r) => r.saleId === null)).toBe(true);
    // a record only: no cash movement in any of the sucursales
    expect(
      await prisma.cashMovement.count({
        where: { tenantId: { in: [norte.tenantId, centro.tenantId] } },
      }),
    ).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // Access signal (doc 76 §9.8 menu)
  // ---------------------------------------------------------------------------

  it('GET access agrees with the real endpoints: read only in another sucursal, nothing, settle per sucursal, inactive sucursal excluded', async () => {
    const { norte, centro } = await linkedPair(0, 5000);
    const sur = await branch('Sur');
    const oeste = await branch('Oeste');
    await crossSale(norte, centro, 2); // Centro owes Norte 2000
    const access = (m: SeededMember) =>
      request(server())
        .get('/inter-branch/store-credit/access')
        .set('Authorization', bearer(m));
    const movements = (m: SeededMember, tenantId?: string) =>
      request(server())
        .get(
          `/inter-branch/store-credit/movements${tenantId ? `?tenantId=${tenantId}` : ''}`,
        )
        .set('Authorization', bearer(m));
    const body = (amountCents: number) => ({
      debtorTenantId: centro.tenantId,
      creditorTenantId: norte.tenantId,
      amountCents,
    });

    // session in Sur WITHOUT the key; read:InterBranchBalance in Norte only
    const remoteReader = await manager(sur, ['Customer:read']);
    await grantIn(remoteReader, norte.tenantId, [READ]);
    const r1 = await access(remoteReader);
    expect(r1.status).toBe(200);
    expect(r1.headers['cache-control']).toBe('no-store');
    expect(r1.body).toEqual({
      canRead: true,
      readableTenantIds: [norte.tenantId],
      canSettleIn: [],
    });
    expect((await balances(remoteReader)).status).toBe(200);
    expect((await movements(remoteReader, norte.tenantId)).status).toBe(200);
    expect((await movements(remoteReader, sur.tenantId)).status).toBe(403);
    expect((await settle(remoteReader, body(1))).status).toBe(403);

    // no key anywhere: 200 canRead false, and the endpoints 403
    const nobody = await manager(centro, ['Customer:read']);
    const r2 = await access(nobody);
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual({
      canRead: false,
      readableTenantIds: [],
      canSettleIn: [],
    });
    expect((await balances(nobody)).status).toBe(403);
    expect((await movements(nobody)).status).toBe(403);
    expect((await settle(nobody, body(1))).status).toBe(403);

    // settle key per sucursal: in Centro (debtor) via a 2nd membership, not
    // in the session (Sur); an inactive Oeste with both keys is excluded
    const settler = await manager(sur, []);
    await grantIn(settler, centro.tenantId, [SETTLE]);
    await grantIn(settler, oeste.tenantId, [READ, SETTLE]);
    await prisma.tenant.update({
      where: { id: oeste.tenantId },
      data: { isActive: false },
    });
    const r3 = await access(settler);
    expect(r3.body).toEqual({
      canRead: false,
      readableTenantIds: [],
      canSettleIn: [centro.tenantId],
    });
    expect((await balances(settler)).status).toBe(403);
    expect((await settle(settler, body(100))).status).toBe(201);
    // a pair touching only the inactive Oeste / the session Sur → 403
    expect(
      (
        await settle(settler, {
          debtorTenantId: oeste.tenantId,
          creditorTenantId: sur.tenantId,
          amountCents: 1,
        })
      ).status,
    ).toBe(403);
  });

  // ---------------------------------------------------------------------------
  // linkedStoreCredit reads
  // ---------------------------------------------------------------------------

  it('linkedStoreCredit on detail, draft, draft list, sale detail and collection preview; absent with the switch off; list rows unchanged', async () => {
    const { norte, centro } = await linkedPair(1000, 4000);
    const sur = await branch('Sur', 700);
    await link(sur); // a lone member elsewhere: no effect
    const expected = {
      totalAvailableCents: 5000,
      branches: [
        {
          tenantId: norte.tenantId,
          name: 'Norte',
          balanceCents: 1000,
          current: true,
        },
        {
          tenantId: centro.tenantId,
          name: 'Centro',
          balanceCents: 4000,
          current: false,
        },
      ],
    };

    const detail = await request(server())
      .get(`/customers/${norte.customerId}`)
      .set('Authorization', auth(norte));
    expect(detail.status).toBe(200);
    expect(detail.body.storeCreditBalanceCents).toBe(1000);
    expect(detail.body.linkedStoreCredit).toEqual(expected);

    const saleId = await draft(norte, 1);
    const draftRes = await request(server())
      .get(`/sales/drafts/${saleId}`)
      .set('Authorization', auth(norte));
    expect(draftRes.status).toBe(200);
    expect(draftRes.body.customer.linkedStoreCredit).toEqual(expected);
    const drafts = await request(server())
      .get('/sales/drafts')
      .set('Authorization', auth(norte));
    expect(drafts.status).toBe(200);
    const listed = (drafts.body as any[]).find((d) => d.id === saleId);
    expect(listed.customer.linkedStoreCredit).toEqual(expected);

    // an open-debt sale so «Cobrar todo» has something to preview
    const creditSaleId = await draft(norte, 1);
    const onCredit = await request(server())
      .post(`/sales/drafts/${creditSaleId}/charge`)
      .set('Authorization', auth(norte))
      .set('Idempotency-Key', randomUUID())
      .send({ method: 'credit', amountCents: 0 });
    expect(onCredit.status).toBe(201);
    const preview = await request(server())
      .post(`/customers/${norte.customerId}/collections/preview`)
      .set('Authorization', auth(norte))
      .send({});
    expect([preview.status, preview.body.error]).toEqual([200, undefined]);
    expect(preview.body.customer).toEqual({
      id: norte.customerId,
      name: 'Ana López',
      linkedStoreCredit: expected,
    });

    // sale detail after paying with Centro's credit: balances as of now
    const charged = await request(server())
      .post(`/sales/drafts/${saleId}/charge`)
      .set('Authorization', auth(norte))
      .set('Idempotency-Key', randomUUID())
      .send({
        payments: [
          {
            method: 'store_credit',
            amountCents: 1000,
            sourceTenantId: centro.tenantId,
          },
        ],
      });
    expect(charged.status).toBe(201);
    const sale = await request(server())
      .get(`/sales/${saleId}`)
      .set('Authorization', auth(norte));
    expect(sale.status).toBe(200);
    expect(sale.body.customer.linkedStoreCredit).toEqual({
      totalAvailableCents: 4000,
      branches: [
        expected.branches[0],
        { ...expected.branches[1], balanceCents: 3000 },
      ],
    });

    // list rows: unchanged (no key)
    const listing = await request(server())
      .get('/customers/listing')
      .set('Authorization', auth(norte));
    expect(listing.status).toBe(200);
    expect(JSON.stringify(listing.body)).not.toContain('linkedStoreCredit');
    const plain = await request(server())
      .get('/customers')
      .set('Authorization', auth(norte));
    expect(plain.status).toBe(200);
    expect(JSON.stringify(plain.body)).not.toContain('linkedStoreCredit');

    // a customer without a real group (Sur alone) → absent
    const alone = await request(server())
      .get(`/customers/${sur.customerId}`)
      .set('Authorization', auth(sur));
    expect(alone.body).not.toHaveProperty('linkedStoreCredit');

    // switch off → absent everywhere
    await setSwitches(false);
    const off = await request(server())
      .get(`/customers/${norte.customerId}`)
      .set('Authorization', auth(norte));
    expect(off.body).not.toHaveProperty('linkedStoreCredit');
    const offSale = await request(server())
      .get(`/sales/${saleId}`)
      .set('Authorization', auth(norte));
    expect(offSale.body.customer).not.toHaveProperty('linkedStoreCredit');
  });
});
