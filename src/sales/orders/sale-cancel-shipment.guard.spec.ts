/**
 * pos-orders-shipping / T6 (S7; contract §4.5, §10.5) — the existing sale
 * cancel (`POST /sales/:id/cancel`) refuses `409 SHIPMENT_ACTIVE
 * {shipmentId}` while the sale has an active carrier label (anything but
 * CANCELLED / FAILED). Counter sales and orders without a shipment cancel
 * exactly as before.
 */
import { HttpException } from '@nestjs/common';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { Sale } from '../domain/sale.entity';
import { SalesService } from '../sales.service';
import { PrismaSaleCancelShipmentGuard } from './sale-cancel-shipment.guard';

function prismaWith(active: { id: string } | null) {
  const findFirst = jest.fn().mockResolvedValue(active);
  const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
  const tenantPrisma = {
    getTenantId: () => 'tenant-1',
    getClient: () => ({
      shipment: { findFirst },
      saleIdempotency: { deleteMany },
      // bot-sale-cancel / T1 (S5) — no PENDING receipt on the sale.
      receiptEvidence: { findMany: jest.fn().mockResolvedValue([]) },
      // bot-sale-cancel / T2 — no open CANCELLATION request, default policy.
      $queryRaw: jest.fn().mockResolvedValue([]),
      tenantPosSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      sale: { findFirst: jest.fn().mockResolvedValue(null) },
    }),
  } as unknown as TenantPrismaService;
  return { tenantPrisma, findFirst, deleteMany };
}

describe('PrismaSaleCancelShipmentGuard', () => {
  it('an active shipment → 409 SHIPMENT_ACTIVE {shipmentId}; tenant + active statuses queried', async () => {
    const { tenantPrisma, findFirst } = prismaWith({ id: 'shp-1' });
    const guard = new PrismaSaleCancelShipmentGuard(tenantPrisma);
    const error = (await guard
      .assertNoActiveShipment('sale-1')
      .catch((e: unknown) => e)) as HttpException;
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toMatchObject({
      code: 'SHIPMENT_ACTIVE',
      details: { shipmentId: 'shp-1' },
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-1',
        saleId: 'sale-1',
        status: { notIn: ['CANCELLED', 'FAILED'] },
      },
      select: { id: true },
    });
  });

  it('no active shipment (none, or only cancelled / failed ones) → passes', async () => {
    const { tenantPrisma } = prismaWith(null);
    await expect(
      new PrismaSaleCancelShipmentGuard(tenantPrisma).assertNoActiveShipment(
        'sale-1',
      ),
    ).resolves.toBeUndefined();
  });
});

describe('SalesService.cancelSale with the shipment guard', () => {
  const sale = Sale.fromPersistence({
    id: 'sale-1',
    userId: 'user-1',
    status: 'CONFIRMED',
    channel: 'POS',
    register: 'Principal',
    deliveryStatus: 'PENDING',
    customerId: 'customer-1',
    items: [],
    confirmedAt: new Date('2026-12-01T10:00:00.000Z'),
    folio: 'A-1',
    totalCents: 5000,
    paidCents: 0,
    debtCents: 5000,
    changeDueCents: 0,
    paymentStatus: 'CREDIT',
    createdAt: new Date('2026-12-01T09:55:00.000Z'),
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
  });

  function build(guard: { assertNoActiveShipment: jest.Mock } | undefined) {
    const { tenantPrisma, deleteMany } = prismaWith(null);
    const saleRepo = {
      acquireCancellationIdempotency: jest
        .fn()
        .mockResolvedValue({ kind: 'acquired', token: 'cancel-token' }),
      markCancellationIdempotencySucceeded: jest.fn(),
      runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
      findByIdForUpdate: jest.fn().mockResolvedValue(sale),
      findOneWithRelations: jest.fn(),
      persistCancellation: jest.fn(),
      findCancellationFacts: jest
        .fn()
        .mockResolvedValue({ canceledVia: null, refunds: [] }),
    };
    const outbox = { publish: jest.fn() };
    const service = new SalesService(
      saleRepo as never,
      {} as never,
      { emit: jest.fn() } as never,
      outbox as never,
      tenantPrisma,
      { findActiveBySale: () => Promise.resolve([]) },
      {} as never,
      {} as never,
      {
        claimForSale: jest.fn(),
        restoreForSale: jest.fn().mockResolvedValue(undefined),
      } as never,
      undefined,
      {
        reverse: jest
          .fn()
          .mockResolvedValue({ status: 'NOTHING_TO_RESTORE', movements: [] }),
      } as never,
      undefined,
      undefined,
      undefined,
      guard as never,
    );
    return { service, saleRepo, deleteMany };
  }

  const blocked = () => ({
    assertNoActiveShipment: jest.fn().mockRejectedValue(
      new HttpException(
        {
          statusCode: 409,
          code: 'SHIPMENT_ACTIVE',
          details: { shipmentId: 'shp-1' },
        },
        409,
      ),
    ),
  });

  it('active shipment → 409 before the idempotency slot; nothing cancelled', async () => {
    const guard = blocked();
    const { service, saleRepo } = build(guard);
    await expect(
      service.cancelSale('sale-1', 'user-1', { reason: 'ORDER_ERROR' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(saleRepo.acquireCancellationIdempotency).not.toHaveBeenCalled();
    expect(saleRepo.persistCancellation).not.toHaveBeenCalled();
  });

  it('a label bought between the pre-check and the sale lock → 409 under the lock; the slot is released so the sale can be cancelled later', async () => {
    const guard = {
      assertNoActiveShipment: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(
          new HttpException(
            {
              statusCode: 409,
              code: 'SHIPMENT_ACTIVE',
              details: { shipmentId: 'shp-1' },
            },
            409,
          ),
        ),
    };
    const { service, saleRepo, deleteMany } = build(guard);
    await expect(
      service.cancelSale('sale-1', 'user-1', { reason: 'ORDER_ERROR' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(guard.assertNoActiveShipment).toHaveBeenCalledTimes(2);
    expect(saleRepo.persistCancellation).not.toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'cancel-token',
        tenantId: 'tenant-1',
        operation: 'sale_cancel',
        status: 'IN_FLIGHT',
      },
    });
  });

  it('no active shipment → cancels exactly as before (guard asked before and under the lock)', async () => {
    const guard = {
      assertNoActiveShipment: jest.fn().mockResolvedValue(undefined),
    };
    const { service, saleRepo, deleteMany } = build(guard);
    const result = await service.cancelSale('sale-1', 'user-1', {
      reason: 'ORDER_ERROR',
    });
    expect(result).toMatchObject({ saleId: 'sale-1', status: 'CANCELED' });
    expect(guard.assertNoActiveShipment).toHaveBeenCalledTimes(2);
    expect(saleRepo.persistCancellation).toHaveBeenCalledTimes(1);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('without the guard wired (legacy constructors) → unchanged behaviour', async () => {
    const { service, saleRepo } = build(undefined);
    await expect(
      service.cancelSale('sale-1', 'user-1', { reason: 'ORDER_ERROR' }),
    ).resolves.toMatchObject({ status: 'CANCELED' });
    expect(saleRepo.persistCancellation).toHaveBeenCalledTimes(1);
  });
});
