/**
 * linked-customers / T13a (S6, doc 76 §9.7) — the POS charge, the abono and
 * the cancellation with store credit of ANOTHER sucursal: lock order and
 * refusals at the service seam (PostgreSQL proof:
 * shared-store-credit.integration.spec.ts).
 *
 *   - no `sourceTenantId` (or the session's own) → SharedStoreCredit is never
 *     touched: the pre-T13a call sequence, exactly;
 *   - another sucursal → its locks (group advisory keys → customer rows)
 *     BEFORE the 5a/T4 customer lock and the sale row;
 *   - the switch / link refusals answer only after the sale's own 404, and a
 *     customer changed between the unlocked read and the sale lock is the
 *     retryable 409;
 *   - cancellation locks the sources of the sale's cross-branch parts before
 *     the customer lock and the sale (and nothing when there are none).
 */
import { SalesService } from './sales.service';
import type { ISaleRepository } from './domain/sale.repository';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { SaleCreditService } from './credit/sale-credit.service';
import type { SharedStoreCredit } from '../customer-links/shared-money/shared-store-credit';
import { ConcurrentLockConflictError } from '../customers/domain/concurrent-lock-conflict.error';
import { BusinessRuleViolationError } from '../shared/domain/domain-error';

const ACTOR = 'user-1';
const TENANT = 't-norte';
const SALE_ID = '22222222-2222-4222-8222-222222222222';

interface Options {
  draftCustomerId?: string | null;
  lockedSale?: Record<string, unknown> | null;
  lockSources?: () => Promise<unknown>;
  crossRows?: Array<Record<string, unknown>>;
  withShared?: boolean;
}

function harness(options: Options = {}) {
  const events: string[] = [];
  const saleRepo = {
    acquireChargeIdempotency: jest.fn(() =>
      Promise.resolve({ kind: 'acquired', token: 't-1' }),
    ),
    acquirePaymentIdempotency: jest.fn(() =>
      Promise.resolve({ kind: 'acquired', token: 't-2' }),
    ),
    acquireCancellationIdempotency: jest.fn(() =>
      Promise.resolve({ kind: 'acquired', token: 't-3' }),
    ),
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
    findByIdForUpdate: jest.fn(() => {
      events.push('sale:lock');
      return Promise.resolve(options.lockedSale ?? null);
    }),
  };
  const saleCredit = {
    lockDraftCustomer: jest.fn(() => {
      events.push('customer:lock');
      return Promise.resolve(
        (options.lockedSale?.customerId as string | undefined) ?? null,
      );
    }),
  };
  const sharedStoreCredit = {
    lockSources: jest.fn((_c: unknown, customer: unknown, ids: unknown) => {
      events.push(`sources:lock:${JSON.stringify(customer)}:${String(ids)}`);
      return options.lockSources
        ? options.lockSources()
        : Promise.resolve([
            { tenantId: 't-centro', customerId: 'c-c', balanceCents: 9000 },
          ]);
    }),
    lockForRestore: jest.fn(
      (_c: unknown, customer: unknown, sources: unknown) => {
        events.push(
          `restore:lock:${JSON.stringify(customer)}:${JSON.stringify(sources)}`,
        );
        return Promise.resolve();
      },
    ),
  };
  const client = {
    $queryRaw: jest.fn(() => {
      events.push('read:sale');
      return Promise.resolve(
        options.crossRows ??
          (options.draftCustomerId === undefined
            ? []
            : [{ customerId: options.draftCustomerId }]),
      );
    }),
    saleIdempotency: { deleteMany: jest.fn(() => Promise.resolve()) },
    sale: {
      findFirst: jest.fn(() => {
        events.push('read:sale-customer');
        return Promise.resolve({ customerId: options.draftCustomerId ?? null });
      }),
    },
  };
  const tenantPrisma = {
    getTenantId: jest.fn(() => TENANT),
    getClient: jest.fn(() => client as never),
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
    isInTransaction: jest.fn(() => true),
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
    saleCredit as unknown as SaleCreditService,
    options.withShared === false
      ? undefined
      : (sharedStoreCredit as unknown as SharedStoreCredit),
  );
  const charge = (payments: Array<Record<string, unknown>>) =>
    service.chargeDraft(SALE_ID, ACTOR, { payments } as never, 'idem-1');
  const abono = (payments: Array<Record<string, unknown>>) =>
    service.addPayment(SALE_ID, ACTOR, { payments } as never, 'idem-2');
  return { service, events, sharedStoreCredit, saleRepo, charge, abono };
}

const crossPart = {
  method: 'store_credit',
  amountCents: 500,
  sourceTenantId: 't-centro',
};

