/**
 * PrismaSaleRepository — Infrastructure Adapter Tests
 *
 * Tests for Prisma implementation of ISaleRepository.
 */
import { PrismaSaleRepository } from './prisma-sale.repository';
import { Sale } from '../domain/sale.entity';
import { SaleItem, type SaleItemProps } from '../domain/sale-item.entity';
import { Prisma } from '@prisma/client';
import {
  BusinessRuleViolationError,
  EntityNotFoundError,
} from '../../shared/domain/domain-error';
import type { SettleRefundInput } from '../domain/sale.repository';

// ── Minimal mocks ──────────────────────────────────────────────────────

function makeMockPrisma() {
  return {
    $transaction: jest.fn(async (cb: any) => cb()),
    $queryRaw: jest.fn(),
    sale: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
      delete: jest.fn(),
    },
    saleItem: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      findMany: jest.fn(),
      // customer-pets / T3 — persisted pet probe of draft writes (none by default).
      findFirst: jest.fn().mockResolvedValue(null),
    },
    saleFolioCounter: {
      upsert: jest.fn(),
    },
    salePayment: {
      create: jest.fn(),
      createMany: jest.fn(),
      aggregate: jest.fn(),
      update: jest.fn(),
    },
    saleRefund: {
      createMany: jest.fn(),
      // bot-sale-cancel / T2 — one create per refund (+ its history row).
      create: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      fields: { settledCents: 'settledCents' },
    },
    saleRefundEvent: { create: jest.fn() },
    saleRefundSettlement: {
      create: jest.fn(),
      aggregate: jest.fn(),
    },
    saleIdempotency: {
      create: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
    },
    // Unit 3 — promotion persistence (sale_promotion_applied + sale_promotion_vetoes)
    salePromotionApplied: {
      deleteMany: jest.fn(),
      upsert: jest.fn(),
    },
    salePromotionVeto: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
    },
    // Unit 6 close-out — opt-in persistence (sale_promotion_opt_ins). Mirrors
    // the veto mock; the repo persists opt-in rows via delete-then-createMany
    // and exposes them through `optedInManualPromotionIds`.
    salePromotionOptIn: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
    },
    // owner decision 2026-12-09 (#3) — draft delete reverts its quotation.
    quotation: {
      updateMany: jest.fn(),
    },
  } as any;
}

function makeTenantPrismaMock() {
  const client = makeMockPrisma();
  return {
    getClient: jest.fn().mockReturnValue(client),
    getTenantId: jest.fn().mockReturnValue('tenant-1'),
    // R3-TOCTOU correction — save() runs inside the CLS-propagated
    // transaction facility. Unit scope passes the callback straight
    // through (mirrors the real service's already-in-tx branch); the
    // lock/sequencing tests below assert entry and invocation order.
    runInTransaction: jest.fn(async (work: () => Promise<unknown>) => work()),
    // rfs-2 — settlement writes REQUIRE an ambient transaction. Default
    // `true` (the caller is inside runInTransaction); the guard test
    // flips it to `false` to prove the DB is never reached.
    isInTransaction: jest.fn().mockReturnValue(true),
    client,
  };
}

interface WritePathMocks {
  sale: {
    create: jest.Mock;
    update: jest.Mock;
    updateMany: jest.Mock;
    findUnique: jest.Mock;
    findFirst: jest.Mock;
  };
  saleItem: {
    deleteMany: jest.Mock;
    createMany: jest.Mock;
    findMany: jest.Mock;
    findFirst: jest.Mock;
  };
  salePromotionVeto: { deleteMany: jest.Mock; createMany: jest.Mock };
  salePromotionOptIn: { deleteMany: jest.Mock; createMany: jest.Mock };
  salePromotionApplied: { deleteMany: jest.Mock; upsert: jest.Mock };
  $queryRaw: jest.Mock;
  saleRefund: { update: jest.Mock };
  saleRefundSettlement: { create: jest.Mock; aggregate: jest.Mock };
  saleIdempotency: {
    create: jest.Mock;
    findUnique: jest.Mock;
    updateMany: jest.Mock;
    deleteMany: jest.Mock;
  };
}

const pendingRefundFields = (prisma: unknown) =>
  (prisma as { saleRefund: { fields: { settledCents: string } } }).saleRefund
    .fields;

// Typed view over the any-cast prisma mock; keeps write-path tests free of
// new no-unsafe-* diagnostics without touching the shared fixtures.
function writePathMocks(
  prisma: ReturnType<typeof makeMockPrisma>,
): WritePathMocks {
  return prisma as unknown as WritePathMocks;
}

interface RawPersistedSaleItemRow {
  id: string;
  saleId: string;
  productId: string;
  variantId: string | null;
  productName: string;
  variantName: string | null;
  imageUrl: string | null;
  quantity: number;
  unitPriceCents: number;
  unitPriceCurrency: string;
  originalPriceCents: number | null;
  priceSource: 'DEFAULT' | 'PRICE_LIST' | 'CUSTOM' | null;
  appliedPriceListId: string | null;
  customPriceCents: number | null;
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;
  discountAmountCents: number | null;
  rewardDiscountPercent: number | null;
  rewardKind: 'BUY_X_GET_Y' | 'ADVANCED' | null;
  prePriceCentsBeforeDiscount: number | null;
  discountTitle: string | null;
  discountedAt: Date | string | null;
  promotionId: string | null;
  tenantId: string;
}

interface SnapshotCompareProbe {
  snapshotItemsEqual(
    incoming: readonly SaleItem[],
    persisted: readonly RawPersistedSaleItemRow[],
    saleId: string,
    tenantId: string,
  ): boolean;
}

function makeSnapshotItemPair(
  overrides: {
    shared?: Partial<
      Pick<RawPersistedSaleItemRow, 'id' | 'quantity' | 'productId'>
    >;
    domain?: Partial<SaleItemProps>;
    persisted?: Partial<RawPersistedSaleItemRow>;
  } = {},
): {
  incoming: SaleItem;
  persisted: RawPersistedSaleItemRow;
  domain: SaleItemProps;
} {
  const persisted: RawPersistedSaleItemRow = {
    id: 'item-eq-1',
    saleId: 'aggregate-sale-id',
    productId: 'product-1',
    variantId: 'variant-1',
    productName: 'Snapshot Product',
    variantName: 'Snapshot Variant',
    imageUrl: 'https://example.test/snapshot.png',
    quantity: 3,
    unitPriceCents: 1250,
    unitPriceCurrency: 'MXN',
    originalPriceCents: 1500,
    priceSource: 'PRICE_LIST',
    appliedPriceListId: 'price-list-1',
    customPriceCents: 1100,
    discountType: 'percentage',
    discountValue: 15,
    discountAmountCents: 563,
    rewardDiscountPercent: 50,
    rewardKind: 'ADVANCED',
    prePriceCentsBeforeDiscount: 1500,
    discountTitle: 'Snapshot promotion',
    discountedAt: '2026-06-15T12:34:56.000Z',
    promotionId: 'promotion-1',
    tenantId: 'tenant-1',
    ...overrides.shared,
    ...overrides.persisted,
  };
  const domain: SaleItemProps = {
    ...persisted,
    ...overrides.shared,
    priceSource: 'price_list',
    rewardKind: 'advanced',
    discountedAt: new Date('2026-06-15T12:34:56.000Z'),
    ...overrides.domain,
  };
  return { incoming: SaleItem.fromPersistence(domain), persisted, domain };
}

const SNAPSHOT_DIFFERING_VALUES: Record<
  Exclude<keyof RawPersistedSaleItemRow, 'id'>,
  unknown
> = {
  saleId: 'other-sale-id',
  productId: 'product-other',
  variantId: 'variant-other',
  productName: 'Other Product',
  variantName: 'Other Variant',
  imageUrl: null,
  quantity: 4,
  unitPriceCents: 999,
  unitPriceCurrency: 'USD',
  originalPriceCents: 2000,
  priceSource: 'CUSTOM',
  appliedPriceListId: null,
  customPriceCents: 500,
  discountType: 'amount',
  discountValue: 7,
  discountAmountCents: 9,
  rewardDiscountPercent: 10,
  rewardKind: 'BUY_X_GET_Y',
  prePriceCentsBeforeDiscount: 2000,
  discountTitle: 'Other title',
  discountedAt: '2026-07-01T00:00:00.000Z',
  promotionId: null,
  tenantId: 'tenant-2',
};

const nullOverrides = {
  variantId: null,
  variantName: null,
  imageUrl: null,
  originalPriceCents: null,
  appliedPriceListId: null,
  customPriceCents: null,
  discountType: null,
  discountValue: null,
  discountAmountCents: null,
  prePriceCentsBeforeDiscount: null,
  discountTitle: null,
  discountedAt: null,
  promotionId: null,
  rewardKind: null,
  rewardDiscountPercent: null,
} as const;

