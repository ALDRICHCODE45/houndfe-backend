/**
 * customer-credit / T3 (verify N1) — the POS charge takes the customer row
 * lock BEFORE the draft sale row (the order of a customer DELETE: customer →
 * its sales), and a deadlock on the charge path is a retryable 409, never a
 * 500. The PostgreSQL proof is the DELETE-vs-charge case in
 * `customer-credit.integration.spec.ts`; this spec pins the call order.
 */
import { Prisma } from '@prisma/client';
import { SalesService } from '../sales.service';
import type { ISaleRepository } from '../domain/sale.repository';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { SaleCreditService } from './sale-credit.service';
import {
  CONCURRENT_UPDATE_CONFLICT,
  ConcurrentLockConflictError,
} from '../../customers/domain/concurrent-lock-conflict.error';

const ACTOR = 'user-1';
const SALE_ID = '22222222-2222-4222-8222-222222222222';

function harness(
  options: {
    preLocked?: string | null;
    lockedSale?: Record<string, unknown> | null;
    withCredit?: boolean;
  } = {},
) {
  const events: string[] = [];
  const saleRepo = {
    acquireChargeIdempotency: jest.fn(() =>
      Promise.resolve({ kind: 'acquired', token: 't-1' }),
    ),
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
    findByIdForUpdate: jest.fn(() => {
      events.push('sale:lock');
      return Promise.resolve(options.lockedSale ?? null);
    }),
  };
  const saleCredit = {
    lockDraftCustomer: jest.fn((saleId: string) => {
      events.push(`customer:lock:${saleId}`);
      return Promise.resolve(options.preLocked ?? null);
    }),
    lockForCharge: jest.fn(() => {
      events.push('credit:lockForCharge');
      return Promise.reject(new Error('must not be reached'));
    }),
  };
  const tenantPrisma = {
    getTenantId: jest.fn(() => 'tenant-1'),
    getClient: jest.fn(() => ({}) as never),
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
  } as unknown as TenantPrismaService;
  const service = new SalesService(
    saleRepo as unknown as ISaleRepository,
    {} as never,
    {} as never,
    {} as never,
    tenantPrisma,
    undefined,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.withCredit === false
      ? undefined
      : (saleCredit as unknown as SaleCreditService),
  );
  const charge = () =>
    service.chargeDraft(
      SALE_ID,
      ACTOR,
      { method: 'credit', amountCents: 0 } as never,
      'idem-1',
    );
  return { service, saleRepo, saleCredit, events, charge };
}

describe('POS charge lock order (customer → sale)', () => {
  it('locks the draft customer before the sale row', async () => {
    const h = harness({ preLocked: 'cust-a', lockedSale: null });
    await expect(h.charge()).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
    expect(h.events).toEqual([`customer:lock:${SALE_ID}`, 'sale:lock']);
  });

  it('a customer changed between the unlocked read and the sale lock is a retryable 409', async () => {
    const h = harness({
      preLocked: 'cust-a',
      lockedSale: {
        id: SALE_ID,
        userId: ACTOR,
        status: 'DRAFT',
        customerId: 'cust-b',
      },
    });
    const error = await h.charge().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConcurrentLockConflictError);
    expect(error).toMatchObject({ code: CONCURRENT_UPDATE_CONFLICT });
    // linked-customers / T12 (S6): no later (out-of-order) group / row lock
    // of the new customer in lockForCharge
    expect(h.saleCredit.lockForCharge).not.toHaveBeenCalled();
    expect(h.events).toEqual([`customer:lock:${SALE_ID}`, 'sale:lock']);
  });

  it('a customer assigned after the unlocked read (none was locked) is a retryable 409', async () => {
    const h = harness({
      preLocked: null,
      lockedSale: {
        id: SALE_ID,
        userId: ACTOR,
        status: 'DRAFT',
        customerId: 'cust-b',
      },
    });
    await expect(h.charge()).rejects.toBeInstanceOf(
      ConcurrentLockConflictError,
    );
  });

  it('without the credit collaborator nothing is pre-locked (legacy constructors)', async () => {
    const h = harness({ withCredit: false, lockedSale: null });
    await expect(h.charge()).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
    expect(h.events).toEqual(['sale:lock']);
  });

  it.each([
    new Prisma.PrismaClientKnownRequestError('deadlock detected', {
      code: 'P2010',
      clientVersion: 'test',
      meta: { code: '40P01' },
    }),
    new Prisma.PrismaClientKnownRequestError('write conflict', {
      code: 'P2034',
      clientVersion: 'test',
    }),
    new Prisma.PrismaClientUnknownRequestError(
      'ERROR: deadlock detected (SQLSTATE 40P01)',
      { clientVersion: 'test' },
    ),
  ])('maps a deadlock (%s) to 409 CONCURRENT_UPDATE_CONFLICT', async (err) => {
    const h = harness();
    h.saleRepo.runInTransaction.mockImplementation(() => Promise.reject(err));
    await expect(h.charge()).rejects.toBeInstanceOf(
      ConcurrentLockConflictError,
    );
  });

  it('other Prisma errors pass through unchanged', async () => {
    const h = harness();
    const other = new Prisma.PrismaClientKnownRequestError('timeout', {
      code: 'P2028',
      clientVersion: 'test',
    });
    h.saleRepo.runInTransaction.mockImplementation(() => Promise.reject(other));
    await expect(h.charge()).rejects.toBe(other);
  });
});
