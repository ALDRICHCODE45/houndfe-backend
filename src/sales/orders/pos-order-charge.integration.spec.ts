/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await -- supertest bodies are untyped JSON; test doubles are async-shaped */
/**
 * pos-orders-shipping / T3 (S4) — charging a POS order («Pasar a pedido»)
 * against REAL PostgreSQL through `POST /sales/drafts/:id/charge` (real JWT →
 * tenant → CASL chain, production pipe + filters), the real
 * `PrismaSaleRepository`, stock journal and cash ledger bound to an OPEN
 * session, and the sales CHECKs (a non-zero shipping charge is backed by the
 * POS quote record; a pickup charges no shipping).
 *
 * Contract §3.1–§3.3, D2 (partial payment allowed for every method at the
 * charge), D7 (stock decremented at the charge). POS quotes are seeded rows
 * (no provider is ever called).
 */
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { createMongoAbility } from '@casl/ability';
import { randomUUID } from 'node:crypto';
import type { ClsService } from 'nestjs-cls';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { PrismaCashRegisterApplication } from '../../cash-register/infrastructure/prisma-cash-register';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../../delivery-zones/test-support/delivery-zone-world';
import { StockJournalWriter } from '../../inventory/infrastructure/stock-journal.writer';
import { OutboxWriterService } from '../../shared/outbox/outbox-writer.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { PrismaStockAlertStateRepository } from '../../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { ProductPackagingService } from '../../shipping/packaging/application/product-packaging.service';
import { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import { PrismaSaleRepository } from '../infrastructure/prisma-sale.repository';
import { SaleStockService } from '../sale-stock.service';
import { SalesController } from '../sales.controller';
import { SalesPaymentsController } from '../sales-payments.controller';
import { SalesQueryController } from '../sales-query.controller';
import { SalesService } from '../sales.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DELIVERY_ZONE_REPOSITORY } from '../../delivery-zones/domain/delivery-zone.repository';
import { PrismaDeliveryZoneRepository } from '../../delivery-zones/infrastructure/prisma-delivery-zone.repository';
import {
  SHIPPING_LABEL_PROVIDERS,
  type ProviderRate,
} from '../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { POS_QUOTE_OPTIONS } from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import { DEFAULT_SHIPPING_CREDIT_RULE } from '../../shipping/quotes/domain/shipping-credit';
import { SHIPPING_QUOTES_CONFIG } from '../../shipping/quotes/shipping-quotes.config';
import { ShippingSupportPolicyService } from '../../shipping/support/application/shipping-support-policy.service';
import { SALE_REPOSITORY } from '../domain/sale.repository';
import { PrismaOrderChargeGuard } from './pos-order-charge.guard';
import { PosOrderShippingController } from './pos-order-shipping.controller';
import {
  POS_ORDER_CLOCK,
  PosOrderShippingService,
} from './pos-order-shipping.service';
import { POS_ORDER_STORE, PrismaPosOrderStore } from './pos-order.store';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const ESTAFETA_PICKUP = {
  available: false,
  requiredAtPurchase: false,
  earliestDate: null,
  latestDate: null,
  weekdaysOnly: null,
  windows: null,
};
const DEST = {
  zipCode: '44630',
  state: 'Jalisco',
  municipality: 'Guadalajara',
  neighborhood: 'Providencia 1a Secc',
};

describeIfDb('POS order charge (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;
  // T3 verify D1 — the real POS quote route with a fake provider (no
  // provider is ever called).
  const enviosPerros = jest.fn<
    Promise<ProviderRate[]>,
    [{ destination: { neighborhood: string | null } }, AbortSignal]
  >();

  beforeAll(async () => {
    app = await createZoneTestApp({
      controllers: [
        SalesController,
        SalesPaymentsController,
        SalesQueryController,
        PosOrderShippingController,
      ],
      providers: [
        ProductPackagingService,
        ShippingSettingsService,
        PosOrderShippingService,
        // shipping-support-policy / T1 — the support policy of the quotes.
        ShippingSupportPolicyService,
        { provide: POS_ORDER_STORE, useClass: PrismaPosOrderStore },
        { provide: POS_ORDER_CLOCK, useValue: () => new Date() },
        { provide: SALE_REPOSITORY, useClass: PrismaSaleRepository },
        {
          provide: DELIVERY_ZONE_REPOSITORY,
          useClass: PrismaDeliveryZoneRepository,
        },
        {
          provide: SHIPPING_QUOTES_CONFIG,
          useValue: {
            ttlMinutes: 30,
            carrierTimeoutMs: 2000,
            credit: DEFAULT_SHIPPING_CREDIT_RULE,
            fakeCarrierEnabled: false,
            isProduction: false,
          },
        },
        {
          provide: SHIPPING_LABEL_PROVIDERS,
          useValue: [
            {
              provider: 'ENVIOS_PERROS',
              baseUrl: 'https://staging-app.enviosperros.com/api',
              quoteAll: (r: never, signal: AbortSignal) =>
                enviosPerros(r, signal),
            },
          ],
        },
        {
          provide: POS_QUOTE_OPTIONS,
          useValue: {
            providerTimeoutMs: 2000,
            nodeEnv: 'test',
            allowProductionReads: null,
          },
        },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: SalesService,
          inject: [
            TenantPrismaService,
            ProductPackagingService,
            ShippingSettingsService,
          ],
          useFactory: (
            tenantPrisma: TenantPrismaService,
            packaging: ProductPackagingService,
            boxes: ShippingSettingsService,
          ) => {
            const journal = new StockJournalWriter(tenantPrisma, {
              get: (_key: string, fallback: string) => fallback,
            } as unknown as ConfigService);
            const sales = new SalesService(
              new PrismaSaleRepository(tenantPrisma),
              // SAFETY: the seeded line is CUSTOM-priced, so the charge never
              // asks the catalog for a price.
              {} as never,
              { emit: jest.fn() } as never,
              new OutboxWriterService(),
              tenantPrisma,
              { findActiveBySale: async () => [] },
              // SAFETY: the engine is replaced by the recompute stub below.
              {} as never,
              // SAFETY: built-in methods only — the resolver is never called.
              {} as never,
              { claimForSale: async () => undefined } as never,
              new PrismaCashRegisterApplication(tenantPrisma),
              new SaleStockService(
                journal,
                tenantPrisma,
                new OutboxWriterService(),
                new PrismaStockAlertStateRepository(),
              ),
              undefined,
              undefined,
              new PrismaOrderChargeGuard(tenantPrisma, packaging, boxes),
            );
            Object.assign(sales, {
              recomputePricingAndPromotions: async () => ({
                promotionCapacityDemands: [],
                capacityExcludedPromotionIds: [],
              }),
            });
            return sales;
          },
        },
      ],
    });
  });

  afterEach(() => world.cleanup());

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  interface Order {
    tenantId: string;
    member: SeededMember;
    productId: string;
    customerId: string;
    addressId: string;
    saleId: string;
    sessionId: string;
  }

  /**
   * Tenant, cashier, product (stock 10), customer + address, a 1000-cent
   * DRAFT of that customer pointing at the address, and an OPEN session.
   */
  async function draft(): Promise<Order> {
    const tenantId = await world.tenant('Pedidos T3');
    const member = await world.member(tenantId, 'Cajera T3', [
      'Sale:update',
      'Sale:read',
      'Sale:delete',
    ]);
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        name: 'Croquetas',
        quantity: 10,
        useStock: true,
      },
    });
    const customerId = randomUUID();
    await prisma.customer.create({
      data: { id: customerId, tenantId, firstName: 'Ana' },
    });
    const address = await prisma.customerAddress.create({
      data: { tenantId, customerId, street: 'Calle 1', ...DEST },
    });
    const saleId = randomUUID();
    await prisma.sale.create({
      data: {
        id: saleId,
        tenantId,
        userId: member.userId,
        status: 'DRAFT',
        customerId,
        shippingAddressId: address.id,
      },
    });
    await prisma.saleItem.create({
      data: {
        tenantId,
        saleId,
        productId,
        productName: 'Croquetas',
        quantity: 1,
        unitPriceCents: 1000,
        priceSource: 'CUSTOM',
        customPriceCents: 1000,
      },
    });

    const store = new Map<string, unknown>([
      ['tenantId', tenantId],
      ['isSuperAdmin', false],
    ]);
    const cls = {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
    } as unknown as ClsService<TenantClsStore>;
    const cash = new PrismaCashRegisterApplication(
      new TenantPrismaService(
        prisma as unknown as ConstructorParameters<
          typeof TenantPrismaService
        >[0],
        cls,
      ),
    );
    const actor = {
      userId: member.userId,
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
    const sessionId = (opened.session as { id: string }).id;
    return {
      tenantId,
      member,
      productId,
      customerId,
      addressId: address.id,
      saleId,
      sessionId,
    };
  }

  /** A POS quote row bound to the draft as it is now (override package). */
  async function posQuote(
    o: Order,
    overrides: {
      finalPriceCents?: number;
      expiresAt?: Date;
      createdAt?: Date;
      customerChargeCents?: number;
    } = {},
  ) {
    return prisma.shippingQuote.create({
      data: {
        tenantId: o.tenantId,
        source: 'POS',
        saleId: o.saleId,
        tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        customerId: o.customerId,
        lines: [
          {
            productId: o.productId,
            variantId: null,
            quantity: 1,
            finalPriceCents: overrides.finalPriceCents ?? 1000,
          },
        ],
        destination: {
          ...DEST,
          source: 'ADDRESS',
          shippingAddressId: o.addressId,
        },
        zone: { status: 'SURCHARGE' },
        options: [
          {
            optionId: 'opt_1',
            provider: 'ENVIOS_PERROS',
            carrier: 'Estafeta',
            service: 'Económica',
            etaDays: 3,
            costCents: 15000,
            insuranceCostCents: 2500,
            creditCents: 12000,
            customerChargeCents: overrides.customerChargeCents ?? 3000,
            // §10.6 — Estafeta at Envíos Perros has no carrier pickup.
            pickup: ESTAFETA_PICKUP,
            validUntil: null,
            recommended: true,
          },
        ],
        ownRoute: {
          costCents: 9000,
          creditCents: 9000,
          customerChargeCents: 0,
        },
        package: {
          source: 'OVERRIDE',
          boxId: null,
          boxName: null,
          lengthCm: 30,
          widthCm: 20,
          heightCm: 15,
          weightGrams: 2500,
        },
        costCents: 15000,
        creditCents: 12000,
        customerChargeCents: overrides.customerChargeCents ?? 3000,
        expiresAt: overrides.expiresAt ?? new Date(Date.now() + 30 * 60_000),
        ...(overrides.createdAt ? { createdAt: overrides.createdAt } : {}),
      },
    });
  }

  /** CARRIER (opt_1, charge 3000) or OWN_ROUTE (charge 0) with a selection. */
  async function selectOrder(
    o: Order,
    method: 'CARRIER' | 'OWN_ROUTE',
    quoteOverrides: Parameters<typeof posQuote>[1] = {},
  ) {
    const quote = await posQuote(o, quoteOverrides);
    const chargeCents =
      method === 'CARRIER' ? (quoteOverrides.customerChargeCents ?? 3000) : 0;
    await prisma.sale.update({
      where: { id: o.saleId },
      data: {
        deliveryMethod: method,
        fulfillmentMode: 'DELIVERY',
        shippingQuoteRecordId: quote.id,
        selectedShippingOptionId: method === 'CARRIER' ? 'opt_1' : 'own_route',
        shippingChargeComputedCents: chargeCents,
        shippingChargeCents: chargeCents,
      },
    });
    return quote;
  }

  async function pickupOrder(o: Order, pickupBy: string | null = null) {
    await prisma.sale.update({
      where: { id: o.saleId },
      data: {
        deliveryMethod: 'STORE_PICKUP',
        fulfillmentMode: 'PICKUP',
        pickupBy: pickupBy ? new Date(`${pickupBy}T00:00:00.000Z`) : null,
      },
    });
  }

  const charge = (o: Order, body: object, key = randomUUID()) =>
    request(server())
      .post(`/sales/drafts/${o.saleId}/charge`)
      .set('Authorization', `Bearer ${o.member.token}`)
      .set('idempotency-key', key)
      .send(body);

  async function writes(o: Order) {
    const [sale, product, payments, movements, stock, idempotency] =
      await Promise.all([
        prisma.sale.findUniqueOrThrow({ where: { id: o.saleId } }),
        prisma.product.findUniqueOrThrow({ where: { id: o.productId } }),
        prisma.salePayment.findMany({ where: { saleId: o.saleId } }),
        prisma.cashMovement.findMany({
          where: { tenantId: o.tenantId, sessionId: o.sessionId },
        }),
        prisma.stockMovement.count({ where: { tenantId: o.tenantId } }),
        prisma.saleIdempotency.findMany({
          where: { tenantId: o.tenantId, operation: 'sale_charge' },
        }),
      ]);
    return { sale, product, payments, movements, stock, idempotency };
  }

  describe('§3.1 charge of an order', () => {
    it('CARRIER: total = merchandise 1000 + shipping 3000, partial payment, quote-backed, CONFIRMED + PENDING + DELIVERY, stock decremented', async () => {
      const o = await draft();
      const quote = await selectOrder(o, 'CARRIER');

      const res = await charge(o, {
        cashSessionId: o.sessionId,
        payments: [{ method: 'cash', amountCents: 1000 }],
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        subtotalCents: 1000,
        discountCents: 0,
        totalCents: 4000,
        paidCents: 1000,
        debtCents: 3000,
        changeDueCents: 0,
        paymentStatus: 'PARTIAL',
        shippingChargeCents: 3000,
        deliveryMethod: 'CARRIER',
        fulfillmentMode: 'DELIVERY',
        deliveryStatus: 'PENDING',
      });
      const after = await writes(o);
      expect(after.sale).toMatchObject({
        status: 'CONFIRMED',
        totalCents: 4000,
        paidCents: 1000,
        debtCents: 3000,
        paymentStatus: 'PARTIAL',
        shippingChargeCents: 3000,
        shippingQuoteRecordId: quote.id,
        shippingApprovalId: null,
        fulfillmentMode: 'DELIVERY',
        deliveryMethod: 'CARRIER',
        deliveryStatus: 'PENDING',
        shippingNeighborhood: DEST.neighborhood,
      });
      expect(after.sale.folio).not.toBeNull();
      expect(after.product.quantity).toBe(9);
      expect(after.payments).toHaveLength(1);
      expect(after.idempotency.map((r) => r.status)).toEqual(['SUCCEEDED']);
    });

    it('OWN_ROUTE with a 0 charge: full payment, PAID, PENDING delivery', async () => {
      const o = await draft();
      await selectOrder(o, 'OWN_ROUTE');

      const res = await charge(o, {
        payments: [{ method: 'card_debit', amountCents: 1000 }],
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        totalCents: 1000,
        paymentStatus: 'PAID',
        shippingChargeCents: 0,
        deliveryMethod: 'OWN_ROUTE',
        deliveryStatus: 'PENDING',
      });
      const after = await writes(o);
      expect(after.sale).toMatchObject({
        status: 'CONFIRMED',
        deliveryStatus: 'PENDING',
        fulfillmentMode: 'DELIVERY',
        shippingChargeCents: 0,
      });
    });

    it('STORE_PICKUP: no selection, no shipping, anticipo allowed, PICKUP + PENDING', async () => {
      const o = await draft();
      await pickupOrder(o, '2026-12-10');

      const res = await charge(o, {
        cashSessionId: o.sessionId,
        payments: [{ method: 'cash', amountCents: 300 }],
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        totalCents: 1000,
        paidCents: 300,
        debtCents: 700,
        paymentStatus: 'PARTIAL',
        shippingChargeCents: 0,
        deliveryMethod: 'STORE_PICKUP',
        fulfillmentMode: 'PICKUP',
        deliveryStatus: 'PENDING',
      });
      const after = await writes(o);
      expect(after.sale).toMatchObject({
        status: 'CONFIRMED',
        fulfillmentMode: 'PICKUP',
        deliveryStatus: 'PENDING',
        shippingChargeCents: 0,
        shippingQuoteRecordId: null,
      });
      expect(after.product.quantity).toBe(9);
    });

    it('a same-key replay returns the stored order payload without a second charge', async () => {
      const o = await draft();
      await selectOrder(o, 'CARRIER');
      const key = randomUUID();
      const body = { payments: [{ method: 'cash', amountCents: 4000 }] };

      const first = await charge(o, body, key);
      const second = await charge(o, body, key);

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body).toEqual(first.body);
      const after = await writes(o);
      expect(after.payments).toHaveLength(1);
      expect(after.product.quantity).toBe(9);
    });
  });

  describe('validation failures write nothing', () => {
    it.each([
      [
        'CARRIER without a selection',
        async (o: Order) => {
          await prisma.sale.update({
            where: { id: o.saleId },
            data: { deliveryMethod: 'CARRIER', fulfillmentMode: 'DELIVERY' },
          });
        },
        {},
        422,
        'SHIPPING_SELECTION_REQUIRED',
        undefined,
      ],
      [
        'expired quote',
        async (o: Order) => {
          await selectOrder(o, 'CARRIER', {
            createdAt: new Date(Date.now() - 60 * 60_000),
            expiresAt: new Date(Date.now() - 60_000),
          });
        },
        {},
        409,
        'SHIPPING_QUOTE_EXPIRED',
        { expiredAt: expect.any(String) },
      ],
      [
        'stale quote: the lines changed',
        async (o: Order) => {
          await selectOrder(o, 'CARRIER', { finalPriceCents: 900 });
        },
        {},
        409,
        'SHIPPING_QUOTE_STALE',
        { changed: ['LINES'] },
      ],
      [
        'stale quote: the customer address changed since the quote',
        async (o: Order) => {
          await selectOrder(o, 'OWN_ROUTE');
          await prisma.customerAddress.update({
            where: { id: o.addressId },
            data: { neighborhood: 'Americana' },
          });
        },
        {},
        409,
        'SHIPPING_QUOTE_STALE',
        { changed: ['DESTINATION'] },
      ],
      [
        'customer removed after the fulfillment (L11 D4)',
        async (o: Order) => {
          await pickupOrder(o);
          await prisma.sale.update({
            where: { id: o.saleId },
            data: { customerId: null, shippingAddressId: null },
          });
        },
        {},
        422,
        'CUSTOMER_REQUIRED_FOR_ORDER',
        undefined,
      ],
      [
        'legacy delivery:true on an order draft',
        async (o: Order) => {
          await selectOrder(o, 'OWN_ROUTE');
        },
        { delivery: true },
        422,
        'DELIVERY_FLAG_CONFLICT',
        undefined,
      ],
    ] as const)(
      '%s → %s',
      async (_label, arrange, extra, status, code, details) => {
        const o = await draft();
        await arrange(o);
        const before = await prisma.sale.findUniqueOrThrow({
          where: { id: o.saleId },
        });

        for (const bound of [true, false]) {
          const res = await charge(o, {
            ...extra,
            ...(bound ? { cashSessionId: o.sessionId } : {}),
            payments: [{ method: 'cash', amountCents: 5000 }],
          });

          expect(res.status).toBe(status);
          expect(res.body).toMatchObject({
            statusCode: status,
            error: code,
            code,
            ...(details ? { details } : {}),
          });
        }
        const after = await writes(o);
        expect(after.sale).toMatchObject({
          status: 'DRAFT',
          folio: null,
          totalCents: 0,
          paidCents: 0,
          deliveryMethod: before.deliveryMethod,
          shippingChargeCents: before.shippingChargeCents,
          shippingQuoteRecordId: before.shippingQuoteRecordId,
        });
        expect(after.product.quantity).toBe(10);
        expect(after.payments).toEqual([]);
        expect(after.movements).toEqual([]);
        expect(after.stock).toBe(0);
        expect(
          after.idempotency.filter((r) => r.status === 'SUCCEEDED'),
        ).toEqual([]);
      },
    );
  });

  describe('plain drafts are unchanged', () => {
    it('a plain draft charges as a counter sale (no method, DELIVERED, no fulfillment mode)', async () => {
      const o = await draft();

      const res = await charge(o, {
        payments: [{ method: 'cash', amountCents: 1000 }],
      });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        saleId: o.saleId,
        folio: expect.any(String),
        subtotalCents: 1000,
        discountCents: 0,
        totalCents: 1000,
        paidCents: 1000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: expect.any(String),
      });
      const after = await writes(o);
      expect(after.sale).toMatchObject({
        status: 'CONFIRMED',
        deliveryMethod: null,
        fulfillmentMode: null,
        deliveryStatus: 'DELIVERED',
        shippingChargeCents: 0,
      });
    });

    it('legacy delivery:true on a plain draft still charges with deliveryStatus PENDING and no method', async () => {
      const o = await draft();

      const res = await charge(o, {
        delivery: true,
        payments: [{ method: 'cash', amountCents: 1000 }],
      });

      expect(res.status).toBe(201);
      expect(res.body).not.toHaveProperty('deliveryMethod');
      const after = await writes(o);
      expect(after.sale).toMatchObject({
        status: 'CONFIRMED',
        deliveryStatus: 'PENDING',
        deliveryMethod: null,
        fulfillmentMode: null,
      });
    });
  });
  describe('§3.4 POST /sales/:id/handover (store pickup)', () => {
    const handover = (
      o: Order,
      body: object,
      options: { key?: string | null; token?: string } = {},
    ) => {
      const req = request(server())
        .post(`/sales/${o.saleId}/handover`)
        .set('Authorization', `Bearer ${options.token ?? o.member.token}`);
      if (options.key !== null) {
        req.set('idempotency-key', options.key ?? randomUUID());
      }
      return req.send(body);
    };

    /** A charged STORE_PICKUP order: total 1000, anticipo 300, debt 700. */
    async function chargedPickup() {
      const o = await draft();
      await pickupOrder(o, '2026-12-10');
      const res = await charge(o, {
        cashSessionId: o.sessionId,
        payments: [{ method: 'cash', amountCents: 300 }],
      });
      expect(res.status).toBe(201);
      return o;
    }

    const handoverSlots = (o: Order) =>
      prisma.saleIdempotency.findMany({
        where: { tenantId: o.tenantId, operation: 'sale_handover' },
      });

    it('balance due → 422 ORDER_BALANCE_DUE {openDebtCents}; nothing changes, no slot kept', async () => {
      const o = await chargedPickup();

      const res = await handover(o, {});

      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        statusCode: 422,
        code: 'ORDER_BALANCE_DUE',
        details: { openDebtCents: 700 },
      });
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: o.saleId },
      });
      expect(sale).toMatchObject({ deliveryStatus: 'PENDING', debtCents: 700 });
      expect(await handoverSlots(o)).toEqual([]);
    });

    it('a partial payment at the counter that leaves a balance is rolled back with the 422', async () => {
      const o = await chargedPickup();

      const res = await handover(o, {
        cashSessionId: o.sessionId,
        payments: [{ method: 'cash', amountCents: 200 }],
      });

      expect(res.status).toBe(422);
      expect(res.body.details).toEqual({ openDebtCents: 500 });
      const after = await writes(o);
      expect(after.sale).toMatchObject({
        deliveryStatus: 'PENDING',
        paidCents: 300,
        debtCents: 700,
      });
      expect(after.payments).toHaveLength(1);
    });

    it('pays the balance (same tenders as /payments, session-bound) and hands over in one transaction; another cashier may do it', async () => {
      const o = await chargedPickup();
      const other = await world.member(o.tenantId, 'Cajero turno 2', [
        'Sale:update',
      ]);
      const key = randomUUID();

      const res = await handover(
        o,
        { payments: [{ method: 'card_debit', amountCents: 700 }] },
        { key, token: other.token },
      );

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        saleId: o.saleId,
        deliveryStatus: 'DELIVERED',
        totalCents: 1000,
        paidCents: 1000,
        debtCents: 0,
        paymentStatus: 'PAID',
        paymentIds: [expect.any(String)],
      });
      const after = await writes(o);
      expect(after.sale).toMatchObject({
        status: 'CONFIRMED',
        deliveryStatus: 'DELIVERED',
        paidCents: 1000,
        debtCents: 0,
        paymentStatus: 'PAID',
      });
      expect(after.payments).toHaveLength(2);
      expect((await handoverSlots(o)).map((r) => r.status)).toEqual([
        'SUCCEEDED',
      ]);

      // Same key → stored payload; a new key on a delivered order → 200,
      // nothing applied (payments of a retry are ignored).
      const replay = await handover(
        o,
        { payments: [{ method: 'card_debit', amountCents: 700 }] },
        { key, token: other.token },
      );
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(res.body);
      const again = await handover(o, {
        payments: [{ method: 'cash', amountCents: 700 }],
      });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({
        deliveryStatus: 'DELIVERED',
        debtCents: 0,
        paymentIds: [],
      });
      expect((await writes(o)).payments).toHaveLength(2);
    });

    it('session-bound cash records the cash movement with the payment', async () => {
      const o = await chargedPickup();
      const before = (await writes(o)).movements.length;

      const res = await handover(o, {
        cashSessionId: o.sessionId,
        payments: [{ method: 'cash', amountCents: 700 }],
      });

      expect(res.status).toBe(200);
      const after = await writes(o);
      expect(after.movements.length).toBeGreaterThan(before);
      expect(after.sale.deliveryStatus).toBe('DELIVERED');
    });

    it('fully paid pickup hands over without payments', async () => {
      const o = await draft();
      await pickupOrder(o);
      await charge(o, { payments: [{ method: 'cash', amountCents: 1000 }] });

      const res = await handover(o, {});

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        deliveryStatus: 'DELIVERED',
        debtCents: 0,
        paymentIds: [],
      });
    });

    it('wrong method / not confirmed → 422 HANDOVER_NOT_ALLOWED {deliveryMethod, deliveryStatus}', async () => {
      const carrier = await draft();
      await selectOrder(carrier, 'CARRIER');
      await charge(carrier, {
        payments: [{ method: 'cash', amountCents: 4000 }],
      });
      const res = await handover(carrier, {});
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: 'HANDOVER_NOT_ALLOWED',
        details: { deliveryMethod: 'CARRIER', deliveryStatus: 'PENDING' },
      });

      const plain = await draft();
      await charge(plain, {
        payments: [{ method: 'cash', amountCents: 1000 }],
      });
      const counter = await handover(plain, {});
      expect(counter.status).toBe(422);
      expect(counter.body.details).toEqual({
        deliveryMethod: null,
        deliveryStatus: 'DELIVERED',
      });

      const stillDraft = await draft();
      await pickupOrder(stillDraft);
      const draftRes = await handover(stillDraft, {});
      expect(draftRes.status).toBe(422);
      expect(draftRes.body.code).toBe('HANDOVER_NOT_ALLOWED');
    });

    it('Idempotency-Key is required; overpaying is PAYMENT_EXCEEDS_DEBT; another tenant is 404', async () => {
      const o = await chargedPickup();

      const noKey = await handover(o, {}, { key: null });
      expect(noKey.status).toBe(400);
      expect(JSON.stringify(noKey.body)).toContain('IDEMPOTENCY_KEY_REQUIRED');

      const over = await handover(o, {
        payments: [{ method: 'card_debit', amountCents: 900 }],
      });
      expect(over.status).toBe(422);
      expect(over.body.error).toBe('PAYMENT_EXCEEDS_DEBT');

      const foreign = await draft();
      const res = await handover(o, {}, { token: foreign.member.token });
      expect(res.status).toBe(404);
      expect((await writes(o)).sale.deliveryStatus).toBe('PENDING');
    });
  });
  describe('§10.4 GET /sales/:id order block', () => {
    const detail = (o: Order, token = o.member.token) =>
      request(server())
        .get(`/sales/${o.saleId}`)
        .set('Authorization', `Bearer ${token}`);

    it('CARRIER: shipping from the selected option, audited adjustments with user names, totals coherent, collect_balance', async () => {
      const o = await draft();
      const quote = await selectOrder(o, 'CARRIER');
      await prisma.sale.update({
        where: { id: o.saleId },
        data: {
          shippingChargeCents: 2000,
          shippingInsuranceChargedToCustomer: true,
        },
      });
      await prisma.saleShippingChargeAdjustment.create({
        data: {
          tenantId: o.tenantId,
          saleId: o.saleId,
          kind: 'CHARGE',
          previousCents: 3000,
          newCents: 2000,
          computedCents: 3000,
          reason: 'Cliente frecuente',
          userId: o.member.userId,
        },
      });
      expect(
        (
          await charge(o, {
            payments: [{ method: 'cash', amountCents: 1000 }],
          })
        ).status,
      ).toBe(201);

      const res = await detail(o);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        subtotalCents: 1000,
        discountCents: 0,
        shippingChargeCents: 2000,
        fulfillmentMode: 'DELIVERY',
        totalCents: 3000,
        paidCents: 1000,
        debtCents: 2000,
        deliveryStatus: 'PENDING',
      });
      expect(res.body.order).toEqual({
        deliveryMethod: 'CARRIER',
        pickupBy: null,
        shippingAddressId: o.addressId,
        contact: {
          customerEmail: null,
          usesStoreEmail: true,
          storeEmailConfigured: false,
        },
        pickupLocation: null,
        shipping: {
          quoteId: quote.id,
          quoteExpiresAt: quote.expiresAt.toISOString(),
          selectedOptionId: 'opt_1',
          provider: 'ENVIOS_PERROS',
          carrier: 'Estafeta',
          service: 'Económica',
          etaDays: 3,
          costCents: 15000,
          creditCents: 12000,
          insuranceCostCents: 2500,
          insuranceChargedToCustomer: true,
          // T6 (L21) — the declared value of the selected quote.
          declaredValueCents: null,
          computedChargeCents: 3000,
          chargeCents: 2000,
          // T6 (§10.6) — the selected option's pickup rules.
          pickup: ESTAFETA_PICKUP,
          adjustments: [
            {
              kind: 'CHARGE',
              previousCents: 3000,
              newCents: 2000,
              reason: 'Cliente frecuente',
              userId: o.member.userId,
              userName: 'Cajera T3',
              createdAt: expect.any(String),
            },
          ],
          // shipping-support-policy / T2 — a quote without a snapshot.
          support: null,
          freeShippingRemainingCents: null,
        },
        shipments: [],
        actions: ['collect_balance'],
      });

      // T6 (§10.6) — a label of the selected service carries the option's
      // pickup rules (no pickup asked yet: status null).
      await prisma.shipment.create({
        data: {
          tenantId: o.tenantId,
          saleId: o.saleId,
          provider: 'ENVIOS_PERROS',
          carrier: 'Estafeta',
          service: 'Económica',
          status: 'PURCHASED',
          trackingNumber: `TN-${o.saleId.slice(0, 8)}`,
          quotedCostCents: 15000,
          labelFormat: 'thermal_4x6',
          cartaPorte: {},
          package: {},
          providerRef: {},
          purchasedAt: new Date(),
          createdByUserId: o.member.userId,
        },
      });
      const withLabel = await detail(o);
      expect(withLabel.body.order.shipping.pickup).toEqual(ESTAFETA_PICKUP);
      expect(withLabel.body.order.shipments[0].pickup).toEqual({
        status: null,
        date: null,
        windowFrom: null,
        windowTo: null,
        ref: null,
        rules: ESTAFETA_PICKUP,
      });
    });

    it('OWN_ROUTE: shipping from the own-route block (no provider)', async () => {
      const o = await draft();
      await selectOrder(o, 'OWN_ROUTE');
      await charge(o, { payments: [{ method: 'cash', amountCents: 1000 }] });

      const res = await detail(o);

      expect(res.body.order).toMatchObject({
        deliveryMethod: 'OWN_ROUTE',
        shipping: {
          selectedOptionId: 'own_route',
          provider: null,
          carrier: null,
          service: null,
          etaDays: null,
          costCents: 9000,
          creditCents: 9000,
          insuranceCostCents: null,
          insuranceChargedToCustomer: null,
          computedChargeCents: 0,
          chargeCents: 0,
          adjustments: [],
        },
        shipments: [],
        actions: [],
      });
    });

    it('STORE_PICKUP: pickupBy, no shipping; actions depend on state and the caller permissions', async () => {
      const o = await draft();
      await pickupOrder(o, '2026-12-10');
      await charge(o, { payments: [{ method: 'cash', amountCents: 300 }] });
      const reader = await world.member(o.tenantId, 'Solo lectura', [
        'Sale:read',
      ]);

      const res = await detail(o);
      expect(res.body.order).toMatchObject({
        deliveryMethod: 'STORE_PICKUP',
        pickupBy: '2026-12-10',
        shippingAddressId: null,
        shipping: null,
        shipments: [],
        actions: ['handover', 'collect_balance'],
      });
      // No shipping origin / hours configured: the bot's builder answers the
      // tenant name with no address and no hours.
      expect(res.body.order.pickupLocation).toEqual({
        name: 'Pedidos T3',
        address: null,
        hours: null,
        location: null,
      });
      const readOnly = await detail(o, reader.token);
      expect(readOnly.body.order.actions).toEqual([]);
    });

    // T3 verify D3 — audit user names resolve only for members of the tenant.
    it('an adjustment by a user outside the tenant shows userName null (no cross-tenant name)', async () => {
      const o = await draft();
      await selectOrder(o, 'CARRIER');
      const foreignTenant = await world.tenant('Otra tienda');
      const outsider = await world.member(foreignTenant, 'Ajeno', [
        'Sale:read',
      ]);
      for (const userId of [o.member.userId, outsider.userId]) {
        await prisma.saleShippingChargeAdjustment.create({
          data: {
            tenantId: o.tenantId,
            saleId: o.saleId,
            kind: 'CHARGE',
            previousCents: 3000,
            newCents: 3000,
            computedCents: 3000,
            reason: 'Auditoría',
            userId,
          },
        });
      }
      expect(
        (await charge(o, { payments: [{ method: 'cash', amountCents: 1000 }] }))
          .status,
      ).toBe(201);

      const res = await detail(o);

      expect(res.status).toBe(200);
      expect(
        (
          res.body.order.shipping.adjustments as Array<{
            userId: string;
            userName: string | null;
          }>
        ).map((a) => [a.userId, a.userName]),
      ).toEqual([
        [o.member.userId, 'Cajera T3'],
        [outsider.userId, null],
      ]);
    });

    it('a counter sale has order: null', async () => {
      const o = await draft();
      await charge(o, { payments: [{ method: 'cash', amountCents: 1000 }] });

      const res = await detail(o);

      expect(res.status).toBe(200);
      expect(res.body.order).toBeNull();
    });
  });

  describe('§10.3 GET /sales filters and row order', () => {
    /** Confirmed rows seeded directly in one tenant. */
    async function listWorld() {
      const o = await draft();
      const confirmed = async (
        data: Record<string, unknown>,
        debtCents = 0,
      ) => {
        const id = randomUUID();
        await prisma.sale.create({
          data: {
            id,
            tenantId: o.tenantId,
            userId: o.member.userId,
            customerId: o.customerId,
            status: 'CONFIRMED',
            confirmedAt: new Date(),
            folio: `A-202612-${id.slice(0, 6)}`,
            totalCents: 1000,
            paidCents: 1000 - debtCents,
            debtCents,
            paymentStatus: debtCents > 0 ? 'PARTIAL' : 'PAID',
            ...data,
          },
        });
        return id;
      };
      const ids = {
        plain: await confirmed({}),
        carrier: await confirmed({
          deliveryMethod: 'CARRIER',
          fulfillmentMode: 'DELIVERY',
          deliveryStatus: 'PENDING',
        }),
        ownRoute: await confirmed({
          deliveryMethod: 'OWN_ROUTE',
          fulfillmentMode: 'DELIVERY',
          deliveryStatus: 'PENDING',
        }),
        overdue: await confirmed(
          {
            deliveryMethod: 'STORE_PICKUP',
            fulfillmentMode: 'PICKUP',
            deliveryStatus: 'PENDING',
            pickupBy: new Date('2020-01-01T00:00:00.000Z'),
          },
          400,
        ),
        future: await confirmed({
          deliveryMethod: 'STORE_PICKUP',
          fulfillmentMode: 'PICKUP',
          deliveryStatus: 'PENDING',
          pickupBy: new Date('2099-01-01T00:00:00.000Z'),
        }),
        deliveredOverdue: await confirmed({
          deliveryMethod: 'STORE_PICKUP',
          fulfillmentMode: 'PICKUP',
          deliveryStatus: 'DELIVERED',
          pickupBy: new Date('2020-01-01T00:00:00.000Z'),
        }),
      };
      const list = (query: string) =>
        request(server())
          .get(`/sales?limit=100&${query}`)
          .set('Authorization', `Bearer ${o.member.token}`);
      const idsOf = (res: request.Response) =>
        (res.body.data as Array<{ id: string }>).map((r) => r.id).sort();
      return { o, ids, list, idsOf };
    }

    it('deliveryMethod (single, repeatable, ANY), pickupOverdue, shipmentStatus=NONE; existing keys unchanged', async () => {
      const { ids, list, idsOf } = await listWorld();
      const sorted = (...values: string[]) => [...values].sort();

      expect(idsOf(await list('deliveryMethod=STORE_PICKUP'))).toEqual(
        sorted(ids.overdue, ids.future, ids.deliveredOverdue),
      );
      expect(
        idsOf(await list('deliveryMethod=CARRIER&deliveryMethod=OWN_ROUTE')),
      ).toEqual(sorted(ids.carrier, ids.ownRoute));
      expect(idsOf(await list('deliveryMethod=ANY'))).toEqual(
        sorted(
          ids.carrier,
          ids.ownRoute,
          ids.overdue,
          ids.future,
          ids.deliveredOverdue,
        ),
      );
      expect(idsOf(await list('pickupOverdue=true'))).toEqual([ids.overdue]);
      expect(
        idsOf(await list('deliveryMethod=STORE_PICKUP&pickupOverdue=true')),
      ).toEqual([ids.overdue]);
      expect(idsOf(await list('shipmentStatus=NONE'))).toEqual([ids.carrier]);
      expect(
        idsOf(await list('deliveryMethod=ANY&deliveryStatus=DELIVERED')),
      ).toEqual([ids.deliveredOverdue]);
      // The six confirmed rows (the draft of `draft()` is not listed).
      expect(idsOf(await list(''))).toHaveLength(6);
    });

    it('row field order: null for counter sales; method, pickupBy, openDebtCents, shipment null and actions', async () => {
      const { ids, list } = await listWorld();

      const res = await list('');
      const byId = new Map(
        (res.body.data as Array<{ id: string; order: unknown }>).map((r) => [
          r.id,
          r.order,
        ]),
      );
      expect(byId.get(ids.plain)).toBeNull();
      expect(byId.get(ids.overdue)).toEqual({
        deliveryMethod: 'STORE_PICKUP',
        pickupBy: '2020-01-01',
        openDebtCents: 400,
        shipment: null,
        actions: ['handover', 'collect_balance'],
      });
      expect(byId.get(ids.carrier)).toEqual({
        deliveryMethod: 'CARRIER',
        pickupBy: null,
        openDebtCents: 0,
        shipment: null,
        actions: [],
      });
    });

    it('T4: shipment states drive the row shipment, shipmentStatus filters, detail shipments and actions', async () => {
      const { o, ids, list, idsOf } = await listWorld();
      const confirmedCarrier = async () => {
        const id = randomUUID();
        await prisma.sale.create({
          data: {
            id,
            tenantId: o.tenantId,
            userId: o.member.userId,
            customerId: o.customerId,
            status: 'CONFIRMED',
            confirmedAt: new Date(),
            folio: `A-202612-${id.slice(0, 6)}`,
            totalCents: 1000,
            paidCents: 1000,
            paymentStatus: 'PAID',
            deliveryMethod: 'CARRIER',
            fulfillmentMode: 'DELIVERY',
            deliveryStatus: 'PENDING',
          },
        });
        return id;
      };
      const shipment = (
        saleId: string,
        status:
          | 'PURCHASING'
          | 'PURCHASE_UNKNOWN'
          | 'PURCHASED'
          | 'DELIVERED'
          | 'CANCELLED'
          | 'FAILED',
        createdAt: Date,
      ) =>
        prisma.shipment.create({
          data: {
            tenantId: o.tenantId,
            saleId,
            provider: 'ENVIOS_PERROS',
            carrier: 'Estafeta',
            service: 'Económica',
            status,
            trackingNumber: [
              'PURCHASING',
              'PURCHASE_UNKNOWN',
              'FAILED',
            ].includes(status)
              ? null
              : `TN-${saleId.slice(0, 8)}-${status}`,
            quotedCostCents: 15000,
            labelFormat: 'thermal_4x6',
            cartaPorte: {},
            package: {},
            providerRef: {},
            createdByUserId: o.member.userId,
            createdAt,
          },
        });
      const t = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      const s = {
        purchased: await confirmedCarrier(),
        unknown: await confirmedCarrier(),
        purchasing: await confirmedCarrier(),
        delivered: await confirmedCarrier(),
        cancelled: await confirmedCarrier(),
      };
      // A failed attempt first, then the bought label (newest = current).
      await shipment(s.purchased, 'FAILED', t(5));
      const bought = await shipment(s.purchased, 'PURCHASED', t(4));
      await prisma.shipmentTrackingEvent.create({
        data: {
          tenantId: o.tenantId,
          shipmentId: bought.id,
          occurredAt: t(4),
          status: 'PURCHASED',
          description: 'Guía generada',
          source: 'SYSTEM',
          dedupeHash: 'it-1',
        },
      });
      await shipment(s.unknown, 'PURCHASE_UNKNOWN', t(3));
      await shipment(s.purchasing, 'PURCHASING', t(0));
      await shipment(s.delivered, 'DELIVERED', t(2));
      await shipment(s.cancelled, 'CANCELLED', t(1));
      const sorted = (...values: string[]) => [...values].sort();

      // NONE = no ACTIVE shipment (none, or only cancelled / failed).
      expect(idsOf(await list('shipmentStatus=NONE'))).toEqual(
        sorted(ids.carrier, s.cancelled),
      );
      expect(idsOf(await list('shipmentStatus=ACTIVE'))).toEqual([s.purchased]);
      expect(idsOf(await list('shipmentStatus=PURCHASE_UNKNOWN'))).toEqual([
        s.unknown,
      ]);
      expect(idsOf(await list('shipmentStatus=PURCHASING'))).toEqual([
        s.purchasing,
      ]);
      expect(idsOf(await list('shipmentStatus=DELIVERED'))).toEqual([
        s.delivered,
      ]);
      expect(idsOf(await list('shipmentStatus=CANCELLED'))).toEqual([
        s.cancelled,
      ]);
      expect(
        idsOf(await list('shipmentStatus=PURCHASING,PURCHASE_UNKNOWN')),
      ).toEqual(sorted(s.purchasing, s.unknown));

      // Row: the current shipment summary; actions need Shipment grants.
      const manager = await world.member(o.tenantId, 'Gerente T4', [
        'Sale:read',
        'Sale:update',
        'Shipment:read',
        'Shipment:create',
        'Shipment:manage',
      ]);
      const rows = await request(server())
        .get('/sales?limit=100&deliveryMethod=CARRIER')
        .set('Authorization', `Bearer ${manager.token}`);
      const byId = new Map(
        (
          rows.body.data as Array<{
            id: string;
            order: { shipment: unknown; actions: string[] };
          }>
        ).map((r) => [r.id, r.order]),
      );
      expect(byId.get(s.purchased)).toEqual({
        deliveryMethod: 'CARRIER',
        pickupBy: null,
        openDebtCents: 0,
        shipment: {
          id: bought.id,
          status: 'PURCHASED',
          provider: 'ENVIOS_PERROS',
          carrier: 'Estafeta',
          trackingNumber: bought.trackingNumber,
          lastEvent: {
            status: 'PURCHASED',
            description: 'Guía generada',
            occurredAt: expect.any(String),
          },
          // T6 (FE) — never pulled yet.
          lastTrackedAt: null,
        },
        // T6 — manage:Shipment implies create / delete: pickup + cancel.
        actions: [
          'reprint_label',
          'refresh_tracking',
          'request_pickup',
          'cancel_label',
        ],
      });
      expect(byId.get(ids.carrier)?.actions).toEqual(['buy_label']);
      expect(byId.get(s.cancelled)?.actions).toEqual(['buy_label']);
      expect(byId.get(s.unknown)?.actions).toEqual(['reconcile']);
      expect(byId.get(s.purchasing)?.actions).toEqual([]);

      // Detail: every shipment newest first, with labelUrl and events.
      const detail = await request(server())
        .get(`/sales/${s.purchased}`)
        .set('Authorization', `Bearer ${manager.token}`);
      expect(detail.status).toBe(200);
      expect(detail.body.order.shipments).toEqual([
        expect.objectContaining({
          id: bought.id,
          status: 'PURCHASED',
          labelUrl: `/shipments/${bought.id}/label`,
          events: [
            expect.objectContaining({ status: 'PURCHASED', source: 'SYSTEM' }),
          ],
        }),
        expect.objectContaining({
          status: 'FAILED',
          labelUrl: null,
          events: [],
        }),
      ]);
      expect(detail.body.order.actions).toEqual([
        'reprint_label',
        'refresh_tracking',
        'request_pickup',
        'cancel_label',
      ]);
      // T6 (FE) — lastTrackedAt on every embedded shipment.
      expect(detail.body.order.shipments[0].lastTrackedAt).toBeNull();
      // T6 (§10.6) — no POS quote / selection: no pickup rules to show.
      expect(detail.body.order.shipments[0].pickup).toBeNull();
      // Nothing tracked yet (no provider event ingested): still PENDING.
      expect(detail.body.deliveryStatus).toBe('PENDING');
    });

    it('unsupported values are 400 (slice 4 accepts every contract shipmentStatus)', async () => {
      const { list } = await listWorld();

      expect((await list('shipmentStatus=ACTIVE')).status).toBe(200);
      expect((await list('shipmentStatus=LOST')).status).toBe(400);
      expect((await list('deliveryMethod=TELEPORT')).status).toBe(400);
      expect((await list('pickupOverdue=maybe')).status).toBe(400);
    });
  });

  describe('order balance collection (POST /sales/:id/payments)', () => {
    it('any cashier may collect the balance of an order; a counter sale keeps the owner rule', async () => {
      const o = await draft();
      await pickupOrder(o);
      await charge(o, { payments: [{ method: 'cash', amountCents: 300 }] });
      const other = await world.member(o.tenantId, 'Cajero turno 2', [
        'Sale:update',
      ]);
      const pay = (saleId: string) =>
        request(server())
          .post(`/sales/${saleId}/payments`)
          .set('Authorization', `Bearer ${other.token}`)
          .set('idempotency-key', randomUUID())
          .send({ payments: [{ method: 'card_debit', amountCents: 200 }] });

      const res = await pay(o.saleId);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ paidCents: 500, debtCents: 500 });

      // A counter sale of the same tenant (owned by the first cashier) keeps
      // the owner rule: another cashier gets 404.
      const counterId = randomUUID();
      await prisma.sale.create({
        data: {
          id: counterId,
          tenantId: o.tenantId,
          userId: o.member.userId,
          customerId: o.customerId,
          status: 'CONFIRMED',
          confirmedAt: new Date(),
          totalCents: 1000,
          paidCents: 0,
          debtCents: 1000,
          paymentStatus: 'CREDIT',
        },
      });
      const counter = await pay(counterId);
      expect(counter.status).toBe(404);
    });

    // T3 verify D2 — the relaxed owner rule must not reveal another
    // cashier's order draft or a canceled order: same 404 as before T3.
    it("another cashier gets 404 SALE_NOT_FOUND on someone's order draft or canceled order", async () => {
      const o = await draft();
      await pickupOrder(o);
      const other = await world.member(o.tenantId, 'Cajero turno 2', [
        'Sale:update',
      ]);
      const pay = (saleId: string) =>
        request(server())
          .post(`/sales/${saleId}/payments`)
          .set('Authorization', `Bearer ${other.token}`)
          .set('idempotency-key', randomUUID())
          .send({ payments: [{ method: 'card_debit', amountCents: 200 }] });

      const onDraft = await pay(o.saleId);
      expect(onDraft.status).toBe(404);
      expect(onDraft.body).toMatchObject({ error: 'SALE_NOT_FOUND' });

      const canceledId = randomUUID();
      await prisma.sale.create({
        data: {
          id: canceledId,
          tenantId: o.tenantId,
          userId: o.member.userId,
          customerId: o.customerId,
          status: 'CANCELED',
          confirmedAt: new Date(),
          totalCents: 1000,
          paidCents: 0,
          debtCents: 1000,
          paymentStatus: 'CREDIT',
          deliveryMethod: 'STORE_PICKUP',
          fulfillmentMode: 'PICKUP',
          deliveryStatus: 'PENDING',
        },
      });
      const onCanceled = await pay(canceledId);
      expect(onCanceled.status).toBe(404);
      expect(onCanceled.body).toMatchObject({ error: 'SALE_NOT_FOUND' });
      expect(
        await prisma.salePayment.count({
          where: { saleId: { in: [o.saleId, canceledId] } },
        }),
      ).toBe(0);
    });
  });

  // T3 verify D1 — the L13 colonia correction: the cashier corrects the
  // CustomerAddress and re-quotes (without re-sending the fulfillment); the
  // quote refreshes the draft copy, so the charge binding matches.
  describe('address correction → re-quote → charge (T3 verify D1)', () => {
    it('a corrected CustomerAddress neighborhood reaches the new quote and the charge succeeds (201)', async () => {
      const o = await draft();
      await prisma.productPackaging.create({
        data: {
          productId: o.productId,
          tenantId: o.tenantId,
          weightG: 450,
          lengthCm: 20,
          widthCm: 12,
          heightCm: 8,
        },
      });
      await prisma.shippingBox.create({
        data: {
          tenantId: o.tenantId,
          name: 'Caja mediana',
          innerLengthCm: 40,
          innerWidthCm: 30,
          innerHeightCm: 30,
          weightG: 300,
          maxContentWeightG: 20000,
        },
      });
      await prisma.shippingOrigin.create({
        data: {
          tenantId: o.tenantId,
          addressLine1: 'Av. Juárez 123',
          neighborhood: 'Centro',
          municipality: 'Cuauhtémoc',
          state: 'Ciudad de México',
          postalCode: '06000',
          contactPhone: '5512345678',
        },
      });
      enviosPerros.mockReset().mockResolvedValue([
        {
          carrier: 'Estafeta',
          service: 'Económica',
          etaDays: 3,
          costCents: 15000,
          insuranceCostCents: null,
          validUntil: null,
          pickupAvailable: true,
          pickupRequiredAtPurchase: false,
          providerRef: { courier: 'Estafeta', service: 'Económica' },
        },
      ]);
      const auth = { Authorization: `Bearer ${o.member.token}` };
      const quoteAndSelect = async () => {
        const q = await request(server())
          .post(`/sales/${o.saleId}/shipping-quotes`)
          .set(auth)
          .send({});
        expect(q.status).toBe(201);
        const sel = await request(server())
          .put(`/sales/${o.saleId}/shipping-selection`)
          .set(auth)
          .send({ quoteId: q.body.quoteId, optionId: 'opt_1' });
        expect(sel.status).toBe(200);
        return q.body as { quoteId: string };
      };

      const f = await request(server())
        .put(`/sales/${o.saleId}/fulfillment`)
        .set(auth)
        .send({ method: 'CARRIER' });
      expect(f.status).toBe(200);
      await quoteAndSelect();

      // The cashier corrects the colonia on the customer address (L13).
      const corrected = 'Providencia 2a Secc';
      await prisma.customerAddress.update({
        where: { id: o.addressId },
        data: { neighborhood: corrected },
      });

      await quoteAndSelect();
      expect(enviosPerros).toHaveBeenCalledTimes(2);
      expect(enviosPerros.mock.calls[1][0].destination.neighborhood).toBe(
        corrected,
      );
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: o.saleId },
      });
      expect(sale.shippingNeighborhood).toBe(corrected);
      const latest = await prisma.shippingQuote.findUniqueOrThrow({
        where: { id: sale.shippingQuoteRecordId! },
      });
      expect(latest.destination).toMatchObject({
        neighborhood: corrected,
        shippingAddressId: o.addressId,
      });

      const res = await charge(o, {
        payments: [{ method: 'cash', amountCents: 1000 }],
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        deliveryMethod: 'CARRIER',
        deliveryStatus: 'PENDING',
      });
      expect((await writes(o)).sale).toMatchObject({
        status: 'CONFIRMED',
        shippingNeighborhood: corrected,
        shippingQuoteRecordId: latest.id,
      });
    });
  });

  describe('deleting a draft with a selected POS quote (L11)', () => {
    it('DELETE /sales/drafts/:id removes the draft, its POS quotes and adjustments', async () => {
      const o = await draft();
      const quote = await selectOrder(o, 'CARRIER');
      await prisma.saleShippingChargeAdjustment.create({
        data: {
          tenantId: o.tenantId,
          saleId: o.saleId,
          kind: 'CHARGE',
          previousCents: 3000,
          newCents: 2000,
          computedCents: 3000,
          reason: 'Cliente frecuente',
          userId: o.member.userId,
        },
      });

      const res = await request(server())
        .delete(`/sales/drafts/${o.saleId}`)
        .set('Authorization', `Bearer ${o.member.token}`);

      expect(res.status).toBeLessThan(300);
      expect(
        await prisma.sale.findUnique({ where: { id: o.saleId } }),
      ).toBeNull();
      expect(
        await prisma.shippingQuote.findUnique({ where: { id: quote.id } }),
      ).toBeNull();
      expect(
        await prisma.saleShippingChargeAdjustment.count({
          where: { saleId: o.saleId },
        }),
      ).toBe(0);
    });
  });
  describe('draft reads restore order mode (GET /sales/drafts[/:id])', () => {
    const getDraft = (o: Order, token = o.member.token) =>
      request(server())
        .get(`/sales/drafts/${o.saleId}`)
        .set('Authorization', `Bearer ${token}`);
    const listDrafts = (o: Order) =>
      request(server())
        .get('/sales/drafts')
        .set('Authorization', `Bearer ${o.member.token}`);

    it('CARRIER draft: totalCents = merchandise + shipping, merchandiseTotalCents, and the order block with the current selection', async () => {
      const o = await draft();
      const quote = await selectOrder(o, 'CARRIER');
      await prisma.sale.update({
        where: { id: o.saleId },
        data: { shippingInsuranceChargedToCustomer: true },
      });

      const one = await getDraft(o);

      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({
        id: o.saleId,
        status: 'DRAFT',
        merchandiseTotalCents: 1000,
        shippingChargeCents: 3000,
        totalCents: 4000,
      });
      expect(one.body.order).toEqual({
        deliveryMethod: 'CARRIER',
        pickupBy: null,
        shippingAddressId: o.addressId,
        contact: {
          customerEmail: null,
          usesStoreEmail: true,
          storeEmailConfigured: false,
        },
        pickupLocation: null,
        shipping: expect.objectContaining({
          quoteId: quote.id,
          quoteExpiresAt: quote.expiresAt.toISOString(),
          selectedOptionId: 'opt_1',
          insuranceChargedToCustomer: true,
          computedChargeCents: 3000,
          chargeCents: 3000,
        }),
        shipments: [],
        actions: [],
      });

      const list = await listDrafts(o);
      expect(list.status).toBe(200);
      const row = (list.body as Array<{ id: string }>).find(
        (r) => r.id === o.saleId,
      );
      expect(row).toMatchObject({
        merchandiseTotalCents: 1000,
        shippingChargeCents: 3000,
        totalCents: 4000,
        order: one.body.order,
      });
    });

    it('shipping-support-policy T2: order.shipping.support and freeShippingRemainingCents from the selected option snapshot (draft and detail reads)', async () => {
      const o = await draft();
      const quote = await selectOrder(o, 'CARRIER');
      const supportSnapshot = {
        supportPolicyId: randomUUID(),
        supportPolicyVersion: 2,
        supportBreakdown: {
          breakdown: [
            { type: 'PER_PIECE', amountCents: 0, applies: true },
            { type: 'FREE_FROM_TOTAL', amountCents: 0, applies: true },
          ],
          winningRule: null,
          cappedBy: null,
          freeShippingRemainingCents: 149000,
        },
      };
      const options = quote.options as Array<Record<string, unknown>>;
      await prisma.shippingQuote.update({
        where: { id: quote.id },
        data: { options: [{ ...options[0], ...supportSnapshot }] },
      });
      const support = {
        policyVersion: 2,
        breakdown: supportSnapshot.supportBreakdown.breakdown,
        winningRule: null,
        cappedBy: null,
        freeShippingRemainingCents: 149000,
      };

      const one = await getDraft(o);
      expect(one.status).toBe(200);
      expect(one.body.order.shipping).toMatchObject({
        selectedOptionId: 'opt_1',
        support,
        freeShippingRemainingCents: 149000,
      });
      // GET /sales/:id reads charged sales: charge the order first.
      expect(
        (await charge(o, { payments: [{ method: 'cash', amountCents: 1000 }] }))
          .status,
      ).toBe(201);
      const res = await request(server())
        .get(`/sales/${o.saleId}`)
        .set('Authorization', `Bearer ${o.member.token}`);
      expect(res.status).toBe(200);
      expect(res.body.order.shipping).toMatchObject({
        support,
        freeShippingRemainingCents: 149000,
      });
    });

    it('a plain draft keeps its totalCents (shipping 0) and has order: null', async () => {
      const o = await draft();

      const one = await getDraft(o);

      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({
        totalCents: 1000,
        merchandiseTotalCents: 1000,
        shippingChargeCents: 0,
        order: null,
      });
      const list = await listDrafts(o);
      expect(list.body[0]).toMatchObject({
        totalCents: 1000,
        merchandiseTotalCents: 1000,
        shippingChargeCents: 0,
        order: null,
      });
    });

    it('STORE_PICKUP draft: contact (customer email vs store email) and the pickup location of the bot builder', async () => {
      const o = await draft();
      await pickupOrder(o, '2026-12-10');
      await prisma.customer.update({
        where: { id: o.customerId },
        data: { email: 'ana@example.mx' },
      });
      await prisma.shippingOrigin.create({
        data: {
          tenantId: o.tenantId,
          addressLine1: 'Av. Juárez 123',
          neighborhood: 'Centro',
          municipality: 'Cuauhtémoc',
          state: 'Ciudad de México',
          postalCode: '06000',
          contactPhone: '5512345678',
          contactEmail: 'tienda@example.mx',
        },
      });
      await prisma.tenantOpeningHours.create({
        data: {
          tenantId: o.tenantId,
          timeZone: 'America/Mexico_City',
          days: [
            'MONDAY',
            'TUESDAY',
            'WEDNESDAY',
            'THURSDAY',
            'FRIDAY',
            'SATURDAY',
            'SUNDAY',
          ].map((day) => ({
            day,
            ranges: day === 'SUNDAY' ? [] : [{ open: '09:00', close: '18:00' }],
          })),
        },
      });

      const res = await getDraft(o);

      expect(res.body.order).toMatchObject({
        deliveryMethod: 'STORE_PICKUP',
        pickupBy: '2026-12-10',
        shippingAddressId: null,
        contact: {
          customerEmail: 'ana@example.mx',
          usesStoreEmail: false,
          storeEmailConfigured: true,
        },
        shipping: null,
        actions: [],
      });
      expect(res.body.order.pickupLocation).toMatchObject({
        name: 'Pedidos T3',
        address: {
          addressLine1: 'Av. Juárez 123',
          postalCode: '06000',
          formatted:
            'Av. Juárez 123, Centro, Cuauhtémoc, Ciudad de México, C.P. 06000',
        },
        hours: {
          timeZone: 'America/Mexico_City',
          summary: expect.any(String),
        },
        location: null,
      });
      expect(res.body).toMatchObject({
        totalCents: 1000,
        shippingChargeCents: 0,
      });
    });

    it("another cashier's draft is 404 SALE_NOT_FOUND; a confirmed sale is not a draft (404)", async () => {
      const o = await draft();
      const other = await world.member(o.tenantId, 'Otra cajera', [
        'Sale:read',
      ]);

      const foreign = await getDraft(o, other.token);
      expect(foreign.status).toBe(404);

      await charge(o, { payments: [{ method: 'cash', amountCents: 1000 }] });
      expect((await getDraft(o)).status).toBe(404);
    });
  });
});