describe('cross-branch store credit — charge lock order and refusals', () => {
  it.each([
    ['no sourceTenantId', { method: 'store_credit', amountCents: 500 }],
    [
      'sourceTenantId = the session sucursal',
      { method: 'store_credit', amountCents: 500, sourceTenantId: TENANT },
    ],
  ])(
    '%s → SharedStoreCredit untouched; pre-T13a sequence',
    async (_l, part) => {
      const h = harness({ lockedSale: null });
      await expect(h.charge([part])).rejects.toMatchObject({
        code: 'SALE_NOT_FOUND',
      });
      expect(h.sharedStoreCredit.lockSources).not.toHaveBeenCalled();
      expect(h.events).toEqual(['customer:lock', 'sale:lock']);
    },
  );

  it('another sucursal → source locks (for the draft customer) BEFORE the customer lock and the sale row', async () => {
    const h = harness({
      draftCustomerId: 'c-n',
      lockedSale: { id: SALE_ID, userId: 'someone-else', status: 'DRAFT' },
    });
    await expect(h.charge([crossPart])).rejects.toMatchObject({
      code: 'SALE_NOT_FOUND',
    });
    expect(h.events).toEqual([
      'read:sale',
      `sources:lock:${JSON.stringify({ tenantId: TENANT, customerId: 'c-n' })}:t-centro`,
      'customer:lock',
      'sale:lock',
    ]);
  });

  it('a switch / link refusal answers after the sale 404 (someone else’s draft stays 404)', async () => {
    const refusal = new BusinessRuleViolationError(
      'STORE_CREDIT_SOURCE_NOT_LINKED',
      'STORE_CREDIT_SOURCE_NOT_LINKED',
    );
    const notMine = harness({
      draftCustomerId: 'c-n',
      lockedSale: { id: SALE_ID, userId: 'someone-else', status: 'DRAFT' },
      lockSources: () => Promise.reject(refusal),
    });
    await expect(notMine.charge([crossPart])).rejects.toMatchObject({
      code: 'SALE_NOT_FOUND',
    });

    const mine = harness({
      draftCustomerId: 'c-n',
      lockedSale: {
        id: SALE_ID,
        userId: ACTOR,
        status: 'DRAFT',
        customerId: 'c-n',
      },
      lockSources: () => Promise.reject(refusal),
    });
    await expect(mine.charge([crossPart])).rejects.toBe(refusal);
  });

  it('without the SharedStoreCredit collaborator → 422 SHARED_STORE_CREDIT_DISABLED', async () => {
    const h = harness({
      withShared: false,
      draftCustomerId: 'c-n',
      lockedSale: {
        id: SALE_ID,
        userId: ACTOR,
        status: 'DRAFT',
        customerId: 'c-n',
      },
    });
    await expect(h.charge([crossPart])).rejects.toMatchObject({
      code: 'SHARED_STORE_CREDIT_DISABLED',
    });
  });

  it('the draft customer changed between the unlocked read and the sale lock → retryable 409', async () => {
    const h = harness({
      draftCustomerId: 'c-n',
      lockedSale: {
        id: SALE_ID,
        userId: ACTOR,
        status: 'DRAFT',
        customerId: 'c-other',
      },
    });
    await expect(h.charge([crossPart])).rejects.toBeInstanceOf(
      ConcurrentLockConflictError,
    );
  });

  it('the same other sucursal twice → 400 STORE_CREDIT_SOURCE_DUPLICATE before any lock or idempotency slot', async () => {
    const h = harness();
    await expect(h.charge([crossPart, { ...crossPart }])).rejects.toMatchObject(
      { code: 'STORE_CREDIT_SOURCE_DUPLICATE' },
    );
    expect(h.saleRepo.acquireChargeIdempotency).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
  });
});

describe('cross-branch store credit — abono lock order', () => {
  it('no source → untouched; another sucursal → source locks before the sale row', async () => {
    const own = harness({ lockedSale: null, draftCustomerId: 'c-n' });
    await expect(
      own.abono([{ method: 'cash', amountCents: 100 }]),
    ).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
    expect(own.sharedStoreCredit.lockSources).not.toHaveBeenCalled();

    const cross = harness({ lockedSale: null, draftCustomerId: 'c-n' });
    await expect(cross.abono([crossPart])).rejects.toMatchObject({
      code: 'SALE_NOT_FOUND',
    });
    const lockAt = cross.events.findIndex((e) => e.startsWith('sources:lock'));
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(lockAt).toBeLessThan(cross.events.indexOf('sale:lock'));
  });

  it('sourceTenantId on a cash tender → 400 STORE_CREDIT_SOURCE_INVALID', async () => {
    const h = harness();
    await expect(
      h.abono([
        { method: 'cash', amountCents: 100, sourceTenantId: 't-centro' },
      ]),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_SOURCE_INVALID' });
  });
});

describe('cross-branch store credit — cancellation lock order', () => {
  const cancel = (h: ReturnType<typeof harness>) =>
    h.service.cancelSale(SALE_ID, ACTOR, { reason: 'OTHER' } as never);

  it('no cross-branch part → no restore lock (pre-T13a sequence)', async () => {
    const h = harness({
      lockedSale: null,
      crossRows: [
        { customerId: 'c-n', sourceTenantId: null, sourceCustomerId: null },
      ],
    });
    await expect(cancel(h)).rejects.toThrow();
    expect(h.sharedStoreCredit.lockForRestore).not.toHaveBeenCalled();
  });

  it('cross-branch parts → restore locks (sale customer + sources) BEFORE the customer lock and the sale', async () => {
    const h = harness({
      lockedSale: null,
      crossRows: [
        {
          customerId: 'c-n',
          sourceTenantId: 't-centro',
          sourceCustomerId: 'c-c',
        },
        {
          customerId: 'c-n',
          sourceTenantId: 't-centro',
          sourceCustomerId: 'c-c',
        },
      ],
    });
    await expect(cancel(h)).rejects.toThrow();
    expect(h.sharedStoreCredit.lockForRestore).toHaveBeenCalledTimes(1);
    const restoreAt = h.events.findIndex((e) => e.startsWith('restore:lock'));
    expect(h.events[restoreAt]).toBe(
      `restore:lock:${JSON.stringify({ tenantId: TENANT, customerId: 'c-n' })}:${JSON.stringify([{ tenantId: 't-centro', customerId: 'c-c' }])}`,
    );
    expect(restoreAt).toBeLessThan(h.events.indexOf('customer:lock'));
  });
});
