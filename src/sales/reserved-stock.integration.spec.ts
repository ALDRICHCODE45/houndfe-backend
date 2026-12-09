/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON */
/**
 * reserved-stock / T1 (S1-S5, S8-S10) against REAL PostgreSQL through the
 * production routes (JWT → tenant → CASL, production pipe + filters):
 *
 *  - per-branch settings `stockDeductionMode` / `reservedStockPolicy` on
 *    GET/PUT /tenants/:id/pos-settings (defaults AT_SALE / BLOCK);
 *  - AT_SALE (default): an order still writes SALE at the charge;
 *  - AT_DELIVERY: an order («Pasar a pedido») and a legacy delivery charge
 *    reserve (SALE_RESERVE per FEFO bucket), `quantity` (available) drops,
 *    the product / inventory reads show `stockOnHand` and `reserved`, the sale
 *    shows `stockMode` and per-line `reservedQuantity`, and another sale cannot
 *    take the reserved units; a counter sale (delivered at once) writes SALE;
 *  - conversion: counter handover, bot dispatch (SHIPPED) and the own-route
 *    check-in write SALE_RELEASE + SALE for the held buckets, idempotently;
 *  - cancel releases (SALE_RELEASE) and the allocator serves a waiting
 *    backorder; the bot checkout follows the branch policy;
 *  - changing the setting never alters an open sale (S8).
 *
 * reserved-stock / T2 (S6, S7 + gaps):
 *  - charge / add-item explain a shortfall covered by deferred-sale holds
 *    (409 / stockWarning STOCK_RESERVED_FOR_DEFERRED_SALE);
 *  - ALLOW_WITH_PIN: a manager approval takes the missing units from the
 *    newest deferred sale (never from backorders), audits it and flags the
 *    donor with a shortage; invalid PIN / approver changes nothing;
 *  - a sale with a shortage re-reserves on delivery or answers 409
 *    SALE_STOCK_SHORTAGE; POST /sales/:id/stock/re-reserve; `hasStockShortage`
 *    on the detail and as a list filter;
 *  - a bot PICKUP sale is handed over at the counter and converts.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { ClsService } from 'nestjs-cls';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BackordersModule } from '../backorders/backorders.module';
import { ChatbotApiService } from '../chatbot-api/application/chatbot-api.service';
import { DeliveryRoutesModule } from '../delivery-routes/delivery-routes.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { HashedPin } from '../auth/domain/value-objects/hashed-pin.value-object';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { PrismaShipmentTrackingStore } from './orders/shipments/tracking/shipment-tracking.store';
import { SaleStockService } from './sale-stock.service';
import { SalesService } from './sales.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const DAY = 86_400_000;
const GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Sale:delete',
  'Product:read',
  'PosSettings:read',
  'PosSettings:update',
  'InventoryJournal:read',
  'DeliveryRoute:read',
  'DeliveryRoute:update',
];

describeIfDb('reserved stock: AT_DELIVERY reservations (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const createdPriceListIds: string[] = [];
  let app: INestApplication;
  let cls: ClsService<TenantClsStore>;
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
        data: { name: `PUBLICO-reserved-${randomUUID()}`, isDefault: true },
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
              JWT_REFRESH_SECRET: 'reserved-stock-refresh',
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
        // SalesModule, ProductsModule, InventoryModule, ChatbotApiModule and
        // PosSettingsModule (via SalesModule), plus the backorder allocator.
        BackordersModule,
        DeliveryRoutesModule,
      ],
    });
    cls = app.get(ClsService, { strict: false });
  });

  afterEach(async () => {
    await world.cleanup();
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
    addressId: string;
  }

  async function branch(mode?: 'AT_SALE' | 'AT_DELIVERY'): Promise<Branch> {
    const tenantId = await world.tenant('Apartado');
    const member = await world.member(tenantId, 'Cajera Apartado', GRANTS);
    const customerId = randomUUID();
    await prisma.customer.create({
      data: { id: customerId, tenantId, firstName: 'Ana' },
    });
    const address = await prisma.customerAddress.create({
      data: {
        tenantId,
        customerId,
        street: 'Calle 1',
        zipCode: '44630',
        state: 'Jalisco',
        municipality: 'Guadalajara',
        neighborhood: 'Providencia 1a Secc',
      },
    });
    const b = { tenantId, member, customerId, addressId: address.id };
    if (mode) {
      const res = await putSettings(b, { stockDeductionMode: mode });
      expect(res.status).toBe(200);
    }
    return b;
  }

  async function product(
    b: Branch,
    options: {
      quantity?: number;
      lots?: Array<{ quantity: number; expiresInDays: number }>;
    } = {},
  ): Promise<{ id: string; lotIds: string[] }> {
    const id = randomUUID();
    const lots = options.lots ?? [];
    const quantity =
      options.quantity ?? lots.reduce((sum, lot) => sum + lot.quantity, 0);
    await prisma.product.create({
      data: {
        id,
        tenantId: b.tenantId,
        name: 'Croquetas',
        useStock: true,
        quantity,
      },
    });
    await prisma.priceList.create({
      data: {
        tenantId: b.tenantId,
        productId: id,
        globalPriceListId: publicListId,
        priceCents: 1000,
      },
    });
    const lotIds: string[] = [];
    for (const [index, lot] of lots.entries()) {
      const created = await prisma.lot.create({
        data: {
          tenantId: b.tenantId,
          productId: id,
          lotNumber: `L-${index + 1}`,
          quantity: lot.quantity,
          expirationDate: new Date(Date.now() + lot.expiresInDays * DAY),
        },
      });
      lotIds.push(created.id);
    }
    return { id, lotIds };
  }

  const auth = (b: Branch) => `Bearer ${b.member.token}`;

  const putSettings = (
    b: Pick<Branch, 'tenantId' | 'member'>,
    body: Record<string, unknown>,
  ) =>
    request(server())
      .put(`/tenants/${b.tenantId}/pos-settings`)
      .set('Authorization', `Bearer ${b.member.token}`)
      .send({ manualPriceManagerApprovalPercent: null, ...body });

  /** A DRAFT of the branch customer with `quantity` units of the product. */
  async function draft(
    b: Branch,
    productId: string,
    quantity: number,
    kind: 'counter' | 'pickup' | 'delivery' = 'counter',
  ): Promise<string> {
    const created = await request(server())
      .post('/sales/drafts')
      .set('Authorization', auth(b));
    expect(created.status).toBe(201);
    const saleId = created.body.id as string;
    const added = await request(server())
      .post(`/sales/drafts/${saleId}/items`)
      .set('Authorization', auth(b))
      .send({ productId, quantity });
    expect(added.status).toBe(200);
    await prisma.sale.update({
      where: { id: saleId },
      data: {
        customerId: b.customerId,
        ...(kind === 'pickup'
          ? { deliveryMethod: 'STORE_PICKUP', fulfillmentMode: 'PICKUP' }
          : {}),
        ...(kind === 'delivery' ? { shippingAddressId: b.addressId } : {}),
      },
    });
    return saleId;
  }

  const charge = (
    b: Branch,
    saleId: string,
    amountCents: number,
    extra: Record<string, unknown> = {},
  ) =>
    request(server())
      .post(`/sales/drafts/${saleId}/charge`)
      .set('Authorization', auth(b))
      .set('Idempotency-Key', randomUUID())
      .send({ method: 'cash', amountCents, ...extra });

  const handover = (b: Branch, saleId: string) =>
    request(server())
      .post(`/sales/${saleId}/handover`)
      .set('Authorization', auth(b))
      .set('Idempotency-Key', randomUUID())
      .send({});

  const cancel = (b: Branch, saleId: string) =>
    request(server())
      .post(`/sales/${saleId}/cancel`)
      .set('Authorization', auth(b))
      .send({ reason: 'CUSTOMER_REQUEST' });

  const get = (b: Branch, path: string) =>
    request(server()).get(path).set('Authorization', auth(b));

  async function kardex(saleId: string) {
    const rows = await prisma.stockMovement.findMany({
      where: { groupType: 'SALE', groupId: saleId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      type: row.type,
      delta: row.delta,
      lotId: row.lotId,
    }));
  }

  const quantityOf = async (productId: string) =>
    (await prisma.product.findUniqueOrThrow({ where: { id: productId } }))
      .quantity;

  const run = <T>(b: Branch, work: () => Promise<T>): Promise<T> =>
    cls.runWith(
      { tenantId: b.tenantId, userId: b.member.userId, isSuperAdmin: false },
      work,
    );

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  describe('per-branch settings', () => {
    it('defaults AT_SALE / BLOCK; PUT stores both; omitting them keeps them', async () => {
      const b = await branch();

      const initial = await get(b, `/tenants/${b.tenantId}/pos-settings`);
      expect(initial.status).toBe(200);
      expect(initial.body).toMatchObject({
        manualPriceManagerApprovalPercent: null,
        stockDeductionMode: 'AT_SALE',
        reservedStockPolicy: 'BLOCK',
      });

      const put = await putSettings(b, {
        stockDeductionMode: 'AT_DELIVERY',
        reservedStockPolicy: 'ALLOW_WITH_PIN',
      });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({
        stockDeductionMode: 'AT_DELIVERY',
        reservedStockPolicy: 'ALLOW_WITH_PIN',
      });

      const kept = await putSettings(b, {
        manualPriceManagerApprovalPercent: 20,
      });
      expect(kept.status).toBe(200);
      expect(kept.body).toMatchObject({
        manualPriceManagerApprovalPercent: 20,
        stockDeductionMode: 'AT_DELIVERY',
        reservedStockPolicy: 'ALLOW_WITH_PIN',
      });
    });

    it('invalid values are 400', async () => {
      const b = await branch();
      expect(
        (await putSettings(b, { stockDeductionMode: 'LATER' })).status,
      ).toBe(400);
      expect(
        (await putSettings(b, { reservedStockPolicy: 'ALWAYS' })).status,
      ).toBe(400);
    });
  });

  // ---------------------------------------------------------------------------
  // Charge
  // ---------------------------------------------------------------------------

  describe('charge', () => {
    it('AT_SALE (default): an order still writes SALE at the charge (previous behavior)', async () => {
      const b = await branch();
      const p = await product(b, { quantity: 10 });
      const saleId = await draft(b, p.id, 3, 'pickup');

      const res = await charge(b, saleId, 3000);

      expect(res.status).toBe(201);
      expect(res.body.deliveryStatus).toBe('PENDING');
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE', delta: -3, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(7);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ stockMode: 'AT_SALE' });
    });

    it('AT_DELIVERY: a counter sale (delivered at once) still writes SALE', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await draft(b, p.id, 2);

      const res = await charge(b, saleId, 2000);

      expect(res.status).toBe(201);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE', delta: -2, lotId: null },
      ]);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ stockMode: 'AT_SALE', deliveryStatus: 'DELIVERED' });
    });

    it('AT_DELIVERY: an order reserves; reads show physical / reserved / available; another sale cannot take the reserved units', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await draft(b, p.id, 3, 'pickup');
      // A second sale prepared while the units were still free.
      const other = await draft(b, p.id, 8);

      const res = await charge(b, saleId, 3000);

      expect(res.status).toBe(201);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(7);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ stockMode: 'AT_DELIVERY', deliveryStatus: 'PENDING' });

      const detail = await get(b, `/products/${p.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        stockOnHand: 10,
        availableToSell: 7,
        reservedForBackorders: 0,
        reserved: { total: 3, backorders: 0, deferredSales: 3 },
      });
      const list = await get(b, '/products');
      expect(list.status).toBe(200);
      const row = (list.body.data ?? list.body.items ?? list.body).find(
        (item: { id: string }) => item.id === p.id,
      );
      expect(row).toMatchObject({
        stockOnHand: 10,
        availableToSell: 7,
        reserved: { total: 3, backorders: 0, deferredSales: 3 },
      });
      const stock = await get(b, `/inventory/products/${p.id}/stock`);
      expect(stock.status).toBe(200);
      expect(stock.body.product).toMatchObject({
        quantity: 7,
        stockOnHand: 10,
        reserved: { total: 3, backorders: 0, deferredSales: 3 },
      });
      const sale = await get(b, `/sales/${saleId}`);
      expect(sale.status).toBe(200);
      expect(sale.body.stockMode).toBe('AT_DELIVERY');
      expect(sale.body.items[0]).toMatchObject({
        quantity: 3,
        reservedQuantity: 3,
      });

      // reserved-stock / T2 — the shortfall is covered by the deferred sale's
      // reservation: the specific 409 (BLOCK policy, no override offered).
      const blocked = await charge(b, other, 8000);
      expect(blocked.status).toBe(409);
      expect(blocked.body).toMatchObject({
        error: 'STOCK_RESERVED_FOR_DEFERRED_SALE',
        available: 7,
        reservedForDeferredSales: 3,
        pinOverrideAllowed: false,
      });
      expect(await quantityOf(p.id)).toBe(7);
    });

    it('AT_DELIVERY with lots: the reservation and its conversion keep FEFO buckets', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, {
        lots: [
          { quantity: 5, expiresInDays: 60 },
          { quantity: 2, expiresInDays: 10 },
        ],
      });
      const [later, sooner] = p.lotIds;
      const saleId = await draft(b, p.id, 3, 'pickup');

      expect((await charge(b, saleId, 3000)).status).toBe(201);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -2, lotId: sooner },
        { type: 'SALE_RESERVE', delta: -1, lotId: later },
      ]);

      expect((await handover(b, saleId)).status).toBe(200);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -2, lotId: sooner },
        { type: 'SALE_RESERVE', delta: -1, lotId: later },
        { type: 'SALE_RELEASE', delta: 2, lotId: sooner },
        { type: 'SALE_RELEASE', delta: 1, lotId: later },
        { type: 'SALE', delta: -2, lotId: sooner },
        { type: 'SALE', delta: -1, lotId: later },
      ]);
      const lots = await prisma.lot.findMany({
        where: { productId: p.id },
        orderBy: { lotNumber: 'asc' },
      });
      expect(lots.map((lot) => lot.quantity)).toEqual([4, 0]);
      expect(await quantityOf(p.id)).toBe(4);
    });
  });

  // ---------------------------------------------------------------------------
  // Delivery conversion
  // ---------------------------------------------------------------------------

  describe('delivery converts the reservation', () => {
    it('counter handover: SALE_RELEASE + SALE, stockOnHand drops, idempotent', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await draft(b, p.id, 3, 'pickup');
      expect((await charge(b, saleId, 3000)).status).toBe(201);

      const res = await handover(b, saleId);

      expect(res.status).toBe(200);
      expect(res.body.deliveryStatus).toBe('DELIVERED');
      const converted = [
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 3, lotId: null },
        { type: 'SALE', delta: -3, lotId: null },
      ];
      expect(await kardex(saleId)).toEqual(converted);
      expect(await quantityOf(p.id)).toBe(7);
      const detail = await get(b, `/products/${p.id}`);
      expect(detail.body).toMatchObject({
        stockOnHand: 7,
        availableToSell: 7,
        reserved: { total: 0, backorders: 0, deferredSales: 0 },
      });
      const sale = await get(b, `/sales/${saleId}`);
      expect(sale.body.items[0].reservedQuantity).toBe(0);

      // A second handover (new key) and a direct second conversion write nothing.
      expect((await handover(b, saleId)).status).toBe(200);
      const again = await run(b, () =>
        app.get(TenantPrismaService, { strict: false }).runInTransaction(() =>
          app.get(SaleStockService, { strict: false }).convertReservation({
            saleId,
            actor: { kind: 'user', userId: b.member.userId },
          }),
        ),
      );
      expect(again).toEqual([]);
      expect(await kardex(saleId)).toEqual(converted);
      expect(await quantityOf(p.id)).toBe(7);
    });

    it('own-route check-in converts the reservation of a delivery sale', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await draft(b, p.id, 4, 'delivery');
      const charged = await charge(b, saleId, 4000, { delivery: true });
      expect(charged.status).toBe(201);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -4, lotId: null },
      ]);

      const routeId = randomUUID();
      await prisma.deliveryRoute.create({
        data: {
          id: routeId,
          tenantId: b.tenantId,
          driverUserId: b.member.userId,
          status: 'ACTIVE',
          startedAt: new Date(),
        },
      });
      const stopId = randomUUID();
      await prisma.deliveryRouteStop.create({
        data: {
          id: stopId,
          tenantId: b.tenantId,
          routeId,
          saleId,
          sortOrder: 0,
          status: 'PENDING',
          activeRouteId: routeId,
        },
      });

      const res = await request(server())
        .post(`/delivery-routes/${routeId}/stops/${stopId}/check-in`)
        .set('Authorization', auth(b))
        .send({});

      expect([200, 201]).toContain(res.status);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -4, lotId: null },
        { type: 'SALE_RELEASE', delta: 4, lotId: null },
        { type: 'SALE', delta: -4, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(6);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ deliveryStatus: 'DELIVERED' });
    });

    it('carrier tracking (IN_TRANSIT → SHIPPED) converts once; a later DELIVERED writes nothing more', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await draft(b, p.id, 2, 'delivery');
      expect((await charge(b, saleId, 2000, { delivery: true })).status).toBe(
        201,
      );
      // A CARRIER order with a bought label (the label purchase is out of scope).
      await prisma.sale.update({
        where: { id: saleId },
        data: { deliveryMethod: 'CARRIER', fulfillmentMode: 'DELIVERY' },
      });
      const shipment = await prisma.shipment.create({
        data: {
          tenantId: b.tenantId,
          saleId,
          provider: 'SKYDROPX',
          providerShipmentId: `sky-${randomUUID()}`,
          carrier: 'FedEx',
          service: 'Express',
          trackingNumber: `TN-${randomUUID().slice(0, 12)}`,
          status: 'PURCHASED',
          quotedCostCents: 15000,
          costCents: 14800,
          labelFormat: 'thermal_4x6',
          cartaPorte: {},
          package: {},
          providerRef: {},
          purchasedAt: new Date(),
          createdByUserId: b.member.userId,
        },
      });
      const store = new PrismaShipmentTrackingStore(
        app.get(TenantPrismaService, { strict: false }),
        app.get(PrismaService, { strict: false }),
        app.get(SaleStockService, { strict: false }),
      );
      const ingest = (status: string, iso: string) =>
        run(b, () =>
          store.ingest(shipment.id, {
            events: [
              {
                occurredAt: new Date(iso),
                status: status as never,
                rawStatus: status.toLowerCase(),
                description: status,
                location: 'CDMX',
              },
            ],
            estimatedDeliveryAt: null,
            source: 'POLL',
            receivedAt: new Date(),
          }),
        );

      await ingest('IN_TRANSIT', '2026-12-02T10:00:00Z');
      await ingest('DELIVERED', '2026-12-03T10:00:00Z');

      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -2, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE', delta: -2, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(8);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ deliveryStatus: 'DELIVERED' });
      await prisma.shipmentTrackingEvent.deleteMany({
        where: { shipmentId: shipment.id },
      });
      await prisma.shipment.delete({ where: { id: shipment.id } });
    });

    it('bot checkout follows the branch policy and the dispatch (SHIPPED) converts', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const sales = app.get(SalesService, { strict: false });

      const confirmed = await run(b, () =>
        sales.confirmBotSale({
          cashierUserId: b.member.userId,
          customerId: b.customerId,
          shippingAddressId: b.addressId,
          items: [
            {
              productId: p.id,
              productName: 'Croquetas',
              quantity: 2,
              unitPriceCents: 1000,
            },
          ],
        }),
      );
      const saleId = confirmed.saleId;
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -2, lotId: null },
      ]);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ stockMode: 'AT_DELIVERY', channel: 'ONLINE' });
      expect(await quantityOf(p.id)).toBe(8);

      // Paid by transfer, then dispatched by the bot.
      await prisma.sale.update({
        where: { id: saleId },
        data: { paymentStatus: 'PAID', paidCents: 2000, debtCents: 0 },
      });
      await run(b, () =>
        app.get(ChatbotApiService, { strict: false }).setDeliveryMetadata({
          saleId,
          carrierName: 'Estafeta',
          trackingRef: 'TRK-1',
          estimatedDeliveryAt: null,
        }),
      );

      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -2, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE', delta: -2, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(8);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ deliveryStatus: 'SHIPPED' });
    });
  });

  // ---------------------------------------------------------------------------
  // Cancel and S8
  // ---------------------------------------------------------------------------

  describe('cancel and captured policy', () => {
    it('cancel releases the reservation and the allocator serves a waiting backorder', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 3 });
      const saleId = await draft(b, p.id, 3, 'pickup');
      expect((await charge(b, saleId, 3000)).status).toBe(201);
      expect(await quantityOf(p.id)).toBe(0);

      const decision = await prisma.humanDecision.create({
        data: {
          tenantId: b.tenantId,
          source: 'houndfe-chatbot',
          sourceRequestId: randomUUID(),
          type: 'RESTOCK',
          canonicalRequestHash: 'h'.repeat(64),
          submittedCredentialId: 'cred',
          branchId: b.tenantId,
          branchName: 'Apartado',
          productId: p.id,
          productName: 'Croquetas',
          variantId: null,
          status: 'RESOLVED',
          version: 2,
          resolutionAction: 'PROVIDE_RESTOCK_ESTIMATE',
          restockDays: 7,
          resolutionRequestId: randomUUID(),
          resolvedAt: new Date(Date.now() - DAY),
          resolvedByActorId: 'actor',
          resolvedByDisplayName: 'Gerente',
        },
      });
      const waiting = await prisma.backorder.create({
        data: {
          tenantId: b.tenantId,
          folio: `BO-${String(Date.now()).slice(-6)}`,
          customerId: b.customerId,
          productId: p.id,
          quantity: 2,
          referencePriceCents: 1000,
          scheduledAt: new Date(Date.now() - 1000),
          estimatedArrivalDays: 7,
          estimatedAt: new Date(Date.now() + 7 * DAY),
          sourceDecisionId: decision.id,
          idempotencyKey: randomUUID(),
          requestHash: 'a'.repeat(64),
        },
      });

      const res = await cancel(b, saleId);

      expect(res.status).toBe(200);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 3, lotId: null },
      ]);
      expect(
        await prisma.backorder.findUniqueOrThrow({ where: { id: waiting.id } }),
      ).toMatchObject({ status: 'RESERVED' });
      expect(await quantityOf(p.id)).toBe(1);
      const detail = await get(b, `/products/${p.id}`);
      expect(detail.body).toMatchObject({
        stockOnHand: 3,
        availableToSell: 1,
        reserved: { total: 2, backorders: 2, deferredSales: 0 },
      });

      // A repeated cancel releases nothing twice.
      await cancel(b, saleId);
      expect(await kardex(saleId)).toHaveLength(2);
    });

    it('a delivered (converted) order cannot be cancelled: its SALE rows stay', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await draft(b, p.id, 3, 'pickup');
      expect((await charge(b, saleId, 3000)).status).toBe(201);
      expect((await handover(b, saleId)).status).toBe(200);

      const res = await cancel(b, saleId);

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('SALE_DELIVERED_CANNOT_CANCEL');
      expect((await kardex(saleId)).map((row) => row.type)).toEqual([
        'SALE_RESERVE',
        'SALE_RELEASE',
        'SALE',
      ]);
      expect(await quantityOf(p.id)).toBe(7);
    });

    it('changing the setting does not alter an open sale (S8)', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const reserved = await draft(b, p.id, 2, 'pickup');
      expect((await charge(b, reserved, 2000)).status).toBe(201);

      expect(
        (await putSettings(b, { stockDeductionMode: 'AT_SALE' })).status,
      ).toBe(200);
      const charged = await draft(b, p.id, 1, 'pickup');
      expect((await charge(b, charged, 1000)).status).toBe(201);
      expect(
        (await putSettings(b, { stockDeductionMode: 'AT_DELIVERY' })).status,
      ).toBe(200);

      expect((await handover(b, reserved)).status).toBe(200);
      expect((await handover(b, charged)).status).toBe(200);

      expect((await kardex(reserved)).map((row) => row.type)).toEqual([
        'SALE_RESERVE',
        'SALE_RELEASE',
        'SALE',
      ]);
      expect((await kardex(charged)).map((row) => row.type)).toEqual(['SALE']);
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: reserved } }))
          .stockMode,
      ).toBe('AT_DELIVERY');
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: charged } }))
          .stockMode,
      ).toBe('AT_SALE');
      expect(await quantityOf(p.id)).toBe(7);
    });
  });
  // ---------------------------------------------------------------------------
  // T2 — selling reserved stock (S6) and shortage resolution (S7)
  // ---------------------------------------------------------------------------

  const PIN = '4321';

  /** A manager of the branch with an approval PIN; `grant` false = no permission. */
  async function approver(b: Branch, grant = true): Promise<string> {
    const member = await world.member(
      b.tenantId,
      grant ? 'Gerente Apartado' : 'Ayudante',
      grant ? ['ReservedStockOverride:approve'] : ['Sale:read'],
    );
    await prisma.userApprovalPin.create({
      data: {
        userId: member.userId,
        pinHash: (await HashedPin.fromPlain(PIN)).value,
      },
    });
    return member.userId;
  }

  /** A charged deferred (pickup) sale holding `quantity` units. */
  async function deferredSale(
    b: Branch,
    productId: string,
    quantity: number,
  ): Promise<string> {
    const saleId = await draft(b, productId, quantity, 'pickup');
    const res = await charge(b, saleId, quantity * 1000);
    expect(res.status).toBe(201);
    return saleId;
  }

  /** Units added to the product's untracked portion (stock arrives). */
  async function restock(b: Branch, productId: string, quantity: number) {
    await run(b, () =>
      app.get(TenantPrismaService, { strict: false }).runInTransaction(() =>
        app.get(StockJournalWriter, { strict: false }).apply(
          [
            {
              bucket: { kind: 'PRODUCT_UNTRACKED', productId },
              delta: quantity,
            },
          ],
          {
            type: 'ADJUSTMENT',
            groupType: 'ADJUSTMENT',
            groupId: randomUUID(),
            actor: { id: b.member.userId, displayName: 'Cajera' },
            reason: 'OTHER',
          },
        ),
      ),
    );
  }

  /** A RESERVED backorder holding `quantity` units of the product. */
  async function reservedBackorder(
    b: Branch,
    productId: string,
    quantity: number,
  ): Promise<string> {
    const decision = await prisma.humanDecision.create({
      data: {
        tenantId: b.tenantId,
        source: 'houndfe-chatbot',
        sourceRequestId: randomUUID(),
        type: 'RESTOCK',
        canonicalRequestHash: 'h'.repeat(64),
        submittedCredentialId: 'cred',
        branchId: b.tenantId,
        branchName: 'Apartado',
        productId,
        productName: 'Croquetas',
        variantId: null,
        status: 'RESOLVED',
        version: 2,
        resolutionAction: 'PROVIDE_RESTOCK_ESTIMATE',
        restockDays: 7,
        resolutionRequestId: randomUUID(),
        resolvedAt: new Date(Date.now() - DAY),
        resolvedByActorId: 'actor',
        resolvedByDisplayName: 'Gerente',
      },
    });
    const backorder = await prisma.backorder.create({
      data: {
        tenantId: b.tenantId,
        folio: `BO-${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
        customerId: b.customerId,
        productId,
        quantity,
        status: 'RESERVED',
        reservedAt: new Date(),
        reservedUntil: new Date(Date.now() + 2 * DAY),
        currentPriceCents: 1000,
        finalPriceCents: 1000,
        referencePriceCents: 1000,
        scheduledAt: new Date(Date.now() - 1000),
        estimatedArrivalDays: 7,
        estimatedAt: new Date(Date.now() + 7 * DAY),
        sourceDecisionId: decision.id,
        idempotencyKey: randomUUID(),
        requestHash: 'a'.repeat(64),
      },
    });
    await run(b, () =>
      app.get(TenantPrismaService, { strict: false }).runInTransaction(() =>
        app.get(StockJournalWriter, { strict: false }).reserveBackorder({
          backorderId: backorder.id,
          productId,
          variantId: null,
          quantity,
          actor: { id: null, displayName: 'Sistema' },
        }),
      ),
    );
    return backorder.id;
  }

  const reReserve = (b: Branch, saleId: string) =>
    request(server())
      .post(`/sales/${saleId}/stock/re-reserve`)
      .set('Authorization', auth(b))
      .send({});

  describe('T2: charge and add-item explain deferred-sale reservations', () => {
    it('BLOCK: add-item warns, the charge answers 409 STOCK_RESERVED_FOR_DEFERRED_SALE and nothing is written', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      await deferredSale(b, p.id, 8);

      const created = await request(server())
        .post('/sales/drafts')
        .set('Authorization', auth(b));
      const saleId = created.body.id as string;
      const added = await request(server())
        .post(`/sales/drafts/${saleId}/items`)
        .set('Authorization', auth(b))
        .send({ productId: p.id, quantity: 4 });
      expect(added.status).toBe(200);
      expect(added.body.items[0].stockWarning).toEqual({
        code: 'STOCK_RESERVED_FOR_DEFERRED_SALE',
        available: 2,
        reservedForDeferredSales: 8,
      });

      const res = await charge(b, saleId, 4000, {
        // BLOCK ignores an approval.
        reservedStockApproval: {
          approverUserId: await approver(b),
          pin: PIN,
        },
      });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: 'STOCK_RESERVED_FOR_DEFERRED_SALE',
        available: 2,
        reservedForDeferredSales: 8,
        pinOverrideAllowed: false,
      });
      expect(await kardex(saleId)).toEqual([]);
      expect(await quantityOf(p.id)).toBe(2);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: saleId } }),
      ).toMatchObject({ status: 'DRAFT' });
    });
  });

  describe('T2: ALLOW_WITH_PIN override (S6)', () => {
    it('takes the missing units from the newest deferred sale, audits and flags it', async () => {
      const b = await branch('AT_DELIVERY');
      expect(
        (await putSettings(b, { reservedStockPolicy: 'ALLOW_WITH_PIN' }))
          .status,
      ).toBe(200);
      const p = await product(b, { quantity: 10 });
      const older = await deferredSale(b, p.id, 3);
      const newer = await deferredSale(b, p.id, 3);
      const managerId = await approver(b);
      const saleId = await draft(b, p.id, 6);

      const refused = await charge(b, saleId, 6000);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        error: 'STOCK_RESERVED_FOR_DEFERRED_SALE',
        available: 4,
        reservedForDeferredSales: 6,
        pinOverrideAllowed: true,
      });

      const res = await charge(b, saleId, 6000, {
        reservedStockApproval: { approverUserId: managerId, pin: PIN },
      });

      expect(res.status).toBe(201);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE', delta: -6, lotId: null },
      ]);
      expect(await kardex(newer)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
      ]);
      expect(await kardex(older)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(0);

      const audit = await prisma.saleReservedStockOverride.findMany({
        where: { saleId },
      });
      expect(audit).toEqual([
        expect.objectContaining({
          tenantId: b.tenantId,
          donorSaleId: newer,
          productId: p.id,
          variantId: null,
          quantity: 2,
          actorUserId: b.member.userId,
          approverUserId: managerId,
        }),
      ]);

      const donor = await get(b, `/sales/${newer}`);
      expect(donor.status).toBe(200);
      expect(donor.body.hasStockShortage).toBe(true);
      expect(donor.body.items[0]).toMatchObject({
        quantity: 3,
        reservedQuantity: 1,
        stockShortageQuantity: 2,
      });
      const untouched = await get(b, `/sales/${older}`);
      expect(untouched.body.hasStockShortage).toBe(false);
      expect(untouched.body.items[0]).toMatchObject({
        reservedQuantity: 3,
        stockShortageQuantity: 0,
      });

      const list = await get(b, '/sales?hasStockShortage=true');
      expect(list.status).toBe(200);
      expect(list.body.data.map((row: { id: string }) => row.id)).toEqual([
        newer,
      ]);
      expect(list.body.data[0].hasStockShortage).toBe(true);
    });

    it('invalid PIN or an approver without the permission is refused and nothing changes', async () => {
      const b = await branch('AT_DELIVERY');
      await putSettings(b, { reservedStockPolicy: 'ALLOW_WITH_PIN' });
      const p = await product(b, { quantity: 5 });
      const donor = await deferredSale(b, p.id, 3);
      const managerId = await approver(b);
      const helperId = await approver(b, false);
      const saleId = await draft(b, p.id, 4);

      const wrongPin = await charge(b, saleId, 4000, {
        reservedStockApproval: { approverUserId: managerId, pin: '9999' },
      });
      expect(wrongPin.status).toBe(422);
      expect(wrongPin.body.error).toBe('APPROVAL_PIN_INVALID');
      // fix/charge-approval-target — which approval of the charge failed.
      expect(wrongPin.body.approvalTarget).toBe('RESERVED_STOCK');
      expect(wrongPin.body).not.toHaveProperty('lineId');

      const notAllowed = await charge(b, saleId, 4000, {
        reservedStockApproval: { approverUserId: helperId, pin: PIN },
      });
      expect(notAllowed.status).toBe(422);
      expect(notAllowed.body.error).toBe('APPROVAL_NOT_ALLOWED');
      expect(notAllowed.body.approvalTarget).toBe('RESERVED_STOCK');

      expect(await kardex(saleId)).toEqual([]);
      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(2);
      expect(
        await prisma.saleReservedStockOverride.count({ where: { saleId } }),
      ).toBe(0);
      expect((await get(b, `/sales/${donor}`)).body.hasStockShortage).toBe(
        false,
      );
    });

    // fix/charge-approval-target — pins the documented order (doc 72 §13):
    // the credit check (422 CREDIT_*, then its PIN) runs BEFORE the stock
    // charge (409 STOCK_RESERVED_FOR_DEFERRED_SALE, then its PIN), and each
    // PIN failure names its approval.
    it('credit vs reserved stock: 422 CREDIT_LIMIT_EXCEEDED first, then 409 STOCK_RESERVED_FOR_DEFERRED_SALE; PIN failures carry approvalTarget', async () => {
      const b = await branch('AT_DELIVERY');
      expect(
        (
          await putSettings(b, {
            reservedStockPolicy: 'ALLOW_WITH_PIN',
            defaultCreditLimitCents: 0,
            creditOverLimitPolicy: 'ALLOW_WITH_PIN',
          })
        ).status,
      ).toBe(200);
      const p = await product(b, { quantity: 5 });
      const donor = await deferredSale(b, p.id, 3); // fully paid: no debt
      const manager = await world.member(b.tenantId, 'Gerente Doble', [
        'ReservedStockOverride:approve',
        'CreditLimitOverride:approve',
      ]);
      await prisma.userApprovalPin.create({
        data: {
          userId: manager.userId,
          pinHash: (await HashedPin.fromPlain(PIN)).value,
        },
      });
      const good = { approverUserId: manager.userId, pin: PIN };
      const bad = { approverUserId: manager.userId, pin: '9999' };
      // 4 units ($40.00) with 2 available; $10.00 paid leaves $30.00 debt.
      const saleId = await draft(b, p.id, 4);

      const first = await charge(b, saleId, 1000);
      expect(first.status).toBe(422);
      expect(first.body).toMatchObject({
        error: 'CREDIT_LIMIT_EXCEEDED',
        pinOverrideAllowed: true,
      });

      const creditPinBad = await charge(b, saleId, 1000, {
        creditApproval: bad,
        reservedStockApproval: good,
      });
      expect(creditPinBad.status).toBe(422);
      expect(creditPinBad.body).toMatchObject({
        error: 'APPROVAL_PIN_INVALID',
        approvalTarget: 'CREDIT_LIMIT',
      });

      const second = await charge(b, saleId, 1000, { creditApproval: good });
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({
        error: 'STOCK_RESERVED_FOR_DEFERRED_SALE',
        pinOverrideAllowed: true,
      });

      const stockPinBad = await charge(b, saleId, 1000, {
        creditApproval: good,
        reservedStockApproval: bad,
      });
      expect(stockPinBad.status).toBe(422);
      expect(stockPinBad.body).toMatchObject({
        error: 'APPROVAL_PIN_INVALID',
        approvalTarget: 'RESERVED_STOCK',
      });
      expect(await kardex(saleId)).toEqual([]);
      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
      ]);

      const ok = await charge(b, saleId, 1000, {
        creditApproval: good,
        reservedStockApproval: good,
      });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ debtCents: 3000 });
    });

    it('never takes units held for backorders', async () => {
      const b = await branch('AT_DELIVERY');
      await putSettings(b, { reservedStockPolicy: 'ALLOW_WITH_PIN' });
      const p = await product(b, { quantity: 5 });
      const backorderId = await reservedBackorder(b, p.id, 3);
      const donor = await deferredSale(b, p.id, 1);
      const managerId = await approver(b);
      expect(await quantityOf(p.id)).toBe(1);
      const approval = {
        reservedStockApproval: { approverUserId: managerId, pin: PIN },
      };

      // 1 available + 1 deferred < 3: the backorder's units are not offered.
      const tooMany = await draft(b, p.id, 3);
      const refused = await charge(b, tooMany, 3000, approval);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('STOCK_RESERVED_FOR_BACKORDER');
      expect(await kardex(donor)).toHaveLength(1);

      const fits = await draft(b, p.id, 2);
      const res = await charge(b, fits, 2000, approval);
      expect(res.status).toBe(201);
      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -1, lotId: null },
        { type: 'SALE_RELEASE', delta: 1, lotId: null },
      ]);
      const held = await prisma.stockMovement.aggregate({
        where: { groupType: 'BACKORDER', groupId: backorderId },
        _sum: { delta: true },
      });
      expect(held._sum.delta).toBe(-3);
      expect(
        await prisma.backorder.findUniqueOrThrow({
          where: { id: backorderId },
        }),
      ).toMatchObject({ status: 'RESERVED' });
    });
  });

  describe('T2: shortage resolution (S7)', () => {
    /** A deferred sale of 3 that lost 2 units to a PIN sale (0 available). */
    async function shortageSale(b: Branch) {
      await putSettings(b, { reservedStockPolicy: 'ALLOW_WITH_PIN' });
      const p = await product(b, { quantity: 3 });
      const donor = await deferredSale(b, p.id, 3);
      const managerId = await approver(b);
      const thief = await draft(b, p.id, 2);
      expect(
        (
          await charge(b, thief, 2000, {
            reservedStockApproval: { approverUserId: managerId, pin: PIN },
          })
        ).status,
      ).toBe(201);
      expect(await quantityOf(p.id)).toBe(0);
      return { p, donor };
    }

    it('delivery answers 409 SALE_STOCK_SHORTAGE and changes nothing; once stock arrives it re-reserves and converts', async () => {
      const b = await branch('AT_DELIVERY');
      const { p, donor } = await shortageSale(b);

      const blocked = await handover(b, donor);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toBe('SALE_STOCK_SHORTAGE');
      expect(blocked.body.details).toEqual([
        { productId: p.id, variantId: null, missing: 2, available: 0 },
      ]);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: donor } }),
      ).toMatchObject({ deliveryStatus: 'PENDING' });
      expect(await kardex(donor)).toHaveLength(2);

      await restock(b, p.id, 5);
      const res = await handover(b, donor);

      expect(res.status).toBe(200);
      expect(res.body.deliveryStatus).toBe('DELIVERED');
      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE_RESERVE', delta: -2, lotId: null },
        { type: 'SALE_RELEASE', delta: 3, lotId: null },
        { type: 'SALE', delta: -3, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(3);
      const detail = await get(b, `/sales/${donor}`);
      expect(detail.body.hasStockShortage).toBe(false);
      expect(detail.body.items[0]).toMatchObject({
        reservedQuantity: 0,
        stockShortageQuantity: 0,
      });
    });

    it('POST /sales/:id/stock/re-reserve: 409 without stock, re-reserves and clears the flag when covered', async () => {
      const b = await branch('AT_DELIVERY');
      const { p, donor } = await shortageSale(b);

      const blocked = await reReserve(b, donor);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toBe('SALE_STOCK_SHORTAGE');
      expect(blocked.body.details).toEqual([
        { productId: p.id, variantId: null, missing: 2, available: 0 },
      ]);

      await restock(b, p.id, 2);
      const res = await reReserve(b, donor);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        saleId: donor,
        hasStockShortage: false,
        reReserved: [{ productId: p.id, variantId: null, quantity: 2 }],
      });
      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE_RESERVE', delta: -2, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(0);
      const detail = await get(b, `/sales/${donor}`);
      expect(detail.body.hasStockShortage).toBe(false);
      expect(detail.body.items[0]).toMatchObject({
        reservedQuantity: 3,
        stockShortageQuantity: 0,
      });

      // Nothing missing: a repeat is a no-op.
      const again = await reReserve(b, donor);
      expect(again.status).toBe(200);
      expect(again.body.reReserved).toEqual([]);
      expect(await kardex(donor)).toHaveLength(3);
    });

    it('own-route check-in of a delivery sale with a shortage answers 409 and changes nothing', async () => {
      const b = await branch('AT_DELIVERY');
      await putSettings(b, { reservedStockPolicy: 'ALLOW_WITH_PIN' });
      const p = await product(b, { quantity: 3 });
      const donor = await draft(b, p.id, 3, 'delivery');
      expect((await charge(b, donor, 3000, { delivery: true })).status).toBe(
        201,
      );
      const managerId = await approver(b);
      const thief = await draft(b, p.id, 1);
      expect(
        (
          await charge(b, thief, 1000, {
            reservedStockApproval: { approverUserId: managerId, pin: PIN },
          })
        ).status,
      ).toBe(201);
      const routeId = randomUUID();
      await prisma.deliveryRoute.create({
        data: {
          id: routeId,
          tenantId: b.tenantId,
          driverUserId: b.member.userId,
          status: 'ACTIVE',
          startedAt: new Date(),
        },
      });
      const stopId = randomUUID();
      await prisma.deliveryRouteStop.create({
        data: {
          id: stopId,
          tenantId: b.tenantId,
          routeId,
          saleId: donor,
          sortOrder: 0,
          status: 'PENDING',
          activeRouteId: routeId,
        },
      });

      const res = await request(server())
        .post(`/delivery-routes/${routeId}/stops/${stopId}/check-in`)
        .set('Authorization', auth(b))
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('SALE_STOCK_SHORTAGE');
      expect(res.body.details).toEqual([
        { productId: p.id, variantId: null, missing: 1, available: 0 },
      ]);
      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: donor } }),
      ).toMatchObject({ deliveryStatus: 'PENDING' });
      expect(
        await prisma.deliveryRouteStop.findUniqueOrThrow({
          where: { id: stopId },
        }),
      ).toMatchObject({ status: 'PENDING' });
      expect(await kardex(donor)).toHaveLength(2);
    });

    it('carrier tracking never refuses a parcel that left: converts what is held and keeps the flag; re-reserve then deducts', async () => {
      const b = await branch('AT_DELIVERY');
      await putSettings(b, { reservedStockPolicy: 'ALLOW_WITH_PIN' });
      const p = await product(b, { quantity: 3 });
      const donor = await draft(b, p.id, 3, 'delivery');
      expect((await charge(b, donor, 3000, { delivery: true })).status).toBe(
        201,
      );
      const managerId = await approver(b);
      const thief = await draft(b, p.id, 1);
      expect(
        (
          await charge(b, thief, 1000, {
            reservedStockApproval: { approverUserId: managerId, pin: PIN },
          })
        ).status,
      ).toBe(201);
      await prisma.sale.update({
        where: { id: donor },
        data: { deliveryMethod: 'CARRIER', fulfillmentMode: 'DELIVERY' },
      });
      const shipment = await prisma.shipment.create({
        data: {
          tenantId: b.tenantId,
          saleId: donor,
          provider: 'SKYDROPX',
          providerShipmentId: `sky-${randomUUID()}`,
          carrier: 'FedEx',
          service: 'Express',
          trackingNumber: `TN-${randomUUID().slice(0, 12)}`,
          status: 'PURCHASED',
          quotedCostCents: 15000,
          costCents: 14800,
          labelFormat: 'thermal_4x6',
          cartaPorte: {},
          package: {},
          providerRef: {},
          purchasedAt: new Date(),
          createdByUserId: b.member.userId,
        },
      });
      const store = new PrismaShipmentTrackingStore(
        app.get(TenantPrismaService, { strict: false }),
        app.get(PrismaService, { strict: false }),
        app.get(SaleStockService, { strict: false }),
      );

      await run(b, () =>
        store.ingest(shipment.id, {
          events: [
            {
              occurredAt: new Date('2026-12-02T10:00:00Z'),
              status: 'IN_TRANSIT' as never,
              rawStatus: 'in_transit',
              description: 'IN_TRANSIT',
              location: 'CDMX',
            },
          ],
          estimatedDeliveryAt: null,
          source: 'POLL',
          receivedAt: new Date(),
        }),
      );

      expect(
        await prisma.sale.findUniqueOrThrow({ where: { id: donor } }),
      ).toMatchObject({ deliveryStatus: 'SHIPPED' });
      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 1, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE', delta: -2, lotId: null },
      ]);
      expect((await get(b, `/sales/${donor}`)).body.hasStockShortage).toBe(
        true,
      );

      await restock(b, p.id, 1);
      const res = await reReserve(b, donor);
      expect(res.status).toBe(200);
      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 1, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE', delta: -2, lotId: null },
        { type: 'SALE_RESERVE', delta: -1, lotId: null },
        { type: 'SALE_RELEASE', delta: 1, lotId: null },
        { type: 'SALE', delta: -1, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(0);
      expect((await get(b, `/sales/${donor}`)).body.hasStockShortage).toBe(
        false,
      );
      await prisma.shipmentTrackingEvent.deleteMany({
        where: { shipmentId: shipment.id },
      });
      await prisma.shipment.delete({ where: { id: shipment.id } });
    });

    it('cancelling a sale with a shortage releases what it holds and clears the flag', async () => {
      const b = await branch('AT_DELIVERY');
      const { p, donor } = await shortageSale(b);

      expect((await cancel(b, donor)).status).toBe(200);

      expect(await kardex(donor)).toEqual([
        { type: 'SALE_RESERVE', delta: -3, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE_RELEASE', delta: 1, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(1);
      expect((await get(b, `/sales/${donor}`)).body.hasStockShortage).toBe(
        false,
      );
    });
  });

  describe('T2: bot PICKUP sales are handed over at the counter', () => {
    async function botPickup(b: Branch, productId: string, paid: boolean) {
      const confirmed = await run(b, () =>
        app.get(SalesService, { strict: false }).confirmBotSale({
          cashierUserId: b.member.userId,
          customerId: b.customerId,
          fulfillmentMode: 'PICKUP',
          items: [
            {
              productId,
              productName: 'Croquetas',
              quantity: 2,
              unitPriceCents: 1000,
            },
          ],
        }),
      );
      if (paid) {
        await prisma.sale.update({
          where: { id: confirmed.saleId },
          data: { paymentStatus: 'PAID', paidCents: 2000, debtCents: 0 },
        });
      }
      return confirmed.saleId;
    }

    it('AT_DELIVERY: the handover delivers and converts the reservation', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await botPickup(b, p.id, true);
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -2, lotId: null },
      ]);

      const res = await handover(b, saleId);

      expect(res.status).toBe(200);
      expect(res.body.deliveryStatus).toBe('DELIVERED');
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE_RESERVE', delta: -2, lotId: null },
        { type: 'SALE_RELEASE', delta: 2, lotId: null },
        { type: 'SALE', delta: -2, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(8);
    });

    it('a balance due is collected or refused like a POS pickup order', async () => {
      const b = await branch('AT_DELIVERY');
      const p = await product(b, { quantity: 10 });
      const saleId = await botPickup(b, p.id, false);

      const res = await handover(b, saleId);

      expect(res.status).toBe(422);
      expect(res.body.error ?? res.body.code).toBe('ORDER_BALANCE_DUE');
      expect(await kardex(saleId)).toHaveLength(1);
    });

    it('AT_SALE: the handover only marks it delivered (stock already deducted)', async () => {
      const b = await branch();
      const p = await product(b, { quantity: 10 });
      const saleId = await botPickup(b, p.id, true);

      const res = await handover(b, saleId);

      expect(res.status).toBe(200);
      expect(res.body.deliveryStatus).toBe('DELIVERED');
      expect(await kardex(saleId)).toEqual([
        { type: 'SALE', delta: -2, lotId: null },
      ]);
      expect(await quantityOf(p.id)).toBe(8);
    });
  });
});
