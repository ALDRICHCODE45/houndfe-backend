/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await -- supertest bodies are untyped JSON; test doubles are async-shaped */
/**
 * audit-fixes (2026-12-05) U5 — the sales findings of the audit against REAL
 * PostgreSQL through the HTTP chain (real JWT → tenant → CASL, production
 * pipe + DomainExceptionFilter), the real `PrismaSaleRepository` and the real
 * stock journal (`SaleStockService`):
 *
 *   - D8 / VENTAS-03: a delivered counter sale is cancelled (`delete:Sale` +
 *     mandatory reason): stock back through the journal, refund obligation
 *     for what was paid, actor + reason on the sale.
 *   - D9 / VENTAS-06: a $0.00 charge is refused (422
 *     ZERO_TOTAL_APPROVAL_REQUIRED) unless a manager approves it.
 *   - VENTAS-04: a partial card / transfer charge with a customer is a sale
 *     with debt (no more 422 PAYMENT_AMOUNT_INSUFFICIENT).
 *   - CLIENTES-07: the sale detail returns the price list the sale used.
 */
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import type { ManagerApprovalPort } from '../pos-settings/application/manager-approval.port';
import { ApprovalPinInvalidError } from '../pos-settings/domain/manager-approval.errors';
import { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { PrismaStockAlertStateRepository } from '../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SaleStockService } from './sale-stock.service';
import { SalesController } from './sales.controller';
import { SalesQueryController } from './sales-query.controller';
import { SalesService } from './sales.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const MANAGER_PIN = '2468';

describeIfDb('audit-fixes U5 — sales findings (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const priceListIds: string[] = [];
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;
  // Stub of the MANAGER_APPROVAL port (the real one is covered by
  // src/pos-settings): MANAGER_PIN approves, anything else is rejected.
  const verify = jest.fn(async (input: { pin: string }) => {
    if (input.pin !== MANAGER_PIN) throw new ApprovalPinInvalidError(4);
  });
  const managerApproval: ManagerApprovalPort = {
    thresholdPercent: async () => null,
    verify,
  };

  beforeAll(async () => {
    app = await createZoneTestApp({
      controllers: [SalesController, SalesQueryController],
      providers: [
        {
          provide: SalesService,
          inject: [TenantPrismaService],
          useFactory: (tenantPrisma: TenantPrismaService) => {
            const journal = new StockJournalWriter(tenantPrisma, {
              get: (_key: string, fallback: string) => fallback,
            } as unknown as ConfigService);
            const sales = new SalesService(
              new PrismaSaleRepository(tenantPrisma),
              // SAFETY: the seeded lines are CUSTOM-priced, so the charge
              // never asks the catalog for a price.
              {} as never,
              { emit: jest.fn() } as never,
              new OutboxWriterService(),
              tenantPrisma,
              { findActiveBySale: async () => [] },
              // SAFETY: the engine is replaced by the recompute stub below.
              {} as never,
              // SAFETY: built-in methods only — the resolver is never called.
              {} as never,
              {
                claimForSale: async () => undefined,
                restoreForSale: async () => undefined,
              } as never,
              undefined,
              new SaleStockService(
                journal,
                tenantPrisma,
                new OutboxWriterService(),
                new PrismaStockAlertStateRepository(),
              ),
              undefined,
              undefined,
              undefined,
              undefined,
              managerApproval,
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

  afterEach(async () => {
    verify.mockClear();
    await world.cleanup();
    if (priceListIds.length > 0) {
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: priceListIds } },
      });
      priceListIds.length = 0;
    }
  });

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  interface Counter {
    tenantId: string;
    member: SeededMember;
    productId: string;
    saleId: string;
  }

  /** Tenant, cashier, one product (stock 10), a DRAFT with one CUSTOM line. */
  async function counter(
    opts: {
      unitPriceCents?: number;
      quantity?: number;
      grants?: string[];
      customer?: boolean;
      globalPriceListId?: string;
    } = {},
  ): Promise<Counter> {
    const unit = opts.unitPriceCents ?? 1000;
    const tenantId = await world.tenant('Audit U5');
    const member = await world.member(
      tenantId,
      'Cajera U5',
      opts.grants ?? ['Sale:update', 'Sale:read'],
    );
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
    let customerId: string | null = null;
    if (opts.customer) {
      customerId = randomUUID();
      await prisma.customer.create({
        data: { id: customerId, tenantId, firstName: 'Carmen' },
      });
    }
    const saleId = randomUUID();
    await prisma.sale.create({
      data: {
        id: saleId,
        tenantId,
        userId: member.userId,
        status: 'DRAFT',
        customerId,
        ...(opts.globalPriceListId
          ? { globalPriceListId: opts.globalPriceListId }
          : {}),
      },
    });
    await prisma.saleItem.create({
      data: {
        tenantId,
        saleId,
        productId,
        productName: 'Croquetas',
        quantity: opts.quantity ?? 1,
        unitPriceCents: unit,
        priceSource: 'CUSTOM',
        customPriceCents: unit,
      },
    });
    return { tenantId, member, productId, saleId };
  }

  const charge = (c: Counter, body: object, token = c.member.token) =>
    request(server())
      .post(`/sales/drafts/${c.saleId}/charge`)
      .set('Authorization', `Bearer ${token}`)
      .set('idempotency-key', randomUUID())
      .send(body);

  const cancel = (c: Counter, token: string, body: object) =>
    request(server())
      .post(`/sales/${c.saleId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  describe('D8 / VENTAS-03 — cancel a delivered counter sale', () => {
    it('cancels with delete:Sale + reason: stock back through the journal, refund pending, actor and reason recorded', async () => {
      const c = await counter({ quantity: 2 });
      const charged = await charge(c, {
        payments: [{ method: 'cash', amountCents: 2000 }],
      });
      expect(charged.status).toBe(201);
      const confirmed = await prisma.sale.findUniqueOrThrow({
        where: { id: c.saleId },
      });
      expect(confirmed.deliveryStatus).toBe('DELIVERED');
      expect(
        (await prisma.product.findUniqueOrThrow({ where: { id: c.productId } }))
          .quantity,
      ).toBe(8);

      const manager = await world.member(c.tenantId, 'Gerente U5', [
        'Sale:delete',
      ]);
      const res = await cancel(c, manager.token, {
        reason: 'CUSTOMER_REQUEST',
        // W3b2 — optional free text beside the reason (trimmed).
        cancelNote: '  Se llevó otro modelo  ',
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        saleId: c.saleId,
        status: 'CANCELED',
        refundedCents: 2000,
      });
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: c.saleId },
      });
      expect(sale).toMatchObject({
        status: 'CANCELED',
        cancelReason: 'CUSTOMER_REQUEST',
        cancelNote: 'Se llevó otro modelo',
        canceledByUserId: manager.userId,
      });
      const product = await prisma.product.findUniqueOrThrow({
        where: { id: c.productId },
      });
      expect(product.quantity).toBe(10);
      const movements = await prisma.stockMovement.findMany({
        where: { tenantId: c.tenantId, productId: c.productId },
      });
      expect(movements.reduce((sum, m) => sum + m.delta, 0)).toBe(0);
      expect(movements.length).toBeGreaterThanOrEqual(2);
      const refunds = await prisma.saleRefund.findMany({
        where: { saleId: c.saleId },
      });
      expect(refunds).toHaveLength(1);
      expect(refunds[0]).toMatchObject({
        amountCents: 2000,
        settledCents: 0,
        reason: 'CUSTOMER_REQUEST',
      });

      const detail = await request(server())
        .get(`/sales/${c.saleId}`)
        .set('Authorization', `Bearer ${c.member.token}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        status: 'CANCELED',
        cancelReason: 'CUSTOMER_REQUEST',
        cancelNote: 'Se llevó otro modelo',
        canceledBy: { id: manager.userId, name: 'Gerente U5' },
      });
    });

    it('still demands delete:Sale (403) and a reason (400)', async () => {
      const c = await counter();
      expect(
        (
          await charge(c, {
            payments: [{ method: 'cash', amountCents: 1000 }],
          })
        ).status,
      ).toBe(201);

      const noPermission = await cancel(c, c.member.token, {
        reason: 'CUSTOMER_REQUEST',
      });
      expect(noPermission.status).toBe(403);

      const manager = await world.member(c.tenantId, 'Gerente U5b', [
        'Sale:delete',
      ]);
      const noReason = await cancel(c, manager.token, {});
      expect(noReason.status).toBe(400);

      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: c.saleId },
      });
      expect(sale.status).toBe('CONFIRMED');
    });
  });

  describe('D9 / VENTAS-06 — $0.00 charge needs a manager approval', () => {
    it('refuses without approval (422 ZERO_TOTAL_APPROVAL_REQUIRED) and writes nothing', async () => {
      const c = await counter({ unitPriceCents: 0 });

      const res = await charge(c, {
        payments: [{ method: 'cash', amountCents: 0 }],
      });

      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        error: 'ZERO_TOTAL_APPROVAL_REQUIRED',
        message: 'ZERO_TOTAL_APPROVAL_REQUIRED',
      });
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: c.saleId },
      });
      expect(sale.status).toBe('DRAFT');
      expect(sale.folio).toBeNull();
      expect(
        (await prisma.product.findUniqueOrThrow({ where: { id: c.productId } }))
          .quantity,
      ).toBe(10);
      expect(verify).not.toHaveBeenCalled();
    });

    it('refuses an approval without reason (422 APPROVAL_REASON_REQUIRED) and a wrong PIN (422 APPROVAL_PIN_INVALID)', async () => {
      const c = await counter({ unitPriceCents: 0 });
      const approverUserId = randomUUID();

      const noReason = await charge(c, {
        payments: [{ method: 'cash', amountCents: 0 }],
        approval: { approverUserId, pin: MANAGER_PIN },
      });
      expect(noReason.status).toBe(422);
      expect(noReason.body.error).toBe('APPROVAL_REASON_REQUIRED');
      expect(verify).not.toHaveBeenCalled();

      const badPin = await charge(c, {
        payments: [{ method: 'cash', amountCents: 0 }],
        reason: 'Cortesía',
        approval: { approverUserId, pin: '1111' },
      });
      expect(badPin.status).toBe(422);
      expect(badPin.body.error).toBe('APPROVAL_PIN_INVALID');
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: c.saleId },
      });
      expect(sale.status).toBe('DRAFT');
    });

    it('charges with reason + approval and records the approval in the outbox', async () => {
      const c = await counter({ unitPriceCents: 0 });
      const manager = await world.member(c.tenantId, 'Gerente U5c', []);

      const res = await charge(c, {
        payments: [{ method: 'cash', amountCents: 0 }],
        reason: 'Cortesía por reclamo',
        approval: { approverUserId: manager.userId, pin: MANAGER_PIN },
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ totalCents: 0, paymentStatus: 'PAID' });
      const events = await prisma.outboxEvent.findMany({
        where: {
          tenantId: c.tenantId,
          aggregateId: c.saleId,
          eventType: 'sale.zero_total_approved',
        },
      });
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        saleId: c.saleId,
        actorId: c.member.userId,
        approverUserId: manager.userId,
        reason: 'Cortesía por reclamo',
      });
      // W3b2 — and as a first-class sale-level audit row (same tx).
      const audits = await prisma.saleManualPriceAudit.findMany({
        where: { tenantId: c.tenantId, saleId: c.saleId },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        saleItemId: null,
        kind: 'ZERO_TOTAL',
        actorUserId: c.member.userId,
        approverUserId: manager.userId,
        reason: 'Cortesía por reclamo',
        afterUnitPriceCents: 0,
        approvalRequired: true,
      });
    });
  });

  describe('VENTAS-04 — partial card / transfer charge with a customer', () => {
    it.each(['card_debit', 'transfer'])(
      'charges %s 600 on 1000 as PARTIAL with debt 400',
      async (method) => {
        const c = await counter({ customer: true });

        const res = await charge(c, {
          payments: [{ method, amountCents: 600 }],
        });

        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          totalCents: 1000,
          paidCents: 600,
          debtCents: 400,
          changeDueCents: 0,
          paymentStatus: 'PARTIAL',
        });
      },
    );

    it('still refuses a partial charge without customer (422 CUSTOMER_REQUIRED_FOR_CREDIT)', async () => {
      const c = await counter();

      const res = await charge(c, {
        payments: [{ method: 'card_debit', amountCents: 600 }],
      });

      expect(res.status).toBe(422);
      expect(res.body.error).toBe('CUSTOMER_REQUIRED_FOR_CREDIT');
    });
  });

  describe('VENTAS-02 — the cashier discards their own drafts with update:Sale', () => {
    const deleteDraft = (saleId: string, token: string) =>
      request(server())
        .delete(`/sales/drafts/${saleId}`)
        .set('Authorization', `Bearer ${token}`);

    it('deletes the OWN draft with update:Sale and no delete:Sale (204)', async () => {
      const c = await counter({ grants: ['Sale:update', 'Sale:read'] });

      const res = await deleteDraft(c.saleId, c.member.token);

      expect(res.status).toBe(204);
      expect(
        await prisma.sale.findUnique({ where: { id: c.saleId } }),
      ).toBeNull();
    });

    it("never deletes another user's draft", async () => {
      const c = await counter();
      const other = await world.member(c.tenantId, 'Otra cajera U5', [
        'Sale:update',
        'Sale:read',
      ]);

      const res = await deleteDraft(c.saleId, other.token);

      expect(res.status).not.toBe(204);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(
        await prisma.sale.findUnique({ where: { id: c.saleId } }),
      ).not.toBeNull();
    });

    it('update:Sale alone still cannot cancel a confirmed sale (403)', async () => {
      const c = await counter();
      expect(
        (
          await charge(c, {
            payments: [{ method: 'cash', amountCents: 1000 }],
          })
        ).status,
      ).toBe(201);

      const res = await cancel(c, c.member.token, {
        reason: 'CUSTOMER_REQUEST',
      });

      expect(res.status).toBe(403);
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: c.saleId },
      });
      expect(sale.status).toBe('CONFIRMED');
    });

    it('a delete:Sale holder keeps deleting their own draft (204)', async () => {
      const c = await counter({
        grants: ['Sale:update', 'Sale:read', 'Sale:delete'],
      });

      const res = await deleteDraft(c.saleId, c.member.token);

      expect(res.status).toBe(204);
    });
  });

  describe('CLIENTES-07 — sale detail returns the price list it used', () => {
    it('returns the sale list { id, name } (Mayoreo), not the default list', async () => {
      const mayoreo = await prisma.globalPriceList.create({
        data: { name: `Mayoreo U5 ${randomUUID()}` },
      });
      priceListIds.push(mayoreo.id);
      const c = await counter({ globalPriceListId: mayoreo.id });
      expect(
        (
          await charge(c, {
            payments: [{ method: 'cash', amountCents: 1000 }],
          })
        ).status,
      ).toBe(201);

      const detail = await request(server())
        .get(`/sales/${c.saleId}`)
        .set('Authorization', `Bearer ${c.member.token}`);

      expect(detail.status).toBe(200);
      expect(detail.body.priceList).toEqual({
        id: mayoreo.id,
        name: mayoreo.name,
      });
    });

    it('returns the default list when the sale has no list of its own', async () => {
      const c = await counter();
      expect(
        (
          await charge(c, {
            payments: [{ method: 'cash', amountCents: 1000 }],
          })
        ).status,
      ).toBe(201);
      const defaultLists = await prisma.globalPriceList.findMany({
        where: { isDefault: true },
        select: { id: true, name: true },
      });
      expect(defaultLists.length).toBeGreaterThan(0);

      const detail = await request(server())
        .get(`/sales/${c.saleId}`)
        .set('Authorization', `Bearer ${c.member.token}`);

      expect(detail.status).toBe(200);
      expect(defaultLists).toContainEqual(detail.body.priceList);
    });
  });
});
