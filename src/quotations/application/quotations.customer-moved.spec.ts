/**
 * move-user-customer / T7 (doc 80 §4.4) — a customer moved to another
 * sucursal cannot be put on a quotation: `openDraft({ customerId })` and
 * `assignCustomer` answer 409 CUSTOMER_MOVED with `movedTo`, before any
 * write. A customer that was not moved is assigned as before.
 *
 * T7 follow-up (doc 80 §4.4) — the check is repeated in the save's
 * transaction under `FOR KEY SHARE` on the customer row (the move holds it
 * `FOR UPDATE`), so a move that commits in between is seen.
 */
import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Quotation } from '../domain/quotation.entity';
import type { IQuotationRepository } from '../domain/quotation.repository';
import { QuotationsService } from './quotations.service';

const TENANT = 'tenant-1';
const MOVED = 'moved-customer';
const NORMAL = 'normal-customer';

function draft() {
  return Quotation.fromPersistence({
    id: randomUUID(),
    sellerUserId: 'seller-1',
    customerId: null,
    globalPriceListId: null,
    priceListExplicitlySet: false,
    status: 'DRAFT',
    expiresAt: null,
    cancelReason: null,
    canceledAt: null,
    subtotalCents: 0,
    discountCents: 0,
    totalCents: 0,
    manuallyEnded: false,
    items: [],
    vetoedPromotionIds: [],
    optedInManualPromotionIds: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as never);
}

function setup(lockedOverride: Record<string, Record<string, unknown>> = {}) {
  const calls: string[] = [];
  const rows: Record<string, Record<string, unknown>> = {
    [MOVED]: {
      id: MOVED,
      globalPriceListId: null,
      movedToTenantId: 'norte',
      movedToCustomerId: 'there',
    },
    [NORMAL]: {
      id: NORMAL,
      globalPriceListId: null,
      movedToTenantId: null,
      movedToCustomerId: null,
    },
  };
  const client = {
    $queryRaw: jest.fn(async (query: { sql: string; values: unknown[] }) => {
      calls.push(
        `lock:${query.sql.includes('FOR KEY SHARE') ? 'KEY SHARE' : query.sql}`,
      );
      const id = query.values[0] as string;
      const row = lockedOverride[id] ?? rows[id];
      return row
        ? [
            {
              movedToTenantId: row.movedToTenantId,
              movedToCustomerId: row.movedToCustomerId,
            },
          ]
        : [];
    }),
    customer: {
      findUnique: jest.fn(
        async (args: { where: { id: string } }) => rows[args.where.id] ?? null,
      ),
      findFirst: jest.fn(
        async (args: { where: { id: string } }) => rows[args.where.id] ?? null,
      ),
    },
    tenant: { findUnique: jest.fn(async () => ({ name: 'Norte' })) },
    globalPriceList: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async () => null),
    },
    user: { findUnique: jest.fn(async () => null) },
  };
  const current = draft();
  const repo = {
    save: jest.fn(async (q: Quotation) => {
      calls.push('save');
      return q;
    }),
    findById: jest.fn(async () => current),
    findAll: jest.fn(),
    delete: jest.fn(),
  } as unknown as jest.Mocked<IQuotationRepository>;
  const service = new QuotationsService(
    repo,
    {
      getClient: () => client,
      getTenantId: () => TENANT,
      runInTransaction: jest.fn(async <T>(fn: () => Promise<T>) => {
        calls.push('tx');
        return fn();
      }),
    } as never,
    {
      batchResolvePriceMap: jest.fn(async () => new Map()),
      resolvePriceListGlobalIds: jest.fn(async () => new Map()),
      resolveProductCategoryBrandIds: jest.fn(async () => new Map()),
    } as never,
    {
      evaluate: jest.fn(async () => ({
        lines: [],
        order: null,
        availableManualPromotions: [],
        optedInManualPromotionIds: [],
      })),
    } as never,
    { send: jest.fn() } as never,
  );
  return { service, repo, current, calls };
}

const expectMoved = (error: unknown) => {
  expect(error).toBeInstanceOf(ConflictException);
  expect((error as ConflictException).getResponse()).toEqual({
    statusCode: 409,
    error: 'CUSTOMER_MOVED',
    message: 'Este cliente se movió a Norte.',
    movedTo: { tenantId: 'norte', name: 'Norte', customerId: 'there' },
    timestamp: expect.any(String),
  });
};

describe('QuotationsService — CUSTOMER_MOVED (doc 80 §4.4)', () => {
  it('openDraft with a moved customer → 409 CUSTOMER_MOVED, nothing saved', async () => {
    const { service, repo } = setup();
    const error = await service
      .openDraft('seller-1', { customerId: MOVED })
      .catch((e: unknown) => e);
    expectMoved(error);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('assignCustomer with a moved customer → 409 CUSTOMER_MOVED, nothing saved', async () => {
    const { service, repo, current } = setup();
    const error = await service
      .assignCustomer(current.id, { customerId: MOVED })
      .catch((e: unknown) => e);
    expectMoved(error);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('assignCustomer with a customer that was not moved saves as before', async () => {
    const { service, repo, current, calls } = setup();
    await expect(
      service.assignCustomer(current.id, { customerId: NORMAL }),
    ).resolves.toEqual(expect.objectContaining({ customerId: NORMAL }));
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(repo.save.mock.calls[0][0].customerId).toBe(NORMAL);
    // The customer row is key-share locked in the save's transaction first.
    expect(calls).toEqual(['tx', 'lock:KEY SHARE', 'save']);
  });

  it('openDraft with a customer that was not moved saves as before, under the key-share lock', async () => {
    const { service, repo, calls } = setup();
    await expect(
      service.openDraft('seller-1', { customerId: NORMAL }),
    ).resolves.toEqual(expect.objectContaining({ customerId: NORMAL }));
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['tx', 'lock:KEY SHARE', 'save']);
  });

  it('openDraft without a customer takes no customer lock', async () => {
    const { service, repo, calls } = setup();
    await service.openDraft('seller-1', {});
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['save']);
  });

  const movedMeanwhile = {
    [NORMAL]: {
      id: NORMAL,
      movedToTenantId: 'norte',
      movedToCustomerId: 'there',
    },
  };

  it('assignCustomer: a move that committed after the first read is seen under the lock → 409, nothing saved', async () => {
    const { service, repo, current } = setup(movedMeanwhile);
    const error = await service
      .assignCustomer(current.id, { customerId: NORMAL })
      .catch((e: unknown) => e);
    expectMoved(error);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('openDraft: a move that committed after the first read is seen under the lock → 409, nothing saved', async () => {
    const { service, repo } = setup(movedMeanwhile);
    const error = await service
      .openDraft('seller-1', { customerId: NORMAL })
      .catch((e: unknown) => e);
    expectMoved(error);
    expect(repo.save).not.toHaveBeenCalled();
  });
});
