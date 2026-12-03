/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment */
/**
 * pos-orders-shipping L18 (owner, 2026-12-02: «Re-cotizar y elegir otra
 * tarifa sin cambiar el cobro») — a CONFIRMED carrier order whose chosen
 * service is no longer offered re-quotes, re-selects and buys its label,
 * against REAL PostgreSQL through the real JWT → TenantContext →
 * Permissions chain, the real order + shipment stores and the migration
 * (OPTION_CHANGE enum value). The provider is a FAKE: nothing is bought.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import { normalizeTestDatabaseUrl } from '../../../test/integration/setup/test-database-url';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../auth/infrastructure/strategies/jwt.strategy';
import { DELIVERY_ZONE_REPOSITORY } from '../../delivery-zones/domain/delivery-zone.repository';
import { PrismaDeliveryZoneRepository } from '../../delivery-zones/infrastructure/prisma-delivery-zone.repository';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { ProductPackagingService } from '../../shipping/packaging/application/product-packaging.service';
import { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import {
  SHIPPING_LABEL_PROVIDERS,
  SHIPPING_LABEL_PURCHASERS,
  type ProviderRate,
  type PurchasedLabel,
  type PurchaseRequest,
  type ShippingLabelPurchaser,
} from '../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { POS_QUOTE_OPTIONS } from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import { DEFAULT_SHIPPING_CREDIT_RULE } from '../../shipping/quotes/domain/shipping-credit';
import { SHIPPING_QUOTES_CONFIG } from '../../shipping/quotes/shipping-quotes.config';
import { ShippingSupportPolicyService } from '../../shipping/support/application/shipping-support-policy.service';
import { SALE_REPOSITORY } from '../domain/sale.repository';
import { PrismaSaleRepository } from '../infrastructure/prisma-sale.repository';
import { PosOrderShippingController } from './pos-order-shipping.controller';
import {
  POS_ORDER_CLOCK,
  PosOrderShippingService,
} from './pos-order-shipping.service';
import { POS_ORDER_STORE, PrismaPosOrderStore } from './pos-order.store';
import {
  SaleShipmentsController,
  ShipmentsController,
} from './shipments/pos-shipment.controller';
import {
  PosShipmentService,
  SHIPMENT_CLOCK,
  SHIPMENT_FILE_STORAGE,
} from './shipments/pos-shipment.service';
import {
  PrismaShipmentStore,
  SHIPMENT_STORE,
} from './shipments/shipment.store';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'pos-order-reselection-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});
const PDF = Buffer.from('%PDF-1.4 reselection label');

const DEST = {
  zipCode: '44630',
  state: 'Jalisco',
  municipality: 'Guadalajara',
  neighborhood: 'Providencia 1a Secc',
};

/** Cashier: edits orders AND buys labels (create:Shipment). */
const SHIPPER: [string, string][] = [
  ['Sale', 'update'],
  ['Shipment', 'read'],
  ['Shipment', 'create'],
];
/** Edits drafts but cannot buy labels. */
const EDITOR: [string, string][] = [
  ['Sale', 'update'],
  ['Shipment', 'read'],
];

function rate(partial: Partial<ProviderRate> = {}): ProviderRate {
  return {
    carrier: 'Estafeta',
    service: 'Económica',
    etaDays: 3,
    costCents: 15000,
    insuranceCostCents: 2500,
    validUntil: null,
    pickupAvailable: true,
    pickupRequiredAtPurchase: false,
    providerRef: {
      courier: 'Estafeta',
      service: 'Económica',
      neighborhood: DEST.neighborhood,
    },
    ...partial,
  };
}

const DHL = rate({
  carrier: 'DHL',
  service: 'Express',
  costCents: 18000,
  etaDays: 1,
  insuranceCostCents: 3000,
  providerRef: { courier: 'DHL', service: 'Express' },
});

