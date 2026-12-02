/**
 * pos-orders-shipping / T6 (S7; contract §4.5, §10.5) — `POST
 * /sales/:id/cancel` against REAL PostgreSQL through the real JWT →
 * TenantContext → Permissions chain, the real sale repository and the new
 * shipment guard: an active carrier label refuses `409 SHIPMENT_ACTIVE
 * {shipmentId}` and leaves no idempotency slot behind; counter sales and
 * orders without (or with only cancelled / failed) labels cancel as before.
 */
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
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
import { PrismaStockAlertStateRepository } from '../../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { PrismaSaleRepository } from '../infrastructure/prisma-sale.repository';
import { SaleStockService } from '../sale-stock.service';
import { SalesQueryController } from '../sales-query.controller';
import { SalesService } from '../sales.service';
import {
  seedCustomer,
  seedSale,
} from '../test-support/customer-collection-world';
import { PrismaSaleCancelShipmentGuard } from './sale-cancel-shipment.guard';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb('Sale cancel with an active carrier label (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  let app: INestApplication;

  beforeAll(async () => {
    app = await createZoneTestApp({
      controllers: [SalesQueryController],
      providers: [
        {
          provide: SalesService,
          inject: [TenantPrismaService],
          useFactory: (tenantPrisma: TenantPrismaService) => {
            const journal = new StockJournalWriter(tenantPrisma, {
              get: (_key: string, fallback: string) => fallback,
            } as unknown as ConfigService);
            return new SalesService(
              new PrismaSaleRepository(tenantPrisma),
              // SAFETY: cancellation never asks the catalog.
              {} as never,
              { emit: jest.fn() } as never,
              new OutboxWriterService(),
              tenantPrisma,
              { findActiveBySale: () => Promise.resolve([]) },
              {} as never,
              {} as never,
              {
                claimForSale: () => Promise.resolve(undefined),
                restoreForSale: () => Promise.resolve(undefined),
              } as never,
              new PrismaCashRegisterApplication(tenantPrisma),
              new SaleStockService(
                journal,
                tenantPrisma,
                new OutboxWriterService(),
                new PrismaStockAlertStateRepository(),
              ),
              undefined,
              undefined,
              undefined,
              new PrismaSaleCancelShipmentGuard(tenantPrisma),
            );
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

  const server = () => app.getHttpServer() as App;
  const cancel = (m: SeededMember, saleId: string) =>
    request(server())
      .post(`/sales/${saleId}/cancel`)
      .set({ Authorization: `Bearer ${m.token}` })
      .send({ reason: 'CUSTOMER_REQUEST' });

  async function seed(name: string, carrier: boolean) {
    const tenantId = await world.tenant(name);
    const member = await world.member(tenantId, `Gerente ${name}`, [
      'Sale:read',
      'Sale:delete',
    ]);
    const customerId = await seedCustomer(tenantId);
    const saleId = await seedSale(tenantId, member.userId, customerId, {
      totalCents: 13000,
    });
    if (carrier) {
      await prisma.sale.update({
        where: { id: saleId },
        data: { deliveryMethod: 'CARRIER', fulfillmentMode: 'DELIVERY' },
      });
    }
    return { tenantId, member, saleId };
  }

  async function addShipment(
    tenantId: string,
    saleId: string,
    userId: string,
    status: 'PURCHASED' | 'CANCELLED' | 'FAILED' | 'CANCEL_REQUESTED',
  ) {
    const shipment = await prisma.shipment.create({
      data: {
        tenantId,
        saleId,
        status,
        provider: 'ENVIOS_PERROS',
        carrier: 'DHL',
        service: 'Económica',
        trackingNumber: `TN-${randomUUID().slice(0, 8)}`,
        providerShipmentId: null,
        quotedCostCents: 15000,
        labelFormat: 'thermal_4x6',
        cartaPorte: {},
        package: {},
        providerRef: {},
        createdByUserId: userId,
      },
    });
    return shipment.id;
  }

  it('active label → 409 SHIPMENT_ACTIVE {shipmentId}; nothing cancelled, no slot left; after cancelling the label the sale cancels', async () => {
    const { tenantId, member, saleId } = await seed('Guard activo', true);
    const shipmentId = await addShipment(
      tenantId,
      saleId,
      member.userId,
      'PURCHASED',
    );
    const res = await cancel(member, saleId);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'SHIPMENT_ACTIVE',
      details: { shipmentId },
    });
    const sale = await prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
    expect(sale.status).toBe('CONFIRMED');
    expect(
      await prisma.saleIdempotency.count({
        where: { tenantId, operation: 'sale_cancel' },
      }),
    ).toBe(0);

    // CANCEL_REQUESTED still counts (money may be at the provider).
    await prisma.shipment.update({
      where: { id: shipmentId },
      data: { status: 'CANCEL_REQUESTED' },
    });
    expect((await cancel(member, saleId)).status).toBe(409);

    await prisma.shipment.update({
      where: { id: shipmentId },
      data: { status: 'CANCELLED' },
    });
    const ok = await cancel(member, saleId);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ saleId, status: 'CANCELED' });
  });

  it('carrier order with only cancelled / failed labels, or without labels → cancels as before', async () => {
    const withOld = await seed('Guard viejos', true);
    await addShipment(
      withOld.tenantId,
      withOld.saleId,
      withOld.member.userId,
      'CANCELLED',
    );
    await addShipment(
      withOld.tenantId,
      withOld.saleId,
      withOld.member.userId,
      'FAILED',
    );
    expect((await cancel(withOld.member, withOld.saleId)).status).toBe(200);

    const none = await seed('Guard sin guía', true);
    expect((await cancel(none.member, none.saleId)).status).toBe(200);
  });

  it('a counter sale cancels exactly as before (and the replay still works)', async () => {
    const { member, saleId } = await seed('Guard mostrador', false);
    const first = await cancel(member, saleId);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ saleId, status: 'CANCELED' });
    const replay = await cancel(member, saleId);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
  });

  it('another tenant label never blocks this sale', async () => {
    const mine = await seed('Guard A', true);
    const other = await seed('Guard B', true);
    await addShipment(
      other.tenantId,
      other.saleId,
      other.member.userId,
      'PURCHASED',
    );
    expect((await cancel(mine.member, mine.saleId)).status).toBe(200);
  });
});