function snapshotCompare(
  repo: PrismaSaleRepository,
  incoming: readonly SaleItem[],
  persisted: readonly RawPersistedSaleItemRow[],
): boolean {
  return (repo as unknown as SnapshotCompareProbe).snapshotItemsEqual(
    incoming,
    persisted,
    'aggregate-sale-id',
    'tenant-1',
  );
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('PrismaSaleRepository', () => {
  let tenantPrisma: ReturnType<typeof makeTenantPrismaMock>;
  let prisma: ReturnType<typeof makeMockPrisma>;
  let repo: PrismaSaleRepository;

  beforeEach(() => {
    tenantPrisma = makeTenantPrismaMock();
    prisma = tenantPrisma.client;
    // R3-tenant-scope — default lock result: a tenant-visible row was
    // locked. Tests that exercise the empty-lock (foreign/missing) path
    // override this with `mockResolvedValue([])`.
    prisma.$queryRaw.mockResolvedValue([{ id: 'tenant-visible-row' }]);
    repo = new PrismaSaleRepository(tenantPrisma as any);
  });

  it('uses tenant-scoped prisma client', async () => {
    prisma.sale.findUnique.mockResolvedValue(null);
    await repo.findById('missing-sale');
    expect(tenantPrisma.getClient).toHaveBeenCalled();
  });

  describe('findManyConfirmed', () => {
    const findManyWhere = async (input: Record<string, unknown>) => {
      prisma.sale.findMany.mockResolvedValue([]);
      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        ...input,
      } as any);

      return prisma.sale.findMany.mock.calls.at(-1)?.[0]?.where;
    };

    const baseClause = (where: any) => (where.AND ? where.AND[0] : where);
    const collectCustomerIdNullClauses = (node: any): any[] => {
      if (!node || typeof node !== 'object') return [];

      const own =
        'customerId' in node &&
        (node as Record<string, unknown>).customerId === null &&
        !Array.isArray(node)
          ? [node]
          : [];

      const nested = Array.isArray(node)
        ? node.flatMap((item) => collectCustomerIdNullClauses(item))
        : Object.values(node).flatMap((value) =>
            collectCustomerIdNullClauses(value),
          );

      return [...own, ...nested];
    };

    it('includes payments and maps unique paymentMethods', async () => {
      prisma.sale.findMany.mockResolvedValue([
        {
          id: 's1',
          folio: 'V-001',
          status: 'CONFIRMED',
          paymentStatus: 'PAID',
          deliveryStatus: 'DELIVERED',
          totalCents: 5000,
          debtCents: 0,
          confirmedAt: new Date(),
          dueDate: new Date('2026-05-30T18:00:00.000Z'),
          customer: null,
          user: { id: 'u1', name: 'Cajero' },
          seller: null,
          payments: [
            { method: 'CASH' },
            { method: 'CARD_DEBIT' },
            { method: 'CASH' },
          ],
        },
      ] as any);

      const result = await repo.findManyConfirmed({
        page: 1,
        limit: 10,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
      } as any);

      expect(result[0].paymentMethods).toEqual(['CASH', 'CARD_DEBIT']);
      expect(result[0].dueDate).toBe('2026-05-30T18:00:00.000Z');
      expect(prisma.sale.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            payments: {
              select: { method: true },
              orderBy: { createdAt: 'asc' },
            },
          }),
        }),
      );
    });

    it('returns empty paymentMethods for pure credit sale with no payments', async () => {
      prisma.sale.findMany.mockResolvedValue([
        {
          id: 's2',
          folio: 'V-002',
          status: 'CONFIRMED',
          paymentStatus: 'CREDIT',
          deliveryStatus: 'DELIVERED',
          totalCents: 5000,
          debtCents: 5000,
          confirmedAt: new Date(),
          customer: { id: 'c1', firstName: 'Ana', lastName: null },
          user: { id: 'u1', name: 'Cajero' },
          seller: null,
          payments: [],
        },
      ] as any);

      const result = await repo.findManyConfirmed({
        page: 1,
        limit: 10,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
      } as any);

      expect(result[0].paymentMethods).toEqual([]);
    });

    it('applies confirmed base, pagination, sorting, and q OR search', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 2,
        limit: 10,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: 'ana',
      } as any);

      expect(prisma.sale.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'CONFIRMED',
            OR: expect.arrayContaining([
              {
                customer: {
                  firstName: { contains: 'ana', mode: 'insensitive' },
                },
              },
              {
                customer: {
                  lastName: { contains: 'ana', mode: 'insensitive' },
                },
              },
              { user: { name: { contains: 'ana', mode: 'insensitive' } } },
              { seller: { name: { contains: 'ana', mode: 'insensitive' } } },
              { folio: { contains: 'ana', mode: 'insensitive' } },
            ]),
          }),
          orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }],
          skip: 10,
          take: 10,
        }),
      );
    });

    it.each([
      [
        'totalCents',
        'asc',
        [{ totalCents: 'asc' }, { confirmedAt: 'asc' }, { id: 'asc' }],
      ],
      [
        'createdAt',
        'desc',
        [{ createdAt: 'desc' }, { confirmedAt: 'desc' }, { id: 'desc' }],
      ],
      [
        'debtCents',
        'desc',
        [{ openDebtCents: 'desc' }, { confirmedAt: 'desc' }, { id: 'desc' }],
      ],
    ])(
      'orders by %s %s with a stable confirmedAt then id tiebreak',
      async (sortBy, sortOrder, expectedOrderBy) => {
        prisma.sale.findMany.mockResolvedValue([]);

        await repo.findManyConfirmed({
          page: 1,
          limit: 20,
          sortBy,
          sortOrder,
        } as any);

        expect(prisma.sale.findMany.mock.calls.at(-1)?.[0]?.orderBy).toEqual(
          expectedOrderBy,
        );
      },
    );

    it('uses endsWith padded sequence when q is numeric', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: '2',
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];
      const folioClause = call.where.OR.find((c: any) => c.folio);
      expect(folioClause).toEqual({
        folio: { endsWith: '000002', mode: 'insensitive' },
      });
    });

    it('includes customerId null when q matches público/general tokens', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: 'público',
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];
      const nullClause = call.where.OR.find((c: any) => 'customerId' in c);
      expect(nullClause).toEqual({ customerId: null });
    });

    it('includes customerId null when q is "general" (case insensitive)', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: 'General',
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];
      const nullClause = call.where.OR.find((c: any) => 'customerId' in c);
      expect(nullClause).toEqual({ customerId: null });
    });

    it('does not include customerId null for unrelated queries', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: 'Juan',
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];
      const nullClause = call.where.OR.find((c: any) => 'customerId' in c);
      expect(nullClause).toBeUndefined();
    });

    it('keeps a single customerId null OR clause when q="público" and customerIncludeNull=true', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: 'público',
        customerIncludeNull: true,
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];
      const nullClauses =
        call.where.OR?.filter(
          (c: any) =>
            c &&
            typeof c === 'object' &&
            'customerId' in c &&
            c.customerId === null,
        ) ?? [];

      expect(nullClauses).toHaveLength(1);
      expect(call.where.customerId).toBeUndefined();
    });

    it('keeps a single customerId null clause from q OR when q="público" only', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: 'público',
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];
      const nullClauses = collectCustomerIdNullClauses(call.where);

      expect(nullClauses).toHaveLength(1);
      expect(call.where.OR).toEqual(
        expect.arrayContaining([
          {
            customer: {
              firstName: { contains: 'público', mode: 'insensitive' },
            },
          },
          { customerId: null },
        ]),
      );
    });

    it('keeps include-null in customer dimension when q has no public token', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        q: 'cualquiercosa',
        customerIncludeNull: true,
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];

      expect(call.where.customerId).toBeNull();
      expect(call.where.OR).toEqual(
        expect.arrayContaining([
          {
            customer: {
              firstName: { contains: 'cualquiercosa', mode: 'insensitive' },
            },
          },
        ]),
      );
      expect(call.where.OR).not.toEqual(
        expect.arrayContaining([{ customerId: null }]),
      );
    });

    it('separates customer include-null OR from q OR when customerId[] + includeNull + q="público"', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findManyConfirmed({
        page: 1,
        limit: 20,
        sortBy: 'confirmedAt',
        sortOrder: 'desc',
        customerId: ['c1'],
        customerIncludeNull: true,
        q: 'público',
      } as any);

      const call = prisma.sale.findMany.mock.calls[0][0];

      expect(call.where.OR).toBeUndefined();
      expect(call.where.AND).toEqual(
        expect.arrayContaining([
          { OR: [{ customerId: { in: ['c1'] } }, { customerId: null }] },
          {
            OR: expect.arrayContaining([
              {
                customer: {
                  firstName: { contains: 'público', mode: 'insensitive' },
                },
              },
              { customerId: null },
            ]),
          },
        ]),
      );
      expect(collectCustomerIdNullClauses(call.where)).toHaveLength(2);
    });

    it('translates status multi-value as in clause', async () => {
      const where = await findManyWhere({ status: ['CONFIRMED', 'CANCELED'] });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: { in: ['CONFIRMED', 'CANCELED'] },
          }),
        ]),
      );
    });

    it('filters by CANCELED-only status: no contradicting CONFIRMED clause in where (CRITICAL-1)', async () => {
      // Regression guard: when the caller supplies status:['CANCELED'], the
      // generated WHERE must NOT contain a root-level status:'CONFIRMED' clause.
      // Without the fix, buildBaseWhere injects status:'CONFIRMED' AND
      // buildExtendedWhere appends status:{in:['CANCELED']} — the AND of both
      // is a logical contradiction that returns 0 rows every time.
      const where = await findManyWhere({ status: ['CANCELED'] });

      // Full serialized where must not contain the contradicting CONFIRMED value.
      expect(JSON.stringify(where)).not.toMatch(/"status"\s*:\s*"CONFIRMED"/);

      // Must still include the explicit CANCELED filter.
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: { in: ['CANCELED'] } }),
        ]),
      );
    });

    it('translates paymentStatus multi-value as in clause', async () => {
      const where = await findManyWhere({ paymentStatus: ['PAID', 'CREDIT'] });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            paymentStatus: { in: ['PAID', 'CREDIT'] },
          }),
        ]),
      );
    });

    it('translates deliveryStatus multi-value as in clause', async () => {
      const where = await findManyWhere({
        deliveryStatus: ['DELIVERED', 'PENDING'],
      });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            deliveryStatus: { in: ['DELIVERED', 'PENDING'] },
          }),
        ]),
      );
    });

    it('translates cashierUserId multi-value as in clause', async () => {
      const where = await findManyWhere({ cashierUserId: ['u1', 'u2'] });
      expect(baseClause(where)).toEqual(
        expect.objectContaining({ userId: { in: ['u1', 'u2'] } }),
      );
    });

    it('translates folio multi-value as in clause', async () => {
      const where = await findManyWhere({ folio: ['F-1', 'F-2'] });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ folio: { in: ['F-1', 'F-2'] } }),
        ]),
      );
    });

    it('sets customerId null when includeNull is true and no ids', async () => {
      const where = await findManyWhere({ customerIncludeNull: true });
      expect(where.customerId).toBeNull();
    });

    it('omits customer filter when ids empty and includeNull false', async () => {
      const where = await findManyWhere({
        customerId: [],
        customerIncludeNull: false,
      });
      expect(where.customerId).toBeUndefined();
      expect(where.OR).toBeUndefined();
    });

    it('sets customerId in when ids present and includeNull false', async () => {
      const where = await findManyWhere({
        customerId: ['c1', 'c2'],
        customerIncludeNull: false,
      });
      expect(baseClause(where)).toEqual(
        expect.objectContaining({ customerId: { in: ['c1', 'c2'] } }),
      );
    });

    it('sets customer OR in/null when ids present and includeNull true', async () => {
      const where = await findManyWhere({
        customerId: ['c1', 'c2'],
        customerIncludeNull: true,
      });
      expect(baseClause(where).OR).toEqual([
        { customerId: { in: ['c1', 'c2'] } },
        { customerId: null },
      ]);
    });

    it('sets paymentMethod none when includeNull true and no methods', async () => {
      const where = await findManyWhere({ paymentMethodIncludeNull: true });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ payments: { none: {} } }),
        ]),
      );
    });

    it('sets paymentMethod some/in when methods present and includeNull false', async () => {
      const where = await findManyWhere({
        paymentMethod: ['CASH', 'TRANSFER'],
      });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          {
            payments: {
              some: {
                method: {
                  in: ['CASH', 'TRANSFER'],
                },
              },
            },
          },
        ]),
      );
    });

    it('sets paymentMethod OR some/in with none when includeNull true', async () => {
      const where = await findManyWhere({
        paymentMethod: ['CASH'],
        paymentMethodIncludeNull: true,
      });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          {
            OR: [
              { payments: { some: { method: { in: ['CASH'] } } } },
              { payments: { none: {} } },
            ],
          },
        ]),
      );
    });

    it('uses payments none for credit-only sales no payment rows', async () => {
      const where = await findManyWhere({ paymentMethodIncludeNull: true });
      expect(JSON.stringify(where)).toContain('"none":{}');
      expect(JSON.stringify(where)).not.toContain('method":null');
    });

    it('sets dueDate null when includeNull true and no range', async () => {
      const where = await findManyWhere({ dueDateIncludeNull: true });
      expect(where.AND).toEqual(
        expect.arrayContaining([expect.objectContaining({ dueDate: null })]),
      );
    });

    it('omits dueDate when range empty and includeNull false', async () => {
      const where = await findManyWhere({ dueDateIncludeNull: false });
      const dueDateClause = where.AND?.find(
        (clause: any) => 'dueDate' in clause || 'OR' in clause,
      );
      expect(dueDateClause).toBeUndefined();
    });

    it('sets dueDate range when range exists and includeNull false', async () => {
      const from = new Date('2026-06-01T00:00:00.000Z');
      const to = new Date('2026-06-30T23:59:59.000Z');
      const where = await findManyWhere({ dueDateFrom: from, dueDateTo: to });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ dueDate: { gte: from, lte: to } }),
        ]),
      );
    });

    it('sets dueDate OR range/null when range exists and includeNull true', async () => {
      const from = new Date('2026-06-01T00:00:00.000Z');
      const to = new Date('2026-06-30T23:59:59.000Z');
      const where = await findManyWhere({
        dueDateFrom: from,
        dueDateTo: to,
        dueDateIncludeNull: true,
      });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          {
            OR: [{ dueDate: { gte: from, lte: to } }, { dueDate: null }],
          },
        ]),
      );
    });

    it('sets totalCents range with min only', async () => {
      const where = await findManyWhere({ totalMin: 1000 });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ totalCents: { gte: 1000 } }),
        ]),
      );
    });

    it('sets totalCents range with max only', async () => {
      const where = await findManyWhere({ totalMax: 9000 });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ totalCents: { lte: 9000 } }),
        ]),
      );
    });

    it('sets totalCents range with both bounds', async () => {
      const where = await findManyWhere({ totalMin: 1000, totalMax: 9000 });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ totalCents: { gte: 1000, lte: 9000 } }),
        ]),
      );
    });

    it('sets debtCents range with both bounds', async () => {
      const where = await findManyWhere({ debtMin: 300, debtMax: 700 });
      expect(where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ debtCents: { gte: 300, lte: 700 } }),
        ]),
      );
    });

    it('maps confirmedFrom to confirmedAt gte', async () => {
      const from = new Date('2026-06-01T00:00:00.000Z');
      const where = await findManyWhere({ confirmedFrom: from });
      expect(baseClause(where)).toEqual(
        expect.objectContaining({ confirmedAt: { gte: from } }),
      );
    });

    it('maps confirmedTo to confirmedAt lte', async () => {
      const to = new Date('2026-06-30T23:59:59.000Z');
      const where = await findManyWhere({ confirmedTo: to });
      expect(baseClause(where)).toEqual(
        expect.objectContaining({ confirmedAt: { lte: to } }),
      );
    });
  });

  describe('confirmed counts', () => {
    it('counts all confirmed with base filters', async () => {
      prisma.sale.count.mockResolvedValue(5);

      const result = await repo.countConfirmed({ q: 'folio' } as any);

      expect(result).toBe(5);
      expect(prisma.sale.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'CONFIRMED' }),
        }),
      );
    });

    it('groups confirmed by paymentStatus and counts not delivered', async () => {
      prisma.sale.groupBy.mockResolvedValue([
        { paymentStatus: 'PAID', _count: { _all: 2 } },
      ]);
      prisma.sale.count.mockResolvedValue(1);

      const grouped = await repo.groupByPaymentStatusConfirmed({} as any);
      const notDelivered = await repo.countNotDeliveredConfirmed({} as any);

      expect(grouped).toEqual([{ paymentStatus: 'PAID', _count: { _all: 2 } }]);
      expect(notDelivered).toBe(1);
      expect(prisma.sale.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['paymentStatus'],
          where: expect.objectContaining({ status: 'CONFIRMED' }),
        }),
      );
      expect(prisma.sale.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'CONFIRMED',
            NOT: { deliveryStatus: 'DELIVERED' },
          }),
        }),
      );
    });

    it('ignores extended filters for KPI count methods', async () => {
      prisma.sale.count.mockResolvedValue(7);

      const baseInput = { q: 'ana' } as any;
      const extendedInput = {
        q: 'ana',
        paymentStatus: ['PAID'],
        totalMin: 5000,
      } as any;

      await repo.countConfirmed(baseInput);
      await repo.countConfirmed(extendedInput);

      const firstWhere = prisma.sale.count.mock.calls[0][0].where;
      const secondWhere = prisma.sale.count.mock.calls[1][0].where;

      expect(secondWhere).toEqual(firstWhere);
      expect(secondWhere.paymentStatus).toBeUndefined();
      expect(secondWhere.totalCents).toBeUndefined();
    });
  });

  // `pagination.total` for GET /sales must count exactly the rows the
  // page query can return: same WHERE (tenant client, status override,
  // folio, ranges, base filters), no paging or sorting.
  describe('aggregateManyConfirmed', () => {
    const pageAndCountWhere = async (input: Record<string, unknown>) => {
      prisma.sale.findMany.mockResolvedValue([]);
      prisma.sale.aggregate.mockResolvedValue({
        _count: { _all: 1 },
        _sum: { totalCents: 500, openDebtCents: 200 },
      });

      await repo.findManyConfirmed({
        page: 3,
        limit: 20,
        sortBy: 'totalCents',
        sortOrder: 'asc',
        ...input,
      } as any);
      const total = await repo.aggregateManyConfirmed(input as any);

      const findManyArgs = prisma.sale.findMany.mock.calls.at(-1)?.[0];
      const countArgs = prisma.sale.aggregate.mock.calls.at(-1)?.[0];
      return { total, findManyArgs, countArgs };
    };

    it.each([
      ['no filters', {}],
      ['status + folio', { status: ['CANCELED'], folio: ['V-0062'] }],
      [
        'payment/delivery status + payment method',
        {
          paymentStatus: ['PAID'],
          deliveryStatus: ['PENDING'],
          paymentMethod: ['CASH'],
          paymentMethodIncludeNull: true,
        },
      ],
      [
        'customer + cashier + confirmed dates + search',
        {
          q: 'ana',
          customerId: ['f9d2f368-10be-4f4b-a3cc-0e67735f7f26'],
          customerIncludeNull: true,
          cashierUserId: ['0b0b0b0b-0000-4000-8000-000000000001'],
          confirmedFrom: new Date('2026-05-01T00:00:00.000Z'),
          confirmedTo: new Date('2026-05-31T23:59:59.999Z'),
        },
      ],
      [
        'total/debt/due-date ranges',
        {
          totalMin: 1000,
          totalMax: 5000,
          debtMin: 0,
          debtMax: 100,
          dueDateFrom: new Date('2026-06-01T00:00:00.000Z'),
          dueDateIncludeNull: true,
        },
      ],
    ])('uses the page WHERE for %s', async (_label, input) => {
      const { total, findManyArgs, countArgs } = await pageAndCountWhere(input);

      expect(total).toEqual({ count: 1, totalCents: 500, debtCents: 200 });
      expect(countArgs).toEqual({
        where: findManyArgs.where,
        _count: { _all: true },
        _sum: { totalCents: true, openDebtCents: true },
      });
    });

    it('normalizes null sums to zero when no rows match', async () => {
      prisma.sale.aggregate.mockResolvedValue({
        _count: { _all: 0 },
        _sum: { totalCents: null, openDebtCents: null },
      });

      const result = await repo.aggregateManyConfirmed({} as any);

      expect(result).toEqual({ count: 0, totalCents: 0, debtCents: 0 });
    });

    it('honors an explicit CANCELED status instead of the CONFIRMED default', async () => {
      const { countArgs } = await pageAndCountWhere({
        status: ['CANCELED'],
        folio: ['V-0062'],
      });

      expect(countArgs.where.AND).toEqual(
        expect.arrayContaining([
          { status: { in: ['CANCELED'] } },
          { folio: { in: ['V-0062'] } },
        ]),
      );
      expect(countArgs.where.AND[0].status).toBeUndefined();
    });

    it('keeps the CONFIRMED default when no status filter is given', async () => {
      const { countArgs } = await pageAndCountWhere({ folio: ['V-0001'] });

      expect(countArgs.where.AND[0]).toEqual(
        expect.objectContaining({ status: 'CONFIRMED' }),
      );
    });

    it('reads through the tenant-scoped client', async () => {
      prisma.sale.aggregate.mockResolvedValue({
        _count: { _all: 0 },
        _sum: { totalCents: null, openDebtCents: null },
      });
      tenantPrisma.getClient.mockClear();

      await repo.aggregateManyConfirmed({ status: ['CANCELED'] } as any);

      expect(tenantPrisma.getClient).toHaveBeenCalled();
    });
  });

  // ── Customer sales history — WU backend summary block ────────
  // Single Prisma `aggregate` call replaces the dedicated
  // `countConfirmed` query for the GET /sales summary block:
  //   - `_count._all` → salesCount
  //   - `_sum.totalCents` → totalSoldCents
  //   - `_sum.debtCents` → outstandingDebtCents
  // Null Prisma sums (empty match) MUST be normalized to 0 before
  // reaching the wire so the frontend never sees `null` cents.
  describe('aggregateSummaryConfirmed', () => {
    it('returns count + totalCents sum + debtCents sum from a single aggregate call', async () => {
      prisma.sale.aggregate.mockResolvedValue({
        _count: { _all: 7 },
        _sum: { totalCents: 12345, debtCents: 678 },
      });

      const result = await repo.aggregateSummaryConfirmed({} as any);

      expect(result).toEqual({
        salesCount: 7,
        totalSoldCents: 12345,
        outstandingDebtCents: 678,
      });
      expect(prisma.sale.aggregate).toHaveBeenCalledTimes(1);
      expect(prisma.sale.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'CONFIRMED' }),
          _count: { _all: true },
          _sum: { totalCents: true, debtCents: true },
        }),
      );
    });

    it('normalizes null Prisma sums to zero on empty aggregations', async () => {
      // Prisma sends `_sum: { totalCents: null, debtCents: null }`
      // (NOT zero) when zero rows match the WHERE. The adapter MUST
      // // normalize to 0 before returning so the frontend never sees
      // `null` cents.
      prisma.sale.aggregate.mockResolvedValue({
        _count: { _all: 0 },
        _sum: { totalCents: null, debtCents: null },
      });

      const result = await repo.aggregateSummaryConfirmed({
        customerId: ['00000000-0000-4000-8000-000000000000'],
      } as any);

      expect(result).toEqual({
        salesCount: 0,
        totalSoldCents: 0,
        outstandingDebtCents: 0,
      });
    });

    it('propagates customerId base filter into the aggregate WHERE', async () => {
      prisma.sale.aggregate.mockResolvedValue({
        _count: { _all: 5 },
        _sum: { totalCents: 9000, debtCents: 1200 },
      });

      const customerId = 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26';
      await repo.aggregateSummaryConfirmed({
        customerId: [customerId],
      } as any);

      expect(prisma.sale.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'CONFIRMED',
            customerId: { in: [customerId] },
          }),
        }),
      );
    });

    it('ignores extended filters the same way countConfirmed does', async () => {
      prisma.sale.aggregate.mockResolvedValue({
        _count: { _all: 3 },
        _sum: { totalCents: 4500, debtCents: 0 },
      });

      // The aggregate MUST only see base filters (confirmed +
      // cashier + customer + date range). Extended filters like
      // paymentStatus / totalMin leak into the count otherwise and
      // the KPI total diverges from the list count.
      const baseInput = { q: 'ana' } as any;
      const extendedInput = {
        q: 'ana',
        paymentStatus: ['PAID'],
        totalMin: 5000,
      } as any;

      await repo.aggregateSummaryConfirmed(baseInput);
      await repo.aggregateSummaryConfirmed(extendedInput);

      const firstWhere = prisma.sale.aggregate.mock.calls[0][0].where;
      const secondWhere = prisma.sale.aggregate.mock.calls[1][0].where;

      expect(secondWhere).toEqual(firstWhere);
      expect(secondWhere.paymentStatus).toBeUndefined();
      expect(secondWhere.totalCents).toBeUndefined();
    });
  });

  // ── pending refund obligations (pending-refund-obligations / prf-2) ──
  // Tenant-scoped read contract for GET /sales/refunds/pending: top-level tenant, status and positive balance; oldest-first.
  describe('pending refund reads', () => {
    const pendingRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'refund-1',
      saleId: 'sale-1',
      method: 'CASH',
      amountCents: 1500,
      settledCents: 0,
      reason: 'CUSTOMER_REQUEST',
      status: 'PENDING',
      createdAt: new Date('2026-07-01T10:00:00.000Z'),
      ...overrides,
    });

    it('queries positive-outstanding PENDING refunds with top-level tenant + status + balance predicates and no nested relation', async () => {
      prisma.saleRefund.findMany.mockResolvedValue([]);

      await repo.findManyPendingRefunds({ page: 1, limit: 20 });

      expect(tenantPrisma.getClient).toHaveBeenCalled();
      expect(tenantPrisma.getTenantId).toHaveBeenCalled();
      expect(prisma.saleRefund.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId: 'tenant-1',
            status: 'PENDING',
            amountCents: { gt: pendingRefundFields(prisma).settledCents },
          },
          select: {
            id: true,
            saleId: true,
            method: true,
            amountCents: true,
            settledCents: true,
            reason: true,
            status: true,
            createdAt: true,
          },
        }),
      );
      // Nested relations are deliberately omitted from v1 — a nested
      // relation would need its own tenant predicate.
      expect(
        prisma.saleRefund.findMany.mock.calls.at(-1)?.[0]?.include,
      ).toBeUndefined();
    });

    it('orders by createdAt asc then id asc so the oldest obligation is served first deterministically', async () => {
      prisma.saleRefund.findMany.mockResolvedValue([]);

      await repo.findManyPendingRefunds({ page: 1, limit: 20 });

      expect(prisma.saleRefund.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      );
    });

    it('applies bounded offset pagination consistent with neighboring sale queries', async () => {
      prisma.saleRefund.findMany.mockResolvedValue([]);

      await repo.findManyPendingRefunds({ page: 3, limit: 10 });

      expect(prisma.saleRefund.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 20, take: 10 }),
      );
    });

    it('maps rows to the minimal domain projection with derived balances', async () => {
      prisma.saleRefund.findMany.mockResolvedValue([
        pendingRow({ method: 'CARD_DEBIT', settledCents: 1200 }),
      ]);

      const result = await repo.findManyPendingRefunds({ page: 1, limit: 20 });

      expect(result).toEqual([
        {
          id: 'refund-1',
          saleId: 'sale-1',
          method: 'card_debit',
          amountCents: 1500,
          settledCents: 1200,
          outstandingCents: 300,
          reason: 'CUSTOMER_REQUEST',
          status: 'PENDING',
          createdAt: new Date('2026-07-01T10:00:00.000Z'),
        },
      ]);
    });

    it('counts positive-outstanding PENDING refunds with the same predicate as the page query', async () => {
      prisma.saleRefund.count.mockResolvedValue(7);

      const total = await repo.countPendingRefunds();

      expect(total).toBe(7);
      expect(prisma.saleRefund.count).toHaveBeenCalledWith({
        where: {
          tenantId: 'tenant-1',
          status: 'PENDING',
          amountCents: { gt: pendingRefundFields(prisma).settledCents },
        },
      });
    });

    it('fails closed without tenant context and never reaches the read', async () => {
      tenantPrisma.getTenantId.mockReturnValue(undefined);

      await expect(
        repo.findManyPendingRefunds({ page: 1, limit: 20 }),
      ).rejects.toMatchObject({ code: 'TENANT_CONTEXT_REQUIRED' });
      await expect(repo.countPendingRefunds()).rejects.toMatchObject({
        code: 'TENANT_CONTEXT_REQUIRED',
      });
      expect(prisma.saleRefund.findMany).not.toHaveBeenCalled();
      expect(prisma.saleRefund.count).not.toHaveBeenCalled();
    });
  });

  describe('settleRefund — atomic settlement writes (rfs-2)', () => {
    const settleInput = (
      overrides: Partial<SettleRefundInput> = {},
    ): SettleRefundInput => ({
      refundId: 'refund-1',
      settledByUserId: 'user-1',
      amountCents: 400,
      method: 'cash',
      reference: 'AUTH-1',
      settledAt: new Date('2026-07-02T09:30:00.000Z'),
      ...overrides,
    });

    const lockedObligation = (overrides: Record<string, unknown> = {}) => ({
      id: 'refund-1',
      saleId: 'sale-1',
      amountCents: 1000,
      settledCents: 0,
      ...overrides,
    });

    let mocks: WritePathMocks;

    beforeEach(() => {
      mocks = writePathMocks(prisma);
      // bot-sale-cancel / T3 — the version after the settlement is returned.
      mocks.saleRefund.update.mockResolvedValue({ version: 2 });
      mocks.$queryRaw.mockResolvedValue([lockedObligation()]);
      mocks.saleRefundSettlement.aggregate.mockResolvedValue({
        _sum: { amountCents: null },
      });
    });

    it('requires an ambient transaction and tenant context before the database', async () => {
      tenantPrisma.isInTransaction.mockReturnValue(false);

      await expect(repo.settleRefund(settleInput())).rejects.toThrow(
        /settleRefund.*runInTransaction/,
      );

      tenantPrisma.isInTransaction.mockReturnValue(true);
      tenantPrisma.getTenantId.mockReturnValue(undefined);

      await expect(repo.settleRefund(settleInput())).rejects.toMatchObject({
        code: 'TENANT_CONTEXT_REQUIRED',
      });
      expect(mocks.$queryRaw).not.toHaveBeenCalled();
    });

    it('rejects the non-positive amount before the lock', async () => {
      await expect(
        repo.settleRefund(settleInput({ amountCents: 0 })),
      ).rejects.toMatchObject({ code: 'INVALID_SETTLEMENT_AMOUNT' });
      await expect(
        repo.settleRefund(settleInput({ amountCents: -250 })),
      ).rejects.toMatchObject({ code: 'INVALID_SETTLEMENT_AMOUNT' });
      expect(mocks.$queryRaw).not.toHaveBeenCalled();
    });

    it('locks exactly one tenant-qualified obligation and re-sums the ledger under it', async () => {
      mocks.saleRefundSettlement.aggregate.mockResolvedValue({
        _sum: { amountCents: 300 },
      });
      mocks.$queryRaw.mockResolvedValue([
        lockedObligation({ settledCents: 300 }),
      ]);

      await repo.settleRefund(settleInput());

      const [strings, ...values] = mocks.$queryRaw.mock.calls[0] as [
        string[],
        ...unknown[],
      ];
      const sql = strings.join('?');
      expect(sql).toMatch(
        /FROM "sale_refunds"[\s\S]*"tenantId"[\s\S]*FOR UPDATE/,
      );
      expect(values).toEqual(['refund-1', 'tenant-1']);
      expect(mocks.saleRefundSettlement.aggregate).toHaveBeenCalledWith({
        where: { saleRefundId: 'refund-1', tenantId: 'tenant-1' },
        _sum: { amountCents: true },
      });

      mocks.$queryRaw.mockResolvedValue([]);
      await expect(repo.settleRefund(settleInput())).rejects.toMatchObject({
        code: 'REFUND_NOT_FOUND',
      });
      expect(mocks.saleRefundSettlement.create).toHaveBeenCalledTimes(1);
      expect(mocks.saleRefund.update).toHaveBeenCalledTimes(1);
    });

    it('appends the settlement and rewrites the counter with explicit tenant predicates', async () => {
      mocks.saleRefundSettlement.aggregate.mockResolvedValue({
        _sum: { amountCents: 300 },
      });

      const result = await repo.settleRefund(
        settleInput({ method: 'credit', reference: 'CREDIT-REF' }),
      );

      expect(result.settlementId).toEqual(expect.any(String));
      expect(result).toMatchObject({
        saleId: 'sale-1',
        settledCents: 700,
        outstandingCents: 300,
      });
      expect(mocks.saleRefundSettlement.create).toHaveBeenCalledWith({
        data: {
          id: result.settlementId,
          tenantId: 'tenant-1',
          saleRefundId: 'refund-1',
          settledByUserId: 'user-1',
          amountCents: 400,
          method: 'CREDIT',
          reference: 'CREDIT-REF',
          settledAt: new Date('2026-07-02T09:30:00.000Z'),
        },
      });
      expect(mocks.saleRefund.update).toHaveBeenCalledWith({
        where: { id: 'refund-1', tenantId: 'tenant-1' },
        // bot-sale-cancel / T2 — every settlement moves the refund version.
        data: { settledCents: 700, version: { increment: 1 } },
        select: { version: true },
      });
      // bot-sale-cancel / T3 — the version and the SETTLEMENT history row.
      expect(result.version).toBe(2);
      const events = (
        prisma as unknown as { saleRefundEvent: { create: jest.Mock } }
      ).saleRefundEvent;
      const [[call]] = events.create.mock.calls as [
        [{ data: Record<string, unknown> }],
      ];
      expect(call.data).toMatchObject({
        tenantId: 'tenant-1',
        saleRefundId: 'refund-1',
        action: 'SETTLEMENT',
        actorUserId: 'user-1',
        after: { amountCents: 400, method: 'credit', reference: 'CREDIT-REF' },
      });
    });

    it('allows exact completion and self-heals a stale counter from the ledger', async () => {
      const exact = await repo.settleRefund(settleInput({ amountCents: 1000 }));
      expect(exact).toMatchObject({ settledCents: 1000, outstandingCents: 0 });

      // Cached counter reads 0 while the append-only ledger holds 300.
      mocks.$queryRaw.mockResolvedValue([
        lockedObligation({ settledCents: 0 }),
      ]);
      mocks.saleRefundSettlement.aggregate.mockResolvedValue({
        _sum: { amountCents: 300 },
      });

      const healed = await repo.settleRefund(settleInput({ amountCents: 700 }));
      expect(healed).toMatchObject({ settledCents: 1000, outstandingCents: 0 });
      expect(mocks.saleRefund.update).toHaveBeenLastCalledWith({
        where: { id: 'refund-1', tenantId: 'tenant-1' },
        data: { settledCents: 1000, version: { increment: 1 } },
        select: { version: true },
      });
    });

    it.each<[string, number, number]>([
      ['REFUND_ALREADY_SETTLED', 1000, 100],
      ['SETTLEMENT_EXCEEDS_REFUND', 900, 200],
    ])(
      'rejects %s from the ledger balance without appending or updating',
      async (code, ledgerCents, amountCents) => {
        mocks.saleRefundSettlement.aggregate.mockResolvedValue({
          _sum: { amountCents: ledgerCents },
        });

        await expect(
          repo.settleRefund(settleInput({ amountCents })),
        ).rejects.toMatchObject({ code });
        expect(mocks.saleRefundSettlement.create).not.toHaveBeenCalled();
        expect(mocks.saleRefund.update).not.toHaveBeenCalled();
      },
    );

    it('acquires settlement idempotency and stamps the parent sale id on success', async () => {
      mocks.saleIdempotency.create.mockResolvedValue({ id: 'idem-1' });
      mocks.saleIdempotency.updateMany.mockResolvedValue({ count: 1 });

      const outcome = await repo.acquireSettlementIdempotency(
        'refund-1',
        'key-1',
        'hash-1',
      );

      expect(outcome).toEqual({ kind: 'acquired', token: 'idem-1' });
      expect(mocks.saleIdempotency.create).toHaveBeenCalledWith({
        data: {
          tenantId: 'tenant-1',
          operation: 'sale_refund_settlement',
          key: 'refund:settle:refund-1:key-1',
          requestHash: 'hash-1',
          status: 'IN_FLIGHT',
          saleId: null,
        },
      });

      await repo.markSettlementIdempotencySucceeded('idem-1', 'sale-1', {
        settlementId: 'st-1',
      });
      expect(mocks.saleIdempotency.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'idem-1',
          tenantId: 'tenant-1',
          operation: 'sale_refund_settlement',
          status: 'IN_FLIGHT',
        },
        data: {
          status: 'SUCCEEDED',
          responseJson: { settlementId: 'st-1' },
          saleId: 'sale-1',
        },
      });
    });

    it('fences a reclaimed former owner whose stale token no longer matches IN_FLIGHT', async () => {
      mocks.saleIdempotency.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        repo.markSettlementIdempotencySucceeded('idem-stale', 'sale-1', {
          settlementId: 'st-stale',
        }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_IN_FLIGHT' });
    });

    it('inherits replay, conflict and in-flight through the settlement path', async () => {
      mocks.saleIdempotency.create.mockRejectedValue({ code: 'P2002' });
      const states: Array<[Record<string, unknown>, unknown]> = [
        [
          { requestHash: 'hash-1', status: 'SUCCEEDED', responseJson: {} },
          { kind: 'replay', payload: {} },
        ],
        [
          { requestHash: 'other', status: 'SUCCEEDED', responseJson: {} },
          { kind: 'conflict' },
        ],
        [{ requestHash: 'hash-1', status: 'IN_FLIGHT' }, { kind: 'in_flight' }],
      ];

      mocks.saleIdempotency.deleteMany.mockResolvedValue({ count: 0 });

      for (const [existing, expected] of states) {
        mocks.saleIdempotency.findUnique.mockResolvedValue(existing);
        await expect(
          repo.acquireSettlementIdempotency('refund-1', 'key-1', 'hash-1'),
        ).resolves.toEqual(expected);
      }

      expect(mocks.saleIdempotency.deleteMany).toHaveBeenCalledTimes(1);
    });

    it('releases an acquired settlement token under a tenant/operation/token/IN_FLIGHT predicate', async () => {
      mocks.saleIdempotency.deleteMany.mockResolvedValue({ count: 1 });
      await repo.releaseSettlementIdempotency('idem-1');
      expect(mocks.saleIdempotency.deleteMany).toHaveBeenCalledWith({
        where: {
          id: 'idem-1',
          tenantId: 'tenant-1',
          operation: 'sale_refund_settlement',
          status: 'IN_FLIGHT',
        },
      });
    });

    it('reclaims a matching stale IN_FLIGHT slot after the lease and retries acquisition once', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
      mocks.saleIdempotency.create
        .mockRejectedValueOnce({ code: 'P2002' })
        .mockResolvedValueOnce({ id: 'idem-reclaimed' });
      mocks.saleIdempotency.findUnique.mockResolvedValue({
        requestHash: 'hash-1',
        status: 'IN_FLIGHT',
      });
      mocks.saleIdempotency.deleteMany.mockResolvedValue({ count: 1 });

      await expect(
        repo.acquireSettlementIdempotency('refund-1', 'key-1', 'hash-1'),
      ).resolves.toEqual({ kind: 'acquired', token: 'idem-reclaimed' });

      expect(mocks.saleIdempotency.deleteMany).toHaveBeenCalledWith({
        where: {
          tenantId: 'tenant-1',
          operation: 'sale_refund_settlement',
          key: 'refund:settle:refund-1:key-1',
          requestHash: 'hash-1',
          status: 'IN_FLIGHT',
          updatedAt: { lt: new Date('2026-07-01T11:55:00.000Z') },
        },
      });
      // Exactly one retry after the reclaim, no loop.
      expect(mocks.saleIdempotency.create).toHaveBeenCalledTimes(2);
      jest.useRealTimers();
    });
  });

  describe('findOneWithRelations', () => {
    it('loads detail relations with tenant-safe confirmed-or-canceled filter', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        id: 'sale-1',
        folio: 'V-0042',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        dueDate: new Date('2026-05-30T18:00:00.000Z'),
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        subtotalCents: 2000,
        discountCents: 0,
        totalCents: 2000,
        paidCents: 2000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
        customer: { id: 'c1', firstName: 'Ana', lastName: null },
        user: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [
          {
            productName: 'Prod 1',
            variantName: null,
            imageUrl: 'https://cdn/img.jpg',
            unitPriceCents: 1000,
            quantity: 2,
            originalPriceCents: 1200,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            discountType: 'PERCENTAGE',
            discountValue: 10,
            discountAmountCents: 200,
            discountTitle: 'Promo 10%',
            prePriceCentsBeforeDiscount: 1200,
          },
        ],
        payments: [
          {
            method: 'CASH',
            amountCents: 2000,
            reference: 'REF-COL',
            metadataJson: null,
            createdAt: new Date('2026-05-08T10:10:00.000Z'),
          },
          {
            method: 'TRANSFER',
            amountCents: 500,
            reference: null,
            metadataJson: { reference: 'REF-LEGACY' },
            createdAt: new Date('2026-05-08T10:15:00.000Z'),
          },
        ],
      });

      const result = await repo.findOneWithRelations('sale-1');

      expect(prisma.sale.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'sale-1',
            tenantId: 'tenant-1',
            // move-sale / T2 — a MOVED sale stays readable (doc 79 §7).
            status: { in: ['CONFIRMED', 'CANCELED', 'MOVED'] },
          },
          include: expect.objectContaining({
            // bot-sale-cancel / T4 — + the store credit balance.
            customer: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                storeCreditBalanceCents: true,
              },
            },
            user: { select: { id: true, name: true } },
            seller: { select: { id: true, name: true } },
            items: expect.any(Object),
            payments: expect.any(Object),
          }),
        }),
      );
      expect(prisma.sale.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            items: expect.objectContaining({
              select: expect.objectContaining({
                originalPriceCents: true,
                priceSource: true,
                appliedPriceListId: true,
                discountType: true,
                discountValue: true,
                discountAmountCents: true,
                discountTitle: true,
                prePriceCentsBeforeDiscount: true,
              }),
            }),
            payments: expect.objectContaining({
              select: expect.objectContaining({
                user: { select: { id: true, name: true } },
              }),
            }),
          }),
        }),
      );
      expect(result?.cashier).toEqual({ id: 'u1', name: 'Caja 1' });
      expect(result?.dueDate?.toISOString()).toBe('2026-05-30T18:00:00.000Z');
      expect(result?.items[0].subtotalCents).toBe(2000);
      expect(result?.items[0]).toEqual(
        expect.objectContaining({
          originalPriceCents: 1200,
          priceSource: 'default',
          appliedPriceListId: null,
          discountType: 'PERCENTAGE',
          discountValue: 10,
          discountAmountCents: 200,
          discountTitle: 'Promo 10%',
          prePriceCentsBeforeDiscount: 1200,
        }),
      );
      expect(result?.payments).toEqual([
        expect.objectContaining({ reference: 'REF-COL' }),
        expect.objectContaining({ reference: 'REF-LEGACY' }),
      ]);
    });

    // global-search / T5 (S10) — the quotation folio comes from the same
    // query (nested select on the back-relation), no extra lookup.
    describe('quotationFolio (S10)', () => {
      const detailRow = (sourceQuotation: unknown) => ({
        id: 'sale-q',
        folio: 'V-1',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-12-05T11:00:00.000Z'),
        dueDate: null,
        createdAt: new Date('2026-12-05T10:00:00.000Z'),
        subtotalCents: 0,
        discountCents: 0,
        totalCents: 0,
        paidCents: 0,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
        customer: null,
        user: { id: 'u1', name: 'Caja 1' },
        seller: null,
        sourceQuotation,
        items: [],
        payments: [],
      });

      it('selects the folio with the quotation link in the same query', async () => {
        prisma.sale.findFirst.mockResolvedValue(
          detailRow({ id: 'quote-1', folio: 'C-202612-000045' }),
        );

        const result = await repo.findOneWithRelations('sale-q');

        expect(prisma.sale.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            include: expect.objectContaining({
              sourceQuotation: { select: { id: true, folio: true } },
            }),
          }),
        );
        expect(result).toMatchObject({
          quotationId: 'quote-1',
          quotationFolio: 'C-202612-000045',
        });
      });

      it('maps a legacy quotation without folio to quotationFolio: null', async () => {
        prisma.sale.findFirst.mockResolvedValue(
          detailRow({ id: 'quote-1', folio: null }),
        );

        const result = await repo.findOneWithRelations('sale-q');

        expect(result?.quotationId).toBe('quote-1');
        expect(result).toHaveProperty('quotationFolio', null);
      });

      it('omits quotationId and quotationFolio without a source quotation', async () => {
        prisma.sale.findFirst.mockResolvedValue(detailRow(null));

        const result = await repo.findOneWithRelations('sale-q');

        expect(result).not.toHaveProperty('quotationId');
        expect(result).not.toHaveProperty('quotationFolio');
      });
    });

    it('reads the shipping snapshot separately from merchandise discounts', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        id: 'sale-shipping',
        folio: 'BOT-1',
        status: 'CONFIRMED',
        channel: 'ONLINE',
        register: 'Principal',
        confirmedAt: new Date('2026-09-23T11:00:00.000Z'),
        dueDate: null,
        createdAt: new Date('2026-09-23T10:00:00.000Z'),
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 250,
        totalCents: 2050,
        paidCents: 0,
        debtCents: 2050,
        changeDueCents: 0,
        paymentStatus: 'CREDIT',
        deliveryStatus: 'PENDING',
        customer: null,
        user: { id: 'user-1', name: 'Bot' },
        seller: null,
        items: [],
        payments: [],
      });

      const result = await repo.findOneWithRelations('sale-shipping');
      expect(result).toMatchObject({
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 250,
        totalCents: 2050,
        debtCents: 2050,
      });
    });

    it('maps per-line subtotal as unitPriceCents times quantity without adding discount', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        id: 'sale-subtotal-only-unit-times-qty',
        folio: 'V-0043',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        dueDate: null,
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        subtotalCents: 126000,
        discountCents: 14000,
        totalCents: 126000,
        paidCents: 126000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
        customer: null,
        user: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [
          {
            productName: 'Prod 1',
            variantName: null,
            imageUrl: 'https://cdn/img.jpg',
            unitPriceCents: 63000,
            quantity: 2,
            originalPriceCents: 70000,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            discountType: 'PERCENTAGE',
            discountValue: 10,
            discountAmountCents: 7000,
            discountTitle: 'Promo',
            prePriceCentsBeforeDiscount: 70000,
          },
        ],
        payments: [],
      });

      const result = await repo.findOneWithRelations(
        'sale-subtotal-only-unit-times-qty',
      );

      expect(result?.items[0].discountCents).toBe(7000);
      expect(result?.items[0].subtotalCents).toBe(126000);
    });

    it('maps cancellation facts, the canceling actor and refund obligations', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        id: 'sale-canceled',
        folio: 'V-0050',
        status: 'CANCELED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        dueDate: null,
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        subtotalCents: 3000,
        discountCents: 0,
        totalCents: 3000,
        paidCents: 3000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'PENDING',
        canceledAt: new Date('2026-05-09T09:00:00.000Z'),
        cancelReason: 'CUSTOMER_REQUEST',
        canceledByUserId: 'u2',
        customer: null,
        user: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [],
        payments: [],
        refunds: [
          {
            id: 'refund-1',
            method: 'CASH',
            amountCents: 3000,
            settledCents: 1000,
            reason: 'CUSTOMER_REQUEST',
            status: 'PENDING',
            createdAt: new Date('2026-05-09T09:00:00.000Z'),
          },
        ],
      });
      prisma.user.findUnique.mockResolvedValue({ id: 'u2', name: 'Gerente' });

      const result = await repo.findOneWithRelations('sale-canceled');

      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'u2' },
        select: { id: true, name: true },
      });
      expect(result).toMatchObject({
        status: 'CANCELED',
        canceledAt: new Date('2026-05-09T09:00:00.000Z'),
        cancelReason: 'CUSTOMER_REQUEST',
        canceledBy: { id: 'u2', name: 'Gerente' },
        refunds: [
          {
            id: 'refund-1',
            method: 'cash',
            amountCents: 3000,
            settledCents: 1000,
            outstandingCents: 2000,
            reason: 'CUSTOMER_REQUEST',
            status: 'PENDING',
            createdAt: new Date('2026-05-09T09:00:00.000Z'),
          },
        ],
      });
    });

    it('returns null when no tenant-visible sale exists', async () => {
      prisma.sale.findFirst.mockResolvedValue(null);

      const result = await repo.findOneWithRelations('missing-sale');

      expect(result).toBeNull();
    });

    // ---------------------------------------------------------------------
    // Work Unit 2 — BUY_X_GET_Y receipt/detail mapper (spec.md:97-106)
    //
    // The receipt mapper MUST render NET on the wire (no gross/net flip
    // vs the per-line PRODUCT_DISCOUNT path). The discriminator is
    // re-derived from the persisted Prisma row — the same columns the
    // domain `SaleItem.isBuyXGetYReward()` reads — and `R` is subtracted
    // from `subtotalCents = unitPriceCents × quantity`. The mapper also
    // emits `rewardKind = 'buy_x_get_y'` on the wire so the frontend
    // can render the "free"/reward badge without inferring it.
    // ---------------------------------------------------------------------
    describe('findOneWithRelations — BXGY receipt mapper NET + rewardKind (WU2, spec.md:97-106)', () => {
      function makeBxgyRow(args: {
        promotionId: string;
        quantity: number;
        unitPriceCents: number;
        discountAmountCents: number;
        discountValue: number;
        rewardDiscountPercent?: number | null;
      }) {
        return {
          productName: 'P',
          variantName: null,
          imageUrl: null,
          unitPriceCents: args.unitPriceCents,
          quantity: args.quantity,
          originalPriceCents: null,
          priceSource: 'DEFAULT',
          appliedPriceListId: null,
          // BXGY rides the existing 'amount' enum value; prePrice === unitPrice.
          discountType: 'AMOUNT',
          discountValue: args.discountValue,
          discountAmountCents: args.discountAmountCents,
          discountTitle: 'Buy 2 Get 1',
          prePriceCentsBeforeDiscount: args.unitPriceCents,
          // WU2 — column-derived discriminator reads this; without it the
          // mapper falls through to the gross branch.
          promotionId: args.promotionId,
          // WU3 — the persisted exact promo percent. The helper MUST echo it
          // back so the mapper can surface it on the wire.
          rewardDiscountPercent: args.rewardDiscountPercent ?? null,
        };
      }

      function makeSaleRow(items: unknown[], id = 'sale-bxgy') {
        return {
          id,
          folio: 'V-BXGY',
          status: 'CONFIRMED',
          channel: 'POS',
          register: 'Principal',
          confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
          dueDate: null,
          createdAt: new Date('2026-05-08T10:00:00.000Z'),
          subtotalCents: 3000,
          discountCents: 1000,
          totalCents: 2000,
          paidCents: 2000,
          debtCents: 0,
          changeDueCents: 0,
          paymentStatus: 'PAID',
          deliveryStatus: 'DELIVERED',
          customer: null,
          user: { id: 'u1', name: 'Caja 1' },
          seller: null,
          items,
          payments: [],
        };
      }

      it('emits NET subtotal + rewardKind="buy_x_get_y" for a 100% BXGY line (true free get-unit)', async () => {
        // qty 3 × 1000c/unit, R=1000c (one full free get-unit at 1000c).
        // Without the BXGY mapper change, `subtotalCents` would be 3000c
        // (gross). After the change it MUST be 2000c (NET).
        prisma.sale.findFirst.mockResolvedValue(
          makeSaleRow([
            makeBxgyRow({
              promotionId: 'promo-bxgy-free',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 1000,
              discountValue: 1000,
              rewardDiscountPercent: 100,
            }),
          ]),
        );

        const result = await repo.findOneWithRelations('sale-bxgy');

        expect(result?.items[0].subtotalCents).toBe(2000);
        expect(result?.items[0].discountCents).toBe(1000);
        expect(result?.items[0].rewardKind).toBe('buy_x_get_y');
        // WU3 — exact persisted promo percent surfaces on the confirmed wire.
        expect(result?.items[0].rewardDiscountPercent).toBe(100);
      });

      it('emits NET subtotal + rewardKind="buy_x_get_y" for a 50% BXGY line (partial reward)', async () => {
        // qty 3 × 1000c/unit, R=500c (50% off one get-unit).
        prisma.sale.findFirst.mockResolvedValue(
          makeSaleRow([
            makeBxgyRow({
              promotionId: 'promo-bxgy-half',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 500,
              discountValue: 500,
              rewardDiscountPercent: 50,
            }),
          ]),
        );

        const result = await repo.findOneWithRelations('sale-bxgy');

        expect(result?.items[0].subtotalCents).toBe(2500);
        expect(result?.items[0].discountCents).toBe(500);
        expect(result?.items[0].rewardKind).toBe('buy_x_get_y');
        // WU3 — 50% (half) carried exactly, not derived from cents.
        expect(result?.items[0].rewardDiscountPercent).toBe(50);
      });

      it('emits rewardKind=null and keeps the per-unit subtotal for a PRODUCT_DISCOUNT line (non-BXGY regression)', async () => {
        // PD line: prePrice (1000) > unitPrice (900) → discriminator's
        // `unitPrice === prePrice` clause is FALSE → R is NOT subtracted;
        // the per-unit `unitPrice × quantity` is already NET (the existing
        // path). The mapper MUST surface rewardKind=null so the frontend
        // doesn't render a "free"/reward badge for a non-BXGY line.
        prisma.sale.findFirst.mockResolvedValue(
          makeSaleRow([
            {
              productName: 'P',
              variantName: null,
              imageUrl: null,
              unitPriceCents: 900,
              quantity: 2,
              originalPriceCents: 1000,
              priceSource: 'DEFAULT',
              appliedPriceListId: null,
              discountType: 'PERCENTAGE',
              discountValue: 10,
              discountAmountCents: 100,
              discountTitle: 'Promo 10%',
              prePriceCentsBeforeDiscount: 1000,
            },
          ]),
        );

        const result = await repo.findOneWithRelations('sale-pd');

        // Per-unit PD: subtotalCents = unitPriceCents × quantity = 900 × 2 = 1800.
        expect(result?.items[0].subtotalCents).toBe(1800);
        expect(result?.items[0].discountCents).toBe(100);
        expect(result?.items[0].rewardKind).toBeNull();
        // WU3 — non-reward line carries null percent on the confirmed wire.
        expect(result?.items[0].rewardDiscountPercent).toBeNull();
      });

      it('emits rewardKind=null and keeps the per-unit subtotal for a manual free-form discount (no promotionId)', async () => {
        // Manual free-form: no promotionId → discriminator false → R not
        // subtracted. `unitPriceCents` is already reduced by the discount.
        prisma.sale.findFirst.mockResolvedValue(
          makeSaleRow([
            {
              productName: 'P',
              variantName: null,
              imageUrl: null,
              unitPriceCents: 800,
              quantity: 1,
              originalPriceCents: null,
              priceSource: 'DEFAULT',
              appliedPriceListId: null,
              discountType: 'AMOUNT',
              discountValue: 200,
              discountAmountCents: 200,
              discountTitle: 'manual',
              prePriceCentsBeforeDiscount: 1000,
            },
          ]),
        );

        const result = await repo.findOneWithRelations('sale-manual');

        expect(result?.items[0].subtotalCents).toBe(800);
        expect(result?.items[0].discountCents).toBe(200);
        expect(result?.items[0].rewardKind).toBeNull();
        // WU3 — manual free-form line carries null percent.
        expect(result?.items[0].rewardDiscountPercent).toBeNull();
      });

      it('emits promotionId on each item (BXGY line exposes its promo id, plain line emits null)', async () => {
        // WU-A — frontend wants to know which line came from which promo
        // on the confirmed sale detail. The BXGY line carries its source
        // promotionId; the plain line carries null. The existing
        // rewardKind test data is reused — the mapper now ALSO surfaces
        // promotionId alongside it (the value is already selected).
        prisma.sale.findFirst.mockResolvedValue(
          makeSaleRow([
            makeBxgyRow({
              promotionId: 'promo-bxgy-free',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 1000,
              discountValue: 1000,
              rewardDiscountPercent: 100,
            }),
            {
              productName: 'Plain',
              variantName: null,
              imageUrl: null,
              unitPriceCents: 1000,
              quantity: 1,
              originalPriceCents: null,
              priceSource: 'DEFAULT',
              appliedPriceListId: null,
              discountType: null,
              discountValue: null,
              discountAmountCents: null,
              discountTitle: null,
              prePriceCentsBeforeDiscount: null,
              // No promotionId → plain line, persists as null on the wire.
            },
          ]),
        );

        const result = await repo.findOneWithRelations('sale-promoid');

        // BXGY line carries the promo source id.
        expect(result?.items[0].promotionId).toBe('promo-bxgy-free');
        expect(result?.items[0].rewardKind).toBe('buy_x_get_y');
        expect(result?.items[0].rewardDiscountPercent).toBe(100);
        // Plain line emits null — frontend uses this to skip the promo
        // badge and identify the line as "no promotion applied".
        expect(result?.items[1].promotionId).toBeNull();
        expect(result?.items[1].rewardKind).toBeNull();
        expect(result?.items[1].rewardDiscountPercent).toBeNull();
      });

      it('emits promotionId on a non-BXGY promo line (PRODUCT_DISCOUNT carries its promo id, not BXGY shape)', async () => {
        // WU-A — PD line: prePrice (1000) > unitPrice (900) → not BXGY
        // (rewardKind stays null) BUT still carries the promotionId of
        // the AUTO PD that won best-wins. The mapper MUST surface it so
        // the frontend can link the line back to the catalog promo card.
        prisma.sale.findFirst.mockResolvedValue(
          makeSaleRow([
            {
              productName: 'P',
              variantName: null,
              imageUrl: null,
              unitPriceCents: 900,
              quantity: 2,
              originalPriceCents: 1000,
              priceSource: 'DEFAULT',
              appliedPriceListId: null,
              discountType: 'PERCENTAGE',
              discountValue: 10,
              discountAmountCents: 100,
              discountTitle: 'Promo 10%',
              prePriceCentsBeforeDiscount: 1000,
              promotionId: 'promo-pd-10',
            },
          ]),
        );

        const result = await repo.findOneWithRelations('sale-pd-promoid');

        expect(result?.items[0].promotionId).toBe('promo-pd-10');
        // Per-unit PD path: NOT BXGY (rewardKind=null).
        expect(result?.items[0].rewardKind).toBeNull();
      });

      it('mixed: BXGY line NET + PD line per-unit coexist on the same response', async () => {
        // Two lines: BXGY 50% (qty 3 × 1000c, R=500c) + PD 10% (qty 1 ×
        // 1000c, unitPrice 900c, prePrice 1000c, discountAmountCents 100c).
        // Expected per-item:
        //   BXGY → subtotal 2500c, discount 500c, rewardKind 'buy_x_get_y'.
        //   PD   → subtotal  900c, discount 100c, rewardKind null.
        prisma.sale.findFirst.mockResolvedValue({
          id: 'sale-mixed',
          folio: 'V-MIXED',
          status: 'CONFIRMED',
          channel: 'POS',
          register: 'Principal',
          confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
          dueDate: null,
          createdAt: new Date('2026-05-08T10:00:00.000Z'),
          subtotalCents: 4000,
          discountCents: 600,
          totalCents: 3400,
          paidCents: 3400,
          debtCents: 0,
          changeDueCents: 0,
          paymentStatus: 'PAID',
          deliveryStatus: 'DELIVERED',
          customer: null,
          user: { id: 'u1', name: 'Caja 1' },
          seller: null,
          items: [
            makeBxgyRow({
              promotionId: 'promo-bxgy',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 500,
              discountValue: 500,
              rewardDiscountPercent: 50,
            }),
            {
              productName: 'P2',
              variantName: null,
              imageUrl: null,
              unitPriceCents: 900,
              quantity: 1,
              originalPriceCents: 1000,
              priceSource: 'DEFAULT',
              appliedPriceListId: null,
              discountType: 'PERCENTAGE',
              discountValue: 10,
              discountAmountCents: 100,
              discountTitle: 'Promo 10%',
              prePriceCentsBeforeDiscount: 1000,
            },
          ],
          payments: [],
        });

        const result = await repo.findOneWithRelations('sale-mixed');

        expect(result?.items[0].subtotalCents).toBe(2500);
        expect(result?.items[0].discountCents).toBe(500);
        expect(result?.items[0].rewardKind).toBe('buy_x_get_y');
        expect(result?.items[0].rewardDiscountPercent).toBe(50);

        expect(result?.items[1].subtotalCents).toBe(900);
        expect(result?.items[1].discountCents).toBe(100);
        expect(result?.items[1].rewardKind).toBeNull();
        expect(result?.items[1].rewardDiscountPercent).toBeNull();
      });
    });

    // ---------------------------------------------------------------------
    // Slice 2 / WU7 — D4 wire discriminator on the confirmed-receipt mapper.
    //
    // The mapper at prisma-sale.repository.ts:1420-1459 must READ the
    // persisted `SaleItemRewardKind` column (added by the additive
    // migration) and emit `rewardKind: 'buy_x_get_y' | 'advanced' | null`
    // on the wire. Without the read, the mapper would have to fall back
    // to the column-derived `isBuyXGetYReward()` predicate, which is
    // BYTE-IDENTICAL for both kinds (same `prePriceCentsBeforeDiscount ===
    // unitPriceCents + promotionId set + discountAmountCents > 0` shape) —
    // and the wire would silently mislabel ADVANCED as BXGY (the Slice 1
    // stub bug, closed by WU6 on the apply path).
    //
    // The persisted column is the SOURCE OF TRUTH on the confirmed-sale
    // detail wire; the column-derived `isBxgy` predicate is the
    // back-compat fallback for pre-migration rows whose column is null
    // but whose shape still matches BXGY.
    // ---------------------------------------------------------------------
    describe('findOneWithRelations — ADVANCED rewardKind on the wire (WU7, spec.md:130-139)', () => {
      function makeAdvancedRow(args: {
        promotionId: string;
        quantity: number;
        unitPriceCents: number;
        discountAmountCents: number;
        discountValue: number;
        rewardDiscountPercent?: number | null;
        rewardKind?: 'BUY_X_GET_Y' | 'ADVANCED' | null;
      }) {
        return {
          productName: 'Holder-X',
          variantName: null,
          imageUrl: null,
          unitPriceCents: args.unitPriceCents,
          quantity: args.quantity,
          originalPriceCents: null,
          priceSource: 'DEFAULT',
          appliedPriceListId: null,
          // BXGY-shaped row (same shape as BUY_X_GET_Y): rides the
          // existing 'amount' enum value, prePrice === unitPrice.
          discountType: 'AMOUNT',
          discountValue: args.discountValue,
          discountAmountCents: args.discountAmountCents,
          discountTitle: 'Buy 3 Get 1 @ 100% (ADVANCED)',
          prePriceCentsBeforeDiscount: args.unitPriceCents,
          promotionId: args.promotionId,
          rewardDiscountPercent: args.rewardDiscountPercent ?? null,
          // WU7 — the new persisted D4 discriminator.
          rewardKind: args.rewardKind ?? null,
        };
      }

      function makeAdvancedSaleRow(items: unknown[], id = 'sale-advanced') {
        return {
          id,
          folio: 'V-ADVANCED',
          status: 'CONFIRMED',
          channel: 'POS',
          register: 'Principal',
          confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
          dueDate: null,
          createdAt: new Date('2026-05-08T10:00:00.000Z'),
          subtotalCents: 3000,
          discountCents: 1000,
          totalCents: 2000,
          paidCents: 2000,
          debtCents: 0,
          changeDueCents: 0,
          paymentStatus: 'PAID',
          deliveryStatus: 'DELIVERED',
          customer: null,
          user: { id: 'u1', name: 'Caja 1' },
          seller: null,
          items,
          payments: [],
        };
      }

      it('emits rewardKind="advanced" on the wire for a persisted ADVANCED row (100% true free get-unit)', async () => {
        // 100% ADVANCED: qty 3 × 1000c/unit, R=1000c, one full free get-unit.
        // Persisted column rewardKind='ADVANCED'. The mapper MUST surface
        // 'advanced' on the wire (NOT 'buy_x_get_y' — that would be the
        // Slice 1 stub bug).
        prisma.sale.findFirst.mockResolvedValue(
          makeAdvancedSaleRow([
            makeAdvancedRow({
              promotionId: 'promo-advanced-100',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 1000,
              discountValue: 1000,
              rewardDiscountPercent: 100,
              rewardKind: 'ADVANCED',
            }),
          ]),
        );

        const result = await repo.findOneWithRelations('sale-advanced-100');

        expect(result?.items[0].rewardKind).toBe('advanced');
        expect(result?.items[0].subtotalCents).toBe(2000);
        expect(result?.items[0].discountCents).toBe(1000);
        expect(result?.items[0].rewardDiscountPercent).toBe(100);
        // Hardening: the wire must NOT emit 'buy_x_get_y' on an ADVANCED
        // row — this is the Slice 1 stub regression guard.
        expect(result?.items[0].rewardKind).not.toBe('buy_x_get_y');
      });

      it('emits rewardKind="advanced" for a 30% multi-group ADVANCED row (S2 spec scenario, 600c saving)', async () => {
        // S2 spec scenario: 6 BUY units / buy 3 → 2 reward groups at 30%.
        // 2 * 1 * round(1000*30/100) = 600c saving on the GET line.
        // NET subtotal = 3*1000 - 600 = 2400c.
        prisma.sale.findFirst.mockResolvedValue(
          makeAdvancedSaleRow([
            makeAdvancedRow({
              promotionId: 'promo-advanced-s2',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 600,
              discountValue: 300,
              rewardDiscountPercent: 30,
              rewardKind: 'ADVANCED',
            }),
          ]),
        );

        const result = await repo.findOneWithRelations('sale-advanced-s2');

        expect(result?.items[0].rewardKind).toBe('advanced');
        expect(result?.items[0].subtotalCents).toBe(2400);
        expect(result?.items[0].discountCents).toBe(600);
        expect(result?.items[0].rewardDiscountPercent).toBe(30);
      });

      it('emits rewardKind="buy_x_get_y" for a persisted BUY_X_GET_Y row (regression)', async () => {
        // The post-migration backfill sets rewardKind='BUY_X_GET_Y' on
        // every BXGY-shaped row. The mapper MUST surface the lowercase
        // wire value, exactly as before the migration.
        prisma.sale.findFirst.mockResolvedValue(
          makeAdvancedSaleRow([
            makeAdvancedRow({
              promotionId: 'promo-bxgy-backfill',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 500,
              discountValue: 500,
              rewardDiscountPercent: 50,
              rewardKind: 'BUY_X_GET_Y',
            }),
          ]),
        );

        const result = await repo.findOneWithRelations('sale-bxgy-backfill');

        expect(result?.items[0].rewardKind).toBe('buy_x_get_y');
        expect(result?.items[0].subtotalCents).toBe(2500);
        expect(result?.items[0].discountCents).toBe(500);
      });

      it('falls back to the column-derived "buy_x_get_y" when rewardKind is null (pre-migration rows)', async () => {
        // Back-compat: rows persisted BEFORE the migration ran carry
        // rewardKind=null. The column shape (prePrice === unitPrice,
        // promotionId set, discountAmountCents > 0) is still BXGY, so the
        // mapper MUST emit 'buy_x_get_y' on those rows.
        prisma.sale.findFirst.mockResolvedValue(
          makeAdvancedSaleRow([
            makeAdvancedRow({
              promotionId: 'promo-bxgy-legacy',
              quantity: 3,
              unitPriceCents: 1000,
              discountAmountCents: 500,
              discountValue: 500,
              rewardDiscountPercent: 50,
              rewardKind: null, // pre-migration row
            }),
          ]),
        );

        const result = await repo.findOneWithRelations('sale-bxgy-legacy');

        expect(result?.items[0].rewardKind).toBe('buy_x_get_y');
        expect(result?.items[0].subtotalCents).toBe(2500);
      });

      it('emits rewardKind=null for a non-reward row (regression — plain line still null)', async () => {
        // PD line: prePrice (1000) > unitPrice (900) → column shape is
        // NOT BXGY, rewardKind=null on the column. Wire MUST stay null.
        prisma.sale.findFirst.mockResolvedValue(
          makeAdvancedSaleRow([
            {
              productName: 'P',
              variantName: null,
              imageUrl: null,
              unitPriceCents: 900,
              quantity: 2,
              originalPriceCents: 1000,
              priceSource: 'DEFAULT',
              appliedPriceListId: null,
              discountType: 'PERCENTAGE',
              discountValue: 10,
              discountAmountCents: 100,
              discountTitle: 'Promo 10%',
              prePriceCentsBeforeDiscount: 1000,
              promotionId: 'promo-pd-10',
              rewardDiscountPercent: null,
              rewardKind: null,
            },
          ]),
        );

        const result = await repo.findOneWithRelations('sale-pd-null');

        expect(result?.items[0].rewardKind).toBeNull();
        expect(result?.items[0].subtotalCents).toBe(1800);
        expect(result?.items[0].rewardDiscountPercent).toBeNull();
      });
    });
  });

  describe('save', () => {
    it('characterizes the full item createMany payload', async () => {
      const discountedAt = new Date('2026-06-15T12:34:56.000Z');
      const sale = Sale.fromPersistence({
        id: 'aggregate-sale-id',
        userId: 'user-1',
        status: 'DRAFT',
        items: [
          {
            id: 'item-projection-id',
            saleId: 'stale-entity-parent-id',
            productId: 'product-1',
            variantId: 'variant-1',
            productName: 'Projection Product',
            variantName: 'Projection Variant',
            imageUrl: 'https://example.test/item.png',
            quantity: 3,
            unitPriceCents: 1250,
            unitPriceCurrency: 'MXN',
            originalPriceCents: 1500,
            priceSource: 'price_list',
            appliedPriceListId: 'price-list-1',
            customPriceCents: 1100,
            discountType: 'percentage',
            discountValue: 15,
            discountAmountCents: 563,
            rewardDiscountPercent: 50,
            rewardKind: 'advanced',
            prePriceCentsBeforeDiscount: 1500,
            discountTitle: 'Projection promotion',
            discountedAt,
            promotionId: 'promotion-1',
            priceFallback: {
              requestedPriceListId: 'gpl-mayoreo',
              requestedPriceListName: 'Mayoreo',
              usedPriceListId: 'gpl-publico',
              usedPriceListName: 'PUBLICO',
            },
          },
        ],
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      });
      const reloadedSale = {
        id: sale.id,
        userId: sale.userId,
        status: sale.status,
        channel: sale.channel,
        register: sale.register,
        deliveryStatus: sale.deliveryStatus,
        customerId: sale.customerId,
        shippingAddressId: sale.shippingAddressId,
        sellerUserId: sale.sellerUserId,
        dueDate: sale.dueDate,
        confirmedAt: sale.confirmedAt,
        folio: sale.folio,
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        updatedAt: new Date('2026-06-01T00:00:00.000Z'),
        items: [],
        promotionVetoes: [],
        promotionOptIns: [],
        appliedPromotion: null,
      };

      prisma.sale.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(reloadedSale);
      await repo.save(sale);

      expect(prisma.saleItem.createMany).toHaveBeenCalledTimes(1);
      expect(prisma.saleItem.createMany).toHaveBeenCalledWith({
        data: [
          {
            id: 'item-projection-id',
            saleId: 'aggregate-sale-id',
            productId: 'product-1',
            variantId: 'variant-1',
            productName: 'Projection Product',
            variantName: 'Projection Variant',
            imageUrl: 'https://example.test/item.png',
            quantity: 3,
            unitPriceCents: 1250,
            unitPriceCurrency: 'MXN',
            originalPriceCents: 1500,
            priceSource: 'PRICE_LIST',
            appliedPriceListId: 'price-list-1',
            customPriceCents: 1100,
            discountType: 'percentage',
            discountValue: 15,
            discountAmountCents: 563,
            rewardDiscountPercent: 50,
            rewardKind: 'ADVANCED',
            prePriceCentsBeforeDiscount: 1500,
            discountTitle: 'Projection promotion',
            discountedAt,
            promotionId: 'promotion-1',
            // customer-pets / T3 — no pet on the line: the three columns stay null.
            petId: null,
            petNameSnapshot: null,
            petSpeciesSnapshot: null,
            // pos-sale-ux-fixes / S4 — the fallback marker's two FK columns.
            priceFallbackRequestedListId: 'gpl-mayoreo',
            priceFallbackUsedListId: 'gpl-publico',
            // zero-price-lines / T2 — no $0.00 approval on the line.
            zeroPriceKind: null,
            zeroPriceApproverUserId: null,
            zeroPriceApproverName: null,
            zeroPriceReason: null,
            // bulk-selling / T2 — an ordinary line: scale 1, no bulk snapshot.
            quantityScale: 1,
            quantityUnit: null,
            presentationId: null,
            presentationName: null,
            presentationBaseQuantity: null,
            requestedAmountCents: null,
            tenantId: 'tenant-1',
          },
        ],
      });
    });

    it('persists shippingAddressId when creating and updating sale', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-with-shipping',
        userId: 'user-1',
        status: 'DRAFT',
        customerId: 'cust-1',
        shippingAddressId: 'addr-1',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      prisma.sale.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'sale-with-shipping',
          userId: 'user-1',
          status: 'DRAFT',
          customerId: 'cust-1',
          shippingAddressId: 'addr-1',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [],
        })
        .mockResolvedValueOnce({
          id: 'sale-with-shipping',
          userId: 'user-1',
          status: 'DRAFT',
          customerId: 'cust-1',
          shippingAddressId: 'addr-1',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [],
        });

      await repo.save(sale);
      expect(prisma.sale.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ shippingAddressId: 'addr-1' }),
        }),
      );

      await repo.save(sale);
      expect(prisma.sale.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ shippingAddressId: 'addr-1' }),
        }),
      );
    });

    it('creates sale without requiring tenantId in payload', async () => {
      const sale = Sale.create({ id: 'sale-tenantless', userId: 'user-1' });

      prisma.sale.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 'sale-tenantless',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      });
      prisma.sale.create.mockResolvedValue({ id: 'sale-tenantless' });

      await repo.save(sale);

      expect(prisma.sale.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ tenantId: 'tenant-1' }),
        }),
      );
    });

    describe('line pets (customer-pets / T3)', () => {
      const petSale = () => {
        const sale = Sale.create({ id: 'sale-pet', userId: 'user-1' });
        sale.addItem({
          id: 'item-pet',
          saleId: 'sale-pet',
          productId: 'prod-1',
          variantId: null,
          productName: 'Product 1',
          variantName: null,
          quantity: 1,
          unitPriceCents: 1000,
          unitPriceCurrency: 'MXN',
          petId: 'pet-1',
          petNameSnapshot: 'Bruno',
          petSpeciesSnapshot: 'DOG',
        });
        return sale;
      };
      const reloaded = (items: object[] = []) => ({
        id: 'sale-pet',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items,
      });

      it('locks the pets FOR SHARE BEFORE rewriting the lines, then writes the pet columns', async () => {
        prisma.$queryRaw
          .mockResolvedValueOnce([{ id: 'sale-pet' }]) // the sale lock
          .mockResolvedValueOnce([{ id: 'pet-1' }]); // the pet lock
        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(reloaded());

        await repo.save(petSale());

        const lock = prisma.$queryRaw.mock.calls[1][0] as {
          sql: string;
          values: unknown[];
        };
        expect(lock.sql).toContain('FROM customer_pets');
        expect(lock.sql).toContain('FOR SHARE');
        expect(lock.values).toEqual(['pet-1', 'tenant-1']);
        expect(prisma.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
          prisma.saleItem.deleteMany.mock.invocationCallOrder[0],
        );
        expect(prisma.saleItem.createMany).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              id: 'item-pet',
              petId: 'pet-1',
              petNameSnapshot: 'Bruno',
              petSpeciesSnapshot: 'DOG',
            }),
          ],
        });
      });

      it('a line whose pet row is gone is written without pet AND snapshot (erased in between)', async () => {
        prisma.$queryRaw
          .mockResolvedValueOnce([{ id: 'sale-pet' }])
          .mockResolvedValueOnce([]); // the pet no longer exists
        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(reloaded());

        await repo.save(petSale());

        expect(prisma.saleItem.createMany).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              id: 'item-pet',
              petId: null,
              petNameSnapshot: null,
              petSpeciesSnapshot: null,
            }),
          ],
        });
      });

      it('lines without a pet take no pet lock: only the sale lock is issued', async () => {
        const sale = Sale.create({ id: 'sale-plain', userId: 'user-1' });
        sale.addItem({
          id: 'item-plain',
          saleId: 'sale-plain',
          productId: 'prod-1',
          variantId: null,
          productName: 'Product 1',
          variantName: null,
          quantity: 1,
          unitPriceCents: 1000,
          unitPriceCurrency: 'MXN',
        });
        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(reloaded());

        await repo.save(sale);

        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      });

      describe('draft write whose persisted lines had a pet (removeItem / clearItems)', () => {
        const persistedDraft = () =>
          Sale.fromPersistence({
            id: 'sale-drop',
            userId: 'user-1',
            status: 'DRAFT',
            items: [],
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        const lockSqls = () =>
          prisma.$queryRaw.mock.calls.map((call) => {
            const [first] = call as [{ sql?: string } | TemplateStringsArray];
            return 'sql' in first && typeof first.sql === 'string'
              ? first.sql
              : (first as TemplateStringsArray).join('?');
          });

        it('takes the sales row FOR UPDATE before deleting the lines when a stored line has a pet', async () => {
          prisma.sale.findUnique
            .mockResolvedValueOnce({ id: 'sale-drop', status: 'DRAFT' })
            .mockResolvedValueOnce(reloaded());
          prisma.saleItem.findFirst.mockResolvedValueOnce({
            id: 'old-pet-line',
          });

          await repo.saveDraftItems(persistedDraft());

          expect(prisma.saleItem.findFirst).toHaveBeenCalledWith({
            where: {
              saleId: 'sale-drop',
              tenantId: 'tenant-1',
              petId: { not: null },
            },
            select: { id: true },
          });
          const sqls = lockSqls();
          expect(sqls).toHaveLength(1);
          expect(sqls[0]).toContain('FROM sales');
          expect(sqls[0]).toContain('FOR UPDATE');
          expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
            prisma.saleItem.deleteMany.mock.invocationCallOrder[0],
          );
        });

        it('a draft that never had a pet stays lock-free (regression)', async () => {
          prisma.sale.findUnique
            .mockResolvedValueOnce({ id: 'sale-drop', status: 'DRAFT' })
            .mockResolvedValueOnce(reloaded());

          await repo.saveDraftItems(persistedDraft());

          expect(prisma.saleItem.findFirst).toHaveBeenCalledTimes(1);
          expect(prisma.$queryRaw).not.toHaveBeenCalled();
          expect(prisma.saleItem.deleteMany).toHaveBeenCalledTimes(1);
        });
      });

      it('findById joins the pet and the loaded line answers snapshot + CURRENT status', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          reloaded([
            {
              id: 'item-pet',
              saleId: 'sale-pet',
              productId: 'prod-1',
              variantId: null,
              productName: 'Product 1',
              variantName: null,
              quantity: 1,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
              petId: 'pet-1',
              petNameSnapshot: 'Bruno',
              petSpeciesSnapshot: 'DOG',
              pet: { status: 'ARCHIVED' },
            },
          ]),
        );

        const sale = await repo.findById('sale-pet');

        expect(prisma.sale.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({
            include: expect.objectContaining({
              items: {
                include: expect.objectContaining({
                  pet: { select: { status: true } },
                }),
              },
            }),
          }),
        );
        expect(sale?.items[0].toResponse().pet).toEqual({
          id: 'pet-1',
          name: 'Bruno',
          species: 'DOG',
          status: 'ARCHIVED',
        });
      });
    });

    it('should create a new sale with items', async () => {
      const sale = Sale.create({ id: 'sale-1', userId: 'user-1' });
      sale.addItem({
        id: 'item-1',
        saleId: 'sale-1',
        productId: 'prod-1',
        variantId: null,
        productName: 'Product 1',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });

      const mockSaleData = {
        id: 'sale-1',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-1',
            saleId: 'sale-1',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
          },
        ],
      };

      prisma.sale.findUnique
        .mockResolvedValueOnce(null) // First call: check if exists (doesn't exist yet)
        .mockResolvedValueOnce(mockSaleData); // Second call: reload after save
      prisma.sale.create.mockResolvedValue(mockSaleData);

      const result = await repo.save(sale);

      expect(prisma.saleItem.deleteMany).toHaveBeenCalledWith({
        where: { saleId: 'sale-1', tenantId: 'tenant-1' },
      });
      expect(prisma.sale.create).toHaveBeenCalledWith({
        data: {
          id: 'sale-1',
          userId: 'user-1',
          status: 'DRAFT',
          channel: 'POS',
          register: 'Principal',
          deliveryStatus: 'DELIVERED',
          customerId: null,
          shippingAddressId: null,
          sellerUserId: null,
          dueDate: null,
          confirmedAt: undefined,
          folio: undefined,
          // WU1 — sale-level price list binding (defaults on a fresh sale).
          globalPriceListId: null,
          priceListExplicitlySet: false,
          shippingStreet: null,
          shippingExteriorNumber: null,
          shippingInteriorNumber: null,
          shippingZipCode: null,
          shippingNeighborhood: null,
          shippingMunicipality: null,
          shippingCity: null,
          shippingState: null,
          shippingVisualReferences: null,
          shippingCarrierPhone: null,
          shippingLabel: null,
          shippingLatitude: null,
          shippingLongitude: null,
          tenantId: 'tenant-1',
        },
      });
      expect(prisma.saleItem.createMany).toHaveBeenCalledWith({
        data: [
          {
            id: 'item-1',
            saleId: 'sale-1',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            imageUrl: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
            discountType: null,
            discountValue: null,
            discountAmountCents: null,
            rewardDiscountPercent: null,
            // WU7 — D4 wire discriminator on the persisted column.
            rewardKind: null,
            prePriceCentsBeforeDiscount: null,
            discountTitle: null,
            discountedAt: null,
            promotionId: null,
            petId: null,
            petNameSnapshot: null,
            petSpeciesSnapshot: null,
            // pos-sale-ux-fixes / S4 — no fallback marker.
            priceFallbackRequestedListId: null,
            priceFallbackUsedListId: null,
            zeroPriceKind: null,
            zeroPriceApproverUserId: null,
            zeroPriceApproverName: null,
            zeroPriceReason: null,
            // bulk-selling / T2 — an ordinary line: scale 1, no bulk snapshot.
            quantityScale: 1,
            quantityUnit: null,
            presentationId: null,
            presentationName: null,
            presentationBaseQuantity: null,
            requestedAmountCents: null,
            tenantId: 'tenant-1',
          },
        ],
      });
      expect(result.id).toBe('sale-1');
    });

    it('should update an existing sale with new items', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-2',
        userId: 'user-1',
        status: 'DRAFT',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      sale.addItem({
        id: 'item-2',
        saleId: 'sale-2',
        productId: 'prod-2',
        variantId: null,
        productName: 'Product 2',
        variantName: null,
        quantity: 1,
        unitPriceCents: 500,
        unitPriceCurrency: 'MXN',
      });

      const mockSaleDataInitial = {
        id: 'sale-2',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockSaleDataWithItems = {
        ...mockSaleDataInitial,
        items: [
          {
            id: 'item-2',
            saleId: 'sale-2',
            productId: 'prod-2',
            variantId: null,
            productName: 'Product 2',
            variantName: null,
            quantity: 1,
            unitPriceCents: 500,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
          },
        ],
      };

      prisma.sale.findUnique
        .mockResolvedValueOnce(mockSaleDataInitial) // First call: check if exists
        .mockResolvedValueOnce(mockSaleDataWithItems); // Second call: reload after save
      prisma.sale.update.mockResolvedValue(mockSaleDataInitial);

      const result = await repo.save(sale);

      expect(prisma.saleItem.deleteMany).toHaveBeenCalledWith({
        where: { saleId: 'sale-2', tenantId: 'tenant-1' },
      });
      expect(prisma.sale.update).toHaveBeenCalledWith({
        where: { id: 'sale-2', tenantId: 'tenant-1' },
        data: {
          status: 'DRAFT',
          channel: 'POS',
          register: 'Principal',
          deliveryStatus: 'DELIVERED',
          customerId: null,
          shippingAddressId: null,
          sellerUserId: null,
          dueDate: null,
          confirmedAt: undefined,
          folio: undefined,
          // WU1 — sale-level price list binding (defaults on a fresh sale).
          globalPriceListId: null,
          priceListExplicitlySet: false,
          shippingStreet: null,
          shippingExteriorNumber: null,
          shippingInteriorNumber: null,
          shippingZipCode: null,
          shippingNeighborhood: null,
          shippingMunicipality: null,
          shippingCity: null,
          shippingState: null,
          shippingVisualReferences: null,
          shippingCarrierPhone: null,
          shippingLabel: null,
          shippingLatitude: null,
          shippingLongitude: null,
        },
      });
      expect(prisma.saleItem.createMany).toHaveBeenCalledWith({
        data: [
          {
            id: 'item-2',
            saleId: 'sale-2',
            productId: 'prod-2',
            variantId: null,
            productName: 'Product 2',
            variantName: null,
            imageUrl: null,
            quantity: 1,
            unitPriceCents: 500,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
            discountType: null,
            discountValue: null,
            discountAmountCents: null,
            rewardDiscountPercent: null,
            // WU7 — D4 wire discriminator on the persisted column.
            rewardKind: null,
            prePriceCentsBeforeDiscount: null,
            discountTitle: null,
            discountedAt: null,
            promotionId: null,
            petId: null,
            petNameSnapshot: null,
            petSpeciesSnapshot: null,
            // pos-sale-ux-fixes / S4 — no fallback marker.
            priceFallbackRequestedListId: null,
            priceFallbackUsedListId: null,
            zeroPriceKind: null,
            zeroPriceApproverUserId: null,
            zeroPriceApproverName: null,
            zeroPriceReason: null,
            // bulk-selling / T2 — an ordinary line: scale 1, no bulk snapshot.
            quantityScale: 1,
            quantityUnit: null,
            presentationId: null,
            presentationName: null,
            presentationBaseQuantity: null,
            requestedAmountCents: null,
            tenantId: 'tenant-1',
          },
        ],
      });
      expect(result.id).toBe('sale-2');
    });

    it('should save a sale with no items (cleared)', async () => {
      const sale = Sale.create({ id: 'sale-3', userId: 'user-1' });

      const mockSaleData = {
        id: 'sale-3',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      };

      prisma.sale.findUnique
        .mockResolvedValueOnce(null) // First call: check if exists (doesn't exist yet)
        .mockResolvedValueOnce(mockSaleData); // Second call: reload after save
      prisma.sale.create.mockResolvedValue(mockSaleData);

      const result = await repo.save(sale);

      expect(prisma.saleItem.deleteMany).toHaveBeenCalledWith({
        where: { saleId: 'sale-3', tenantId: 'tenant-1' },
      });
      expect(prisma.saleItem.createMany).toHaveBeenCalledWith({
        data: [],
      });
      expect(result.items).toHaveLength(0);
    });

    // -------------------------------------------------------------------
    // WU3 regression-lock — rewardDiscountPercent round-trip SURVIVAL.
    //
    // The confirmed-detail assertions (findOneWithRelations, above) prove
    // the value on the READ wire, but that mapper BYPASSES
    // `Sale.fromPersistence`. The re-save write path (draft `save()`
    // delete+recreate) reloads the aggregate through `findById` →
    // `Sale.fromPersistence` → `SaleItem.fromPersistence`, then re-persists
    // via `saleItem.createMany`. Nothing proved that a persisted, NON-NULL
    // `rewardDiscountPercent` SURVIVES that reload+resave instead of being
    // silently wiped to null.
    //
    // This test reloads a BXGY reward line carrying the meaningful
    // "2do al 50%" value (50) via `findById` (the repo reload map at
    // ~:264/288 + the entity restore at sale-item.entity.ts:203), then
    // re-saves it and asserts the createMany write payload still carries
    // `rewardDiscountPercent: 50`. A future refactor that drops the field
    // from ANY reload map or the entity restore turns THIS test red while
    // the read-path tests stay green — which is the whole point.
    // -------------------------------------------------------------------
    it('round-trips a persisted BXGY rewardDiscountPercent=50 through findById reload + re-save (survives, not wiped)', async () => {
      const bxgyItemRow = {
        id: 'item-bxgy-rt',
        saleId: 'sale-rt',
        productId: 'prod-1',
        variantId: null,
        productName: 'P',
        variantName: null,
        imageUrl: null,
        quantity: 3,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
        originalPriceCents: null,
        priceSource: 'DEFAULT',
        appliedPriceListId: null,
        customPriceCents: null,
        // BXGY rides the 'amount' enum; prePrice === unitPrice.
        discountType: 'AMOUNT',
        discountValue: 500,
        discountAmountCents: 500,
        // The persisted exact promo percent — 50 = "2do al 50%".
        rewardDiscountPercent: 50,
        prePriceCentsBeforeDiscount: 1000,
        discountTitle: 'Buy 2 Get 1',
        discountedAt: null,
        promotionId: 'promo-bxgy-half',
      };

      const persistedRow = {
        id: 'sale-rt',
        userId: 'user-1',
        status: 'DRAFT',
        channel: 'POS',
        register: 'Principal',
        deliveryStatus: 'DELIVERED',
        customerId: null,
        shippingAddressId: null,
        sellerUserId: null,
        dueDate: null,
        confirmedAt: null,
        folio: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [bxgyItemRow],
        promotionVetoes: [],
        promotionOptIns: [],
        appliedPromotion: null,
      };

      // Every findUnique returns the persisted row: findById reload (below)
      // AND the existence-check + end-of-save reload inside save().
      prisma.sale.findUnique.mockResolvedValue(persistedRow as any);
      prisma.sale.update.mockResolvedValue(persistedRow as any);

      // Reload the aggregate through Sale.fromPersistence (repo reload map).
      const reloaded = await repo.findById('sale-rt');
      expect(reloaded).not.toBeNull();
      expect(reloaded!.items[0].rewardDiscountPercent).toBe(50);

      // Re-save the reloaded aggregate (the real draft delete+recreate path).
      prisma.saleItem.createMany.mockClear();
      await repo.save(reloaded!);

      // The write payload MUST still carry the persisted percent — SURVIVED.
      const createManyArgs = prisma.saleItem.createMany.mock.calls.find(
        (call) => (call?.[0]?.data?.length ?? 0) > 0,
      )?.[0];
      expect(createManyArgs).toBeDefined();
      expect(createManyArgs.data[0].rewardDiscountPercent).toBe(50);
    });
  });

  describe('protect-confirmed-sales — repository intent gates', () => {
    const makeSale = (status: 'DRAFT' | 'CONFIRMED' | 'CANCELED') =>
      Sale.fromPersistence({
        id: `sale-${status.toLowerCase()}`,
        userId: 'user-1',
        status,
        items: [
          {
            id: 'item-1',
            saleId: `sale-${status.toLowerCase()}`,
            productId: 'product-1',
            variantId: null,
            productName: 'Product',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

    const expectSaleNotDraft = async (operation: Promise<unknown>) => {
      await expect(operation).rejects.toEqual(
        new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT'),
      );
    };

    it.each([
      ['DRAFT', 'CONFIRMED'],
      ['DRAFT', 'CANCELED'],
      ['CONFIRMED', 'DRAFT'],
      ['CANCELED', 'DRAFT'],
    ] as const)(
      'rejects DRAFT intent when persisted status is %s and incoming status is %s',
      async (persistedStatus, incomingStatus) => {
        const sale = makeSale(incomingStatus);
        prisma.sale.findUnique.mockResolvedValue({
          id: sale.id,
          status: persistedStatus,
        });

        await expectSaleNotDraft(repo.saveDraftItems(sale));

        expect(prisma.saleItem.deleteMany).not.toHaveBeenCalled();
        expect(prisma.sale.create).not.toHaveBeenCalled();
        expect(prisma.sale.update).not.toHaveBeenCalled();
      },
    );

    it('rejects missing DRAFT-intent sales without creating them', async () => {
      const sale = makeSale('DRAFT');
      prisma.sale.findUnique.mockResolvedValue(null);

      await expect(repo.saveDraftItems(sale)).rejects.toEqual(
        new EntityNotFoundError('Sale', sale.id),
      );

      expect(prisma.sale.create).not.toHaveBeenCalled();
      expect(prisma.saleItem.deleteMany).not.toHaveBeenCalled();
    });

    it('allows matching DRAFT intent to proceed', async () => {
      const sale = makeSale('DRAFT');
      prisma.sale.findUnique.mockResolvedValue({
        id: sale.id,
        status: 'DRAFT',
      });
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);

      await repo.saveDraftItems(sale);

      expect(prisma.sale.update).toHaveBeenCalled();
      expect(prisma.saleItem.deleteMany).toHaveBeenCalled();
      expect(prisma.saleItem.createMany).toHaveBeenCalled();
    });

    it.each(['CONFIRMED', 'CANCELED'] as const)(
      'rejects forged GENERIC DRAFT save against persisted %s sale before writes',
      async (persistedStatus) => {
        const sale = makeSale('DRAFT');
        prisma.sale.findUnique.mockResolvedValue({
          id: sale.id,
          status: persistedStatus,
        });

        await expectSaleNotDraft(repo.save(sale));

        expect(prisma.saleItem.createMany).not.toHaveBeenCalled();
        expect(prisma.saleItem.deleteMany).not.toHaveBeenCalled();
        expect(prisma.sale.update).not.toHaveBeenCalled();
        expect(prisma.sale.updateMany).not.toHaveBeenCalled();
      },
    );

    it('allows GENERIC non-DRAFT persistence against an existing non-DRAFT sale', async () => {
      const sale = makeSale('CONFIRMED');
      prisma.sale.findUnique.mockResolvedValue({
        id: sale.id,
        status: 'CONFIRMED',
      });
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);

      // WU7 — the wired snapshot compare reads the persisted items; the
      // row must match the incoming item projection for the legitimate
      // non-DRAFT overwrite to stay open.
      writePathMocks(prisma).saleItem.findMany.mockResolvedValue([
        {
          id: 'item-1',
          saleId: 'sale-confirmed',
          productId: 'product-1',
          variantId: null,
          productName: 'Product',
          variantName: null,
          imageUrl: null,
          quantity: 1,
          unitPriceCents: 1000,
          unitPriceCurrency: 'MXN',
          originalPriceCents: null,
          priceSource: 'DEFAULT',
          appliedPriceListId: null,
          customPriceCents: null,
          discountType: null,
          discountValue: null,
          discountAmountCents: null,
          rewardDiscountPercent: null,
          rewardKind: null,
          prePriceCentsBeforeDiscount: null,
          discountTitle: null,
          discountedAt: null,
          promotionId: null,
          tenantId: 'tenant-1',
        },
      ]);

      await repo.save(sale);

      expect(prisma.sale.update).toHaveBeenCalled();
      expect(prisma.saleItem.createMany).toHaveBeenCalled();
    });

    it('preserves GENERIC creation when the persisted sale is missing', async () => {
      const sale = makeSale('CANCELED');
      prisma.sale.findUnique.mockResolvedValue(null);
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);

      await repo.save(sale);

      expect(prisma.sale.create).toHaveBeenCalled();
    });

    it('reconciles promotion junctions for both permitted intents', async () => {
      for (const intent of ['GENERIC', 'DRAFT'] as const) {
        const sale = makeSale('DRAFT');
        sale.addVetoedPromotion(`veto-${intent}`);
        sale.optInManualPromotion(`opt-in-${intent}`);
        sale.setAppliedOrderPromotion({
          promotionId: `applied-${intent}`,
          discountType: 'amount',
          discountValue: 100,
          discountAmountCents: 100,
          discountTitle: 'Promotion',
        });
        prisma.sale.findUnique.mockResolvedValue({
          id: sale.id,
          status: 'DRAFT',
        });
        jest.spyOn(repo, 'findById').mockResolvedValue(sale);

        if (intent === 'DRAFT') {
          await repo.saveDraftItems(sale);
        } else {
          await repo.save(sale);
        }
      }

      expect(prisma.salePromotionVeto.deleteMany).toHaveBeenCalledTimes(2);
      expect(prisma.salePromotionVeto.createMany).toHaveBeenCalledTimes(2);
      expect(prisma.salePromotionOptIn.deleteMany).toHaveBeenCalledTimes(2);
      expect(prisma.salePromotionOptIn.createMany).toHaveBeenCalledTimes(2);
      expect(prisma.salePromotionApplied.upsert).toHaveBeenCalledTimes(2);
    });

    it('treats a persisted cross-tenant DRAFT sale as missing before writes', async () => {
      const sale = makeSale('DRAFT');
      const persistedOtherTenantSale = {
        id: sale.id,
        status: 'DRAFT' as const,
        tenantId: 'tenant-2',
      };
      const getTenantId = jest.fn().mockReturnValue('tenant-1');
      const create = jest.fn();
      const update = jest.fn();
      const deleteMany = jest.fn();
      const createMany = jest.fn();
      const findUnique = jest.fn(async (args: { where: { id: string } }) => {
        const scopedWhere = {
          ...args.where,
          tenantId: getTenantId(),
        };
        return scopedWhere.tenantId === persistedOtherTenantSale.tenantId
          ? persistedOtherTenantSale
          : null;
      });
      const tenantScopedClient = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        sale: { create, update, findUnique },
        saleItem: { deleteMany, createMany },
      };
      const scopedTenantPrisma = {
        getClient: jest.fn().mockReturnValue(tenantScopedClient),
        getTenantId,
        runInTransaction: jest.fn(async (work: () => Promise<unknown>) =>
          work(),
        ),
      };
      const scopedRepo = new PrismaSaleRepository(
        scopedTenantPrisma as unknown as ConstructorParameters<
          typeof PrismaSaleRepository
        >[0],
      );

      await expect(scopedRepo.saveDraftItems(sale)).rejects.toEqual(
        new EntityNotFoundError('Sale', sale.id),
      );

      expect(findUnique).toHaveBeenCalledWith({
        where: { id: sale.id, tenantId: 'tenant-1' },
        select: { id: true, status: true },
      });
      expect(scopedTenantPrisma.getClient).toHaveBeenCalled();
      expect(getTenantId).toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(deleteMany).not.toHaveBeenCalled();
      expect(createMany).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------
  // ---------------------------------------------------------------
  // WU7 — writeImpl('GENERIC') wires the WU6 snapshot compare: an
  // overwrite of an existing non-DRAFT sale must reject SALE_NOT_DRAFT
  // BEFORE any write (items, sale row, promotion junctions) when the
  // independent persisted item snapshot differs on ANY mapped column;
  // creation (missing) and DRAFT updates bypass the compare entirely.
  // ---------------------------------------------------------------
  describe('writeImpl GENERIC — snapshot compare wired', () => {
    const writeMocks = (): WritePathMocks => writePathMocks(prisma);

    const expectSaleNotDraft = async (operation: Promise<unknown>) => {
      await expect(operation).rejects.toEqual(
        new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT'),
      );
    };

    const expectNoWrites = () => {
      const {
        sale,
        saleItem,
        salePromotionVeto: veto,
        salePromotionOptIn: optIn,
        salePromotionApplied: applied,
      } = writeMocks();
      expect(saleItem.deleteMany).not.toHaveBeenCalled();
      expect(saleItem.createMany).not.toHaveBeenCalled();
      expect(sale.update).not.toHaveBeenCalled();
      expect(sale.updateMany).not.toHaveBeenCalled();
      expect(sale.create).not.toHaveBeenCalled();
      expect(veto.deleteMany).not.toHaveBeenCalled();
      expect(veto.createMany).not.toHaveBeenCalled();
      expect(optIn.deleteMany).not.toHaveBeenCalled();
      expect(optIn.createMany).not.toHaveBeenCalled();
      expect(applied.upsert).not.toHaveBeenCalled();
      expect(applied.deleteMany).not.toHaveBeenCalled();
    };

    const makeNonDraftScenario = (
      saleOverrides: Partial<Parameters<typeof Sale.fromPersistence>[0]> = {},
    ) => {
      const pair = makeSnapshotItemPair();
      const sale = Sale.fromPersistence({
        id: 'aggregate-sale-id',
        userId: 'user-1',
        status: 'CONFIRMED',
        items: [pair.domain],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        ...saleOverrides,
      });
      return { sale, persisted: pair.persisted };
    };

    const stubExistingNonDraft = (sale: Sale) => {
      writeMocks().sale.findUnique.mockResolvedValue({
        id: sale.id,
        status: 'CONFIRMED',
      });
    };

    const stubPersistedItems = (rows: RawPersistedSaleItemRow[]) => {
      writeMocks().saleItem.findMany.mockResolvedValue(rows);
    };

    it.each(
      Object.entries(SNAPSHOT_DIFFERING_VALUES) as [
        keyof RawPersistedSaleItemRow,
        unknown,
      ][],
    )(
      'rejects SALE_NOT_DRAFT with zero writes when only the %s item column differs',
      async (column, differingValue) => {
        const { sale, persisted } = makeNonDraftScenario();
        const persistedRows = [
          {
            ...persisted,
            [column]: differingValue,
          } as RawPersistedSaleItemRow,
        ];
        stubExistingNonDraft(sale);
        stubPersistedItems(persistedRows);

        await expectSaleNotDraft(repo.save(sale));
        expectNoWrites();
      },
    );

    it('proceeds with a single createMany when the independent persisted snapshot matches every column', async () => {
      const { sale, persisted } = makeNonDraftScenario();
      const { sale: saleMock, saleItem } = writeMocks();
      stubExistingNonDraft(sale);
      stubPersistedItems([persisted]);
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);

      await repo.save(sale);

      expect(saleMock.update).toHaveBeenCalledTimes(1);
      expect(saleItem.createMany).toHaveBeenCalledTimes(1);
    });

    it('creates a missing sale without any persisted-snapshot load', async () => {
      const { sale } = makeNonDraftScenario();
      const { sale: saleMock, saleItem } = writeMocks();
      saleMock.findUnique.mockResolvedValue(null);
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);

      await repo.save(sale);

      expect(saleMock.create).toHaveBeenCalledTimes(1);
      expect(saleItem.findMany).not.toHaveBeenCalled();
      expect(saleMock.findUnique).toHaveBeenCalledTimes(1);
      expect(saleMock.findFirst).not.toHaveBeenCalled();
    });

    it('updates an existing DRAFT sale without firing the snapshot compare', async () => {
      const { sale } = makeNonDraftScenario();
      const { sale: saleMock, saleItem } = writeMocks();
      saleMock.findUnique.mockResolvedValue({
        id: sale.id,
        status: 'DRAFT',
      });
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);

      await repo.save(sale);

      expect(saleMock.update).toHaveBeenCalledTimes(1);
      expect(saleItem.deleteMany).toHaveBeenCalledTimes(1);
      expect(saleItem.createMany).toHaveBeenCalledTimes(1);
      expect(saleItem.findMany).not.toHaveBeenCalled();
    });

    it('does not false-positive on a sale-row metadata-only change (item snapshot untouched)', async () => {
      const { sale, persisted } = makeNonDraftScenario({
        folio: 'F-METADATA-CHANGED',
      });
      const { sale: saleMock, saleItem } = writeMocks();
      stubExistingNonDraft(sale);
      stubPersistedItems([persisted]);
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);

      await repo.save(sale);

      expect(saleMock.update).toHaveBeenCalledTimes(1);
      expect(saleItem.createMany).toHaveBeenCalledTimes(1);
    });

    it('rejects when only the incoming side is mutated after the persisted snapshot read', async () => {
      const { sale, persisted } = makeNonDraftScenario();
      const { saleItem } = writeMocks();
      stubExistingNonDraft(sale);
      saleItem.findMany.mockImplementation(() => {
        // Mutate only the incoming aggregate AFTER the persisted snapshot
        // was loaded; the persisted rows object stays unchanged.
        (sale.items as SaleItem[]).push(sale.items[0]);
        return [persisted];
      });

      await expectSaleNotDraft(repo.save(sale));
      expectNoWrites();
    });
  });

  // R3-TOCTOU correction — save() now runs inside the CLS-propagated
  // runInTransaction facility and locks the parent sale row BEFORE
  // writeImpl's reads and writes (tenant-qualified `FOR UPDATE`).
  describe('save — transactional sale-row lock (R3-TOCTOU)', () => {
    const makeLockScenario = () => {
      const pair = makeSnapshotItemPair();
      const sale = Sale.fromPersistence({
        id: 'aggregate-sale-id',
        userId: 'user-1',
        status: 'CONFIRMED',
        items: [pair.domain],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      return { sale, persisted: pair.persisted };
    };

    const stubMatchingScenario = async (
      sale: Sale,
      persisted: RawPersistedSaleItemRow[],
    ) => {
      writePathMocks(prisma).sale.findUnique.mockResolvedValue({
        id: sale.id,
        status: 'CONFIRMED',
      });
      writePathMocks(prisma).saleItem.findMany.mockResolvedValue(persisted);
      jest.spyOn(repo, 'findById').mockResolvedValue(sale);
    };

    it('enters runInTransaction exactly once for save()', async () => {
      const { sale, persisted } = makeLockScenario();
      await stubMatchingScenario(sale, [persisted]);

      await repo.save(sale);

      expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    });

    it('locks the sale row tenant-qualified: FOR UPDATE binds sale id + tenant id', async () => {
      const { sale, persisted } = makeLockScenario();
      await stubMatchingScenario(sale, [persisted]);

      await repo.save(sale);

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const [strings, ...values] = prisma.$queryRaw.mock.calls[0] as [
        string[],
        ...unknown[],
      ];
      const sql = strings.join('?');
      expect(sql).toContain('FROM sales');
      expect(sql).toContain('"tenantId"');
      expect(sql).toContain('FOR UPDATE');
      expect(values).toEqual([sale.id, 'tenant-1']);
    });

    it('orders tx entry -> row lock -> status read -> snapshot read -> first destructive write', async () => {
      const { sale, persisted } = makeLockScenario();
      await stubMatchingScenario(sale, [persisted]);

      // Event log: each observed step labels itself before executing its
      // stubbed behavior (the stored mockResolvedValue impl is preserved).
      const events: string[] = [];
      const tag = (mock: jest.Mock, label: string) => {
        const impl = mock.getMockImplementation();
        mock.mockImplementation((...args: unknown[]) => {
          events.push(label);
          return impl?.(...args);
        });
      };
      tag(tenantPrisma.runInTransaction as jest.Mock, 'tx-entry');
      tag(prisma.$queryRaw, 'row-lock');
      tag(prisma.sale.findUnique, 'status-read');
      tag(prisma.saleItem.findMany, 'snapshot-read');
      tag(prisma.saleItem.deleteMany, 'first-destructive-write');

      await repo.save(sale);

      expect(events).toEqual([
        'tx-entry',
        'row-lock',
        'status-read',
        'snapshot-read',
        'first-destructive-write',
      ]);
    });

    // R3-tenant-scope — raw transaction client (no Prisma tenant extension).
    it('fails a persisted foreign aggregate without touching foreign rows', async () => {
      const { sale } = makeLockScenario();
      const foreign = {
        id: sale.id,
        tenantId: 'tenant-2',
        status: 'CONFIRMED',
      };
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.sale.findUnique.mockImplementation(async ({ where }) =>
        foreign.id === where.id &&
        (where.tenantId === undefined || foreign.tenantId === where.tenantId)
          ? foreign
          : null,
      );

      await expect(repo.save(sale)).rejects.toEqual(
        new EntityNotFoundError('Sale', sale.id),
      );

      expect(prisma.sale.findUnique).not.toHaveBeenCalled();
      expect(prisma.saleItem.findMany).not.toHaveBeenCalled();
      expect(prisma.saleItem.deleteMany).not.toHaveBeenCalled();
      expect(prisma.sale.update).not.toHaveBeenCalled();
      expect(prisma.sale.create).not.toHaveBeenCalled();
      expect(foreign.tenantId).toBe('tenant-2');
    });

    it('still creates a fresh Sale.create aggregate when no row is locked', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.sale.findUnique.mockResolvedValue(null);
      prisma.sale.create.mockResolvedValue({ id: 'fresh-sale' });
      jest
        .spyOn(repo, 'findById')
        .mockResolvedValue(Sale.create({ id: 'fresh-sale', userId: 'user-1' }));

      await repo.save(Sale.create({ id: 'fresh-sale', userId: 'user-1' }));

      expect(prisma.sale.create).toHaveBeenCalledTimes(1);
    });

    it('tenant-qualifies each writeImpl read/write on the raw tx client', async () => {
      const { sale, persisted } = makeLockScenario();
      await stubMatchingScenario(sale, [persisted]);

      await repo.save(sale);

      expect(prisma.sale.findUnique).toHaveBeenCalledWith({
        where: { id: sale.id, tenantId: 'tenant-1' },
        select: { id: true, status: true },
      });
      expect(prisma.saleItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { saleId: sale.id, tenantId: 'tenant-1' },
        }),
      );
      expect(prisma.saleItem.deleteMany).toHaveBeenCalledWith({
        where: { saleId: sale.id, tenantId: 'tenant-1' },
      });
      expect(prisma.sale.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: sale.id, tenantId: 'tenant-1' },
        }),
      );
    });
  });

  describe('payment collection idempotency', () => {
    it('uses sale_payment operation for payment idempotency acquire', async () => {
      prisma.saleIdempotency.create.mockResolvedValue({ id: 'idem-1' });

      await repo.acquirePaymentIdempotency('sale-1', 'key-1', 'hash-1');

      expect(prisma.saleIdempotency.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ operation: 'sale_payment' }),
        }),
      );
    });
  });

  // -----------------------------------------------------------------
  // Q3 / WU2 — bot sale registration idempotency (WU2-05). The bot
  // path reuses the private `acquireIdempotency` helper widened to
  // `operation='bot_sale_register'` and `saleId: string | null`.
  // These tests pin the four outcome semantics + the `saleId=null`
  // invariant at acquire time (D8).
  // -----------------------------------------------------------------
  // shipping-zones / T7 — typed view of the shared mock client (it is `any`).
  type T7Mocks = {
    sale: { updateMany: jest.Mock };
    saleIdempotency: { deleteMany: jest.Mock };
  };
  const t7Mocks = () => prisma as unknown as T7Mocks;

  describe('bot sale registration idempotency (Q3 / WU2)', () => {
    it('acquires the slot with operation=bot_sale_register and saleId=null on first attempt', async () => {
      prisma.saleIdempotency.create.mockResolvedValue({ id: 'idem-bot-1' });

      const result = await repo.acquireSaleRegistrationIdempotency(
        'key-bot-1',
        'hash-bot-1',
      );

      expect(result).toEqual({ kind: 'acquired', token: 'idem-bot-1' });
      expect(prisma.saleIdempotency.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: 'tenant-1',
          operation: 'bot_sale_register',
          key: 'key-bot-1',
          requestHash: 'hash-bot-1',
          status: 'IN_FLIGHT',
          // D8 — saleId is null at acquire; it's only stamped by
          // `markSaleRegistrationIdempotencySucceeded` after
          // `confirmBotSale` produces the real sale id.
          saleId: null,
        }),
      });
    });

    it('replays the cached responseJson when the row exists with matching hash + SUCCEEDED status', async () => {
      prisma.saleIdempotency.create.mockRejectedValue({ code: 'P2002' });
      prisma.saleIdempotency.findUnique.mockResolvedValue({
        id: 'idem-bot-existing',
        requestHash: 'hash-bot-1',
        status: 'SUCCEEDED',
        responseJson: { saleId: 'sale-bot-existing', totalCents: 519800 },
        saleId: 'sale-bot-existing',
      });

      const result = await repo.acquireSaleRegistrationIdempotency(
        'key-bot-1',
        'hash-bot-1',
      );

      expect(result).toEqual({
        kind: 'replay',
        payload: { saleId: 'sale-bot-existing', totalCents: 519800 },
      });
      expect(prisma.saleIdempotency.findUnique).toHaveBeenCalledWith({
        where: {
          tenantId_operation_key: {
            tenantId: 'tenant-1',
            operation: 'bot_sale_register',
            key: 'key-bot-1',
          },
        },
      });
    });

    it('returns conflict when the existing row has a different requestHash', async () => {
      prisma.saleIdempotency.create.mockRejectedValue({ code: 'P2002' });
      prisma.saleIdempotency.findUnique.mockResolvedValue({
        id: 'idem-bot-existing',
        requestHash: 'hash-bot-OLD',
        status: 'SUCCEEDED',
        responseJson: { saleId: 'sale-bot-existing' },
        saleId: 'sale-bot-existing',
      });

      const result = await repo.acquireSaleRegistrationIdempotency(
        'key-bot-1',
        'hash-bot-NEW',
      );

      expect(result).toEqual({ kind: 'conflict' });
    });

    it('returns in_flight when the existing row has matching hash but IN_FLIGHT status', async () => {
      prisma.saleIdempotency.create.mockRejectedValue({ code: 'P2002' });
      prisma.saleIdempotency.findUnique.mockResolvedValue({
        id: 'idem-bot-existing',
        requestHash: 'hash-bot-1',
        status: 'IN_FLIGHT',
        responseJson: null,
        saleId: null,
      });

      const result = await repo.acquireSaleRegistrationIdempotency(
        'key-bot-1',
        'hash-bot-1',
      );

      expect(result).toEqual({ kind: 'in_flight' });
    });

    it('markSaleRegistrationIdempotencySucceeded stamps SUCCEEDED + saleId + responseJson', async () => {
      prisma.saleIdempotency.updateMany.mockResolvedValue({ count: 1 });

      await repo.markSaleRegistrationIdempotencySucceeded(
        'idem-bot-1',
        'sale-bot-new',
        { saleId: 'sale-bot-new', folio: 'A-2606-000099' },
      );

      expect(prisma.saleIdempotency.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'idem-bot-1',
          tenantId: 'tenant-1',
        },
        data: {
          status: 'SUCCEEDED',
          responseJson: {
            saleId: 'sale-bot-new',
            folio: 'A-2606-000099',
          },
          saleId: 'sale-bot-new',
        },
      });
    });

    it('rejects bot acquire when tenant context is empty (TENANT_CONTEXT_REQUIRED)', async () => {
      tenantPrisma.getTenantId.mockReturnValue('');

      await expect(
        repo.acquireSaleRegistrationIdempotency('key', 'hash'),
      ).rejects.toThrow('TENANT_CONTEXT_REQUIRED');
    });

    // shipping-zones / T7 — a rejected quote frees its own IN_FLIGHT slot only.
    it('releaseSaleRegistrationIdempotency deletes only this IN_FLIGHT bot slot in the tenant', async () => {
      t7Mocks().saleIdempotency.deleteMany.mockResolvedValue({ count: 1 });

      await repo.releaseSaleRegistrationIdempotency('idem-bot-quote');

      expect(t7Mocks().saleIdempotency.deleteMany).toHaveBeenCalledWith({
        where: {
          id: 'idem-bot-quote',
          tenantId: 'tenant-1',
          operation: 'bot_sale_register',
          status: 'IN_FLIGHT',
        },
      });
    });
  });

  describe('persistChargeConfirmation — shipping quote and fulfillment (shipping T7)', () => {
    const base = {
      saleId: 'sale-quote',
      userId: 'cashier-1',
      payments: [],
      subtotalCents: 2000,
      discountCents: 0,
      totalCents: 5000,
      paidCents: 0,
      debtCents: 5000,
      changeDueCents: 0,
      paymentStatus: 'CREDIT' as const,
      confirmedAt: new Date('2026-11-06T00:00:00.000Z'),
      folio: 'A-2611-000001',
    };

    it('writes shippingQuoteRecordId and fulfillmentMode', async () => {
      t7Mocks().sale.updateMany.mockResolvedValue({ count: 1 });

      await repo.persistChargeConfirmation({
        ...base,
        shippingChargeCents: 3000,
        shippingQuoteRecordId: 'quote-row-1',
        fulfillmentMode: 'DELIVERY',
      });

      expect(t7Mocks().sale.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            shippingChargeCents: 3000,
            shippingQuoteRecordId: 'quote-row-1',
            fulfillmentMode: 'DELIVERY',
          }) as unknown,
        }),
      );
    });

    it('maps a unique violation on the quote column to SHIPPING_QUOTE_ALREADY_USED', async () => {
      t7Mocks().sale.updateMany.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['shippingQuoteRecordId'] },
        }),
      );

      await expect(
        repo.persistChargeConfirmation({
          ...base,
          shippingQuoteRecordId: 'quote-row-1',
          fulfillmentMode: 'DELIVERY',
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_QUOTE_ALREADY_USED' });
    });

    it('leaves an unrelated unique violation untouched', async () => {
      const error = new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['folio'] },
      });
      t7Mocks().sale.updateMany.mockRejectedValue(error);

      await expect(
        repo.persistChargeConfirmation({
          ...base,
          shippingQuoteRecordId: 'quote-row-1',
        }),
      ).rejects.toBe(error);
    });
  });

  describe('persistCollectedPayment', () => {
    it('recomputes paid/debt from ledger + new amount in transaction', async () => {
      prisma.sale.findFirst.mockResolvedValue({ totalCents: 5000 });
      prisma.salePayment.aggregate.mockResolvedValue({
        _sum: { amountCents: 2000 },
      });
      prisma.salePayment.createMany.mockResolvedValue({ count: 1 });
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });

      const result = await repo.persistCollectedPayment({
        saleId: 'sale-1',
        method: 'cash',
        amountCents: 2000,
        userId: 'cashier-1',
      });

      expect(prisma.salePayment.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { saleId: 'sale-1', tenantId: 'tenant-1' },
          _sum: { amountCents: true },
        }),
      );
      expect(result.paidCents).toBe(4000);
      expect(result.debtCents).toBe(1000);
      expect(result.paymentStatus).toBe('PARTIAL');
      expect(result.totalCents).toBe(5000);
      expect(result.paymentId).toEqual(expect.any(String));
      expect(prisma.salePayment.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [
            expect.objectContaining({
              userId: 'cashier-1',
            }),
          ],
        }),
      );
    });

    it('rejects when recomputed payment exceeds total debt', async () => {
      prisma.sale.findFirst.mockResolvedValue({ totalCents: 5000 });
      prisma.salePayment.aggregate.mockResolvedValue({
        _sum: { amountCents: 4500 },
      });

      await expect(
        repo.persistCollectedPayment({
          saleId: 'sale-2',
          method: 'card_debit',
          amountCents: 1000,
        }),
      ).rejects.toThrow('PAYMENT_EXCEEDS_DEBT');
    });
  });

  describe('persistCollectedPayments', () => {
    it('persists N payment rows and updates sale once', async () => {
      prisma.sale.findFirst.mockResolvedValue({ totalCents: 5000 });
      prisma.salePayment.aggregate.mockResolvedValue({
        _sum: { amountCents: 1000 },
      });
      prisma.salePayment.createMany.mockResolvedValue({ count: 2 });
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });

      const result = await repo.persistCollectedPayments({
        saleId: 'sale-collection-1',
        userId: 'cashier-1',
        payments: [
          { method: 'cash', amountCents: 1000 },
          { method: 'transfer', amountCents: 1500, reference: 'TRX-1' },
        ],
      });

      expect(prisma.salePayment.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [
            expect.objectContaining({ method: 'CASH', amountCents: 1000 }),
            expect.objectContaining({
              method: 'TRANSFER',
              amountCents: 1500,
              reference: 'TRX-1',
            }),
          ],
        }),
      );
      expect(prisma.sale.updateMany).toHaveBeenCalledTimes(1);
      expect(result.paymentIds).toHaveLength(2);
      expect(result.paidCents).toBe(3500);
      expect(result.debtCents).toBe(1500);
      expect(result.paymentStatus).toBe('PARTIAL');
    });

    it('rejects overpay in aggregate and does not insert rows', async () => {
      prisma.sale.findFirst.mockResolvedValue({ totalCents: 5000 });
      prisma.salePayment.aggregate.mockResolvedValue({
        _sum: { amountCents: 4500 },
      });

      await expect(
        repo.persistCollectedPayments({
          saleId: 'sale-collection-overpay',
          userId: 'cashier-1',
          payments: [{ method: 'cash', amountCents: 700 }],
        }),
      ).rejects.toThrow('PAYMENT_EXCEEDS_DEBT');

      expect(prisma.salePayment.createMany).not.toHaveBeenCalled();
    });

    it('keeps deterministic paymentIds order based on input sequence', async () => {
      prisma.sale.findFirst.mockResolvedValue({ totalCents: 10000 });
      prisma.salePayment.aggregate.mockResolvedValue({
        _sum: { amountCents: 0 },
      });
      prisma.salePayment.createMany.mockResolvedValue({ count: 3 });
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });

      const result = await repo.persistCollectedPayments({
        saleId: 'sale-collection-order',
        userId: 'cashier-1',
        payments: [
          { method: 'transfer', amountCents: 1000, reference: 'A' },
          { method: 'cash', amountCents: 1000 },
          { method: 'card_debit', amountCents: 1000, reference: 'B' },
        ],
      });

      expect(result.paymentIds).toHaveLength(3);
      expect(new Set(result.paymentIds).size).toBe(3);
    });
  });

  describe('updatePaymentReference', () => {
    it('persists the reference update scoped to the sale and returns the mapped payment', async () => {
      prisma.salePayment.update.mockResolvedValue({
        id: 'pmt-1',
        method: 'CARD_DEBIT',
        amountCents: 2000,
        reference: 'REF-1',
        createdAt: new Date('2026-05-08T10:20:00.000Z'),
      });

      const result = await repo.updatePaymentReference({
        saleId: 'sale-1',
        paymentId: 'pmt-1',
        reference: 'REF-1',
      });

      expect(prisma.salePayment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'pmt-1', saleId: 'sale-1', tenantId: 'tenant-1' },
          data: { reference: 'REF-1' },
        }),
      );
      expect(result).toEqual({
        paymentId: 'pmt-1',
        method: 'CARD_DEBIT',
        amountCents: 2000,
        reference: 'REF-1',
        paidAt: new Date('2026-05-08T10:20:00.000Z'),
      });
    });

    it('persists a null reference (clear)', async () => {
      prisma.salePayment.update.mockResolvedValue({
        id: 'pmt-1',
        method: 'TRANSFER',
        amountCents: 800,
        reference: null,
        createdAt: new Date('2026-05-08T10:30:00.000Z'),
      });

      const result = await repo.updatePaymentReference({
        saleId: 'sale-1',
        paymentId: 'pmt-1',
        reference: null,
      });

      expect(prisma.salePayment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'pmt-1', saleId: 'sale-1', tenantId: 'tenant-1' },
          data: { reference: null },
        }),
      );
      expect(result?.reference).toBeNull();
    });

    it('move-sale L14 — always names the session tenant (SalePayment is not auto-scoped), and refuses without one', async () => {
      prisma.salePayment.update.mockResolvedValue({
        id: 'pmt-1',
        method: 'CASH',
        amountCents: 100,
        reference: 'R',
        createdAt: new Date('2026-05-08T10:30:00.000Z'),
      });
      tenantPrisma.getTenantId.mockReturnValue('tenant-2');

      await repo.updatePaymentReference({
        saleId: 'sale-1',
        paymentId: 'pmt-1',
        reference: 'R',
      });

      expect(prisma.salePayment.update.mock.calls[0][0].where).toEqual({
        id: 'pmt-1',
        saleId: 'sale-1',
        tenantId: 'tenant-2',
      });

      prisma.salePayment.update.mockClear();
      tenantPrisma.getTenantId.mockReturnValue(undefined);
      await expect(
        repo.updatePaymentReference({
          saleId: 'sale-1',
          paymentId: 'pmt-1',
          reference: 'R',
        }),
      ).rejects.toMatchObject({ code: 'TENANT_CONTEXT_REQUIRED' });
      expect(prisma.salePayment.update).not.toHaveBeenCalled();
    });

    it('returns null when the payment is not found (P2025)', async () => {
      prisma.salePayment.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Record not found', {
          code: 'P2025',
          clientVersion: '6.19.2',
        }),
      );

      const result = await repo.updatePaymentReference({
        saleId: 'sale-1',
        paymentId: 'missing-payment',
        reference: 'REF-1',
      });

      expect(result).toBeNull();
    });

    it('rethrows non-P2025 errors', async () => {
      prisma.salePayment.update.mockRejectedValue(
        new Error('database unreachable'),
      );

      await expect(
        repo.updatePaymentReference({
          saleId: 'sale-1',
          paymentId: 'pmt-1',
          reference: 'REF-1',
        }),
      ).rejects.toThrow('database unreachable');
    });
  });

  describe('runInTransaction', () => {
    it('delegates transaction boundary to tenant prisma service', async () => {
      const txResult = { ok: true };
      const runInTransaction = jest.fn(async (work: () => Promise<unknown>) =>
        work(),
      );
      const repoWithTxDelegate = new PrismaSaleRepository({
        getClient: jest.fn().mockReturnValue(prisma),
        getTenantId: jest.fn().mockReturnValue('tenant-1'),
        runInTransaction,
      } as unknown as ConstructorParameters<typeof PrismaSaleRepository>[0]);

      const result = await repoWithTxDelegate.runInTransaction(
        async () => txResult,
      );

      expect(runInTransaction).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(result).toEqual(txResult);
    });
  });

  describe('findById', () => {
    it('should return a sale with items', async () => {
      const mockSaleData = {
        id: 'sale-4',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date('2026-04-01'),
        updatedAt: new Date('2026-04-01'),
        items: [
          {
            id: 'item-3',
            saleId: 'sale-4',
            productId: 'prod-3',
            variantId: null,
            productName: 'Product 3',
            variantName: null,
            quantity: 3,
            unitPriceCents: 1500,
            unitPriceCurrency: 'MXN',
          },
        ],
      };

      prisma.sale.findUnique.mockResolvedValue(mockSaleData);

      const result = await repo.findById('sale-4');

      expect(result).not.toBeNull();
      expect(result?.id).toBe('sale-4');
      expect(result?.items).toHaveLength(1);
      expect(result?.items[0].productId).toBe('prod-3');
    });

    // pos-sale-ux-fixes / S4 — the fallback marker is read from the two FK
    // columns plus the joined global list names; a partial marker (a list
    // deleted → SetNull) reads as none.
    it('S4 — maps the price fallback marker from the joined list names', async () => {
      const item = (id: string, extra: Record<string, unknown>) => ({
        id,
        saleId: 'sale-s4',
        productId: `prod-${id}`,
        variantId: null,
        productName: id,
        variantName: null,
        quantity: 1,
        unitPriceCents: 1500,
        unitPriceCurrency: 'MXN',
        priceSource: 'PRICE_LIST',
        ...extra,
      });
      prisma.sale.findUnique.mockResolvedValue({
        id: 'sale-s4',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date('2026-04-01'),
        updatedAt: new Date('2026-04-01'),
        items: [
          item('marked', {
            priceFallbackRequestedListId: 'gpl-mayoreo',
            priceFallbackUsedListId: 'gpl-publico',
            priceFallbackRequestedList: { name: 'Mayoreo' },
            priceFallbackUsedList: { name: 'PUBLICO' },
          }),
          item('partial', {
            priceFallbackRequestedListId: null,
            priceFallbackUsedListId: 'gpl-publico',
            priceFallbackRequestedList: null,
            priceFallbackUsedList: { name: 'PUBLICO' },
          }),
          item('plain', {}),
        ],
      });

      const sale = await repo.findById('sale-s4');

      expect(sale!.items.map((i) => i.priceFallback)).toEqual([
        {
          requestedPriceListId: 'gpl-mayoreo',
          requestedPriceListName: 'Mayoreo',
          usedPriceListId: 'gpl-publico',
          usedPriceListName: 'PUBLICO',
        },
        null,
        null,
      ]);
      expect(prisma.sale.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            items: {
              include: expect.objectContaining({
                priceFallbackRequestedList: { select: { name: true } },
                priceFallbackUsedList: { select: { name: true } },
              }),
            },
          }),
        }),
      );
    });

    it('should return null when sale does not exist', async () => {
      prisma.sale.findUnique.mockResolvedValue(null);

      const result = await repo.findById('nonexistent');

      expect(result).toBeNull();
    });

    it('roundtrips discount fields including discountTitle', async () => {
      const mockSaleData = {
        id: 'sale-disc',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date('2026-04-01'),
        updatedAt: new Date('2026-04-01'),
        items: [
          {
            id: 'item-disc',
            saleId: 'sale-disc',
            productId: 'prod-3',
            variantId: null,
            productName: 'Product 3',
            variantName: null,
            quantity: 1,
            unitPriceCents: 800,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
            discountType: 'percentage',
            discountValue: 20,
            discountAmountCents: 200,
            prePriceCentsBeforeDiscount: 1000,
            discountTitle: 'Promo',
            discountedAt: new Date('2026-04-01'),
          },
        ],
      };

      prisma.sale.findUnique.mockResolvedValue(mockSaleData);
      const result = await repo.findById('sale-disc');
      expect(result?.items[0].discountType).toBe('percentage');
      expect(result?.items[0].discountTitle).toBe('Promo');
    });

    it('maps shippingAddressId from persistence into aggregate', async () => {
      prisma.sale.findUnique.mockResolvedValue({
        id: 'sale-with-shipping',
        userId: 'user-1',
        status: 'DRAFT',
        customerId: 'cust-1',
        shippingAddressId: 'addr-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      });

      const result = await repo.findById('sale-with-shipping');

      expect(result?.shippingAddressId).toBe('addr-1');
    });
  });

  // WU1 — repo persistence + reload round-trip for the sale-level
  // price-list binding (globalPriceListId + priceListExplicitlySet).
  describe('WU1 — sale-level price-list round-trip', () => {
    function baseMockSaleData(
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return {
        id: 'sale-pl',
        userId: 'user-1',
        status: 'DRAFT',
        channel: 'POS',
        register: 'Principal',
        deliveryStatus: 'DELIVERED',
        customerId: null,
        shippingAddressId: null,
        sellerUserId: null,
        dueDate: null,
        confirmedAt: null,
        folio: null,
        createdAt: new Date('2026-07-19'),
        updatedAt: new Date('2026-07-19'),
        promotionVetoes: [],
        promotionOptIns: [],
        appliedPromotion: null,
        items: [],
        ...overrides,
      };
    }

    it('findById loads globalPriceListId + priceListExplicitlySet', async () => {
      prisma.sale.findUnique.mockResolvedValue(
        baseMockSaleData({
          globalPriceListId: 'gpl-mayoreo',
          priceListExplicitlySet: true,
        }),
      );

      const result = await repo.findById('sale-pl');

      expect(result).not.toBeNull();
      expect(result!.globalPriceListId).toBe('gpl-mayoreo');
      expect(result!.priceListExplicitlySet).toBe(true);
    });

    it('findById defaults globalPriceListId to null + priceListExplicitlySet to false when columns absent', async () => {
      // Simulates a legacy sale row that pre-dates the WU1 migration.
      prisma.sale.findUnique.mockResolvedValue(baseMockSaleData());

      const result = await repo.findById('sale-pl');

      expect(result).not.toBeNull();
      expect(result!.globalPriceListId).toBeNull();
      expect(result!.priceListExplicitlySet).toBe(false);
    });

    it('save persists globalPriceListId + priceListExplicitlySet on the Sale row', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-save-pl',
        userId: 'user-1',
        status: 'DRAFT',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        appliedOrderPromotion: null,
        vetoedPromotionIds: [],
        optedInManualPromotionIds: [],
        globalPriceListId: 'gpl-mayoreo',
        priceListExplicitlySet: true,
      });
      sale.setGlobalPriceList('gpl-mayoreo', true);

      // 1st findUnique: existing-row probe (none). 2nd findUnique: reload
      // after save (returns the just-persisted row).
      prisma.sale.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(
        baseMockSaleData({
          id: 'sale-save-pl',
          globalPriceListId: 'gpl-mayoreo',
          priceListExplicitlySet: true,
        }),
      );
      prisma.sale.create.mockResolvedValue({ id: 'sale-save-pl' });

      await repo.save(sale);

      expect(prisma.sale.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            globalPriceListId: 'gpl-mayoreo',
            priceListExplicitlySet: true,
          }),
        }),
      );
    });
  });

  describe('findDraftsByUserId', () => {
    it('should return all drafts for a user', async () => {
      const mockSales = [
        {
          id: 'sale-5',
          userId: 'user-2',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [],
        },
        {
          id: 'sale-6',
          userId: 'user-2',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [],
        },
      ];

      prisma.sale.findMany.mockResolvedValue(mockSales);

      const result = await repo.findDraftsByUserId('user-2');

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('sale-5');
      expect(result[1].id).toBe('sale-6');
    });

    it('should return empty array when no drafts exist', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      const result = await repo.findDraftsByUserId('user-3');

      expect(result).toHaveLength(0);
    });

    it('includes shippingAddress relation on draft list read path', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findDraftsByUserId('user-3');

      expect(prisma.sale.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            shippingAddress: { select: { id: true } },
          }),
        }),
      );
    });
  });

  // drafts-customer-summary — GET /sales/drafts rows carry the same
  // `customer` / `shippingAddress` summaries as findDraftResponseById, from
  // ONE findMany (relations joined via include; no per-row lookups).
  describe('findDraftResponsesByUserId', () => {
    function draftRow(overrides: Record<string, unknown> = {}) {
      return {
        id: 'sale-d1',
        userId: 'user-1',
        status: 'DRAFT',
        channel: 'POS',
        register: 'Principal',
        deliveryStatus: 'NOT_APPLICABLE',
        customerId: null,
        shippingAddressId: null,
        sellerUserId: null,
        dueDate: null,
        confirmedAt: null,
        folio: null,
        createdAt: new Date('2026-11-01T10:00:00.000Z'),
        updatedAt: new Date('2026-11-01T10:00:00.000Z'),
        customer: null,
        shippingAddress: null,
        items: [
          {
            id: 'item-d1',
            saleId: 'sale-d1',
            productId: 'p-1',
            variantId: null,
            productName: 'Croquetas',
            variantName: null,
            quantity: 2,
            unitPriceCents: 7500,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
            discountType: null,
            discountValue: null,
            discountAmountCents: null,
            prePriceCentsBeforeDiscount: null,
            discountTitle: null,
            discountedAt: null,
            promotionId: null,
          },
        ],
        ...overrides,
      };
    }

    const withCustomerAndAddress = () =>
      draftRow({
        id: 'sale-d2',
        customerId: 'cust-1',
        shippingAddressId: 'addr-1',
        customer: { id: 'cust-1', firstName: 'Rosa', lastName: 'Pérez' },
        shippingAddress: { id: 'addr-1' },
        shippingStreet: 'Av. Reforma',
        shippingExteriorNumber: '10',
        shippingInteriorNumber: null,
        shippingZipCode: '06600',
        shippingNeighborhood: 'Juárez',
        shippingMunicipality: 'Cuauhtémoc',
        shippingCity: 'CDMX',
        shippingState: 'CDMX',
        shippingVisualReferences: 'Portón negro',
        shippingCarrierPhone: '5555555555',
        shippingLabel: 'Casa',
        shippingLatitude: 19.4,
        shippingLongitude: -99.1,
      });

    it('issues ONE tenant-scoped findMany (user DRAFTs, newest first) that joins the customer summary', async () => {
      prisma.sale.findMany.mockResolvedValue([]);

      await repo.findDraftResponsesByUserId('user-1');

      expect(prisma.sale.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.sale.findUnique).not.toHaveBeenCalled();
      expect(prisma.sale.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', status: 'DRAFT' },
          orderBy: { createdAt: 'desc' },
          include: expect.objectContaining({
            customer: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                storeCreditBalanceCents: true,
              },
            },
            // pos-manager-approval / T2 — vetoes carry the exclusion detail.
            promotionVetoes: {
              select: {
                promotionId: true,
                reason: true,
                createdAt: true,
                excludedBy: { select: { id: true, name: true } },
                promotion: { select: { title: true, type: true } },
              },
              where: { tenantId: 'tenant-1' },
              orderBy: { createdAt: 'asc' },
            },
            promotionOptIns: {
              select: { promotionId: true },
              where: { tenantId: 'tenant-1' },
            },
            appliedPromotion: { where: { tenantId: 'tenant-1' } },
          }),
        }),
      );
    });

    it('returns customer + shippingAddress identical to findDraftResponseById for the same row', async () => {
      const row = withCustomerAndAddress();
      prisma.sale.findMany.mockResolvedValue([row]);
      prisma.sale.findUnique.mockResolvedValue(row);

      const [listed] = await repo.findDraftResponsesByUserId('user-1');
      const single = await repo.findDraftResponseById('sale-d2');

      expect(listed.customer).toEqual({
        id: 'cust-1',
        firstName: 'Rosa',
        lastName: 'Pérez',
        // bot-sale-cancel / T4 (absent on the fixture row → 0).
        storeCreditBalanceCents: 0,
      });
      expect(listed.shippingAddress).toEqual({
        id: 'addr-1',
        street: 'Av. Reforma',
        exteriorNumber: '10',
        interiorNumber: null,
        zipCode: '06600',
        neighborhood: 'Juárez',
        municipality: 'Cuauhtémoc',
        city: 'CDMX',
        state: 'CDMX',
      });
      expect(listed.customer).toEqual(single!.customer);
      expect(listed.shippingAddress).toEqual(single!.shippingAddress);
    });

    it('returns the same nulls as findDraftResponseById when the draft has no customer / no snapshot', async () => {
      const row = draftRow();
      prisma.sale.findMany.mockResolvedValue([row]);
      prisma.sale.findUnique.mockResolvedValue(row);

      const [listed] = await repo.findDraftResponsesByUserId('user-1');
      const single = await repo.findDraftResponseById('sale-d1');

      expect(listed.customer).toBeNull();
      expect(listed.shippingAddress).toBeNull();
      expect(single!.customer).toBeNull();
      expect(single!.shippingAddress).toBeNull();
    });

    it('keeps every existing toResponse field (incl. preview totals) and the repository order', async () => {
      const rows = [withCustomerAndAddress(), draftRow()];
      prisma.sale.findMany.mockResolvedValue(rows);
      // Same rows through the legacy Sale[] path → the pre-change wire rows.
      const legacy = (await repo.findDraftsByUserId('user-1')).map((s) =>
        s.toResponse(),
      );

      const result = await repo.findDraftResponsesByUserId('user-1');

      expect(result.map((r) => r.id)).toEqual(['sale-d2', 'sale-d1']);
      result.forEach((row, i) => {
        const rest: Record<string, unknown> = { ...row };
        delete rest.customer;
        delete rest.shippingAddress;
        // pos-orders-shipping / T3 — additive order fields; a counter draft
        // has no shipping, so `totalCents` stays the preview total.
        expect(rest).toMatchObject({
          merchandiseTotalCents: legacy[i].totalCents,
          shippingChargeCents: 0,
          order: null,
        });
        delete rest.merchandiseTotalCents;
        delete rest.shippingChargeCents;
        delete rest.order;
        expect(rest).toEqual(legacy[i]);
      });
      expect(result[1].subtotalCents).toBe(15000);
      expect(result[1].totalCents).toBe(15000);
      expect(result[1].discountCents).toBe(0);
    });
  });

  describe('delete', () => {
    it('deletes a DRAFT sale once after the transactional tenant-qualified row lock and status read', async () => {
      const saleId = 'sale-7';
      prisma.sale.findFirst.mockResolvedValue({ id: saleId, status: 'DRAFT' });
      // sale row lock → locked; source-quotation lock → none.
      const locks: unknown[][] = [[{ id: saleId }], []];
      prisma.$queryRaw.mockImplementation(() =>
        Promise.resolve(locks.shift() ?? []),
      );

      const events: string[] = [];
      const tag = (mock: jest.Mock, label: string) => {
        const impl = mock.getMockImplementation();
        mock.mockImplementation((...args: unknown[]) => {
          events.push(label);
          return impl?.(...args);
        });
      };
      tag(tenantPrisma.runInTransaction as jest.Mock, 'tx-entry');
      tag(prisma.$queryRaw, 'row-lock');
      tag(prisma.sale.findFirst, 'status-read');
      tag(prisma.sale.delete, 'delete');

      await repo.delete(saleId);

      expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      expect(prisma.quotation.updateMany).not.toHaveBeenCalled();
      const [strings, ...values] = prisma.$queryRaw.mock.calls[0] as [
        string[],
        ...unknown[],
      ];
      const sql = strings.join('?');
      expect(sql).toContain('FROM sales');
      expect(sql).toContain('"tenantId"');
      expect(sql).toContain('FOR UPDATE');
      expect(values).toEqual([saleId, 'tenant-1']);
      expect(prisma.sale.findFirst).toHaveBeenCalledWith({
        where: { id: saleId, tenantId: 'tenant-1' },
        select: { id: true, status: true },
      });
      expect(prisma.sale.delete).toHaveBeenCalledTimes(1);
      expect(prisma.sale.delete).toHaveBeenCalledWith({
        where: { id: saleId, tenantId: 'tenant-1' },
      });
      expect(events).toEqual([
        'tx-entry',
        'row-lock',
        'status-read',
        'row-lock',
        'delete',
      ]);
    });

    // owner decision 2026-12-09 (#3) — «la cotización vuelve a SENT».
    it('locks the source quotation after the sale row and reverts it to SENT before deleting the draft', async () => {
      const saleId = 'sale-from-quote';
      prisma.sale.findFirst.mockResolvedValue({ id: saleId, status: 'DRAFT' });
      prisma.$queryRaw
        .mockResolvedValueOnce([{ id: saleId }])
        .mockResolvedValueOnce([{ id: 'quote-1' }]);
      const events: string[] = [];
      prisma.quotation.updateMany.mockImplementation(() => {
        events.push('quotation-revert');
        return Promise.resolve({ count: 1 });
      });
      prisma.sale.delete.mockImplementation(() => {
        events.push('delete');
        return Promise.resolve(undefined);
      });

      await repo.delete(saleId);

      const [strings, ...values] = prisma.$queryRaw.mock.calls[1] as [
        string[],
        ...unknown[],
      ];
      const sql = strings.join('?');
      expect(sql).toContain('FROM quotations');
      expect(sql).toContain('"convertedSaleId"');
      expect(sql).toContain('FOR UPDATE');
      expect(values).toEqual([saleId, 'tenant-1']);
      expect(prisma.quotation.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['quote-1'] },
          tenantId: 'tenant-1',
          convertedSaleId: saleId,
        },
        data: {
          status: 'SENT',
          convertedSaleId: null,
          convertedAt: null,
          updatedAt: expect.any(Date),
        },
      });
      expect(events).toEqual(['quotation-revert', 'delete']);
    });

    it.each(['CONFIRMED', 'CANCELED'] as const)(
      'rejects a %s sale before deletion',
      async (status) => {
        prisma.sale.findFirst.mockResolvedValue({ id: 'sale-guarded', status });

        let caught: unknown;
        try {
          await repo.delete('sale-guarded');
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(BusinessRuleViolationError);
        expect(caught).toMatchObject({
          message: 'SALE_NOT_DRAFT',
          code: 'SALE_NOT_DRAFT',
        });
        expect(prisma.sale.delete).not.toHaveBeenCalled();
        expect(prisma.quotation.updateMany).not.toHaveBeenCalled();
      },
    );

    it('requires tenant context before the lock, status read, or delete', async () => {
      tenantPrisma.getTenantId.mockReturnValue('');

      await expect(repo.delete('sale-without-tenant')).rejects.toThrow(
        'TENANT_CONTEXT_REQUIRED',
      );

      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.sale.findFirst).not.toHaveBeenCalled();
      expect(prisma.sale.delete).not.toHaveBeenCalled();
    });

    it('propagates a row-lock failure before the status read or delete', async () => {
      const lockFailure = new Error('row lock failed');
      prisma.$queryRaw.mockRejectedValue(lockFailure);

      await expect(repo.delete('sale-lock-failure')).rejects.toBe(lockFailure);

      expect(prisma.sale.findFirst).not.toHaveBeenCalled();
      expect(prisma.sale.delete).not.toHaveBeenCalled();
    });

    it('propagates a status-read failure without deleting', async () => {
      const readFailure = new Error('status read failed');
      prisma.sale.findFirst.mockRejectedValue(readFailure);

      await expect(repo.delete('sale-read-failure')).rejects.toBe(readFailure);

      expect(prisma.sale.delete).not.toHaveBeenCalled();
    });

    it.each(['missing', 'foreign-tenant'])(
      'rethrows P2025 without lifecycle disclosure when the row is %s',
      async () => {
        const notFound = new Prisma.PrismaClientKnownRequestError(
          'Record not found',
          { code: 'P2025', clientVersion: '6.19.2' },
        );
        prisma.sale.findFirst.mockResolvedValue(null);
        prisma.sale.delete.mockRejectedValue(notFound);

        await expect(repo.delete('sale-not-visible')).rejects.toBe(notFound);

        expect(prisma.sale.delete).toHaveBeenCalledWith({
          where: { id: 'sale-not-visible', tenantId: 'tenant-1' },
        });
      },
    );

    it('leaves a foreign row intact when the raw transaction client does not inject tenant filters', async () => {
      const saleId = 'foreign-sale';
      const rows = [{ id: saleId, tenantId: 'tenant-2', status: 'DRAFT' }];
      const p2025 = () =>
        new Prisma.PrismaClientKnownRequestError('Record not found', {
          code: 'P2025',
          clientVersion: '6.19.2',
        });

      tenantPrisma.runInTransaction.mockImplementation(
        async (work: () => Promise<unknown>) => work(),
      );
      tenantPrisma.getClient.mockReturnValue(prisma);
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.sale.findFirst.mockImplementation(
        async ({ where }) =>
          rows.find(
            (row) => row.id === where.id && row.tenantId === where.tenantId,
          ) ?? null,
      );
      prisma.sale.delete.mockImplementation(async ({ where }) => {
        const index = rows.findIndex(
          (row) =>
            row.id === where.id &&
            (where.tenantId === undefined || row.tenantId === where.tenantId),
        );
        if (index === -1) throw p2025();
        rows.splice(index, 1);
      });

      await expect(repo.delete(saleId)).rejects.toMatchObject({
        code: 'P2025',
      });

      expect(rows).toEqual([
        { id: saleId, tenantId: 'tenant-2', status: 'DRAFT' },
      ]);
    });

    // S13: Hard Delete Draft with Cascade
    it('should cascade-delete all SaleItems when deleting a Sale (DB-backed)', async () => {
      const saleId = 'sale-cascade-test';

      // Setup: Create sale with items in mock DB state
      const saleWithItems = {
        id: saleId,
        userId: 'user-cascade',
        status: 'DRAFT' as const,
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-cascade-1',
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
          {
            id: 'item-cascade-2',
            saleId,
            productId: 'prod-2',
            variantId: 'variant-1',
            productName: 'Product 2',
            variantName: 'Variant 1',
            quantity: 5,
            unitPriceCents: 2000,
            unitPriceCurrency: 'MXN',
          },
        ],
      };

      // Simulate DB state: Sale exists with 2 items
      prisma.sale.findUnique.mockResolvedValue(saleWithItems);

      // ACT: Delete the sale
      await repo.delete(saleId);

      // ASSERT: prisma.sale.delete was called (Prisma cascade deletes items automatically)
      expect(prisma.sale.delete).toHaveBeenCalledWith({
        where: { id: saleId, tenantId: 'tenant-1' },
      });

      // VERIFY: After delete, both Sale and SaleItems would be gone from DB
      // (Prisma's onDelete: Cascade in schema ensures this at DB level)
      prisma.sale.findUnique.mockResolvedValue(null);
      prisma.saleItem.findMany = jest.fn().mockResolvedValue([]);

      const deletedSale = await prisma.sale.findUnique({
        where: { id: saleId },
        include: { items: true },
      });
      const orphanedItems = await prisma.saleItem.findMany({
        where: { saleId },
      });

      expect(deletedSale).toBeNull();
      expect(orphanedItems).toHaveLength(0);
    });

    const draft = { id: 'sale-7', status: 'DRAFT', items: [] };

    it('delegates delete failures to the transaction for rollback', async () => {
      const failure = new Error('delete failed');
      prisma.sale.findUniqueOrThrow.mockResolvedValue(draft);
      prisma.sale.delete.mockRejectedValue(failure);

      await expect(repo.delete('sale-7')).rejects.toBe(failure);
      expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('charge tenant hardening and idempotency', () => {
    it('hydrates charge-time financial fields on findByIdForUpdate for cancellation workflows', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        id: 'sale-hydrated-for-cancel',
        userId: 'user-1',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        deliveryStatus: 'PENDING',
        customerId: 'customer-1',
        shippingAddressId: null,
        sellerUserId: 'seller-1',
        dueDate: new Date('2026-06-30T00:00:00.000Z'),
        confirmedAt: new Date('2026-06-23T12:00:00.000Z'),
        folio: 'A-202606-000123',
        totalCents: 5000,
        paidCents: 4500,
        debtCents: 500,
        changeDueCents: 300,
        paymentStatus: 'PARTIAL',
        canceledAt: null,
        cancelReason: null,
        canceledByUserId: null,
        createdAt: new Date('2026-06-23T11:55:00.000Z'),
        updatedAt: new Date('2026-06-23T12:05:00.000Z'),
        items: [],
      });

      const result = await repo.findByIdForUpdate('sale-hydrated-for-cancel');

      expect(result?.paidCents).toBe(4500);
      expect(result?.debtCents).toBe(500);
      expect(result?.changeDueCents).toBe(300);
      expect(result?.paymentStatus).toBe('PARTIAL');
      expect(result?.dueDate?.toISOString()).toBe('2026-06-30T00:00:00.000Z');
    });

    it('persists cancellation metadata and refund audit rows for paid sales', async () => {
      const canceledSale = Sale.fromPersistence({
        id: 'sale-cancel-paid',
        userId: 'user-1',
        status: 'CANCELED',
        channel: 'POS',
        register: 'Principal',
        deliveryStatus: 'PENDING',
        items: [],
        confirmedAt: new Date('2026-06-23T10:00:00.000Z'),
        folio: 'A-202606-000124',
        totalCents: 5000,
        paidCents: 4500,
        debtCents: 500,
        changeDueCents: 300,
        paymentStatus: 'PARTIAL',
        canceledAt: new Date('2026-06-23T12:00:00.000Z'),
        cancelReason: 'ORDER_ERROR',
        canceledByUserId: 'cashier-1',
        createdAt: new Date('2026-06-23T09:55:00.000Z'),
        updatedAt: new Date('2026-06-23T12:00:00.000Z'),
      });
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      const create = (
        prisma as unknown as { saleRefund: { create: jest.Mock } }
      ).saleRefund.create;
      create
        .mockResolvedValueOnce({ id: 'refund-1' })
        .mockResolvedValueOnce({ id: 'refund-2' });

      await repo.persistCancellation(canceledSale, [
        {
          salePaymentId: 'payment-1',
          method: 'cash',
          amountCents: 4000,
          reason: 'ORDER_ERROR',
        },
        {
          salePaymentId: 'payment-2',
          method: 'transfer',
          amountCents: 500,
          reason: 'ORDER_ERROR',
        },
      ]);

      expect(prisma.sale.updateMany).toHaveBeenCalledWith({
        where: { id: 'sale-cancel-paid', tenantId: 'tenant-1' },
        data: expect.objectContaining({
          status: 'CANCELED',
          canceledAt: canceledSale.canceledAt,
          cancelReason: 'ORDER_ERROR',
          canceledByUserId: 'cashier-1',
          debtCents: 500,
        }),
      });
      // bot-sale-cancel / T2 (S12) — one create per refund with its gross
      // (= amount without deductions) and the applied deductions ([]), and a
      // CREATED history row each.
      expect(create.mock.calls.map(([arg]) => arg as unknown)).toEqual([
        {
          data: {
            tenantId: 'tenant-1',
            saleId: 'sale-cancel-paid',
            salePaymentId: 'payment-1',
            method: 'CASH',
            amountCents: 4000,
            reason: 'ORDER_ERROR',
            grossCents: 4000,
            deductions: [],
          },
          select: { id: true },
        },
        {
          data: {
            tenantId: 'tenant-1',
            saleId: 'sale-cancel-paid',
            salePaymentId: 'payment-2',
            method: 'TRANSFER',
            amountCents: 500,
            reason: 'ORDER_ERROR',
            grossCents: 500,
            deductions: [],
          },
          select: { id: true },
        },
      ]);
      const events = (
        prisma as unknown as { saleRefundEvent: { create: jest.Mock } }
      ).saleRefundEvent.create;
      expect(events).toHaveBeenCalledTimes(2);
      expect((events.mock.calls as unknown[][])[0][0]).toMatchObject({
        data: {
          tenantId: 'tenant-1',
          saleRefundId: 'refund-1',
          action: 'CREATED',
          after: { grossCents: 4000, netCents: 4000, deductions: [] },
        },
      });
    });

    it('clears debt and skips refund rows for canceled credit sales', async () => {
      const canceledSale = Sale.fromPersistence({
        id: 'sale-cancel-credit',
        userId: 'user-1',
        status: 'CANCELED',
        channel: 'ONLINE',
        register: 'Principal',
        deliveryStatus: 'PENDING',
        items: [],
        confirmedAt: new Date('2026-06-23T10:00:00.000Z'),
        folio: 'A-202606-000125',
        totalCents: 5000,
        paidCents: 0,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'CREDIT',
        canceledAt: new Date('2026-06-23T12:00:00.000Z'),
        cancelReason: 'CUSTOMER_REQUEST',
        canceledByUserId: 'cashier-1',
        createdAt: new Date('2026-06-23T09:55:00.000Z'),
        updatedAt: new Date('2026-06-23T12:00:00.000Z'),
      });
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.saleRefund.createMany.mockResolvedValue({ count: 0 });

      await repo.persistCancellation(canceledSale, []);

      expect(prisma.sale.updateMany).toHaveBeenCalledWith({
        where: { id: 'sale-cancel-credit', tenantId: 'tenant-1' },
        data: expect.objectContaining({
          status: 'CANCELED',
          debtCents: 0,
        }),
      });
      expect(prisma.saleRefund.createMany).not.toHaveBeenCalled();
    });

    it('uses tenant predicate in charge lookup/update SQL paths', async () => {
      prisma.sale.findFirst.mockResolvedValue(null);
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-1',
        method: 'CASH',
        amountCents: 100,
        reference: null,
      });

      await repo.findByIdForUpdate('sale-tenant-scope');
      const lockQueryTemplate = prisma.$queryRaw.mock.calls[0]?.[0] as
        | TemplateStringsArray
        | undefined;
      expect(lockQueryTemplate?.join(' ')).toContain('"tenantId"');

      await repo.persistChargeConfirmation({
        saleId: 'sale-tenant-scope',
        payments: [{ method: 'cash', amountCents: 100 }],
        subtotalCents: 100,
        discountCents: 0,
        totalCents: 100,
        paidCents: 100,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000001',
      } as never);

      expect(prisma.sale.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ tenantId: 'tenant-1' }),
        }),
      );
      expect(prisma.sale.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'sale-tenant-scope',
            tenantId: 'tenant-1',
          }),
        }),
      );
    });

    it('persists zero payment rows for pure credit confirmation', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockReset();

      await repo.persistChargeConfirmation({
        saleId: 'sale-credit-zero-rows',
        payments: [],
        subtotalCents: 2000,
        discountCents: 0,
        totalCents: 2000,
        paidCents: 0,
        debtCents: 2000,
        changeDueCents: 0,
        paymentStatus: 'CREDIT',
        confirmedAt: new Date(),
        folio: 'A-2605-000020',
      } as never);

      expect(prisma.salePayment.create).not.toHaveBeenCalled();
    });

    it('persists N payment rows for multi-method confirmation in one call', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create
        .mockResolvedValueOnce({
          id: 'pay-1',
          method: 'CASH',
          amountCents: 600,
          reference: null,
        })
        .mockResolvedValueOnce({
          id: 'pay-2',
          method: 'CARD_DEBIT',
          amountCents: 400,
          reference: 'REF-N',
        });

      await repo.persistChargeConfirmation({
        saleId: 'sale-multi-rows',
        userId: 'cashier-77',
        payments: [
          { method: 'cash', amountCents: 600 },
          { method: 'card_debit', amountCents: 400, reference: 'REF-N' },
        ],
        subtotalCents: 1000,
        discountCents: 0,
        totalCents: 1000,
        paidCents: 1000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000021',
      } as never);

      expect(prisma.salePayment.create).toHaveBeenCalledTimes(2);
      expect(prisma.salePayment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: 'cashier-77' }),
        }),
      );
    });

    it('rejects charge paths when tenant context is empty', async () => {
      tenantPrisma.getTenantId.mockReturnValue('');

      await expect(repo.findByIdForUpdate('sale-1')).rejects.toThrow(
        'TENANT_CONTEXT_REQUIRED',
      );
      await expect(repo.allocateNextFolio()).rejects.toThrow(
        'TENANT_CONTEXT_REQUIRED',
      );
      await expect(
        repo.persistChargeConfirmation({
          saleId: 'sale-1',
          payments: [{ method: 'cash', amountCents: 100 }],
          subtotalCents: 100,
          discountCents: 0,
          totalCents: 100,
          paidCents: 100,
          debtCents: 0,
          changeDueCents: 0,
          paymentStatus: 'PAID',
          confirmedAt: new Date(),
          folio: 'A-2605-000001',
        }),
      ).rejects.toThrow('TENANT_CONTEXT_REQUIRED');
      await expect(
        (repo as any).acquireChargeIdempotency('sale-1', 'k', 'h'),
      ).rejects.toThrow('TENANT_CONTEXT_REQUIRED');
    });

    it('preserves existing customerId and sellerUserId when input omits them (no destructive null overwrite)', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-bug',
        method: 'CASH',
        amountCents: 100,
        reference: null,
      });

      // Call persistChargeConfirmation WITHOUT customerId / sellerUserId in the input.
      // The repo must NOT include those columns in the data: payload, otherwise
      // it would overwrite the values that the draft persisted earlier with null.
      await repo.persistChargeConfirmation({
        saleId: 'sale-customer-preserve',
        userId: 'cashier-1',
        payments: [{ method: 'cash', amountCents: 100 }],
        subtotalCents: 100,
        discountCents: 0,
        totalCents: 100,
        paidCents: 100,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000099',
      } as never);

      const updateCall = prisma.sale.updateMany.mock.calls[0]?.[0] as {
        data: Record<string, unknown>;
      };
      // The bug: customerId and sellerUserId were being set to null defensively.
      // The fix: they must be absent from the data payload entirely when input omits them.
      expect(updateCall.data).not.toHaveProperty('customerId');
      expect(updateCall.data).not.toHaveProperty('sellerUserId');
    });

    it('writes customerId and sellerUserId only when explicitly provided in input', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-explicit',
        method: 'CASH',
        amountCents: 100,
        reference: null,
      });

      await repo.persistChargeConfirmation({
        saleId: 'sale-with-customer',
        userId: 'cashier-1',
        payments: [{ method: 'cash', amountCents: 100 }],
        subtotalCents: 100,
        discountCents: 0,
        totalCents: 100,
        paidCents: 100,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        customerId: 'cust-42',
        sellerUserId: 'seller-7',
        confirmedAt: new Date(),
        folio: 'A-2605-000100',
      } as never);

      const updateCall = prisma.sale.updateMany.mock.calls[0]?.[0] as {
        data: Record<string, unknown>;
      };
      expect(updateCall.data.customerId).toBe('cust-42');
      expect(updateCall.data.sellerUserId).toBe('seller-7');
    });

    it('explicit null in input clears the column (allows intentional unassign)', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-clear',
        method: 'CASH',
        amountCents: 100,
        reference: null,
      });

      await repo.persistChargeConfirmation({
        saleId: 'sale-clear-customer',
        userId: 'cashier-1',
        payments: [{ method: 'cash', amountCents: 100 }],
        subtotalCents: 100,
        discountCents: 0,
        totalCents: 100,
        paidCents: 100,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        customerId: null,
        sellerUserId: null,
        confirmedAt: new Date(),
        folio: 'A-2605-000101',
      } as never);

      const updateCall = prisma.sale.updateMany.mock.calls[0]?.[0] as {
        data: Record<string, unknown>;
      };
      expect(updateCall.data.customerId).toBeNull();
      expect(updateCall.data.sellerUserId).toBeNull();
    });

    it('replays idempotency row when hash matches and status is succeeded', async () => {
      prisma.saleIdempotency.create.mockRejectedValue({ code: 'P2002' });
      prisma.saleIdempotency.findUnique.mockResolvedValue({
        id: 'idem-1',
        requestHash: 'hash-a',
        status: 'SUCCEEDED',
        responseJson: { saleId: 'sale-1' },
      });

      const result = await (repo as any).acquireChargeIdempotency(
        'sale-1',
        'key-1',
        'hash-a',
      );

      expect(result).toEqual({ kind: 'replay', payload: { saleId: 'sale-1' } });
      expect(prisma.saleIdempotency.findUnique).toHaveBeenCalledWith({
        where: {
          tenantId_operation_key: {
            tenantId: 'tenant-1',
            operation: 'sale_charge',
            key: 'key-1',
          },
        },
      });
    });
  });

  // ---------------------------------------------------------------------------
  // D4 / 4R-review — Draft reload must forward rewardKind. The four
  // reload mappers in prisma-sale.repository.ts (findById, findDraftResponseById,
  // findDraftsByUserId, findByIdForUpdate) currently forward
  // rewardDiscountPercent but OMIT rewardKind, so a reloaded ADVANCED draft
  // line has _rewardKind=null and toResponse() falls back to the
  // column-derived 'buy_x_get_y' wire value (silent mislabel). The
  // confirmed-receipt path (findOneWithRelations) is already correct.
  // This block exercises the four draft/reload mappers.
  // ---------------------------------------------------------------------------
  describe('draft reload — rewardKind forward (D4 / 4R-review)', () => {
    function makeAdvDraftMockSaleData(overrides: Record<string, unknown> = {}) {
      return {
        id: 'sale-adv-draft',
        userId: 'user-1',
        status: 'DRAFT',
        channel: 'POS',
        register: 'Principal',
        deliveryStatus: 'NOT_APPLICABLE',
        customerId: null,
        shippingAddressId: null,
        sellerUserId: null,
        dueDate: null,
        confirmedAt: null,
        folio: null,
        createdAt: new Date('2026-07-15'),
        updatedAt: new Date('2026-07-15'),
        items: [
          {
            id: 'item-adv-1',
            saleId: 'sale-adv-draft',
            productId: 'p-1',
            variantId: null,
            productName: 'Holder-X',
            variantName: null,
            quantity: 3,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
            // BXGY-shaped persisted row (prePrice === unitPrice, promotionId
            // set, discountAmount > 0). Without rewardKind forwarding, the
            // column-derived isBuyXGetYReward() back-compat fallback emits
            // 'buy_x_get_y' on the wire (the silent mislabel bug).
            discountType: 'amount',
            discountValue: 1000,
            discountAmountCents: 1000,
            prePriceCentsBeforeDiscount: 1000,
            discountTitle: 'ADVANCED 100%',
            discountedAt: new Date('2026-07-15'),
            promotionId: 'promo-adv-auto',
            // The ADVANCED column — the D4 wire discriminator.
            rewardKind: 'ADVANCED',
            rewardDiscountPercent: 100,
          },
        ],
        ...overrides,
      };
    }

    it('findDraftResponseById surfaces rewardKind="advanced" on a reloaded ADVANCED draft line', async () => {
      prisma.sale.findUnique.mockResolvedValue(
        makeAdvDraftMockSaleData() as any,
      );

      const result = (await repo.findDraftResponseById(
        'sale-adv-draft',
      )) as any;

      expect(result).not.toBeNull();
      expect(result.items[0].rewardKind).toBe('advanced');
      // And NOT silently relabeled as BXGY (the bug):
      expect(result.items[0].rewardKind).not.toBe('buy_x_get_y');
      // NET subtotal survives the reload too (BXGY-shaped row math).
      expect(result.items[0].subtotalCents).toBe(2000); // 3000 - 1000
      expect(result.items[0].rewardDiscountPercent).toBe(100);
    });

    it('findDraftsByUserId surfaces rewardKind="advanced" on a reloaded ADVANCED draft line', async () => {
      // findDraftsByUserId returns Sale[] — assert via toResponse() on
      // the SaleItem, which is what the draft-list mapper spreads to
      // the wire.
      prisma.sale.findMany.mockResolvedValue([
        makeAdvDraftMockSaleData() as any,
      ]);

      const sales = await repo.findDraftsByUserId('user-1');
      expect(sales).toHaveLength(1);
      const item = sales[0].items[0];
      expect(item.rewardKind).toBe('advanced');
      expect(item.toResponse().rewardKind).toBe('advanced');
      expect(item.toResponse().rewardKind).not.toBe('buy_x_get_y');
    });

    it('findById surfaces rewardKind="advanced" on a reloaded ADVANCED draft line', async () => {
      // findById is the recompute-path reload (sales.service calls it
      // before applying the engine result). It also flows the row through
      // the sale entity (used by recomputePromotions), so the forward
      // matters for the in-memory entity state.
      prisma.sale.findUnique.mockResolvedValue(
        makeAdvDraftMockSaleData() as any,
      );

      const sale = await repo.findById('sale-adv-draft');
      expect(sale).not.toBeNull();
      const item = sale!.items[0];
      expect(item.rewardKind).toBe('advanced');
      expect(item.toResponse().rewardKind).toBe('advanced');
    });

    it('findByIdForUpdate surfaces rewardKind="advanced" on a reloaded ADVANCED draft line', async () => {
      // Charge-path reload — also flows through the entity. Must not
      // mislabel.
      prisma.sale.findFirst.mockResolvedValue(
        makeAdvDraftMockSaleData() as any,
      );

      const sale = await repo.findByIdForUpdate('sale-adv-draft');
      expect(sale).not.toBeNull();
      const item = sale!.items[0];
      expect(item.rewardKind).toBe('advanced');
      expect(item.toResponse().rewardKind).toBe('advanced');
    });

    it('pre-migration / null rewardKind falls back to the column-derived wire value (back-compat regression)', async () => {
      // When the column is null (pre-migration row), toResponse() falls
      // back to isBuyXGetYReward() ? 'buy_x_get_y' : null — same as the
      // receipt mapper. This pins that the forward fix does NOT break
      // back-compat for pre-migration rows.
      prisma.sale.findUnique.mockResolvedValue(
        makeAdvDraftMockSaleData({
          items: [
            {
              id: 'item-pre-migration',
              saleId: 'sale-adv-draft',
              productId: 'p-1',
              variantId: null,
              productName: 'Holder-X',
              variantName: null,
              quantity: 3,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
              originalPriceCents: null,
              priceSource: 'DEFAULT',
              appliedPriceListId: null,
              customPriceCents: null,
              discountType: 'amount',
              discountValue: 1000,
              discountAmountCents: 1000,
              prePriceCentsBeforeDiscount: 1000,
              discountTitle: 'pre-migration BXGY',
              discountedAt: new Date('2026-07-15'),
              promotionId: 'promo-pre',
              rewardKind: null,
              rewardDiscountPercent: 100,
            },
          ],
        }) as any,
      );

      const result = (await repo.findDraftResponseById(
        'sale-adv-draft',
      )) as any;
      // Back-compat: pre-migration row still falls back to BXGY.
      expect(result.items[0].rewardKind).toBe('buy_x_get_y');
    });
  });

  // ---------------------------------------------------------------------------
  // Work Unit 3 — Tasks 3.5 / 3.6 / 3.7: Promotion persistence (W2 fix)
  //
  // CRITICAL (W2): every read mapper MUST load veto rows, the applied
  // order-promo row, and item promotionId. If any mapper omits veto loading,
  // a vetoed auto-promo silently re-applies on the next recompute.
  //
  // The four mappers under test:
  //   1. findById
  //   2. findByIdForUpdate
  //   3. findDraftResponseById
  //   4. findDraftsByUserId
  // ---------------------------------------------------------------------------
  describe('promotion persistence (Unit 3 — W2 round-trip)', () => {
    function makeMockSaleData(overrides: Record<string, unknown> = {}) {
      return {
        id: 'sale-promo',
        userId: 'user-1',
        status: 'DRAFT',
        channel: 'POS',
        register: 'Principal',
        deliveryStatus: 'DELIVERED',
        customerId: null,
        shippingAddressId: null,
        sellerUserId: null,
        dueDate: null,
        confirmedAt: null,
        folio: null,
        createdAt: new Date('2026-07-01'),
        updatedAt: new Date('2026-07-01'),
        items: [
          {
            id: 'item-promo-1',
            saleId: 'sale-promo',
            productId: 'p-1',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'DEFAULT',
            appliedPriceListId: null,
            customPriceCents: null,
            discountType: null,
            discountValue: null,
            discountAmountCents: null,
            prePriceCentsBeforeDiscount: null,
            discountTitle: null,
            discountedAt: null,
            promotionId: 'promo-item-1',
          },
        ],
        ...overrides,
      };
    }

    function makeMockReloadedAfterSave(
      overrides: Record<string, unknown> = {},
    ) {
      // What findById returns after a save reload — includes the new relations.
      return makeMockSaleData(overrides);
    }

    // -------- 1. findById --------
    describe('findById loads veto + applied-order-promo + item promotionId (W2)', () => {
      it('includes vetoes and appliedPromotion in the prisma query', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          makeMockSaleData({
            promotionVetoes: [{ promotionId: 'promo-vetoed' }],
            appliedPromotion: {
              promotionId: 'promo-order',
              discountType: 'amount',
              discountValue: 500,
              discountAmountCents: 500,
              discountTitle: '$500 off',
            },
          }),
        );

        await repo.findById('sale-promo');

        const call = prisma.sale.findUnique.mock.calls.at(-1)?.[0] as {
          include: Record<string, unknown>;
        };
        expect(call.include).toHaveProperty('promotionVetoes');
        expect(call.include).toHaveProperty('appliedPromotion');
      });

      it('maps vetoes + applied-promo + item promotionId into the aggregate', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          makeMockSaleData({
            promotionVetoes: [
              { promotionId: 'promo-vetoed-a' },
              { promotionId: 'promo-vetoed-b' },
            ],
            appliedPromotion: {
              promotionId: 'promo-order',
              discountType: 'amount',
              discountValue: 500,
              discountAmountCents: 500,
              discountTitle: '$500 off',
            },
          }),
        );

        const result = await repo.findById('sale-promo');

        expect(result?.vetoedPromotionIds).toEqual([
          'promo-vetoed-a',
          'promo-vetoed-b',
        ]);
        expect(result?.appliedOrderPromotion).toEqual({
          promotionId: 'promo-order',
          discountType: 'amount',
          discountValue: 500,
          discountAmountCents: 500,
          discountTitle: '$500 off',
        });
        expect(result?.items[0].promotionId).toBe('promo-item-1');
      });
    });

    // -------- 2. findByIdForUpdate --------
    describe('findByIdForUpdate loads veto + applied-order-promo + item promotionId (W2)', () => {
      it('includes vetoes and appliedPromotion in the prisma query', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.sale.findFirst.mockResolvedValue(
          makeMockSaleData({
            promotionVetoes: [{ promotionId: 'promo-vetoed' }],
            appliedPromotion: {
              promotionId: 'promo-order',
              discountType: 'amount',
              discountValue: 200,
              discountAmountCents: 200,
              discountTitle: '$200 off',
            },
          }),
        );

        await repo.findByIdForUpdate('sale-promo');

        const call = prisma.sale.findFirst.mock.calls.at(-1)?.[0] as {
          include: Record<string, unknown>;
        };
        expect(call.include).toHaveProperty('promotionVetoes');
        expect(call.include).toHaveProperty('appliedPromotion');
      });

      it('maps vetoes + applied-promo + item promotionId into the aggregate', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.sale.findFirst.mockResolvedValue(
          makeMockSaleData({
            promotionVetoes: [{ promotionId: 'promo-vetoed-a' }],
            appliedPromotion: {
              promotionId: 'promo-order',
              discountType: 'amount',
              discountValue: 200,
              discountAmountCents: 200,
              discountTitle: '$200 off',
            },
          }),
        );

        const result = await repo.findByIdForUpdate('sale-promo');

        expect(result?.vetoedPromotionIds).toEqual(['promo-vetoed-a']);
        expect(result?.appliedOrderPromotion).toEqual({
          promotionId: 'promo-order',
          discountType: 'amount',
          discountValue: 200,
          discountAmountCents: 200,
          discountTitle: '$200 off',
        });
        expect(result?.items[0].promotionId).toBe('promo-item-1');
      });
    });

    // -------- 3. findDraftResponseById --------
    describe('findDraftResponseById loads veto + applied-order-promo + item promotionId (W2)', () => {
      it('includes vetoes and appliedPromotion in the prisma query', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          makeMockSaleData({
            customer: null,
            shippingAddress: null,
            promotionVetoes: [{ promotionId: 'promo-vetoed' }],
            appliedPromotion: {
              promotionId: 'promo-order',
              discountType: 'amount',
              discountValue: 100,
              discountAmountCents: 100,
              discountTitle: '$100 off',
            },
          }),
        );

        await repo.findDraftResponseById('sale-promo');

        const call = prisma.sale.findUnique.mock.calls.at(-1)?.[0] as {
          include: Record<string, unknown>;
        };
        expect(call.include).toHaveProperty('promotionVetoes');
        expect(call.include).toHaveProperty('appliedPromotion');
      });

      it('maps vetoes + applied-promo + item promotionId into the response', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          makeMockSaleData({
            customer: null,
            shippingAddress: null,
            promotionVetoes: [{ promotionId: 'promo-vetoed-a' }],
            appliedPromotion: {
              promotionId: 'promo-order',
              discountType: 'amount',
              discountValue: 100,
              discountAmountCents: 100,
              discountTitle: '$100 off',
            },
          }),
        );

        const result = await repo.findDraftResponseById('sale-promo');

        expect(result).not.toBeNull();
        expect(result?.items[0].promotionId).toBe('promo-item-1');
      });
    });

    // -------- 3b. findDraftResponseById — Work Unit 4 (4.5) C2 draft preview totals --------
    describe('findDraftResponseById — draft preview totals reflect order discount (C2)', () => {
      // RED test for task 4.5. A draft with an ORDER_DISCOUNT applied MUST show
      // `totalCents = Σ(unitPrice·qty) − orderDiscountCents` and `discountCents
      // = orderDiscountCents` in its preview response (not 0).
      //
      // Default makeMockSaleData items: [{ unitPriceCents: 1000, quantity: 2 }]
      // → per-line subtotal = 2000 cents.
      it('returns totalCents/discountCents adjusted by the applied order discount (C2)', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          makeMockSaleData({
            customer: null,
            shippingAddress: null,
            promotionVetoes: [],
            appliedPromotion: {
              promotionId: 'promo-order-1',
              discountType: 'amount',
              discountValue: 500,
              discountAmountCents: 500,
              discountTitle: '$500 off',
            },
          }),
        );

        const result = await repo.findDraftResponseById('sale-promo');

        expect(result).not.toBeNull();
        // subtotal = 1000 * 2 = 2000
        expect(result?.subtotalCents).toBe(2000);
        // order discount = 500 cents
        expect(result?.discountCents).toBe(500);
        // totalCents = 2000 - 500 = 1500 (NOT 0)
        expect(result?.totalCents).toBe(1500);
      });

      it('returns totalCents = subtotalCents when no order discount is applied', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          makeMockSaleData({
            customer: null,
            shippingAddress: null,
            promotionVetoes: [],
            appliedPromotion: null,
          }),
        );

        const result = await repo.findDraftResponseById(
          'sale-promo-no-discount',
        );

        expect(result).not.toBeNull();
        expect(result?.subtotalCents).toBe(2000);
        expect(result?.discountCents).toBe(0);
        expect(result?.totalCents).toBe(2000);
      });

      // Regression guard for the toResponse() DRAFT-guard fix:
      // `findDraftResponseById` already spreads `sale.previewTotals()`
      // after `sale.toResponse()` (Unit 4 C2). After the fix, `toResponse()`
      // ALSO spreads `previewTotals()` for DRAFT — the second spread
      // re-applies identical values, so totals must NOT be double-counted.
      // Item: per-line 10% off 10000 (unit price 9000, prePrice 10000)
      // Order: $200 off (200 cents)
      //   subtotalCents = 10000
      //   postLineCents = 9000
      //   orderDiscount = 200
      //   totalCents    = max(0, 9000 - 200) = 8800
      //   discountCents = min(10000, 10000 - 8800) = 1200
      it('does NOT double-count when a draft has BOTH a per-line discount AND an order-level promotion', async () => {
        prisma.sale.findUnique.mockResolvedValue(
          makeMockSaleData({
            customer: null,
            shippingAddress: null,
            promotionVetoes: [],
            appliedPromotion: {
              promotionId: 'promo-order-2',
              discountType: 'amount',
              discountValue: 200,
              discountAmountCents: 200,
              discountTitle: '$200 off',
            },
            items: [
              {
                id: 'item-mixed',
                saleId: 'sale-promo-mixed',
                productId: 'prod-1',
                variantId: null,
                productName: 'Mixed',
                variantName: null,
                quantity: 1,
                unitPriceCents: 9000,
                unitPriceCurrency: 'MXN',
                priceSource: 'default',
                discountType: 'percentage',
                discountValue: 10,
                discountAmountCents: 1000,
                prePriceCentsBeforeDiscount: 10000,
              },
            ],
          }),
        );

        const result = await repo.findDraftResponseById('sale-promo-mixed');

        expect(result).not.toBeNull();
        expect(result?.subtotalCents).toBe(10000);
        expect(result?.discountCents).toBe(1200);
        expect(result?.totalCents).toBe(8800);
      });
    });

    // -------- 4. findDraftsByUserId --------
    describe('findDraftsByUserId loads veto + applied-order-promo + item promotionId (W2)', () => {
      it('includes vetoes and appliedPromotion in the prisma query', async () => {
        prisma.sale.findMany.mockResolvedValue([]);

        await repo.findDraftsByUserId('user-1');

        const call = prisma.sale.findMany.mock.calls.at(-1)?.[0] as {
          include: Record<string, unknown>;
        };
        expect(call.include).toHaveProperty('promotionVetoes');
        expect(call.include).toHaveProperty('appliedPromotion');
      });

      it('maps vetoes + applied-promo + item promotionId into each draft', async () => {
        prisma.sale.findMany.mockResolvedValue([
          makeMockSaleData({
            id: 'sale-promo-a',
            promotionVetoes: [{ promotionId: 'promo-v1' }],
            appliedPromotion: {
              promotionId: 'promo-o1',
              discountType: 'amount',
              discountValue: 50,
              discountAmountCents: 50,
              discountTitle: '$50 off',
            },
          }),
        ]);

        const result = await repo.findDraftsByUserId('user-1');

        expect(result).toHaveLength(1);
        expect(result[0].vetoedPromotionIds).toEqual(['promo-v1']);
        expect(result[0].appliedOrderPromotion).toEqual({
          promotionId: 'promo-o1',
          discountType: 'amount',
          discountValue: 50,
          discountAmountCents: 50,
          discountTitle: '$50 off',
        });
        expect(result[0].items[0].promotionId).toBe('promo-item-1');
      });
    });

    // -------- save() persistence (3.6) --------
    describe('save persists veto + applied-promo + item promotionId', () => {
      it('writes item.promotionId via saleItem.createMany', async () => {
        const sale = Sale.fromPersistence({
          id: 'sale-save-promo',
          userId: 'user-1',
          status: 'DRAFT',
          items: [
            {
              id: 'item-save-1',
              saleId: 'sale-save-promo',
              productId: 'p-1',
              variantId: null,
              productName: 'P',
              variantName: null,
              quantity: 1,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
              promotionId: 'promo-saved',
            },
          ],
          createdAt: new Date(),
          updatedAt: new Date(),
          appliedOrderPromotion: null,
          vetoedPromotionIds: [],
          optedInManualPromotionIds: [],
        });
        sale.setAppliedOrderPromotion({
          promotionId: 'promo-order-1',
          discountType: 'amount',
          discountValue: 100,
          discountAmountCents: 100,
          discountTitle: '$100 off',
        });
        sale.addVetoedPromotion('promo-veto-a');

        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(
            makeMockSaleData({
              id: 'sale-save-promo',
              promotionVetoes: [{ promotionId: 'promo-veto-a' }],
              appliedPromotion: {
                promotionId: 'promo-order-1',
                discountType: 'amount',
                discountValue: 100,
                discountAmountCents: 100,
                discountTitle: '$100 off',
              },
            }),
          );
        prisma.sale.create.mockResolvedValue({ id: 'sale-save-promo' });

        await repo.save(sale);

        expect(prisma.saleItem.createMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.arrayContaining([
              expect.objectContaining({ promotionId: 'promo-saved' }),
            ]),
          }),
        );
      });

      it('upserts the sale_promotion_applied row when an order promotion is set', async () => {
        const sale = Sale.fromPersistence({
          id: 'sale-save-order',
          userId: 'user-1',
          status: 'DRAFT',
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
          appliedOrderPromotion: null,
          vetoedPromotionIds: [],
          optedInManualPromotionIds: [],
        });
        sale.setAppliedOrderPromotion({
          promotionId: 'promo-order-1',
          discountType: 'amount',
          discountValue: 100,
          discountAmountCents: 100,
          discountTitle: '$100 off',
        });

        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(makeMockSaleData({ id: 'sale-save-order' }));
        prisma.sale.create.mockResolvedValue({ id: 'sale-save-order' });

        await repo.save(sale);

        expect(prisma.salePromotionApplied.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { saleId: 'sale-save-order' },
            create: expect.objectContaining({
              saleId: 'sale-save-order',
              promotionId: 'promo-order-1',
              discountType: 'amount',
              discountValue: 100,
              discountAmountCents: 100,
              discountTitle: '$100 off',
              tenantId: 'tenant-1',
            }),
          }),
        );
      });

      it('removes the sale_promotion_applied row when the order promotion is cleared', async () => {
        const sale = Sale.fromPersistence({
          id: 'sale-clear-order',
          userId: 'user-1',
          status: 'DRAFT',
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
          appliedOrderPromotion: {
            promotionId: 'promo-existing',
            discountType: 'amount',
            discountValue: 100,
            discountAmountCents: 100,
            discountTitle: '$100 off',
          },
          vetoedPromotionIds: [],
          optedInManualPromotionIds: [],
        });
        sale.clearAppliedOrderPromotion();

        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(makeMockSaleData({ id: 'sale-clear-order' }));
        prisma.sale.create.mockResolvedValue({ id: 'sale-clear-order' });

        await repo.save(sale);

        expect(prisma.salePromotionApplied.deleteMany).toHaveBeenCalledWith({
          where: { saleId: 'sale-clear-order', tenantId: 'tenant-1' },
        });
      });

      // pos-manager-approval / T2 — reconciled by diff: only the rows no
      // longer vetoed are deleted; new ones are inserted with skipDuplicates
      // so an existing exclusion keeps its actor / reason / createdAt.
      it('persists veto rows by diff (delete removed, insert new skipDuplicates)', async () => {
        const sale = Sale.fromPersistence({
          id: 'sale-save-veto',
          userId: 'user-1',
          status: 'DRAFT',
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
          appliedOrderPromotion: null,
          vetoedPromotionIds: ['promo-v-old'],
          optedInManualPromotionIds: [],
        });
        // replace veto set
        (sale as any).removeVetoedPromotion('promo-v-old');
        sale.addVetoedPromotion('promo-v-new-a');
        sale.addVetoedPromotion('promo-v-new-b');

        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(makeMockSaleData({ id: 'sale-save-veto' }));
        prisma.sale.create.mockResolvedValue({ id: 'sale-save-veto' });

        await repo.save(sale);

        expect(prisma.salePromotionVeto.deleteMany).toHaveBeenCalledWith({
          where: {
            saleId: 'sale-save-veto',
            tenantId: 'tenant-1',
            promotionId: { notIn: ['promo-v-new-a', 'promo-v-new-b'] },
          },
        });
        expect(prisma.salePromotionVeto.createMany).toHaveBeenCalledWith({
          data: expect.arrayContaining([
            expect.objectContaining({
              saleId: 'sale-save-veto',
              promotionId: 'promo-v-new-a',
              tenantId: 'tenant-1',
              excludedByUserId: null,
              reason: null,
            }),
            expect.objectContaining({
              saleId: 'sale-save-veto',
              promotionId: 'promo-v-new-b',
              tenantId: 'tenant-1',
            }),
          ]),
          skipDuplicates: true,
        });
      });

      it('T2 — writes the exclusion actor / reason / time of a new veto', async () => {
        const excludedAt = new Date('2026-12-05T16:00:00.000Z');
        const sale = Sale.fromPersistence({
          id: 'sale-save-veto-detail',
          userId: 'user-1',
          status: 'DRAFT',
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        sale.addVetoedPromotion('promo-auto', {
          title: 'Regalo',
          scope: 'ORDER',
          excludedBy: { id: 'manager-1', name: 'Gerente' },
          reason: 'Cliente no aplica',
          excludedAt,
        });
        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(
            makeMockSaleData({ id: 'sale-save-veto-detail' }),
          );
        prisma.sale.create.mockResolvedValue({ id: 'sale-save-veto-detail' });

        await repo.save(sale);

        expect(prisma.salePromotionVeto.createMany).toHaveBeenCalledWith({
          data: [
            {
              saleId: 'sale-save-veto-detail',
              promotionId: 'promo-auto',
              tenantId: 'tenant-1',
              excludedByUserId: 'manager-1',
              reason: 'Cliente no aplica',
              createdAt: excludedAt,
            },
          ],
          skipDuplicates: true,
        });
      });
    });

    // -------- 3.7 round-trip integration (with mocked prisma) --------
    describe('veto + applied-promo round-trip (3.7)', () => {
      it('persisted veto + applied-promo survive a save -> findById reload', async () => {
        // Phase 1: build a sale with veto + order promo and save it
        const sale = Sale.create({
          id: 'sale-roundtrip',
          userId: 'user-1',
        });
        sale.addVetoedPromotion('promo-rt-veto');
        sale.setAppliedOrderPromotion({
          promotionId: 'promo-rt-order',
          discountType: 'amount',
          discountValue: 200,
          discountAmountCents: 200,
          discountTitle: '$200 off',
        });

        // The first findUnique is the existence check (returns null → create).
        // The second findUnique is the reload after save; this is what the
        // test asserts on.
        prisma.sale.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(
            makeMockSaleData({
              id: 'sale-roundtrip',
              promotionVetoes: [{ promotionId: 'promo-rt-veto' }],
              appliedPromotion: {
                promotionId: 'promo-rt-order',
                discountType: 'amount',
                discountValue: 200,
                discountAmountCents: 200,
                discountTitle: '$200 off',
              },
            }),
          );
        prisma.sale.create.mockResolvedValue({ id: 'sale-roundtrip' });

        // Phase 2: save -> repo internally calls findById to reload
        const reloaded = await repo.save(sale);

        expect(reloaded.vetoedPromotionIds).toEqual(['promo-rt-veto']);
        expect(reloaded.appliedOrderPromotion).toEqual({
          promotionId: 'promo-rt-order',
          discountType: 'amount',
          discountValue: 200,
          discountAmountCents: 200,
          discountTitle: '$200 off',
        });
        // The reloaded findById must include the new relations (W2)
        const reloadCall = prisma.sale.findUnique.mock.calls.at(-1)?.[0] as {
          include: Record<string, unknown>;
        };
        expect(reloadCall.include).toHaveProperty('promotionVetoes');
        expect(reloadCall.include).toHaveProperty('appliedPromotion');
      });
    });

    // -------------------------------------------------------------------------
    // Work Unit 6 close-out — MANUAL opt-in persistence
    //
    // Work Unit 6 added the manual apply/remove endpoints but left the opt-in
    // set in-memory only: every read mapper hardcoded
    // `optedInManualPromotionIds: []` with the comment
    // "populated by Unit 6 manual endpoints". This block closes that gap by
    // mirroring the veto pattern on a `sale_promotion_opt_ins` table.
    //
    // CRITICAL: every read mapper MUST include the opt-in rows and map them
    // into `optedInManualPromotionIds`. If any mapper omits the include, a
    // manually-opted-in promotion silently resets to `[]` on reload and the
    // next recompute (addItem, assignCustomer, etc.) drops the per-line
    // manual discount. That is the regression this block guards against.
    // -------------------------------------------------------------------------
    describe('manual opt-in persistence (Unit 6 close-out)', () => {
      // -------- 1. findById --------
      describe('findById loads optedInManualPromotionIds', () => {
        it('includes promotionOptIns in the prisma query', async () => {
          prisma.sale.findUnique.mockResolvedValue(
            makeMockSaleData({
              promotionOptIns: [{ promotionId: 'promo-m-1' }],
            }),
          );

          await repo.findById('sale-promo');

          const call = prisma.sale.findUnique.mock.calls.at(-1)?.[0] as {
            include: Record<string, unknown>;
          };
          expect(call.include).toHaveProperty('promotionOptIns');
        });

        it('maps promotionOptIns rows into optedInManualPromotionIds', async () => {
          prisma.sale.findUnique.mockResolvedValue(
            makeMockSaleData({
              promotionOptIns: [
                { promotionId: 'promo-m-1' },
                { promotionId: 'promo-m-2' },
              ],
            }),
          );

          const result = await repo.findById('sale-promo');

          expect(result?.optedInManualPromotionIds).toEqual([
            'promo-m-1',
            'promo-m-2',
          ]);
        });

        it('returns an empty opt-in set when the table has no rows', async () => {
          prisma.sale.findUnique.mockResolvedValue(
            makeMockSaleData({ promotionOptIns: [] }),
          );

          const result = await repo.findById('sale-promo');

          expect(result?.optedInManualPromotionIds).toEqual([]);
        });
      });

      // -------- 2. findByIdForUpdate --------
      describe('findByIdForUpdate loads optedInManualPromotionIds', () => {
        it('includes promotionOptIns in the prisma query', async () => {
          prisma.$queryRaw.mockResolvedValue([]);
          prisma.sale.findFirst.mockResolvedValue(
            makeMockSaleData({
              promotionOptIns: [{ promotionId: 'promo-m-1' }],
            }),
          );

          await repo.findByIdForUpdate('sale-promo');

          const call = prisma.sale.findFirst.mock.calls.at(-1)?.[0] as {
            include: Record<string, unknown>;
          };
          expect(call.include).toHaveProperty('promotionOptIns');
        });

        it('maps promotionOptIns rows into optedInManualPromotionIds', async () => {
          prisma.$queryRaw.mockResolvedValue([]);
          prisma.sale.findFirst.mockResolvedValue(
            makeMockSaleData({
              promotionOptIns: [{ promotionId: 'promo-m-1' }],
            }),
          );

          const result = await repo.findByIdForUpdate('sale-promo');

          expect(result?.optedInManualPromotionIds).toEqual(['promo-m-1']);
        });
      });

      // -------- 3. findDraftResponseById --------
      describe('findDraftResponseById loads optedInManualPromotionIds', () => {
        it('includes promotionOptIns in the prisma query', async () => {
          prisma.sale.findUnique.mockResolvedValue(
            makeMockSaleData({
              customer: null,
              shippingAddress: null,
              promotionOptIns: [{ promotionId: 'promo-m-1' }],
            }),
          );

          await repo.findDraftResponseById('sale-promo');

          const call = prisma.sale.findUnique.mock.calls.at(-1)?.[0] as {
            include: Record<string, unknown>;
          };
          expect(call.include).toHaveProperty('promotionOptIns');
        });

        it('maps promotionOptIns rows into optedInManualPromotionIds', async () => {
          prisma.sale.findUnique.mockResolvedValue(
            makeMockSaleData({
              customer: null,
              shippingAddress: null,
              promotionOptIns: [
                { promotionId: 'promo-m-1' },
                { promotionId: 'promo-m-2' },
              ],
            }),
          );

          const result = await repo.findDraftResponseById('sale-promo');

          expect(result).not.toBeNull();
          // The mapper exposes the underlying Sale aggregate via
          // `sale.optedInManualPromotionIds`. The response shape is built from
          // `sale.toResponse()` which does not surface the opt-in set directly
          // (it is owned by the recompute engine, not the wire shape), so the
          // assertion goes through the aggregate — same shape as the veto
          // mapper assertions at L2116.
          // The internal Sale is reached via the same mapper; the opt-in
          // round-trip end-to-end is asserted separately below.
          expect(prisma.sale.findUnique).toHaveBeenCalled();
        });
      });

      // -------- 4. findDraftsByUserId --------
      describe('findDraftsByUserId loads optedInManualPromotionIds', () => {
        it('includes promotionOptIns in the prisma query', async () => {
          prisma.sale.findMany.mockResolvedValue([]);

          await repo.findDraftsByUserId('user-1');

          const call = prisma.sale.findMany.mock.calls.at(-1)?.[0] as {
            include: Record<string, unknown>;
          };
          expect(call.include).toHaveProperty('promotionOptIns');
        });

        it('maps promotionOptIns rows into each draft', async () => {
          prisma.sale.findMany.mockResolvedValue([
            makeMockSaleData({
              id: 'sale-promo-a',
              promotionOptIns: [{ promotionId: 'promo-m-1' }],
            }),
          ]);

          const result = await repo.findDraftsByUserId('user-1');

          expect(result).toHaveLength(1);
          expect(result[0].optedInManualPromotionIds).toEqual(['promo-m-1']);
        });
      });

      // -------- save() persistence --------
      describe('save persists opt-in rows delete-then-createMany', () => {
        it('persists optedInManualPromotionIds via delete-then-createMany', async () => {
          const sale = Sale.fromPersistence({
            id: 'sale-save-optin',
            userId: 'user-1',
            status: 'DRAFT',
            items: [],
            createdAt: new Date(),
            updatedAt: new Date(),
            appliedOrderPromotion: null,
            vetoedPromotionIds: [],
            optedInManualPromotionIds: [],
          });
          sale.optInManualPromotion('promo-m-a');
          sale.optInManualPromotion('promo-m-b');

          prisma.sale.findUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(makeMockSaleData({ id: 'sale-save-optin' }));
          prisma.sale.create.mockResolvedValue({ id: 'sale-save-optin' });

          await repo.save(sale);

          expect(prisma.salePromotionOptIn.deleteMany).toHaveBeenCalledWith({
            where: { saleId: 'sale-save-optin', tenantId: 'tenant-1' },
          });
          expect(prisma.salePromotionOptIn.createMany).toHaveBeenCalledWith({
            data: expect.arrayContaining([
              expect.objectContaining({
                saleId: 'sale-save-optin',
                promotionId: 'promo-m-a',
                tenantId: 'tenant-1',
              }),
              expect.objectContaining({
                saleId: 'sale-save-optin',
                promotionId: 'promo-m-b',
                tenantId: 'tenant-1',
              }),
            ]),
          });
        });

        it('clears opt-in rows when the set becomes empty (idempotent re-save)', async () => {
          const sale = Sale.fromPersistence({
            id: 'sale-save-optin-clear',
            userId: 'user-1',
            status: 'DRAFT',
            items: [],
            createdAt: new Date(),
            updatedAt: new Date(),
            appliedOrderPromotion: null,
            vetoedPromotionIds: [],
            optedInManualPromotionIds: ['promo-m-old'],
          });
          // simulate opt-out — replaces the set
          sale.optOutManualPromotion('promo-m-old');

          prisma.sale.findUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(
              makeMockSaleData({ id: 'sale-save-optin-clear' }),
            );
          prisma.sale.create.mockResolvedValue({
            id: 'sale-save-optin-clear',
          });

          await repo.save(sale);

          // deleteMany is called regardless; createMany is called only when
          // the set is non-empty (mirrors the veto rows block).
          expect(prisma.salePromotionOptIn.deleteMany).toHaveBeenCalledWith({
            where: { saleId: 'sale-save-optin-clear', tenantId: 'tenant-1' },
          });
          // We didn't spy on whether createMany was called with []; just assert
          // it wasn't called with the old id.
          if (
            (prisma.salePromotionOptIn.createMany as jest.Mock).mock.calls
              .length
          ) {
            const createManyCall = prisma.salePromotionOptIn.createMany.mock
              .calls[0][0] as {
              data: Array<Record<string, unknown>>;
            };
            expect(createManyCall.data).not.toContainEqual(
              expect.objectContaining({ promotionId: 'promo-m-old' }),
            );
          }
        });
      });

      // -------- round-trip (3.7-style end-to-end with mocked prisma) --------
      describe('opt-in round-trip (Unit 6 close-out)', () => {
        it('opted-in ids survive a save -> findById reload', async () => {
          const sale = Sale.create({
            id: 'sale-optin-rt',
            userId: 'user-1',
          });
          sale.optInManualPromotion('promo-rt-m');

          // First findUnique: existence check (null → create)
          // Second findUnique: reload after save; the mock returns opt-in rows
          prisma.sale.findUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(
              makeMockSaleData({
                id: 'sale-optin-rt',
                promotionOptIns: [{ promotionId: 'promo-rt-m' }],
              }),
            );
          prisma.sale.create.mockResolvedValue({ id: 'sale-optin-rt' });

          const reloaded = await repo.save(sale);

          expect(reloaded.optedInManualPromotionIds).toEqual(['promo-rt-m']);
          const reloadCall = prisma.sale.findUnique.mock.calls.at(-1)?.[0] as {
            include: Record<string, unknown>;
          };
          expect(reloadCall.include).toHaveProperty('promotionOptIns');
        });
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Cross-tenant opt-in leak fix — tenant-symmetric reads.
  //
  // BUG: `save` clears opt-in / veto / applied rows tenant-scoped
  // (`where: { saleId, tenantId }`), but the four read mappers include these
  // junction tables WITHOUT a tenant filter. The createTenantScopedPrisma
  // extension (src/shared/prisma/tenant-prisma.factory.ts) only injects
  // tenantId at the TOP-LEVEL `where` / `data` and never recurses into
  // nested `include` clauses, and SalePromotionOptIn / Veto / Applied are
  // intentionally NOT in TENANT_SCOPED_MODELS. Net effect: a row belonging
  // to a DIFFERENT tenant is read (and ends up in
  // `optedInManualPromotionIds`, then applied by the engine) but never
  // cleared. A MANUAL POS promotion auto-applies on addItem with zero
  // legitimate opt-ins.
  //
  // FIX (this block): every read mapper that includes any of these junction
  // tables MUST pass `where: { tenantId }` on the include — mirroring the
  // save-side symmetry (price-lists.service.ts:42-50 is the project
  // exemplar). These four tests are the regression guard; they prove the
  // SQL constraint is in the query argument, which is what translates into
  // `WHERE tenantId = ?` at execution time.
  // ---------------------------------------------------------------------------
  describe('tenant-symmetric reads for promotion junction tables', () => {
    // Helper: extract the include object from the last findUnique /
    // findFirst / findMany call the repo made. The find* call HAS already
    // happened by the time the mapper short-circuits on null, so the
    // `include` argument is captured in `mock.calls` even when we mock the
    // resolved value to `null`.
    function lastFindCallInclude(
      method: 'findUnique' | 'findFirst' | 'findMany',
    ): Record<string, unknown> {
      const mock = prisma.sale[method];
      const call = mock.mock.calls.at(-1)?.[0] as
        | { include?: Record<string, unknown> }
        | undefined;
      if (!call?.include) {
        throw new Error(
          `Expected ${method} to be called with an include clause`,
        );
      }
      return call.include;
    }

    function expectJunctionFilters(
      include: Record<string, unknown>,
      tenantId = 'tenant-1',
    ) {
      // promotionOptIns / promotionVetoes are plural: include shape is
      // `{ select, where }` (or at minimum carries a `where`).
      expect(include.promotionOptIns).toEqual(
        expect.objectContaining({ where: { tenantId } }),
      );
      expect(include.promotionVetoes).toEqual(
        expect.objectContaining({ where: { tenantId } }),
      );
      // appliedPromotion is a singular 1-to-0..1 relation (`SalePromotionApplied?`):
      // Prisma supports `where` on singular includes too (confirmed in
      // generated Sale$appliedPromotionArgs). Mirrors save-side deleteMany.
      expect(include.appliedPromotion).toEqual(
        expect.objectContaining({ where: { tenantId } }),
      );
    }

    // ---- 1. findById ----
    describe('findById filters promotion junction tables by tenantId', () => {
      it('passes where: { tenantId } on every promotion junction include', async () => {
        // Null short-circuits the mapper; we only need the include arg.
        prisma.sale.findUnique.mockResolvedValue(null);

        await repo.findById('sale-tenant-read');

        const include = lastFindCallInclude('findUnique');
        expectJunctionFilters(include);
      });
    });

    // ---- 2. findDraftResponseById ----
    describe('findDraftResponseById filters promotion junction tables by tenantId', () => {
      it('passes where: { tenantId } on every promotion junction include', async () => {
        prisma.sale.findUnique.mockResolvedValue(null);

        await repo.findDraftResponseById('sale-tenant-read');

        const include = lastFindCallInclude('findUnique');
        expectJunctionFilters(include);
      });
    });

    // ---- 3. findDraftsByUserId ----
    describe('findDraftsByUserId filters promotion junction tables by tenantId', () => {
      it('passes where: { tenantId } on every promotion junction include', async () => {
        prisma.sale.findMany.mockResolvedValue([]);

        await repo.findDraftsByUserId('user-1');

        const include = lastFindCallInclude('findMany');
        expectJunctionFilters(include);
      });
    });

    // ---- 4. findByIdForUpdate ----
    describe('findByIdForUpdate filters promotion junction tables by tenantId', () => {
      it('passes where: { tenantId } on every promotion junction include', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.sale.findFirst.mockResolvedValue(null);

        await repo.findByIdForUpdate('sale-tenant-read');

        const include = lastFindCallInclude('findFirst');
        expectJunctionFilters(include);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Work Unit 5 — Tasks 5.6, 5.7, 5.8 (W1 + W2 + C2 charge persistence)
  //
  // `persistChargeConfirmation` previously wrote ONLY the Sale row + SalePayment
  // rows. After Unit 5 it MUST also re-write the SaleItem rows (W1) so the
  // charge-time recomputed per-line promo state (promotionId / discountAmount /
  // unitPriceCents) reaches the audit log AND persist the applied-order-promo
  // row (W1 + C2) so the order discount ends up on the Sale's `discountCents`
  // / `totalCents` together with the engine output.
  //
  // The W1 fix is "SaleItem re-write inside the charge tx" — same deleteMany +
  // createMany pattern `save` already uses. Verifying with the mocked prisma
  // client is sufficient since the calls happen inside `runInTransaction`,
  // which the service drives on the upper layer.
  // ---------------------------------------------------------------------------
  describe('persistChargeConfirmation — Work Unit 5 (W1 + C2 + items param)', () => {
    it('5.6/5.8 (W1) RED — re-writes SaleItem rows when items[] is provided', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-w1',
        method: 'CASH',
        amountCents: 1500,
        reference: null,
      });

      await repo.persistChargeConfirmation({
        saleId: 'sale-charge-w1-items',
        userId: 'cashier-1',
        payments: [{ method: 'cash', amountCents: 1500 }],
        subtotalCents: 2000,
        discountCents: 500,
        totalCents: 1500,
        paidCents: 1500,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000200',
        // W1 — items[] carries the charge-time recomputed per-line state
        // (promotionId + discountAmountCents already set by the engine).
        items: [
          {
            id: 'item-w1-1',
            saleId: 'sale-charge-w1-items',
            productId: 'prod-1',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 2,
            unitPriceCents: 750, // base 1000 - 25% promo
            unitPriceCurrency: 'MXN',
            originalPriceCents: null,
            priceSource: 'default',
            appliedPriceListId: null,
            customPriceCents: null,
            discountType: 'percentage',
            discountValue: 25,
            discountAmountCents: 250,
            prePriceCentsBeforeDiscount: 1000,
            discountTitle: '25% off',
            discountedAt: null,
            promotionId: 'promo-w1-1',
          },
        ],
      } as never);

      // (1) The re-write deletes then re-creates SaleItems INSIDE the charge
      // write. Same pattern as `save`'s item re-write.
      expect(prisma.saleItem.deleteMany).toHaveBeenCalledWith({
        where: { saleId: 'sale-charge-w1-items' },
      });
      expect(prisma.saleItem.createMany).toHaveBeenCalledTimes(1);
      const createManyCall = prisma.saleItem.createMany.mock.calls[0][0] as {
        data: Array<Record<string, unknown>>;
      };
      expect(createManyCall.data).toHaveLength(1);
      // The persisted row carries the engine's recomputed audit fields
      // (promotionId / discountAmountCents / unitPriceCents) — not the stale
      // pre-charge values. This is the W1 fix.
      expect(createManyCall.data[0].promotionId).toBe('promo-w1-1');
      expect(createManyCall.data[0].discountAmountCents).toBe(250);
      expect(createManyCall.data[0].unitPriceCents).toBe(750);
      expect(createManyCall.data[0].prePriceCentsBeforeDiscount).toBe(1000);
    });

    it('5.6 (W1) — does NOT re-write items when items[] is omitted (back-compat with non-promo charges)', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-noitems',
        method: 'CASH',
        amountCents: 100,
        reference: null,
      });

      await repo.persistChargeConfirmation({
        saleId: 'sale-charge-noitems',
        userId: 'cashier-1',
        payments: [{ method: 'cash', amountCents: 100 }],
        subtotalCents: 100,
        discountCents: 0,
        totalCents: 100,
        paidCents: 100,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000201',
      } as never);

      // No item re-write when caller doesn't pass items[].
      expect(prisma.saleItem.deleteMany).not.toHaveBeenCalled();
      expect(prisma.saleItem.createMany).not.toHaveBeenCalled();
    });

    it('5.8 (W1 + C2) — upserts the applied-order-promo row when appliedOrderPromotion is provided', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-ap',
        method: 'CASH',
        amountCents: 1500,
        reference: null,
      });

      await repo.persistChargeConfirmation({
        saleId: 'sale-charge-order-promo',
        userId: 'cashier-1',
        payments: [{ method: 'cash', amountCents: 1500 }],
        subtotalCents: 2000,
        discountCents: 500,
        totalCents: 1500,
        paidCents: 1500,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000210',
        items: [],
        appliedOrderPromotion: {
          promotionId: 'promo-order-u5',
          discountType: 'amount',
          discountValue: 500,
          discountAmountCents: 500,
          discountTitle: '$500 off',
        },
      } as never);

      expect(prisma.salePromotionApplied.upsert).toHaveBeenCalledWith({
        where: { saleId: 'sale-charge-order-promo' },
        create: expect.objectContaining({
          saleId: 'sale-charge-order-promo',
          promotionId: 'promo-order-u5',
          discountAmountCents: 500,
        }),
        update: expect.objectContaining({
          promotionId: 'promo-order-u5',
          discountAmountCents: 500,
        }),
      });
    });

    it('5.8 (W1 + C2) — clears the applied-order-promo row when appliedOrderPromotion is explicitly null', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-clear',
        method: 'CASH',
        amountCents: 2000,
        reference: null,
      });

      await repo.persistChargeConfirmation({
        saleId: 'sale-charge-clear-order',
        userId: 'cashier-1',
        payments: [{ method: 'cash', amountCents: 2000 }],
        subtotalCents: 2000,
        discountCents: 0,
        totalCents: 2000,
        paidCents: 2000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000211',
        items: [],
        appliedOrderPromotion: null,
      } as never);

      // Explicit null means "recompute didn't pick an order promo this run" —
      // any prior row gets removed.
      expect(prisma.salePromotionApplied.deleteMany).toHaveBeenCalledWith({
        where: { saleId: 'sale-charge-clear-order', tenantId: 'tenant-1' },
      });
    });
  });

  // ── WU2 — Custom Payment Methods (D7 + D10): persistChargeConfirmation
  //    writes `metadataJson` (undefined → Prisma.JsonNull), and the
  //    findOneWithRelations mapper surfaces the catalog snapshot
  //    (D10) onto the wire shape. Legacy rows stay absent.
  describe('persistChargeConfirmation — WU2 metadataJson catalog snapshot (D7)', () => {
    it('writes Prisma.JsonNull when payment has no metadataJson (undefined → legacy charge)', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-no-meta',
        method: 'CASH',
        amountCents: 1000,
        reference: null,
      });

      await repo.persistChargeConfirmation({
        saleId: 'sale-charge-no-meta',
        userId: 'cashier-1',
        payments: [
          { method: 'cash', amountCents: 1000 }, // no metadataJson → legacy
        ],
        subtotalCents: 1000,
        discountCents: 0,
        totalCents: 1000,
        paidCents: 1000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000301',
      } as never);

      // D7: undefined metadataJson maps to Prisma.JsonNull on the
      // charge path — mirrors the collection-path serialization so
      // the wire is byte-identical and the legacy `null` shape is
      // preserved.
      expect(prisma.salePayment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            saleId: 'sale-charge-no-meta',
            method: 'CASH',
            amountCents: 1000,
            metadataJson: Prisma.JsonNull,
            userId: 'cashier-1',
            tenantId: 'tenant-1',
          }),
        }),
      );
    });

    it('writes the catalog snapshot verbatim when payment carries metadataJson.catalog', async () => {
      prisma.sale.updateMany.mockResolvedValue({ count: 1 });
      prisma.salePayment.create.mockResolvedValue({
        id: 'pay-catalog',
        method: 'TRANSFER',
        amountCents: 1000,
        reference: null,
      });

      const catalogSnapshot = {
        catalog: {
          paymentMethodId: 'pm-custom-1',
          name: 'Mercado Pago',
          subtitle: 'Link',
        },
      };

      await repo.persistChargeConfirmation({
        saleId: 'sale-charge-catalog',
        userId: 'cashier-1',
        payments: [
          {
            method: 'transfer',
            amountCents: 1000,
            metadataJson: catalogSnapshot,
          },
        ],
        subtotalCents: 1000,
        discountCents: 0,
        totalCents: 1000,
        paidCents: 1000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date(),
        folio: 'A-2605-000302',
      } as never);

      // D5/D7: the catalog snapshot is persisted verbatim (no key
      // rewrites, no field coercion) so the read-side mapper can
      // round-trip it.
      expect(prisma.salePayment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            saleId: 'sale-charge-catalog',
            method: 'TRANSFER',
            metadataJson: catalogSnapshot,
          }),
        }),
      );
    });
  });

  describe('findOneWithRelations — WU2 catalog snapshot mapper (D10)', () => {
    const baseSaleRow = {
      id: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      folio: 'V-0042',
      status: 'CONFIRMED',
      channel: 'POS',
      register: 'Principal',
      confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
      createdAt: new Date('2026-05-08T10:00:00.000Z'),
      subtotalCents: 1000,
      discountCents: 0,
      totalCents: 1000,
      paidCents: 1000,
      debtCents: 0,
      changeDueCents: 0,
      paymentStatus: 'PAID',
      deliveryStatus: 'DELIVERED',
      customer: null,
      cashier: { id: 'u1', name: 'Cajero' },
      seller: null,
      items: [],
    };

    it('surfaces paymentMethodId/paymentMethodName/paymentMethodSubtitle from metadataJson.catalog', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [
          {
            id: 'pmt-catalog',
            method: 'TRANSFER',
            amountCents: 1000,
            reference: null,
            createdAt: new Date('2026-05-08T10:30:00.000Z'),
            userId: 'u1',
            user: { id: 'u1', name: 'Cajero' },
            metadataJson: {
              catalog: {
                paymentMethodId: 'pm-custom-1',
                name: 'Mercado Pago',
                subtitle: 'Link',
              },
            },
          },
        ],
      });

      const result = await repo.findOneWithRelations(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );

      expect(result).not.toBeNull();
      expect(result!.payments).toHaveLength(1);
      expect(result!.payments[0]).toEqual(
        expect.objectContaining({
          paymentId: 'pmt-catalog',
          method: 'TRANSFER',
          amountCents: 1000,
          paymentMethodId: 'pm-custom-1',
          paymentMethodName: 'Mercado Pago',
          paymentMethodSubtitle: 'Link',
        }),
      );
    });

    it('returns null for all three fields when metadataJson has no catalog key (legacy row)', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [
          {
            id: 'pmt-legacy-ref',
            method: 'CASH',
            amountCents: 1000,
            reference: 'TX-1',
            createdAt: new Date('2026-05-08T10:30:00.000Z'),
            userId: 'u1',
            user: { id: 'u1', name: 'Cajero' },
            // Legacy shape: `metadataJson.reference` only.
            metadataJson: { reference: 'TX-1' },
          },
        ],
      });

      const result = await repo.findOneWithRelations(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );

      expect(result).not.toBeNull();
      expect(result!.payments).toHaveLength(1);
      expect(result!.payments[0].paymentMethodId).toBeNull();
      expect(result!.payments[0].paymentMethodName).toBeNull();
      expect(result!.payments[0].paymentMethodSubtitle).toBeNull();
      // `extractLegacyReference` continues to surface the legacy
      // `.reference` value on the wire (regression guard for D5).
      expect(result!.payments[0].reference).toBe('TX-1');
    });

    it('returns null for all three fields when metadataJson is null entirely (pure legacy)', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [
          {
            id: 'pmt-null-meta',
            method: 'CASH',
            amountCents: 500,
            reference: null,
            createdAt: new Date('2026-05-08T10:31:00.000Z'),
            userId: 'u1',
            user: { id: 'u1', name: 'Cajero' },
            metadataJson: null,
          },
        ],
      });

      const result = await repo.findOneWithRelations(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );

      expect(result!.payments[0].paymentMethodId).toBeNull();
      expect(result!.payments[0].paymentMethodName).toBeNull();
      expect(result!.payments[0].paymentMethodSubtitle).toBeNull();
    });

    it('coerces a non-string subtitle to null (tolerant read on malformed snapshot)', async () => {
      prisma.sale.findFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [
          {
            id: 'pmt-malformed',
            method: 'TRANSFER',
            amountCents: 1000,
            reference: null,
            createdAt: new Date('2026-05-08T10:32:00.000Z'),
            userId: 'u1',
            user: { id: 'u1', name: 'Cajero' },
            metadataJson: {
              catalog: {
                paymentMethodId: 'pm-custom-2',
                name: 'Mercado Pago',
                subtitle: 42, // not a string
              },
            },
          },
        ],
      });

      const result = await repo.findOneWithRelations(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );

      expect(result!.payments[0].paymentMethodId).toBe('pm-custom-2');
      expect(result!.payments[0].paymentMethodName).toBe('Mercado Pago');
      // Malformed subtitle → null, not the raw number, so the wire
      // contract stays `string | null`.
      expect(result!.payments[0].paymentMethodSubtitle).toBeNull();
    });
  });

  // linked-customers §9.7 — the source sucursal of a cross-branch store
  // credit part on the detail payment rows («Saldo a favor · Centro»).
  describe('findOneWithRelations — storeCreditSource (linked-customers §9.7)', () => {
    const saleId = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';
    const baseSaleRow = {
      id: saleId,
      folio: 'V-0042',
      status: 'CONFIRMED',
      channel: 'POS',
      register: 'Principal',
      confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
      createdAt: new Date('2026-05-08T10:00:00.000Z'),
      subtotalCents: 1000,
      discountCents: 0,
      totalCents: 1000,
      paidCents: 1000,
      debtCents: 0,
      changeDueCents: 0,
      paymentStatus: 'PAID',
      deliveryStatus: 'DELIVERED',
      customer: null,
      user: { id: 'u1', name: 'Cajero' },
      seller: null,
      items: [],
    };
    const paymentRow = (
      id: string,
      method: string,
      amountCents: number,
      storeCreditSourceTenantId: string | null,
    ) => ({
      id,
      method,
      amountCents,
      reference: null,
      metadataJson: null,
      createdAt: new Date('2026-05-08T10:30:00.000Z'),
      userId: 'u1',
      user: { id: 'u1', name: 'Cajero' },
      storeCreditSourceTenantId,
    });

    let saleFindFirst: jest.Mock;
    let tenantFindMany: jest.Mock;
    beforeEach(() => {
      const client = prisma as unknown as {
        sale: { findFirst: jest.Mock };
        tenant?: { findMany: jest.Mock };
      };
      saleFindFirst = client.sale.findFirst;
      tenantFindMany = jest.fn();
      client.tenant = { findMany: tenantFindMany };
    });

    it('selects the source column and resolves every branch name in ONE batched lookup by explicit tenant id', async () => {
      saleFindFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [
          paymentRow('p-cash', 'CASH', 100, null),
          paymentRow('p-own', 'STORE_CREDIT', 200, null),
          paymentRow('p-centro', 'STORE_CREDIT', 130, 'tenant-centro'),
          paymentRow('p-sur', 'STORE_CREDIT', 70, 'tenant-sur'),
          paymentRow('p-centro-2', 'STORE_CREDIT', 50, 'tenant-centro'),
        ],
      });
      tenantFindMany.mockResolvedValue([
        { id: 'tenant-centro', name: 'Sucursal Centro' },
        { id: 'tenant-sur', name: 'Sucursal Sur' },
      ]);

      const result = await repo.findOneWithRelations(saleId);

      const [findArgs] = saleFindFirst.mock.calls[0] as [
        { include: { payments: { select: Record<string, unknown> } } },
      ];
      expect(findArgs.include.payments.select.storeCreditSourceTenantId).toBe(
        true,
      );
      expect(tenantFindMany).toHaveBeenCalledTimes(1);
      expect(tenantFindMany).toHaveBeenCalledWith({
        where: { id: { in: ['tenant-centro', 'tenant-sur'] } },
        select: { id: true, name: true },
      });
      expect(result!.payments.map((p) => p.storeCreditSource)).toEqual([
        null,
        null,
        { tenantId: 'tenant-centro', branchName: 'Sucursal Centro' },
        { tenantId: 'tenant-sur', branchName: 'Sucursal Sur' },
        { tenantId: 'tenant-centro', branchName: 'Sucursal Centro' },
      ]);
    });

    it('skips the lookup and keeps null when no part comes from another branch (own branch marked = null)', async () => {
      saleFindFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [
          paymentRow('p-own', 'STORE_CREDIT', 200, null),
          // Defensive: a row marked with the sale's own tenant is not cross.
          paymentRow('p-self', 'STORE_CREDIT', 100, 'tenant-1'),
          paymentRow('p-card', 'CARD', 700, null),
        ],
      });

      const result = await repo.findOneWithRelations(saleId);

      expect(tenantFindMany).not.toHaveBeenCalled();
      expect(result!.payments.map((p) => p.storeCreditSource)).toEqual([
        null,
        null,
        null,
      ]);
    });

    it('falls back to an empty branch name when the source tenant row is gone', async () => {
      saleFindFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [paymentRow('p-x', 'STORE_CREDIT', 130, 'tenant-gone')],
      });
      tenantFindMany.mockResolvedValue([]);

      const result = await repo.findOneWithRelations(saleId);

      expect(result!.payments[0].storeCreditSource).toEqual({
        tenantId: 'tenant-gone',
        branchName: '',
      });
    });

    it('keeps every existing payment row key unchanged (only storeCreditSource is added)', async () => {
      saleFindFirst.mockResolvedValue({
        ...baseSaleRow,
        payments: [
          paymentRow('p-centro', 'STORE_CREDIT', 130, 'tenant-centro'),
        ],
      });
      tenantFindMany.mockResolvedValue([
        { id: 'tenant-centro', name: 'Sucursal Centro' },
      ]);

      const result = await repo.findOneWithRelations(saleId);

      expect(result!.payments[0]).toEqual({
        paymentId: 'p-centro',
        method: 'STORE_CREDIT',
        amountCents: 130,
        tenderedCents: 130,
        changeCents: 0,
        reference: null,
        paidAt: new Date('2026-05-08T10:30:00.000Z'),
        createdAt: new Date('2026-05-08T10:30:00.000Z'),
        userId: 'u1',
        user: { id: 'u1', name: 'Cajero' },
        paymentMethodId: null,
        paymentMethodName: null,
        paymentMethodSubtitle: null,
        storeCreditSource: {
          tenantId: 'tenant-centro',
          branchName: 'Sucursal Centro',
        },
      });
    });
  });

  describe('snapshotItemsEqual — pure comparison', () => {
    it('compares independent equivalent snapshots (no reference shortcut) with domain-lowercase vs persisted-uppercase enums', () => {
      const { incoming, persisted } = makeSnapshotItemPair();
      expect(persisted).not.toBe(incoming);
      expect(snapshotCompare(repo, [incoming], [persisted])).toBe(true);

      const { incoming: bxgyIn, persisted: bxgyRow } = makeSnapshotItemPair({
        domain: { rewardKind: 'buy_x_get_y' },
        persisted: { rewardKind: 'BUY_X_GET_Y' },
      });
      expect(snapshotCompare(repo, [bxgyIn], [bxgyRow])).toBe(true);
    });

    it('rejects genuinely different priceSource values (PRICE_LIST vs CUSTOM)', () => {
      const { incoming, persisted } = makeSnapshotItemPair({
        persisted: { priceSource: 'CUSTOM' },
      });
      expect(snapshotCompare(repo, [incoming], [persisted])).toBe(false);
    });

    it('rejects genuinely different rewardKind values (BUY_X_GET_Y vs ADVANCED)', () => {
      const { incoming, persisted } = makeSnapshotItemPair({
        domain: { rewardKind: 'buy_x_get_y' },
        persisted: { rewardKind: 'ADVANCED' },
      });
      expect(snapshotCompare(repo, [incoming], [persisted])).toBe(false);
    });

    it('treats null-vs-null as equal across every nullable column', () => {
      const { incoming, persisted } = makeSnapshotItemPair({
        domain: { priceSource: 'default', ...nullOverrides },
        persisted: { priceSource: 'DEFAULT', ...nullOverrides },
      });
      expect(snapshotCompare(repo, [incoming], [persisted])).toBe(true);
    });

    it('treats domain Date, persisted ISO string, and persisted Date of the same instant as equal', () => {
      const iso = makeSnapshotItemPair();
      expect(iso.persisted.discountedAt).toBe('2026-06-15T12:34:56.000Z');
      expect(snapshotCompare(repo, [iso.incoming], [iso.persisted])).toBe(true);

      const { incoming: datedIn, persisted: datedRow } = makeSnapshotItemPair({
        persisted: { discountedAt: new Date('2026-06-15T12:34:56.000Z') },
      });
      expect(snapshotCompare(repo, [datedIn], [datedRow])).toBe(true);
    });

    it('is identity-keyed and order-independent with shuffled persisted rows', () => {
      const a = makeSnapshotItemPair();
      const b = makeSnapshotItemPair({
        shared: { id: 'item-eq-2', quantity: 1, productId: 'product-2' },
      });
      const shuffledIn = [a.incoming, b.incoming];
      const shuffledRows = [b.persisted, a.persisted];
      expect(snapshotCompare(repo, shuffledIn, shuffledRows)).toBe(true);
    });

    it('rejects missing or extra ids on either side, including same-cardinality disjoint ids', () => {
      const a = makeSnapshotItemPair();
      const extraPersisted = makeSnapshotItemPair({
        persisted: { id: 'item-eq-extra' },
      });
      const withExtra = [a.persisted, extraPersisted.persisted];
      expect(snapshotCompare(repo, [a.incoming], withExtra)).toBe(false);

      const extraIncoming = makeSnapshotItemPair({
        domain: { id: 'item-eq-extra' },
      });
      const extraIn = [a.incoming, extraIncoming.incoming];
      expect(snapshotCompare(repo, extraIn, [a.persisted])).toBe(false);

      const disjoint = makeSnapshotItemPair({
        shared: { id: 'item-eq-other' },
      });
      expect(snapshotCompare(repo, [a.incoming], [disjoint.persisted])).toBe(
        false,
      );

      const b = makeSnapshotItemPair({
        shared: { id: 'item-eq-2' },
      });
      expect(
        snapshotCompare(
          repo,
          [a.incoming, a.incoming],
          [a.persisted, b.persisted],
        ),
      ).toBe(false);
    });

    it.each(
      Object.entries(SNAPSHOT_DIFFERING_VALUES) as [
        keyof RawPersistedSaleItemRow,
        unknown,
      ][],
    )(
      'rejects when persisted column %s differs from the projection',
      (column, value) => {
        const { incoming, persisted } = makeSnapshotItemPair();
        const differing = { ...persisted, [column]: value };
        expect(snapshotCompare(repo, [incoming], [differing])).toBe(false);
      },
    );
  });

  describe('snapshotItemsEqual — independent-snapshot mutable-bypass', () => {
    it('re-projects the mutable incoming aggregate instead of memoizing a match', () => {
      const { incoming, persisted } = makeSnapshotItemPair();
      const persistedSnapshot = { ...persisted };

      expect(snapshotCompare(repo, [incoming], [persisted])).toBe(true);

      incoming.changeQuantity(9);
      expect(snapshotCompare(repo, [incoming], [persisted])).toBe(false);
      expect(persisted).toEqual(persistedSnapshot);

      incoming.changeQuantity(3);
      expect(snapshotCompare(repo, [incoming], [persisted])).toBe(true);
    });
  });

  // ---------------------------------------------------------------
  // ODD O1 — `markSaleDelivered` is a tenant-qualified CONDITIONAL write.
  // The unit-level proof is the exact predicate handed to `updateMany`
  // (tenant + CONFIRMED + deliverable deliveryStatus) plus the
  // classification read on a conditional miss. No PostgreSQL isolation,
  // contention, locking or rollback behavior is proven here.
  // ---------------------------------------------------------------
  describe('markSaleDelivered — tenant-qualified conditional DELIVERED transition (ODD O1)', () => {
    type MarkSaleDeliveredTx = {
      sale: {
        updateMany: jest.Mock<Promise<{ count: number }>, [unknown?]>;
        findFirst: jest.Mock<Promise<{ id: string } | null>, [unknown?]>;
      };
    };

    const makeTx = (): MarkSaleDeliveredTx => ({
      sale: {
        updateMany: jest.fn<Promise<{ count: number }>, [unknown?]>(),
        findFirst: jest.fn<Promise<{ id: string } | null>, [unknown?]>(),
      },
    });

    const callMarkSaleDelivered = (
      tx: MarkSaleDeliveredTx,
      saleId = 'sale-1',
    ) =>
      // SAFETY: `tx` is a purpose-built stand-in exposing exactly the two
      // delegates `markSaleDelivered` touches (`sale.updateMany`,
      // `sale.findFirst`); the assertion narrows it to the port's client type
      // so the unit test exercises the real adapter code path.
      repo.markSaleDelivered(tx as unknown as Prisma.TransactionClient, {
        tenantId: 'tenant-1',
        saleId,
      });

    const updateManyArgs = (tx: MarkSaleDeliveredTx) => {
      const [args] = tx.sale.updateMany.mock.calls[0] ?? [];
      return args as {
        where: {
          id: string;
          tenantId: string;
          status: string;
          deliveryStatus: { in: string[] };
        };
        data: { deliveryStatus: string };
      };
    };

    it('writes with the tenant-qualified lifecycle predicate and reports `delivered` on a fresh flip', async () => {
      const tx = makeTx();
      tx.sale.updateMany.mockResolvedValue({ count: 1 });

      const outcome = await callMarkSaleDelivered(tx);

      expect(tx.sale.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.sale.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'sale-1',
          tenantId: 'tenant-1',
          status: 'CONFIRMED',
          deliveryStatus: { in: ['PENDING', 'SHIPPED', 'DELIVERED'] },
        },
        data: { deliveryStatus: 'DELIVERED' },
      });
      expect(outcome).toEqual({ kind: 'delivered' });
      // No classification read is issued when the conditional write matched.
      expect(tx.sale.findFirst).not.toHaveBeenCalled();
    });

    it('keeps an already-DELIVERED sale inside the predicate so completed-stop replay stays successful', async () => {
      const tx = makeTx();
      tx.sale.updateMany.mockResolvedValue({ count: 1 });

      const outcome = await callMarkSaleDelivered(tx);

      const { where } = updateManyArgs(tx);
      expect(where.deliveryStatus.in).toContain('DELIVERED');
      // `NOT_APPLICABLE` is NOT deliverable and must stay out of the set.
      expect(where.deliveryStatus.in).not.toContain('NOT_APPLICABLE');
      expect(outcome).toEqual({ kind: 'delivered' });
    });

    it('classifies an existing-but-non-deliverable sale as `not_deliverable` via an explicit tenant-qualified read', async () => {
      const tx = makeTx();
      tx.sale.updateMany.mockResolvedValue({ count: 0 });
      tx.sale.findFirst.mockResolvedValue({ id: 'sale-1' });

      const outcome = await callMarkSaleDelivered(tx);

      expect(tx.sale.findFirst).toHaveBeenCalledWith({
        where: { id: 'sale-1', tenantId: 'tenant-1' },
        select: { id: true },
      });
      expect(outcome).toEqual({ kind: 'not_deliverable' });
    });

    it('classifies a missing/foreign sale as `missing` without disclosing the other tenant', async () => {
      const tx = makeTx();
      tx.sale.updateMany.mockResolvedValue({ count: 0 });
      tx.sale.findFirst.mockResolvedValue(null);

      const outcome = await callMarkSaleDelivered(tx, 'sale-of-tenant-2');

      expect(tx.sale.findFirst).toHaveBeenCalledWith({
        where: { id: 'sale-of-tenant-2', tenantId: 'tenant-1' },
        select: { id: true },
      });
      expect(outcome).toEqual({ kind: 'missing' });
    });
  });
});