describeDb(
  'L18 — re-selection on a confirmed carrier order (PostgreSQL)',
  () => {
    let db: PrismaClient;
    let app: INestApplication;
    const tenants: string[] = [];
    const users: string[] = [];

    const quoteAll = jest.fn<Promise<ProviderRate[]>, [unknown, AbortSignal]>();
    const purchase = jest.fn<Promise<PurchasedLabel>, [PurchaseRequest]>();
    const provider: ShippingLabelPurchaser = {
      provider: 'ENVIOS_PERROS',
      baseUrl: 'https://staging-app.enviosperros.com/api',
      labelFormats: { purchase: ['thermal_4x6', 'letter'], reprint: 'any' },
      requiredCartaPorte: [],
      supportsInsurance: true,
      supportsPickupAtPurchase: false,
      assertPurchaseAllowed: () => undefined,
      quoteAll: (r, s) => quoteAll(r, s),
      purchase: (r) => purchase(r),
      findPurchase: () => Promise.resolve({ kind: 'unknown' }),
      downloadLabel: () => Promise.resolve(PDF),
      downloadPolicy: null,
    };

    beforeAll(async () => {
      normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[pos-reselection]');
      db = new PrismaClient();
      const moduleRef = await Test.createTestingModule({
        imports: [
          PassportModule.register({ defaultStrategy: 'jwt' }),
          ClsModule.forRoot({ global: true, middleware: { mount: true } }),
          DatabaseModule,
        ],
        controllers: [
          PosOrderShippingController,
          SaleShipmentsController,
          ShipmentsController,
        ],
        providers: [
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
          ProductPackagingService,
          ShippingSettingsService,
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
          { provide: SHIPPING_LABEL_PROVIDERS, useValue: [provider] },
          { provide: SHIPPING_LABEL_PURCHASERS, useValue: [provider] },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          {
            provide: POS_QUOTE_OPTIONS,
            useValue: {
              providerTimeoutMs: 2000,
              nodeEnv: 'test',
              allowProductionReads: null,
            },
          },
          PosShipmentService,
          { provide: SHIPMENT_STORE, useClass: PrismaShipmentStore },
          { provide: SHIPMENT_CLOCK, useValue: () => new Date() },
          {
            provide: SHIPMENT_FILE_STORAGE,
            useValue: {
              putPrivate: () => Promise.resolve(),
              getPrivate: () => Promise.resolve(null),
              delete: () => Promise.resolve(),
              remove: () => Promise.resolve(),
            },
          },
          JwtStrategy,
          JwtAuthGuard,
          TenantContextGuard,
          PermissionsGuard,
          CaslAbilityFactory,
          {
            provide: ConfigService,
            useValue: { getOrThrow: () => SECRET, get: () => SECRET },
          },
        ],
      }).compile();
      app = moduleRef.createNestApplication();
      app.useGlobalPipes(createAppValidationPipe());
      app.useGlobalFilters(
        new DomainExceptionFilter(),
        new PrismaExceptionFilter(),
      );
      await app.init();
    });

    afterAll(async () => {
      await app?.close();
      if (db) {
        await db.tenant.deleteMany({ where: { id: { in: tenants } } });
        await db.user.deleteMany({ where: { id: { in: users } } });
        await db.$disconnect();
      }
    });

    beforeEach(() => {
      quoteAll.mockReset().mockResolvedValue([rate()]);
      purchase.mockReset().mockResolvedValue({
        providerShipmentId: 'TN-L18',
        trackingNumber: 'TN-L18',
        trackingUrl: null,
        costCents: 18000,
        insuranceCostCents: null,
        policyNumber: null,
      });
    });

    const http = () => request(app.getHttpServer() as Server);

    async function seedUser(tenantId: string, grants: [string, string][]) {
      const userId = randomUUID();
      users.push(userId);
      await db.user.create({
        data: {
          id: userId,
          email: `${userId}@reselection.invalid`,
          name: 'Cajero',
          hashedPassword: 'not-a-login-hash',
        },
      });
      const role = await db.role.create({
        data: { tenantId, name: `Reselection ${userId}` },
      });
      for (const [subject, action] of grants) {
        const permission = await db.permission.upsert({
          where: { subject_action: { subject, action } },
          create: { subject, action },
          update: {},
        });
        await db.rolePermission.create({
          data: { roleId: role.id, permissionId: permission.id },
        });
      }
      await db.tenantMembership.create({
        data: { tenantId, userId, roleId: role.id },
      });
      const token = jwt.sign({
        sub: userId,
        email: `${userId}@reselection.invalid`,
        tenantId,
        tenantSlug: `rsl-${tenantId}`,
        isSuperAdmin: false,
      });
      return {
        userId,
        auth: { Authorization: `Bearer ${token}` } as Record<string, string>,
      };
    }

    type Auth = Record<string, string>;
    const fulfillment = (saleId: string, auth: Auth, body: object) =>
      http().put(`/sales/${saleId}/fulfillment`).set(auth).send(body);
    const quote = (saleId: string, auth: Auth, body: object = {}) =>
      http().post(`/sales/${saleId}/shipping-quotes`).set(auth).send(body);
    const select = (saleId: string, auth: Auth, body: object) =>
      http().put(`/sales/${saleId}/shipping-selection`).set(auth).send(body);
    const buy = (saleId: string, auth: Auth, key: string, body: object) =>
      http()
        .post(`/sales/${saleId}/shipments`)
        .set(auth)
        .set('Idempotency-Key', key)
        .send(body);

    /**
     * A draft carried through fulfillment → quote → selection of Estafeta
     * Económica (cost 15000) and then charged (CONFIRMED, fully paid).
     */
    async function confirmedOrder() {
      const tenantId = randomUUID();
      tenants.push(tenantId);
      await db.tenant.create({
        data: { id: tenantId, name: 'Reselection IT', slug: `rsl-${tenantId}` },
      });
      const shipper = await seedUser(tenantId, SHIPPER);
      const editor = await seedUser(tenantId, EDITOR);
      const productId = randomUUID();
      await db.product.create({
        data: { id: productId, tenantId, name: 'Croquetas', useStock: false },
      });
      await db.productPackaging.create({
        data: {
          productId,
          tenantId,
          weightG: 450,
          lengthCm: 20,
          widthCm: 12,
          heightCm: 8,
        },
      });
      await db.shippingBox.create({
        data: {
          tenantId,
          name: 'Caja mediana',
          innerLengthCm: 40,
          innerWidthCm: 30,
          innerHeightCm: 30,
          weightG: 300,
          maxContentWeightG: 20000,
        },
      });
      await db.shippingOrigin.create({
        data: {
          tenantId,
          addressLine1: 'Av. Juárez 123',
          neighborhood: 'Centro',
          municipality: 'Cuauhtémoc',
          state: 'Ciudad de México',
          postalCode: '06000',
          contactPhone: '5512345678',
          contactEmail: 'tienda@example.com',
        },
      });
      await db.deliveryZone.create({
        data: {
          tenantId,
          zipCode: DEST.zipCode,
          type: 'CARRIER_ONLY',
          isActive: true,
          approvedById: randomUUID(),
          approvedByDisplayName: 'Gerente',
          approvedAt: new Date(),
        },
      });
      const customerId = randomUUID();
      await db.customer.create({
        data: { id: customerId, tenantId, firstName: 'Ana' },
      });
      const address = await db.customerAddress.create({
        data: {
          tenantId,
          customerId,
          street: 'Calle 1',
          exteriorNumber: '10',
          ...DEST,
        },
      });
      const saleId = randomUUID();
      await db.sale.create({
        data: {
          id: saleId,
          tenantId,
          userId: shipper.userId,
          customerId,
          status: 'DRAFT',
          items: {
            create: [
              {
                tenantId,
                productId,
                productName: 'Croquetas',
                quantity: 2,
                unitPriceCents: 60000,
              },
            ],
          },
        },
      });
      await fulfillment(saleId, shipper.auth, { method: 'CARRIER' }).expect(
        200,
      );
      const q = await quote(saleId, shipper.auth).expect(201);
      await select(saleId, shipper.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
      }).expect(200);
      const draft = await db.sale.findUniqueOrThrow({ where: { id: saleId } });
      // The charge (T3) is out of scope here: the order is marked charged.
      const total = 120000 + draft.shippingChargeCents;
      await db.sale.update({
        where: { id: saleId },
        data: {
          status: 'CONFIRMED',
          confirmedAt: new Date(),
          totalCents: total,
          paidCents: total,
          debtCents: 0,
        },
      });
      const charged = await db.sale.findUniqueOrThrow({
        where: { id: saleId },
      });
      return {
        tenantId,
        saleId,
        addressId: address.id,
        shipper,
        editor,
        charged,
      };
    }

    it('confirmed order → re-quote (address fixed at charge) → re-select (audited, charge unchanged) → purchase with the original-cost check', async () => {
      const o = await confirmedOrder();
      // The customer corrects the address after the charge: not used.
      await db.customerAddress.update({
        where: { id: o.addressId },
        data: { zipCode: '06000', state: 'Ciudad de México' },
      });
      // Estafeta Económica is no longer offered: the purchase cannot buy it.
      quoteAll.mockResolvedValue([DHL]);
      const unavailable = await buy(o.saleId, o.shipper.auth, 'k-0', {
        labelFormat: 'thermal_4x6',
      });
      expect([unavailable.status, unavailable.body.code]).toEqual([
        409,
        'SHIPPING_OPTION_UNAVAILABLE',
      ]);

      // Without create:Shipment the confirmed order cannot be re-quoted.
      const forbidden = await quote(o.saleId, o.editor.auth);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error).toBe('INSUFFICIENT_PERMISSIONS');

      const q = await quote(o.saleId, o.shipper.auth).expect(201);
      expect(quoteAll.mock.calls.at(-1)![0]).toMatchObject({
        destination: { postalCode: DEST.zipCode, state: DEST.state },
      });
      expect(q.body.ownRoute).toBeNull();
      expect(q.body.options).toEqual([
        expect.objectContaining({
          optionId: 'opt_1',
          carrier: 'DHL',
          service: 'Express',
        }),
      ]);

      const noReason = await select(o.saleId, o.shipper.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
      });
      expect([noReason.status, noReason.body.code]).toEqual([
        422,
        'ADJUSTMENT_REASON_REQUIRED',
      ]);
      const locked = await select(o.saleId, o.shipper.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: true },
        reason: 'Estafeta ya no ofrece el servicio',
      });
      // The charge lock is checked before the quote's declared value.
      expect([locked.status, locked.body.code]).toEqual([
        422,
        'INSURANCE_CHARGE_LOCKED',
      ]);

      const sel = await select(o.saleId, o.shipper.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
        reason: 'Estafeta ya no ofrece el servicio',
      }).expect(200);
      expect(sel.body).toMatchObject({
        selectedOptionId: 'opt_1',
        shippingChargeCents: o.charged.shippingChargeCents,
        totalCents: o.charged.totalCents,
        adjustment: { kind: 'OPTION_CHANGE' },
      });
      const sale = await db.sale.findUniqueOrThrow({ where: { id: o.saleId } });
      const newQuote = await db.shippingQuote.findFirstOrThrow({
        where: { saleId: o.saleId },
        orderBy: { createdAt: 'desc' },
      });
      expect(sale).toMatchObject({
        status: 'CONFIRMED',
        shippingQuoteRecordId: newQuote.id,
        selectedShippingOptionId: 'opt_1',
        shippingChargeCents: o.charged.shippingChargeCents,
        shippingChargeComputedCents: o.charged.shippingChargeComputedCents,
        totalCents: o.charged.totalCents,
        shippingZipCode: DEST.zipCode,
      });
      const audit = await db.saleShippingChargeAdjustment.findMany({
        where: { tenantId: o.tenantId, saleId: o.saleId },
      });
      expect(audit).toEqual([
        expect.objectContaining({
          kind: 'OPTION_CHANGE',
          previousCents: o.charged.shippingChargeCents,
          newCents: o.charged.shippingChargeCents,
          reason: 'Estafeta ya no ofrece el servicio',
          userId: o.shipper.userId,
          details: {
            previous: expect.objectContaining({
              shippingQuoteId: o.charged.shippingQuoteRecordId,
              carrier: 'Estafeta',
              quotedCostCents: 15000,
            }),
            new: expect.objectContaining({
              shippingQuoteId: newQuote.id,
              carrier: 'DHL',
              quotedCostCents: 18000,
            }),
          },
        }),
      ]);

      // Q4 against the ORIGINAL quoted cost (15000), not the new option's.
      const changed = await buy(o.saleId, o.shipper.auth, 'k-1', {
        labelFormat: 'thermal_4x6',
      });
      expect(changed.status).toBe(409);
      expect(changed.body).toMatchObject({
        code: 'SHIPPING_COST_CHANGED',
        details: { quotedCostCents: 15000, currentCostCents: 18000 },
      });
      expect(purchase).not.toHaveBeenCalled();
      const bought = await buy(o.saleId, o.shipper.auth, 'k-2', {
        labelFormat: 'thermal_4x6',
        acceptCostCents: 18000,
      });
      expect(bought.status).toBe(201);
      expect(bought.body).toMatchObject({
        status: 'PURCHASED',
        carrier: 'DHL',
        service: 'Express',
        quotedCostCents: 15000,
      });
      expect(purchase.mock.calls[0][0]).toMatchObject({
        carrier: 'DHL',
        destination: { postalCode: DEST.zipCode },
      });

      // An active shipment locks the option.
      const again = await quote(o.saleId, o.shipper.auth);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({
        code: 'SHIPMENT_ALREADY_ACTIVE',
        details: { shipmentId: bought.body.id, status: 'PURCHASED' },
      });
      const reselect = await select(o.saleId, o.shipper.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
        reason: 'Otro cambio',
      });
      expect([reselect.status, reselect.body.code]).toEqual([
        409,
        'SHIPMENT_ALREADY_ACTIVE',
      ]);
      // The charge never moved.
      expect(
        await db.sale.findUniqueOrThrow({ where: { id: o.saleId } }),
      ).toMatchObject({
        shippingChargeCents: o.charged.shippingChargeCents,
        totalCents: o.charged.totalCents,
      });
    });

    it('a FAILED / CANCELLED shipment does not block; PURCHASING / PURCHASE_UNKNOWN do (409 SHIPMENT_ALREADY_ACTIVE)', async () => {
      const o = await confirmedOrder();
      const base = {
        tenantId: o.tenantId,
        saleId: o.saleId,
        provider: 'ENVIOS_PERROS' as const,
        carrier: 'Estafeta',
        service: 'Económica',
        quotedCostCents: 15000,
        labelFormat: 'thermal_4x6',
        cartaPorte: {},
        package: {},
        providerRef: {},
        createdByUserId: o.shipper.userId,
      };
      await db.shipment.create({ data: { ...base, status: 'FAILED' } });
      await db.shipment.create({
        data: { ...base, status: 'CANCELLED', trackingNumber: 'TN-CANCELLED' },
      });
      quoteAll.mockResolvedValue([DHL]);
      await quote(o.saleId, o.shipper.auth).expect(201);
      const unknown = await db.shipment.create({
        data: { ...base, status: 'PURCHASE_UNKNOWN' },
      });
      const blocked = await quote(o.saleId, o.shipper.auth);
      expect(blocked.status).toBe(409);
      expect(blocked.body).toMatchObject({
        code: 'SHIPMENT_ALREADY_ACTIVE',
        details: { shipmentId: unknown.id, status: 'PURCHASE_UNKNOWN' },
      });
    });

    it('absorbed insurance is allowed; charging it to the customer is 422 INSURANCE_CHARGE_LOCKED', async () => {
      const o = await confirmedOrder();
      quoteAll.mockResolvedValue([DHL]);
      const q = await quote(o.saleId, o.shipper.auth, {
        declaredValueCents: 120000,
      }).expect(201);
      const charged = await select(o.saleId, o.shipper.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: true },
        reason: 'Cambio de servicio',
      });
      expect([charged.status, charged.body.code]).toEqual([
        422,
        'INSURANCE_CHARGE_LOCKED',
      ]);
      await select(o.saleId, o.shipper.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
        insurance: { enabled: true, chargeToCustomer: false },
        reason: 'Cambio de servicio, seguro absorbido',
      }).expect(200);
      expect(
        await db.sale.findUniqueOrThrow({ where: { id: o.saleId } }),
      ).toMatchObject({
        shippingInsuranceChargedToCustomer: false,
        shippingChargeCents: o.charged.shippingChargeCents,
      });
    });

    it('T6 (L21): a re-quote without declaredValueCents reuses the order quote declared value; explicit null wins', async () => {
      const o = await confirmedOrder();
      // The order quote was priced for a declared value.
      await db.shippingQuote.update({
        where: { id: o.charged.shippingQuoteRecordId! },
        data: { declaredValueCents: 120000 },
      });
      quoteAll.mockResolvedValue([DHL]);
      await quote(o.saleId, o.shipper.auth).expect(201);
      expect(quoteAll.mock.calls.at(-1)![0]).toMatchObject({
        declaredValueCents: 120000,
      });
      const stored = await db.shippingQuote.findFirstOrThrow({
        where: { saleId: o.saleId, source: 'POS' },
        orderBy: { createdAt: 'desc' },
      });
      expect(stored.declaredValueCents).toBe(120000);
      await quote(o.saleId, o.shipper.auth, {
        declaredValueCents: null,
      }).expect(201);
      expect(quoteAll.mock.calls.at(-1)![0]).toMatchObject({
        declaredValueCents: null,
      });
    });

    it('draft paths unchanged: a draft quote still needs only update:Sale and refreshes the address; fulfillment on a confirmed order stays 409 SALE_NOT_DRAFT', async () => {
      const o = await confirmedOrder();
      const res = await fulfillment(o.saleId, o.shipper.auth, {
        method: 'CARRIER',
      });
      expect([res.status, res.body.code]).toEqual([409, 'SALE_NOT_DRAFT']);
      const charge = await http()
        .put(`/sales/${o.saleId}/shipping-charge`)
        .set(o.shipper.auth)
        .send({ chargeCents: 0, reason: 'No permitido' });
      expect(charge.status).toBe(403);

      // A fresh draft of the editor (no create:Shipment) quotes as before.
      const draftId = randomUUID();
      const product = await db.product.findFirstOrThrow({
        where: { tenantId: o.tenantId },
      });
      const customer = await db.customer.findFirstOrThrow({
        where: { tenantId: o.tenantId },
      });
      await db.sale.create({
        data: {
          id: draftId,
          tenantId: o.tenantId,
          userId: o.editor.userId,
          customerId: customer.id,
          status: 'DRAFT',
          items: {
            create: [
              {
                tenantId: o.tenantId,
                productId: product.id,
                productName: 'Croquetas',
                quantity: 1,
                unitPriceCents: 60000,
              },
            ],
          },
        },
      });
      await fulfillment(draftId, o.editor.auth, { method: 'CARRIER' }).expect(
        200,
      );
      await db.customerAddress.update({
        where: { id: o.addressId },
        data: { neighborhood: 'Americana' },
      });
      const q = await quote(draftId, o.editor.auth).expect(201);
      expect(q.body.ownRoute).toBeNull();
      expect(quoteAll.mock.calls.at(-1)![0]).toMatchObject({
        destination: { neighborhood: 'Americana' },
      });
      await select(draftId, o.editor.auth, {
        quoteId: q.body.quoteId,
        optionId: 'opt_1',
      }).expect(200);
      expect(
        await db.saleShippingChargeAdjustment.count({
          where: { saleId: draftId },
        }),
      ).toBe(0);
    });
  },
);
