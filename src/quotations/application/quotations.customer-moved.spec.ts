/**
 * move-user-customer / T7 (doc 80 §4.4) — a customer moved to another
 * sucursal cannot be put on a quotation: `openDraft({ customerId })` and
 * `assignCustomer` answer 409 CUSTOMER_MOVED with `movedTo`, before any
 * write. A customer that was not moved is assigned as before.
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

function setup() {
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
    save: jest.fn(async (q: Quotation) => q),
    findById: jest.fn(async () => current),
    findAll: jest.fn(),
    delete: jest.fn(),
  } as unknown as jest.Mocked<IQuotationRepository>;
  const service = new QuotationsService(
    repo,
    { getClient: () => client, getTenantId: () => TENANT } as never,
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
  return { service, repo, current };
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
    const { service, repo, current } = setup();
    await service
      .assignCustomer(current.id, { customerId: NORMAL })
      .catch(() => undefined);
    expect(repo.save).toHaveBeenCalled();
    expect(repo.save.mock.calls[0][0].customerId).toBe(NORMAL);
  });
});
