import { createHash } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import { Customer } from '../../customers/domain/customer.entity';
import type { ICustomerRepository } from '../../customers/domain/customer.repository';
import type { IPublicCatalogRepository } from '../../public-catalog/application/ports/public-catalog.repository';
import type {
  ProductDetailWithIncludes,
  ProductWithIncludes,
} from '../../public-catalog/application/mappers/public-product.mapper';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { IEvaluateCartPromotionsUseCase } from '../../promotions/application/ports/evaluate-cart-promotions.port';
import type { SalesService } from '../../sales/sales.service';
import type { ISaleRepository } from '../../sales/domain/sale.repository';
import {
  ChatbotApiService,
  computeRegisterBotSaleRequestHash,
} from './chatbot-api.service';

type MockCustomerAddress = {
  id: string;
  label?: string | null;
  street?: string;
  exteriorNumber?: string | null;
  interiorNumber?: string | null;
  zipCode?: string | null;
  neighborhood?: string | null;
  municipality?: string | null;
  city?: string | null;
  state?: string | null;
  visualReferences?: string | null;
  carrierPhone?: string | null;
};

type MockSaleRecord = {
  id: string;
  folio: string | null;
  status: string;
  paymentStatus: string | null;
  deliveryStatus: string;
  channel: string;
  totalCents: number;
  paidCents: number;
  debtCents: number;
  confirmedAt: Date | null;
  customerId: string | null;
  items: Array<{
    productId: string;
    variantId: string | null;
    productName: string;
    variantName: string | null;
    quantity: number;
    unitPriceCents: number;
    // customer-pets / T2: pet columns of the line and the joined current status.
    petId?: string | null;
    petNameSnapshot?: string | null;
    petSpeciesSnapshot?: 'DOG' | 'CAT' | 'OTHER' | null;
    pet?: { status: 'ACTIVE' | 'ARCHIVED' } | null;
  }>;
  payments: Array<{
    method: string;
    amountCents: number;
    reference: string | null;
  }>;
  shippingAddress: { street: string; zipCode: string | null } | null;
};

type MockIdempotencyRecord = {
  id: string;
  status: string;
  responseJson: unknown;
  saleId: string | null;
};

type MockPaymentDetail = {
  id: string;
  tenantId: string;
  bankName: string;
  beneficiary: string;
  clabe: string;
  accountNumber: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

type MockTenantClient = {
  customerAddress: {
    findFirst: jest.Mock<Promise<MockCustomerAddress | null>, [unknown?]>;
    create: jest.Mock<Promise<{ id: string }>, [unknown?]>;
    update: jest.Mock<Promise<{ id: string }>, [unknown?]>;
  };
  saleIdempotency: {
    findUnique: jest.Mock<Promise<MockIdempotencyRecord | null>, [unknown?]>;
    upsert: jest.Mock<Promise<MockIdempotencyRecord>, [unknown?]>;
    update: jest.Mock<Promise<MockIdempotencyRecord>, [unknown?]>;
  };
  sale: {
    create: jest.Mock<Promise<MockSaleRecord>, [unknown?]>;
    findUnique: jest.Mock<Promise<MockSaleRecord | null>, [unknown?]>;
    update: jest.Mock<Promise<MockSaleRecord>, [unknown?]>;
    updateMany: jest.Mock<Promise<{ count: number }>, [unknown?]>;
    findMany: jest.Mock<Promise<MockSaleRecord[]>, [unknown?]>;
    findFirst: jest.Mock<
      Promise<{ userId: string; stockMode: string } | null>,
      [unknown?]
    >;
  };
  receiptEvidence: {
    create: jest.Mock<Promise<{ id: string; status: string }>, [unknown?]>;
  };
  // Q1 / WU1 — PaymentDetail read for the bot endpoint.
  paymentDetail: {
    findFirst: jest.Mock<Promise<MockPaymentDetail | null>, [unknown?]>;
  };
  // Lots read for the bot catalog's sellable stock.
  lot: {
    findMany: jest.Mock<Promise<MockLot[]>, [unknown?]>;
  };
  // customer-pets / T2: ACTIVE pets of by-phone and the `?petId=` ownership check.
  customerPet: {
    findMany: jest.Mock<Promise<MockPetRow[]>, [unknown?]>;
    findFirst: jest.Mock<Promise<{ id: string } | null>, [unknown?]>;
  };
  // bot-sale-cancel / T4: the store credit balance of by-phone.
  customer: {
    findFirst: jest.Mock<
      Promise<{ storeCreditBalanceCents: number } | null>,
      [unknown?]
    >;
  };
};

type MockPetRow = Record<string, unknown>;

type MockLot = { productId: string; quantity: number; expirationDate: Date };

type MockTenantPrisma = {
  getClient: jest.Mock<MockTenantClient, []>;
  getTenantId: jest.Mock<string, []>;
  runInTransaction: jest.Mock<Promise<unknown>, [() => Promise<unknown>]>;
};

type CreateAddressCall = {
  data: {
    tenantId: string;
    label: string | null;
    street: string;
    zipCode: string | null;
    visualReferences: string | null;
    carrierPhone: string | null;
  };
};

type UpdateAddressCall = {
  where: { id: string };
  data: { label: string | null; visualReferences: string | null };
};

/**
 * ODD O1 — in-memory stand-in for `sale.updateMany`. Evaluates the service's
 * conditional predicate against a single row fixture and applies `data` ONLY
 * when the predicate matches, so the spec observes the write predicate's real
 * semantics (tenant + lifecycle/payment/channel guards) instead of stubbing
 * `count` blindly.
 *
 * This is NOT a PostgreSQL proof: no isolation level, contention, lock
 * ordering, or rollback behavior is exercised.
 */
function conditionalSaleUpdate(row: Record<string, unknown> | null): jest.Mock {
  return jest.fn(
    (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      const matches = row !== null && matchesSaleWhere(row, args.where);
      if (matches) {
        Object.assign(row, args.data);
      }
      return Promise.resolve({ count: matches ? 1 : 0 });
    },
  );
}

function matchesSaleWhere(
  row: Record<string, unknown>,
  where: Record<string, unknown>,
): boolean {
  return Object.entries(where).every(([field, expected]) => {
    const actual = row[field];
    if (expected === null || typeof expected !== 'object') {
      return actual === expected;
    }
    const filter = expected as { not?: unknown; in?: unknown[] };
    if (filter.not !== undefined) return actual !== filter.not;
    if (filter.in !== undefined) return filter.in.includes(actual);
    return false;
  });
}

function makeCatalogProduct(
  overrides: Partial<ProductWithIncludes> = {},
): ProductWithIncludes {
  return {
    id: 'prod-1',
    name: 'Royal Canin Mini Adult',
    description: 'Dry food for small dogs',
    hasVariants: true,
    useStock: true,
    quantity: 12,
    minQuantity: 3,
    hidePriceInOnlineCatalog: false,
    requiresPrescription: false,
    category: { id: 'cat-1', name: 'Food' },
    brand: { name: 'Royal Canin' },
    images: [{ url: 'https://cdn.example.com/main.jpg' }],
    priceLists: [{ priceCents: 259900 }],
    variants: [
      {
        id: 'var-1',
        name: '3 kg',
        option: 'Weight',
        value: '3kg',
        quantity: 2,
        minQuantity: 2,
        variantPrices: [{ priceCents: 249900 }],
      },
      {
        id: 'var-2',
        name: '8 kg',
        option: 'Weight',
        value: '8kg',
        quantity: 7,
        minQuantity: 2,
        variantPrices: [{ priceCents: 499900 }],
      },
    ],
    ...overrides,
  };
}

function makeDetailProduct(
  overrides: Partial<ProductDetailWithIncludes> = {},
): ProductDetailWithIncludes {
  return {
    id: 'prod-1',
    name: 'Royal Canin Mini Adult',
    description: 'Dry food for small dogs',
    hasVariants: true,
    useStock: true,
    quantity: 0,
    minQuantity: 0,
    hidePriceInOnlineCatalog: false,
    requiresPrescription: false,
    category: { id: 'cat-1', name: 'Food' },
    brand: { name: 'Royal Canin' },
    images: [
      { id: 'img-1', url: 'https://cdn.example.com/main.jpg', isMain: true },
    ],
    priceLists: [{ priceCents: 259900 }],
    variants: [
      {
        id: 'var-1',
        name: '3 kg',
        option: 'Weight',
        value: '3kg',
        quantity: 0,
        minQuantity: 1,
        images: [{ url: 'https://cdn.example.com/var-1.jpg' }],
        variantPrices: [{ priceCents: 249900 }],
      },
    ],
    ...overrides,
  };
}

describe('ChatbotApiService checkout context (business-data read-only)', () => {
  const customerId = '11111111-1111-4111-8111-111111111111';
  const addressId = '22222222-2222-4222-8222-222222222222';
  const secondAddressId = '33333333-3333-4333-8333-333333333333';
  const phone = { phoneCountryCode: '52', phone: '5512345678' };
  const selectCustomer = { id: true, firstName: true, lastName: true };
  const selectAddress = {
    id: true,
    updatedAt: true,
    label: true,
    street: true,
    exteriorNumber: true,
    interiorNumber: true,
    zipCode: true,
    neighborhood: true,
    municipality: true,
    city: true,
    state: true,
    visualReferences: true,
    carrierPhone: true,
  };
  const address = {
    id: addressId,
    tenantId: 'tenant-1',
    customerId,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-10-12T00:00:00Z'),
    street: 'Saved street',
    label: null,
    exteriorNumber: null,
    interiorNumber: null,
    zipCode: null,
    neighborhood: null,
    municipality: null,
    city: null,
    state: null,
    visualReferences: null,
    carrierPhone: null,
    latitude: 19,
    longitude: -99,
  };
  let client: {
    customer: {
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      upsert: jest.Mock;
    };
    customerAddress: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
  };
  let mutations: jest.Mock[];
  let lookup: (input: {
    phoneCountryCode: string;
    phone: string;
    limit?: number;
    afterAddressId?: string;
  }) => Promise<unknown>;
  let stored: unknown;

  beforeEach(() => {
    client = {
      customer: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: customerId,
            firstName: 'Ada',
            lastName: null,
            rfc: 'private',
          },
        ]),
        create: jest.fn(),
        update: jest.fn(),
        upsert: jest.fn(),
      },
      customerAddress: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: addressId, createdAt: address.createdAt }),
        findMany: jest.fn().mockResolvedValue([address]),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    const saveCustomer = jest.fn();
    const confirmBotSale = jest.fn();
    const evaluateCart = jest.fn();
    const acquire = jest.fn();
    const stamp = jest.fn();
    mutations = [
      client.customer.create,
      client.customer.update,
      client.customer.upsert,
      client.customerAddress.create,
      client.customerAddress.update,
      client.customerAddress.delete,
      saveCustomer,
      confirmBotSale,
      evaluateCart,
      acquire,
      stamp,
    ];
    const service = new ChatbotApiService(
      {} as never,
      { save: saveCustomer } as never,
      { execute: evaluateCart } as never,
      { confirmBotSale } as never,
      {
        acquireSaleRegistrationIdempotency: acquire,
        markSaleRegistrationIdempotencySucceeded: stamp,
      } as never,
      { getTenantId: () => 'tenant-1', getClient: () => client } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    lookup = (input) => service.getCheckoutContext(input);
    stored = structuredClone(address);
  });

  afterEach(() => {
    for (const mutation of mutations) expect(mutation).not.toHaveBeenCalled();
    expect(address).toEqual(stored);
  });

  it.each([
    ['not_found', []],
    ['ambiguous', [{ id: customerId }, { id: 'duplicate' }]],
  ] as const)(
    'returns %s without address reads or duplicate identities',
    async (status, matches) => {
      client.customer.findMany.mockResolvedValue(matches);
      await expect(lookup(phone)).resolves.toEqual({
        status,
        customer: null,
        addresses: [],
        nextAfterAddressId: null,
      });
      expect(client.customer.findMany.mock.calls).toEqual([
        [
          {
            where: { tenantId: 'tenant-1', ...phone },
            take: 2,
            select: selectCustomer,
          },
        ],
      ]);
      expect(client.customerAddress.findFirst).not.toHaveBeenCalled();
      expect(client.customerAddress.findMany).not.toHaveBeenCalled();
    },
  );

  it('returns exact unique customer and nullable address projection without private fields', async () => {
    await expect(lookup(phone)).resolves.toEqual({
      status: 'unique',
      customer: { customerId, firstName: 'Ada', lastName: null },
      addresses: [
        {
          id: addressId,
          version: '2026-10-12T00:00:00.000Z',
          street: 'Saved street',
          label: null,
          exteriorNumber: null,
          interiorNumber: null,
          zipCode: null,
          neighborhood: null,
          municipality: null,
          city: null,
          state: null,
          visualReferences: null,
          carrierPhone: null,
        },
      ],
      nextAfterAddressId: null,
    });
    expect(client.customerAddress.findMany.mock.calls).toEqual([
      [
        {
          where: { tenantId: 'tenant-1', customerId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 11,
          select: selectAddress,
        },
      ],
    ]);
  });

  it('distinguishes unique customer with no saved address from absence', async () => {
    client.customerAddress.findMany.mockResolvedValue([]);
    await expect(lookup(phone)).resolves.toEqual({
      status: 'unique',
      customer: { customerId, firstName: 'Ada', lastName: null },
      addresses: [],
      nextAfterAddressId: null,
    });
  });

  it('reads limit+1 and emits only limit and last emitted cursor (same-createdAt tie)', async () => {
    client.customerAddress.findMany.mockResolvedValue([
      address,
      { ...address, id: secondAddressId },
    ]);
    const result = (await lookup({ ...phone, limit: 1 })) as {
      addresses: unknown[];
      nextAfterAddressId: string;
    };
    expect(result.addresses).toHaveLength(1);
    expect(result.nextAfterAddressId).toBe(addressId);
    expect(client.customerAddress.findMany.mock.calls[0]).toEqual([
      {
        where: { tenantId: 'tenant-1', customerId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 2,
        select: selectAddress,
      },
    ]);
  });

  it('binds cursor lookup and stable keyset to tenant/customer without offset paging', async () => {
    client.customerAddress.findMany.mockResolvedValue([
      { ...address, id: secondAddressId },
    ]);
    const result = (await lookup({
      ...phone,
      limit: 1,
      afterAddressId: addressId,
    })) as { addresses: Array<{ id: string }>; nextAfterAddressId: null };
    expect(result.addresses.map((item) => item.id)).toEqual([secondAddressId]);
    expect(result.nextAfterAddressId).toBeNull();
    expect(client.customerAddress.findFirst.mock.calls).toEqual([
      [
        {
          where: { id: addressId, tenantId: 'tenant-1', customerId },
          select: { id: true, createdAt: true },
        },
      ],
    ]);
    expect(client.customerAddress.findMany.mock.calls).toEqual([
      [
        {
          where: {
            tenantId: 'tenant-1',
            customerId,
            OR: [
              { createdAt: { gt: address.createdAt } },
              { createdAt: address.createdAt, id: { gt: addressId } },
            ],
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 2,
          select: selectAddress,
        },
      ],
    ]);
  });

  it.each(['missing', 'foreign-tenant', 'foreign-customer'])(
    'rejects %s cursor uniformly, never querying the address page',
    async () => {
      // An explicitly scoped database lookup returns null for all these cases.
      client.customerAddress.findFirst.mockResolvedValue(null);
      await expect(
        lookup({ ...phone, afterAddressId: addressId }),
      ).rejects.toMatchObject({
        response: {
          statusCode: 400,
          error: 'INVALID_ADDRESS_CURSOR',
          message: 'INVALID_ADDRESS_CURSOR',
        },
      });
      expect(client.customerAddress.findFirst.mock.calls[0]).toEqual([
        {
          where: { id: addressId, tenantId: 'tenant-1', customerId },
          select: { id: true, createdAt: true },
        },
      ]);
      expect(client.customerAddress.findMany).not.toHaveBeenCalled();
    },
  );

  it('preserves populated saved values and freshness without truncating or normalizing', async () => {
    client.customerAddress.findMany.mockResolvedValue([
      {
        ...address,
        label: 'Home',
        exteriorNumber: '2A',
        interiorNumber: '3',
        zipCode: '01234',
        neighborhood: 'Centro',
        municipality: 'Test',
        city: 'CDMX',
        state: 'Ciudad de México',
        visualReferences: '  Saved references  ',
        carrierPhone: '+52 5512345678',
      },
    ]);
    const result = (await lookup(phone)) as { addresses: unknown[] };
    expect(result.addresses[0]).toEqual({
      id: addressId,
      version: '2026-10-12T00:00:00.000Z',
      street: 'Saved street',
      label: 'Home',
      exteriorNumber: '2A',
      interiorNumber: '3',
      zipCode: '01234',
      neighborhood: 'Centro',
      municipality: 'Test',
      city: 'CDMX',
      state: 'Ciudad de México',
      visualReferences: '  Saved references  ',
      carrierPhone: '+52 5512345678',
    });
  });

  it.each(['customer', 'address', 'cursor'])(
    'propagates %s read failure rather than treating it as not_found',
    async (stage) => {
      const failure = new Error('read unavailable');
      const input = {
        ...phone,
        ...(stage === 'cursor' ? { afterAddressId: addressId } : {}),
      };
      if (stage === 'customer')
        client.customer.findMany.mockRejectedValue(failure);
      if (stage === 'address')
        client.customerAddress.findMany.mockRejectedValue(failure);
      if (stage === 'cursor')
        client.customerAddress.findFirst.mockRejectedValue(failure);
      await expect(lookup(input)).rejects.toBe(failure);
    },
  );
});

describe('ChatbotApiService', () => {
  let repository: jest.Mocked<IPublicCatalogRepository>;
  let customerRepository: jest.Mocked<ICustomerRepository>;
  let evaluateCartPromotionsUseCase: jest.Mocked<IEvaluateCartPromotionsUseCase>;
  let salesService: jest.Mocked<
    Pick<
      SalesService,
      | 'confirmBotSale'
      | 'previewBotPricing'
      | 'cancelSaleForBot'
      | 'convertStockReservation'
    >
  >;
  // Q3 / WU2 — mock the atomic idempotency port so `registerBotSale` can
  // exercise the four outcomes (acquired / replay / conflict / in_flight)
  // without touching Prisma. Only the two new methods are stubbed here
  // because the bot path no longer calls `prisma.saleIdempotency.*`
  // directly (delegated to the repo port).
  let saleRepository: {
    acquireSaleRegistrationIdempotency: jest.Mock<
      ReturnType<ISaleRepository['acquireSaleRegistrationIdempotency']>,
      Parameters<ISaleRepository['acquireSaleRegistrationIdempotency']>
    >;
    markSaleRegistrationIdempotencySucceeded: jest.Mock<
      ReturnType<ISaleRepository['markSaleRegistrationIdempotencySucceeded']>,
      Parameters<ISaleRepository['markSaleRegistrationIdempotencySucceeded']>
    >;
  };
  let tenantPrisma: MockTenantPrisma;
  let shippingConfig: { get: jest.Mock };
  let service: ChatbotApiService;

  beforeEach(() => {
    repository = {
      findActiveBranches: jest.fn(),
      listTenantPublicPriceContexts: jest.fn(),
      findProducts: jest.fn(),
      findCategoryFacets: jest.fn(),
      findProductById: jest.fn(),
      resolveTenantCatalogContext: jest.fn(),
      findPublicCartCandidates: jest.fn(),
    };
    customerRepository = {
      findById: jest.fn(),
      findByPhone: jest.fn(),
      findAll: jest.fn(),
      save: jest.fn(),
      delete: jest.fn(),
    };
    evaluateCartPromotionsUseCase = {
      execute: jest.fn(),
    };
    salesService = {
      confirmBotSale: jest.fn(),
      previewBotPricing: jest.fn(),
      cancelSaleForBot: jest.fn(),
      convertStockReservation: jest.fn().mockResolvedValue(undefined),
    };
    saleRepository = {
      acquireSaleRegistrationIdempotency: jest.fn<
        ReturnType<ISaleRepository['acquireSaleRegistrationIdempotency']>,
        Parameters<ISaleRepository['acquireSaleRegistrationIdempotency']>
      >(),
      markSaleRegistrationIdempotencySucceeded: jest
        .fn<
          ReturnType<
            ISaleRepository['markSaleRegistrationIdempotencySucceeded']
          >,
          Parameters<
            ISaleRepository['markSaleRegistrationIdempotencySucceeded']
          >
        >()
        .mockResolvedValue(undefined),
    };
    const tenantClient: MockTenantClient = {
      customerAddress: {
        findFirst: jest.fn<Promise<MockCustomerAddress | null>, [unknown?]>(),
        create: jest.fn<Promise<{ id: string }>, [unknown?]>(),
        update: jest.fn<Promise<{ id: string }>, [unknown?]>(),
      },
      saleIdempotency: {
        findUnique: jest.fn<
          Promise<MockIdempotencyRecord | null>,
          [unknown?]
        >(),
        upsert: jest.fn<Promise<MockIdempotencyRecord>, [unknown?]>(),
        update: jest.fn<Promise<MockIdempotencyRecord>, [unknown?]>(),
      },
      sale: {
        create: jest.fn<Promise<MockSaleRecord>, [unknown?]>(),
        findUnique: jest.fn<Promise<MockSaleRecord | null>, [unknown?]>(),
        update: jest.fn<Promise<MockSaleRecord>, [unknown?]>(),
        updateMany: jest.fn<Promise<{ count: number }>, [unknown?]>(),
        findMany: jest.fn<Promise<MockSaleRecord[]>, [unknown?]>(),
        // reserved-stock / T1 — the stock mode read after the SHIPPED write.
        findFirst: jest
          .fn<
            Promise<{ userId: string; stockMode: string } | null>,
            [unknown?]
          >()
          .mockResolvedValue({ userId: 'cashier-1', stockMode: 'AT_SALE' }),
      },
      receiptEvidence: {
        create: jest.fn<Promise<{ id: string; status: string }>, [unknown?]>(),
      },
      // Q1 / WU1 — PaymentDetail read for the bot endpoint.
      paymentDetail: {
        findFirst: jest.fn<Promise<MockPaymentDetail | null>, [unknown?]>(),
      },
      lot: {
        findMany: jest
          .fn<Promise<MockLot[]>, [unknown?]>()
          .mockResolvedValue([]),
      },
      customerPet: {
        findMany: jest.fn<Promise<MockPetRow[]>, [unknown?]>(),
        findFirst: jest.fn<Promise<{ id: string } | null>, [unknown?]>(),
      },
      customer: {
        findFirst: jest
          .fn<Promise<{ storeCreditBalanceCents: number } | null>, [unknown?]>()
          .mockResolvedValue({ storeCreditBalanceCents: 0 }),
      },
    };
    tenantPrisma = {
      getClient: jest.fn<MockTenantClient, []>(() => tenantClient),
      getTenantId: jest.fn<string, []>(() => 'tenant-1'),
      runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
    };
    shippingConfig = { get: jest.fn().mockReturnValue(undefined) };
    service = new ChatbotApiService(
      repository,
      customerRepository,
      evaluateCartPromotionsUseCase,
      salesService as unknown as SalesService,
      saleRepository as never,
      tenantPrisma as unknown as TenantPrismaService,
      shippingConfig as never,
      {} as never,
      {} as never,
    );
  });

  it('returns safe catalog projections with promotion placeholder, stock summary, and package data', async () => {
    repository.findProducts.mockResolvedValue({
      items: [makeCatalogProduct()],
      total: 1,
    });

    const result = await service.searchCatalog({ q: 'royal', limit: 5 });

    expect(repository.findProducts.mock.calls).toEqual([
      [
        {
          q: 'royal',
          chatbotMgSpacing: true,
          chatbotTokenSearch: true,
          sort: 'relevance',
          page: 1,
          limit: 5,
        },
      ],
    ]);
    expect(result).toEqual([
      {
        productId: 'prod-1',
        name: 'Royal Canin Mini Adult',
        brand: 'Royal Canin',
        category: { id: 'cat-1', name: 'Food' },
        imageUrl: 'https://cdn.example.com/main.jpg',
        description: 'Dry food for small dogs',
        price: {
          priceCents: 259900,
          fromPriceCents: 249900,
          promoPriceCents: null,
          promotionEvaluationStatus: 'needs_human_review',
        },
        stock: {
          status: 'available',
          // Variant product (T3 / S6): sum of the variants (2 + 7), not the raw 12.
          quantity: 9,
        },
        packageInfo: {
          weightGrams: null,
          dimensions: null,
        },
        variants: [
          {
            variantId: 'var-1',
            name: '3 kg',
            option: 'Weight',
            value: '3kg',
            // multi-axis-variants T3 — additive; no axis rows → [].
            options: [],
            priceCents: 249900,
            stock: { status: 'low_stock', quantity: 2 },
          },
          {
            variantId: 'var-2',
            name: '8 kg',
            option: 'Weight',
            value: '8kg',
            options: [],
            priceCents: 499900,
            stock: { status: 'available', quantity: 7 },
          },
        ],
      },
    ]);
    expect(result[0]).not.toHaveProperty('tenantId');
    expect(result[0]).not.toHaveProperty('purchaseNetCostCents');
    expect(result[0]).not.toHaveProperty('purchaseGrossCostCents');
  });

  it('opts in with the full trimmed query and retains zero-stock search results', async () => {
    repository.findProducts.mockResolvedValue({
      items: [
        makeCatalogProduct({
          name: 'Ibuprofeno de 400mg',
          hasVariants: false,
          quantity: 0,
          variants: [],
        }),
      ],
      total: 1,
    });

    const result = await service.searchCatalog({ q: ' ibuprofeno de 400 mg ' });

    expect(repository.findProducts.mock.calls).toEqual([
      [
        {
          q: 'ibuprofeno de 400 mg',
          chatbotMgSpacing: true,
          chatbotTokenSearch: true,
          sort: 'relevance',
          page: 1,
          limit: 10,
        },
      ],
    ]);
    expect(result[0]).toMatchObject({
      name: 'Ibuprofeno de 400mg',
      stock: { status: 'out_of_stock', quantity: 0 },
      price: { priceCents: 259900 },
    });
  });

  it('adds the additive match field per item only when the repository reports matches', async () => {
    repository.findProducts.mockResolvedValue({
      items: [
        makeCatalogProduct({ id: 'prod-a' }),
        makeCatalogProduct({ id: 'prod-b' }),
      ],
      total: 2,
      matches: new Map([
        ['prod-a', 'all'],
        ['prod-b', 'partial'],
      ]),
    });

    const result = await service.searchCatalog({ q: 'tiene croquetas' });

    expect(result.map((r) => [r.productId, r.match])).toEqual([
      ['prod-a', 'all'],
      ['prod-b', 'partial'],
    ]);
    const { match: _match, ...rest } = result[0];
    expect(rest).toEqual(
      expect.objectContaining({
        productId: 'prod-a',
        name: 'Royal Canin Mini Adult',
      }),
    );
  });

  it('omits the match field when the repository reports no matches (blank q)', async () => {
    repository.findProducts.mockResolvedValue({
      items: [makeCatalogProduct()],
      total: 1,
    });

    const result = await service.searchCatalog({ q: '   ' });

    expect(result[0]).not.toHaveProperty('match');
  });

  it('returns an empty array when no catalog items match the search', async () => {
    repository.findProducts.mockResolvedValue({ items: [], total: 0 });

    await expect(
      service.searchCatalog({ q: 'missing', limit: 10 }),
    ).resolves.toEqual([]);
  });

  it('returns out_of_stock with quantity 0 for zero-stock products', async () => {
    repository.findProductById.mockResolvedValue(
      makeDetailProduct({
        hasVariants: false,
        quantity: 0,
        minQuantity: 1,
        variants: [],
      }),
    );

    await expect(service.checkStock('prod-1')).resolves.toEqual({
      productId: 'prod-1',
      name: 'Royal Canin Mini Adult',
      category: { id: 'cat-1', name: 'Food' },
      stock: { status: 'out_of_stock', quantity: 0 },
      variants: [],
    });
  });

  it('returns not_managed stock when the product does not use stock tracking', async () => {
    repository.findProductById.mockResolvedValue(
      makeDetailProduct({
        useStock: false,
        quantity: 0,
        variants: [
          {
            id: 'var-1',
            name: '3 kg',
            option: 'Weight',
            value: '3kg',
            quantity: 0,
            minQuantity: 1,
            images: [],
            variantPrices: [{ priceCents: 249900 }],
          },
        ],
      }),
    );

    await expect(service.checkStock('prod-1')).resolves.toEqual({
      productId: 'prod-1',
      name: 'Royal Canin Mini Adult',
      category: { id: 'cat-1', name: 'Food' },
      stock: { status: 'not_managed', quantity: null },
      variants: [
        {
          variantId: 'var-1',
          name: '3 kg',
          option: 'Weight',
          value: '3kg',
          // multi-axis-variants T3 — additive; no axis rows → [].
          options: [],
          stock: { status: 'not_managed', quantity: null },
        },
      ],
    });
  });

  it('throws not found when the product does not exist in branch scope', async () => {
    repository.findProductById.mockResolvedValue(null);

    await expect(service.checkStock('missing-product')).rejects.toThrow(
      NotFoundException,
    );
  });

  describe('sellable stock (expired lots excluded)', () => {
    // Far past/future dates keep these independent of the business clock;
    // the calendar-date boundary is covered by the fefo-allocator spec.
    const expiredLot = (productId: string, quantity: number): MockLot => ({
      productId,
      quantity,
      expirationDate: new Date('2000-01-01T00:00:00.000Z'),
    });
    const freshLot = (productId: string, quantity: number): MockLot => ({
      productId,
      quantity,
      expirationDate: new Date('2999-12-31T00:00:00.000Z'),
    });
    const lotFindMany = () => tenantPrisma.getClient().lot.findMany;

    it('search reports quantity minus expired lots for a lots product', async () => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            hasVariants: false,
            quantity: 10,
            minQuantity: 3,
            variants: [],
          }),
        ],
        total: 1,
      });
      lotFindMany().mockResolvedValue([
        expiredLot('prod-1', 4),
        freshLot('prod-1', 3),
      ]);

      const [item] = await service.searchCatalog({ q: 'royal' });

      expect(item.stock).toEqual({ status: 'available', quantity: 6 });
      expect(lotFindMany().mock.calls).toEqual([
        [
          {
            where: {
              tenantId: 'tenant-1',
              productId: { in: ['prod-1'] },
              quantity: { gt: 0 },
            },
            select: { productId: true, quantity: true, expirationDate: true },
          },
        ],
      ]);
    });

    it('search derives low_stock from the sellable quantity', async () => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            hasVariants: false,
            quantity: 10,
            minQuantity: 3,
            variants: [],
          }),
        ],
        total: 1,
      });
      lotFindMany().mockResolvedValue([expiredLot('prod-1', 7)]);

      const [item] = await service.searchCatalog({ q: 'royal' });

      expect(item.stock).toEqual({ status: 'low_stock', quantity: 3 });
    });

    it('search attributes expired lots to their own product only', async () => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            id: 'prod-a',
            hasVariants: false,
            quantity: 8,
            minQuantity: 1,
            variants: [],
          }),
          makeCatalogProduct({
            id: 'prod-b',
            hasVariants: false,
            quantity: 8,
            minQuantity: 1,
            variants: [],
          }),
        ],
        total: 2,
      });
      lotFindMany().mockResolvedValue([
        expiredLot('prod-a', 8),
        freshLot('prod-b', 8),
      ]);

      const items = await service.searchCatalog({ q: 'royal' });

      expect(items.map((item) => item.stock)).toEqual([
        { status: 'out_of_stock', quantity: 0 },
        { status: 'available', quantity: 8 },
      ]);
    });

    it('stock check reports out_of_stock when only expired stock remains', async () => {
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          hasVariants: false,
          quantity: 5,
          minQuantity: 1,
          variants: [],
        }),
      );
      lotFindMany().mockResolvedValue([expiredLot('prod-1', 5)]);

      await expect(service.checkStock('prod-1')).resolves.toEqual({
        productId: 'prod-1',
        name: 'Royal Canin Mini Adult',
        category: { id: 'cat-1', name: 'Food' },
        stock: { status: 'out_of_stock', quantity: 0 },
        variants: [],
      });
    });

    it('stock check never reports a negative sellable quantity', async () => {
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          hasVariants: false,
          quantity: 2,
          minQuantity: 1,
          variants: [],
        }),
      );
      lotFindMany().mockResolvedValue([expiredLot('prod-1', 5)]);

      const result = await service.checkStock('prod-1');

      expect(result.stock).toEqual({ status: 'out_of_stock', quantity: 0 });
    });

    it('stock check keeps the quantity of a product without lots', async () => {
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          hasVariants: false,
          quantity: 8,
          minQuantity: 2,
          variants: [],
        }),
      );

      const result = await service.checkStock('prod-1');

      expect(result.stock).toEqual({ status: 'available', quantity: 8 });
    });

    it('leaves variant products unchanged without reading lots', async () => {
      repository.findProducts.mockResolvedValue({
        items: [makeCatalogProduct()],
        total: 1,
      });

      const [item] = await service.searchCatalog({ q: 'royal' });

      expect(item.stock).toEqual({ status: 'available', quantity: 9 });
      expect(item.variants.map((variant) => variant.stock)).toEqual([
        { status: 'low_stock', quantity: 2 },
        { status: 'available', quantity: 7 },
      ]);
      expect(lotFindMany()).not.toHaveBeenCalled();
    });

    it('keeps not_managed stock for products that do not use stock', async () => {
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          useStock: false,
          hasVariants: false,
          quantity: 5,
          variants: [],
        }),
      );

      const result = await service.checkStock('prod-1');

      expect(result.stock).toEqual({ status: 'not_managed', quantity: null });
      expect(lotFindMany()).not.toHaveBeenCalled();
    });
  });

  describe('product-level stock of a product with variants (T3 / S6)', () => {
    type Variants = ProductDetailWithIncludes['variants'];
    const variant = (
      id: string,
      quantity: number,
      minQuantity: number,
    ): Variants[number] => ({
      id,
      name: id,
      option: 'Weight',
      value: id,
      quantity,
      minQuantity,
      images: [],
      variantPrices: [{ priceCents: 1000 }],
    });
    const searchVariants = (variants: Variants) =>
      variants.map((v) => ({
        id: v.id,
        name: v.name,
        option: v.option,
        value: v.value,
        quantity: v.quantity,
        minQuantity: v.minQuantity,
        variantPrices: v.variantPrices,
      }));

    // Same visible variants and a deliberately misleading raw product.quantity
    // for both endpoints, so only the variants can explain the answer.
    const stockOf = async (
      variants: Variants,
      product: { quantity: number; minQuantity: number } = {
        quantity: 999,
        minQuantity: 0,
      },
    ) => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            ...product,
            variants: searchVariants(variants),
          }),
        ],
        total: 1,
      });
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({ ...product, variants }),
      );
      const [searched] = await service.searchCatalog({ q: 'royal' });
      const checked = await service.checkStock('prod-1');
      return {
        search: searched.stock,
        check: checked.stock,
        checked,
        searched,
      };
    };

    it('mixed variants: best status and the sum of their quantities, in both endpoints', async () => {
      const { search, check } = await stockOf([
        variant('v-out', 0, 1),
        variant('v-low', 2, 2),
        variant('v-ok', 7, 2),
      ]);

      expect(search).toEqual({ status: 'available', quantity: 9 });
      expect(check).toEqual(search);
    });

    it('low_stock is the best status when no variant is available', async () => {
      const { search, check } = await stockOf([
        variant('v-out', 0, 1),
        variant('v-low-a', 1, 2),
        variant('v-low-b', 2, 2),
      ]);

      expect(search).toEqual({ status: 'low_stock', quantity: 3 });
      expect(check).toEqual(search);
    });

    it('all variants out of stock: out_of_stock with quantity 0', async () => {
      const { search, check } = await stockOf([
        variant('v-a', 0, 1),
        variant('v-b', 0, 1),
      ]);

      expect(search).toEqual({ status: 'out_of_stock', quantity: 0 });
      expect(check).toEqual(search);
    });

    it('clamps a negative variant quantity to 0 in the sum', async () => {
      const { search, check } = await stockOf([
        variant('v-neg', -4, 1),
        variant('v-ok', 7, 2),
      ]);

      expect(search).toEqual({ status: 'available', quantity: 7 });
      expect(check).toEqual(search);
    });

    it('never reports the raw product.quantity, even when it is 0 or large', async () => {
      const zeroRaw = await stockOf([variant('v-ok', 5, 1)], {
        quantity: 0,
        minQuantity: 0,
      });
      expect(zeroRaw.search).toEqual({ status: 'available', quantity: 5 });
      expect(zeroRaw.check).toEqual(zeroRaw.search);

      const bigRaw = await stockOf([variant('v-out', 0, 1)], {
        quantity: 500,
        minQuantity: 0,
      });
      expect(bigRaw.search).toEqual({ status: 'out_of_stock', quantity: 0 });
      expect(bigRaw.check).toEqual(bigRaw.search);
    });

    it('keeps the per-variant entries exactly as before', async () => {
      const { searched, checked } = await stockOf([
        variant('v-neg', -4, 1),
        variant('v-ok', 7, 2),
      ]);

      expect(searched.variants.map((v) => v.stock)).toEqual([
        { status: 'out_of_stock', quantity: -4 },
        { status: 'available', quantity: 7 },
      ]);
      expect(checked.variants.map((v) => v.stock)).toEqual([
        { status: 'out_of_stock', quantity: -4 },
        { status: 'available', quantity: 7 },
      ]);
    });

    it('simple product is unchanged in both endpoints', async () => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            hasVariants: false,
            quantity: 8,
            minQuantity: 2,
            variants: [],
          }),
        ],
        total: 1,
      });
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          hasVariants: false,
          quantity: 8,
          minQuantity: 2,
          variants: [],
        }),
      );

      const [item] = await service.searchCatalog({ q: 'royal' });
      const checked = await service.checkStock('prod-1');

      expect(item.stock).toEqual({ status: 'available', quantity: 8 });
      expect(checked.stock).toEqual({ status: 'available', quantity: 8 });
    });

    it('unmanaged product is unchanged in both endpoints (variants ignored)', async () => {
      const variants = [variant('v-ok', 7, 2)];
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            useStock: false,
            quantity: 50,
            variants: searchVariants(variants),
          }),
        ],
        total: 1,
      });
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({ useStock: false, quantity: 50, variants }),
      );

      const [item] = await service.searchCatalog({ q: 'royal' });
      const checked = await service.checkStock('prod-1');

      expect(item.stock).toEqual({ status: 'not_managed', quantity: null });
      expect(checked.stock).toEqual({ status: 'not_managed', quantity: null });
    });
  });

  describe('product category on search and stock (T4 / S7)', () => {
    it('returns the POS category as { id, name } on both endpoints', async () => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            category: { id: 'cat-aves', name: 'Alimento para aves' },
          }),
        ],
        total: 1,
      });
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          category: { id: 'cat-aves', name: 'Alimento para aves' },
        }),
      );

      const [item] = await service.searchCatalog({ q: 'alpiste' });
      const checked = await service.checkStock('prod-1');

      expect(item.category).toEqual({
        id: 'cat-aves',
        name: 'Alimento para aves',
      });
      expect(checked.category).toEqual({
        id: 'cat-aves',
        name: 'Alimento para aves',
      });
      // Existing fields are untouched.
      expect(item.brand).toBe('Royal Canin');
      expect(item.name).toBe('Royal Canin Mini Adult');
    });

    it('returns category null when the product has none', async () => {
      repository.findProducts.mockResolvedValue({
        items: [makeCatalogProduct({ category: null })],
        total: 1,
      });
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({ category: null }),
      );

      const [item] = await service.searchCatalog({ q: 'royal' });
      const checked = await service.checkStock('prod-1');

      expect(item.category).toBeNull();
      expect(checked.category).toBeNull();
    });
  });

  describe('multi-axis variants (multi-axis-variants T3 / S8)', () => {
    const sizeColorValues = (size: string, color: string) => [
      // Unsorted on purpose: the response follows the axis position.
      { value: color, axis: { name: 'Color', position: 1 } },
      { value: size, axis: { name: 'Tamaño', position: 0 } },
    ];

    it('adds options in axis order on search and stock, keeping option/value', async () => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            variants: [
              {
                id: 'var-1',
                name: 'Chico / Azul',
                option: 'Tamaño',
                value: 'Chico',
                quantity: 4,
                minQuantity: 1,
                optionValues: sizeColorValues('Chico', 'Azul'),
                variantPrices: [{ priceCents: 19900 }],
              },
            ],
          }),
        ],
        total: 1,
      });
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          variants: [
            {
              id: 'var-1',
              name: 'Chico / Azul',
              option: 'Tamaño',
              value: 'Chico',
              quantity: 4,
              minQuantity: 1,
              optionValues: sizeColorValues('Chico', 'Azul'),
              images: [],
              variantPrices: [{ priceCents: 19900 }],
            },
          ],
        }),
      );

      const [item] = await service.searchCatalog({ q: 'azul' });
      const checked = await service.checkStock('prod-1');

      const expectedOptions = [
        { axis: 'Tamaño', value: 'Chico' },
        { axis: 'Color', value: 'Azul' },
      ];
      expect(item.variants[0]).toMatchObject({
        name: 'Chico / Azul',
        option: 'Tamaño',
        value: 'Chico',
        options: expectedOptions,
      });
      expect(checked.variants[0]).toMatchObject({
        name: 'Chico / Azul',
        option: 'Tamaño',
        value: 'Chico',
        options: expectedOptions,
      });
    });

    it('a name-only variant answers options [] and keeps its name/option/value', async () => {
      repository.findProducts.mockResolvedValue({
        items: [
          makeCatalogProduct({
            variants: [
              {
                id: 'var-1',
                name: 'Bulto',
                option: null,
                value: null,
                quantity: 4,
                minQuantity: 1,
                variantPrices: [{ priceCents: 19900 }],
              },
            ],
          }),
        ],
        total: 1,
      });
      repository.findProductById.mockResolvedValue(
        makeDetailProduct({
          variants: [
            {
              id: 'var-1',
              name: 'Bulto',
              option: null,
              value: null,
              quantity: 4,
              minQuantity: 1,
              optionValues: [],
              images: [],
              variantPrices: [{ priceCents: 19900 }],
            },
          ],
        }),
      );

      const [item] = await service.searchCatalog({ q: 'bulto' });
      const checked = await service.checkStock('prod-1');

      for (const variant of [item.variants[0], checked.variants[0]]) {
        expect(variant).toMatchObject({
          name: 'Bulto',
          option: null,
          value: null,
          options: [],
        });
      }
    });
  });

  it.each(['fully_evaluated', 'needs_human_review'] as const)(
    'delegates the backend preview to the safety guard and preserves %s',
    async (promotionEvaluationStatus) => {
      const item = {
        productId: 'prod-1',
        variantId: null,
        quantity: 2,
        unitPriceCents: 800,
        originalPriceCents: 1600,
        finalPriceCents: 1280,
        appliedPromotionTitle: '20% off',
        discountAmountCents: 320,
      };
      const pricing = {
        items: [item],
      };
      salesService.previewBotPricing.mockResolvedValue(pricing);
      evaluateCartPromotionsUseCase.execute.mockResolvedValue({
        items: [item],
        promotionEvaluationStatus,
      });
      await expect(
        service.evaluateCart({ items: [{ ...item, unitPriceCents: 1000 }] }),
      ).resolves.toEqual({
        items: [item],
        promotionEvaluationStatus,
        customerResolution: 'not_provided',
      });
      expect(salesService.previewBotPricing.mock.calls).toEqual([
        [{ customerId: null, items: [{ ...item, unitPriceCents: 1000 }] }],
      ]);
      expect(evaluateCartPromotionsUseCase.execute.mock.calls).toEqual([
        [pricing],
      ]);
    },
  );

  it('returns a returning customer profile by normalized WhatsApp phone', async () => {
    const addressClient = tenantPrisma.getClient();
    customerRepository.findByPhone.mockResolvedValue(
      Customer.fromPersistence({
        id: 'cust-1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phoneCountryCode: '52',
        phone: '5512345678',
        email: null,
        globalPriceListId: null,
        comments: null,
        preferredPaymentMethod: 'transfer',
        businessName: null,
        fiscalZipCode: null,
        rfc: null,
        fiscalRegime: null,
        billingStreet: null,
        billingExteriorNumber: null,
        billingInteriorNumber: null,
        billingZipCode: null,
        billingNeighborhood: null,
        billingMunicipality: null,
        billingCity: null,
        billingState: null,
        createdAt: new Date('2026-06-11T00:00:00.000Z'),
        updatedAt: new Date('2026-06-11T00:00:00.000Z'),
      }),
    );
    addressClient.customerAddress.findFirst.mockResolvedValue({
      id: 'addr-1',
      label: 'Home',
      street: 'Evergreen 742',
      exteriorNumber: '742',
      interiorNumber: null,
      zipCode: '01234',
      neighborhood: 'Centro',
      municipality: 'Benito Juarez',
      city: 'CDMX',
      state: 'Ciudad de México',
      visualReferences: 'Blue gate',
      carrierPhone: '5511223344',
    });

    await expect(
      service.findCustomerByPhone({
        phoneCountryCode: '+52',
        phone: '55 1234 5678',
      }),
    ).resolves.toEqual({
      found: true,
      customer: {
        customerId: 'cust-1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phoneCountryCode: '52',
        phone: '5512345678',
        preferredPaymentMethod: 'transfer',
        address: {
          id: 'addr-1',
          label: 'Home',
          street: 'Evergreen 742',
          exteriorNumber: '742',
          interiorNumber: null,
          zipCode: '01234',
          neighborhood: 'Centro',
          municipality: 'Benito Juarez',
          city: 'CDMX',
          state: 'Ciudad de México',
          visualReferences: 'Blue gate',
          carrierPhone: '5511223344',
        },
        // bot-sale-cancel / T4 (bot contract §8.1).
        storeCreditBalanceCents: 0,
      },
    });
    expect(customerRepository.findByPhone.mock.calls[0]).toEqual([
      'tenant-1',
      '52',
      '5512345678',
    ]);
  });

  it('returns a customer-not-found payload when the WhatsApp phone has no profile', async () => {
    customerRepository.findByPhone.mockResolvedValue(null);

    await expect(
      service.findCustomerByPhone({
        phoneCountryCode: '52',
        phone: '0000000000',
      }),
    ).resolves.toEqual({ found: false, customer: null });
  });

  it('creates a new customer profile with delivery metadata when the phone is new', async () => {
    const addressClient = tenantPrisma.getClient();
    customerRepository.findByPhone.mockResolvedValue(null);
    customerRepository.save.mockImplementation((customer) =>
      Promise.resolve(customer),
    );
    addressClient.customerAddress.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'addr-1',
        label: 'Home',
        street: 'Evergreen 742',
        exteriorNumber: '742',
        interiorNumber: null,
        zipCode: '01234',
        neighborhood: 'Centro',
        municipality: 'Benito Juarez',
        city: 'CDMX',
        state: 'Ciudad de México',
        visualReferences: 'Blue gate',
        carrierPhone: '5511223344',
      });
    addressClient.customerAddress.create.mockResolvedValue({ id: 'addr-1' });

    const result = await service.upsertCustomerProfile({
      firstName: '  Ada ',
      lastName: ' Lovelace ',
      phoneCountryCode: '+52',
      phone: '55 1234 5678',
      preferredPaymentMethod: 'transfer',
      address: {
        label: 'Home',
        street: ' Evergreen 742 ',
        exteriorNumber: '742',
        zipCode: '01234',
        neighborhood: 'Centro',
        municipality: 'Benito Juarez',
        city: 'CDMX',
        state: 'Ciudad de México',
        visualReferences: 'Blue gate',
        carrierPhone: '55 11 22 33 44',
      },
    });

    expect(customerRepository.save.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        firstName: 'Ada',
        lastName: 'Lovelace',
        phoneCountryCode: '52',
        phone: '5512345678',
        preferredPaymentMethod: 'transfer',
      }),
    );
    const createCall = addressClient.customerAddress.create.mock
      .calls[0]?.[0] as CreateAddressCall;
    expect(createCall.data.tenantId).toBe('tenant-1');
    expect(createCall.data.label).toBe('Home');
    expect(createCall.data.street).toBe('Evergreen 742');
    expect(createCall.data.zipCode).toBe('01234');
    expect(createCall.data.visualReferences).toBe('Blue gate');
    expect(createCall.data.carrierPhone).toBe('5511223344');
    expect(result.status).toBe('created');
    expect(result.customer.firstName).toBe('Ada');
    expect(result.customer.preferredPaymentMethod).toBe('transfer');
  });

  it('updates an existing customer profile and reuses the saved address', async () => {
    const addressClient = tenantPrisma.getClient();
    const existingCustomer = Customer.fromPersistence({
      id: 'cust-1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      phoneCountryCode: '52',
      phone: '5512345678',
      email: null,
      globalPriceListId: null,
      comments: null,
      preferredPaymentMethod: 'cash',
      businessName: null,
      fiscalZipCode: null,
      rfc: null,
      fiscalRegime: null,
      billingStreet: null,
      billingExteriorNumber: null,
      billingInteriorNumber: null,
      billingZipCode: null,
      billingNeighborhood: null,
      billingMunicipality: null,
      billingCity: null,
      billingState: null,
      createdAt: new Date('2026-06-11T00:00:00.000Z'),
      updatedAt: new Date('2026-06-11T00:00:00.000Z'),
    });
    customerRepository.findByPhone.mockResolvedValue(existingCustomer);
    customerRepository.save.mockImplementation((customer) =>
      Promise.resolve(customer),
    );
    addressClient.customerAddress.findFirst
      .mockResolvedValueOnce({ id: 'addr-1' })
      .mockResolvedValueOnce({
        id: 'addr-1',
        label: 'Office',
        street: 'Insurgentes 100',
        exteriorNumber: '100',
        interiorNumber: '3B',
        zipCode: '06700',
        neighborhood: 'Roma Norte',
        municipality: 'Cuauhtemoc',
        city: 'CDMX',
        state: 'Ciudad de México',
        visualReferences: 'Ring twice',
        carrierPhone: '5510000000',
      });
    addressClient.customerAddress.update.mockResolvedValue({ id: 'addr-1' });

    const result = await service.upsertCustomerProfile({
      firstName: 'Ada',
      lastName: 'Byron',
      phoneCountryCode: '52',
      phone: '5512345678',
      preferredPaymentMethod: 'transfer',
      address: {
        label: 'Office',
        street: 'Insurgentes 100',
        exteriorNumber: '100',
        interiorNumber: '3B',
        zipCode: '06700',
        neighborhood: 'Roma Norte',
        municipality: 'Cuauhtemoc',
        city: 'CDMX',
        state: 'Ciudad de México',
        visualReferences: 'Ring twice',
        carrierPhone: '5510000000',
      },
    });

    expect(customerRepository.save.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        id: 'cust-1',
        lastName: 'Byron',
        preferredPaymentMethod: 'transfer',
      }),
    );
    const updateCall = addressClient.customerAddress.update.mock
      .calls[0]?.[0] as UpdateAddressCall;
    expect(updateCall.where.id).toBe('addr-1');
    expect(updateCall.data.label).toBe('Office');
    expect(updateCall.data.visualReferences).toBe('Ring twice');
    expect(result.status).toBe('updated');
  });

  // ── Bot Sale Operations (Slice 6) ───────────────────────────────────────────

  describe('registerBotSale', () => {
    const botSaleInput = {
      cashierUserId: 'user-cashier-1',
      customerId: 'cust-1',
      shippingAddressId: 'addr-1',
      items: [
        {
          productId: 'prod-1',
          variantId: 'var-1',
          productName: 'Royal Canin Mini',
          variantName: '3 kg',
          quantity: 2,
          unitPriceCents: 259900,
        },
      ],
      idempotencyKey: 'bot-order-abc-123',
    };

    it('keeps a shipping attempt off before acquiring an idempotency slot', async () => {
      await expect(
        service.registerBotSale({
          ...botSaleInput,
          shipping: { chargeCents: 2500, approvalId: 'approval-1' },
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_CHARGE_UNAVAILABLE' });
      expect(
        saleRepository.acquireSaleRegistrationIdempotency,
      ).not.toHaveBeenCalled();
      expect(salesService.confirmBotSale).not.toHaveBeenCalled();
    });

    it('registers approved shipping only below the owner ceiling, with reconciled response and replay', async () => {
      shippingConfig.get.mockReturnValue(5000);
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValueOnce({
        kind: 'acquired',
        token: 'shipping-token',
      });
      salesService.confirmBotSale.mockResolvedValueOnce({
        saleId: 'sale-shipping-1',
        folio: 'BOT-1',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 2500,
        totalCents: 4300,
        paidCents: 0,
        debtCents: 4300,
        confirmedAt: '2026-09-23T00:00:00.000Z',
      });
      const input = {
        ...botSaleInput,
        shipping: {
          chargeCents: 2500,
          approvalId: ' approval-1 ',
          quoteId: ' quote-1 ',
        },
        expectedTotalCents: 4300,
      };
      const result = await service.registerBotSale(input);
      expect(shippingConfig.get).toHaveBeenCalledWith(
        'BOT_SHIPPING_CHARGE_MAX_CENTS',
      );
      expect(salesService.confirmBotSale).toHaveBeenCalledWith(
        expect.objectContaining({
          shipping: {
            chargeCents: 2500,
            approvalId: 'approval-1',
            quoteId: 'quote-1',
          },
          shippingAddressId: 'addr-1',
          expectedTotalCents: 4300,
        }),
      );
      expect(result).toMatchObject({
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 2500,
        totalCents: 4300,
        debtCents: 4300,
      });
      expect(
        saleRepository.markSaleRegistrationIdempotencySucceeded,
      ).toHaveBeenCalledWith('shipping-token', 'sale-shipping-1', result);

      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValueOnce({
        kind: 'replay',
        payload: result,
      });
      expect(await service.registerBotSale(input)).toEqual(result);
      expect(salesService.confirmBotSale).toHaveBeenCalledTimes(1);
    });

    it('refuses an incomplete shipping replay rather than returning an irreconcilable total', async () => {
      shippingConfig.get.mockReturnValue(5000);
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'replay',
        payload: {
          saleId: 'sale-1',
          shippingChargeCents: 2500,
          discountCents: 200,
          totalCents: 4300,
          debtCents: 4300,
        },
      });
      await expect(
        service.registerBotSale({
          ...botSaleInput,
          shipping: {
            chargeCents: 2500,
            approvalId: 'approval-1',
          },
          expectedTotalCents: 4300,
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_REPLAY_INCOMPLETE' });
      expect(salesService.confirmBotSale).not.toHaveBeenCalled();
    });

    it('requires an approved expected total with shipping before acquiring idempotency', async () => {
      shippingConfig.get.mockReturnValue(5000);
      await expect(
        service.registerBotSale({
          ...botSaleInput,
          shipping: {
            chargeCents: 2500,
            approvalId: 'approval-without-total',
          },
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_EXPECTED_TOTAL_REQUIRED' });
      expect(
        saleRepository.acquireSaleRegistrationIdempotency,
      ).not.toHaveBeenCalled();
      expect(salesService.confirmBotSale).not.toHaveBeenCalled();
    });

    it('rejects charges above the ceiling and missing addresses before idempotency', async () => {
      shippingConfig.get.mockReturnValue(2500);
      await expect(
        service.registerBotSale({
          ...botSaleInput,
          shipping: {
            chargeCents: 2501,
            approvalId: 'approval-2',
          },
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_CHARGE_EXCEEDS_MAX' });
      await expect(
        service.registerBotSale({
          ...botSaleInput,
          shippingAddressId: null,
          shipping: {
            chargeCents: 2500,
            approvalId: 'approval-2',
          },
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_ADDRESS_REQUIRED' });
      expect(
        saleRepository.acquireSaleRegistrationIdempotency,
      ).not.toHaveBeenCalled();
    });

    it('binds shipping charge, approval and optional quote to the canonical request hash', () => {
      const base = computeRegisterBotSaleRequestHash(botSaleInput);
      const shipping = {
        chargeCents: 2500,
        approvalId: 'approval-1',
        quoteId: 'quote-1',
      };
      const original = computeRegisterBotSaleRequestHash({
        ...botSaleInput,
        shipping,
      });
      expect(original).not.toBe(base);
      expect(
        computeRegisterBotSaleRequestHash({
          ...botSaleInput,
          shipping: { ...shipping, chargeCents: 2501 },
        }),
      ).not.toBe(original);
      expect(
        computeRegisterBotSaleRequestHash({
          ...botSaleInput,
          shipping: { ...shipping, approvalId: 'approval-2' },
        }),
      ).not.toBe(original);
      expect(
        computeRegisterBotSaleRequestHash({
          ...botSaleInput,
          shipping: { ...shipping, quoteId: 'quote-2' },
        }),
      ).not.toBe(original);
      expect(
        computeRegisterBotSaleRequestHash({
          ...botSaleInput,
          shipping: { ...shipping, approvalId: ' approval-1 ' },
        }),
      ).toBe(original);
    });

    it('delegates bot sale confirmation to SalesService and returns the mapped response', async () => {
      // Q3 / WU2 — first call wins, the repo returns { kind: 'acquired' },
      // the service confirms the sale, then stamps SUCCEEDED.
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'acquired',
        token: 'idem-1',
      });
      salesService.confirmBotSale.mockResolvedValue({
        saleId: 'sale-bot-1',
        folio: 'A-2606-000001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents: 519800,
        discountCents: 0,
        paidCents: 0,
        debtCents: 519800,
        confirmedAt: '2026-06-11T00:00:00.000Z',
      });

      const result = await service.registerBotSale(botSaleInput);

      // The acquire passes the idempotency key + the canonical
      // SHA-256 hash of the request payload (D9). We assert the key is
      // forwarded; the hash itself is deterministic on the input.
      expect(
        saleRepository.acquireSaleRegistrationIdempotency,
      ).toHaveBeenCalledWith('bot-order-abc-123', expect.any(String));
      expect(
        saleRepository.acquireSaleRegistrationIdempotency.mock.calls[0]?.[1],
      ).toMatch(/^[0-9a-f]{64}$/);
      expect(salesService.confirmBotSale).toHaveBeenCalledTimes(1);
      expect(salesService.confirmBotSale).toHaveBeenCalledWith({
        cashierUserId: 'user-cashier-1',
        customerId: 'cust-1',
        shippingAddressId: 'addr-1',
        items: [
          {
            productId: 'prod-1',
            variantId: 'var-1',
            productName: 'Royal Canin Mini',
            variantName: '3 kg',
            quantity: 2,
            unitPriceCents: 259900,
          },
        ],
      });
      expect(
        saleRepository.markSaleRegistrationIdempotencySucceeded,
      ).toHaveBeenCalledWith(
        'idem-1',
        'sale-bot-1',
        expect.objectContaining({
          saleId: 'sale-bot-1',
          folio: 'A-2606-000001',
          paymentStatus: 'CREDIT',
          channel: 'ONLINE',
        }),
      );
      expect(result.saleId).toBe('sale-bot-1');
      expect(result.folio).toBe('A-2606-000001');
      expect(result.paymentStatus).toBe('CREDIT');
      expect(result.channel).toBe('ONLINE');
    });

    it.each([
      'PRICE_OUT_OF_DATE',
      'BOT_ITEM_VARIANT_REQUIRED',
      'BOT_ITEM_VARIANT_NOT_ALLOWED',
      'BOT_ITEM_VARIANT_MISMATCH',
    ])('preserves registration idempotency handling on %s', async (code) => {
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'acquired',
        token: 'idem-1',
      });
      const rejection = new BusinessRuleViolationError(code, code);
      salesService.confirmBotSale.mockRejectedValueOnce(rejection);
      await expect(service.registerBotSale(botSaleInput)).rejects.toBe(
        rejection,
      );
      expect(
        saleRepository.acquireSaleRegistrationIdempotency,
      ).toHaveBeenCalledWith(
        botSaleInput.idempotencyKey,
        computeRegisterBotSaleRequestHash(botSaleInput),
      );
      expect(salesService.confirmBotSale).toHaveBeenCalledTimes(1);
      expect(
        saleRepository.markSaleRegistrationIdempotencySucceeded,
      ).not.toHaveBeenCalled();
    });

    it('returns cached response without creating a duplicate sale on idempotency replay', async () => {
      // Q3 / WU2 — the repo returns { kind: 'replay', payload } when a
      // SUCCEEDED row with matching hash already exists; the service
      // MUST return that cached payload verbatim and skip
      // `confirmBotSale` entirely (preserves the existing replay
      // semantics from line ~799).
      const cached = {
        saleId: 'sale-bot-existing',
        folio: 'BOT-0001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        totalCents: 519800,
        discountCents: 0,
        paidCents: 0,
        debtCents: 519800,
        deliveryStatus: 'PENDING',
      };
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'replay',
        payload: cached,
      });

      const result = await service.registerBotSale(botSaleInput);

      expect(salesService.confirmBotSale).not.toHaveBeenCalled();
      expect(
        saleRepository.markSaleRegistrationIdempotencySucceeded,
      ).not.toHaveBeenCalled();
      expect(result.saleId).toBe('sale-bot-existing');
    });

    // Q3 / WU2 — conflict / in_flight / order-independent hash
    // scenarios (WU2-06). The first two are wire-level rejections;
    // the third pins D9's canonical-payload contract.

    it('throws IDEMPOTENCY_KEY_CONFLICT and skips confirmBotSale when the repo returns conflict', async () => {
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'conflict',
      });

      await expect(service.registerBotSale(botSaleInput)).rejects.toMatchObject(
        {
          code: 'IDEMPOTENCY_KEY_CONFLICT',
        },
      );
      expect(salesService.confirmBotSale).not.toHaveBeenCalled();
      expect(
        saleRepository.markSaleRegistrationIdempotencySucceeded,
      ).not.toHaveBeenCalled();
    });

    it('throws IDEMPOTENCY_KEY_IN_FLIGHT and skips confirmBotSale when the repo returns in_flight', async () => {
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'in_flight',
      });

      await expect(service.registerBotSale(botSaleInput)).rejects.toMatchObject(
        {
          code: 'IDEMPOTENCY_KEY_IN_FLIGHT',
        },
      );
      expect(salesService.confirmBotSale).not.toHaveBeenCalled();
      expect(
        saleRepository.markSaleRegistrationIdempotencySucceeded,
      ).not.toHaveBeenCalled();
    });

    it('retry after the original request completed (first acquire, then replay) returns the cached response', async () => {
      // Concurrency scenario: two requests with the same key arrive
      // back-to-back. The first acquire returns 'acquired' and
      // confirms the sale; the second acquire (after SUCCEEDED is
      // stamped) returns 'replay' and serves the cached payload.
      // Verify both halves from the bot service's perspective.
      saleRepository.acquireSaleRegistrationIdempotency
        .mockResolvedValueOnce({ kind: 'acquired', token: 'idem-1' })
        .mockResolvedValueOnce({
          kind: 'replay',
          payload: {
            saleId: 'sale-bot-1',
            folio: 'A-2606-000001',
            paymentStatus: 'CREDIT',
            channel: 'ONLINE',
            deliveryStatus: 'PENDING',
            totalCents: 519800,
            discountCents: 0,
            paidCents: 0,
            debtCents: 519800,
            confirmedAt: '2026-06-11T00:00:00.000Z',
          },
        });
      salesService.confirmBotSale.mockResolvedValue({
        saleId: 'sale-bot-1',
        folio: 'A-2606-000001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents: 519800,
        discountCents: 0,
        paidCents: 0,
        debtCents: 519800,
        confirmedAt: '2026-06-11T00:00:00.000Z',
      });

      const first = await service.registerBotSale(botSaleInput);
      const second = await service.registerBotSale(botSaleInput);

      expect(first.saleId).toBe('sale-bot-1');
      expect(second.saleId).toBe('sale-bot-1');
      expect(salesService.confirmBotSale).toHaveBeenCalledTimes(1);
      expect(first).toEqual(second);
    });

    it('produces the same canonical requestHash regardless of item order (D9)', async () => {
      // Two requests with the same key + same items in different
      // order MUST hash identically so the bot retrying with
      // reordered items replays instead of conflict-ing. Display
      // names must also be ignored so catalog re-labels don't
      // change the hash.
      saleRepository.acquireSaleRegistrationIdempotency
        .mockResolvedValueOnce({ kind: 'acquired', token: 'idem-A' })
        .mockResolvedValueOnce({ kind: 'conflict' });

      const multiItemInput = {
        ...botSaleInput,
        items: [
          {
            productId: 'prod-1',
            variantId: 'var-1',
            productName: 'Royal Canin Mini',
            variantName: '3 kg',
            quantity: 2,
            unitPriceCents: 259900,
          },
          {
            productId: 'prod-2',
            variantId: null,
            productName: 'Stainless Bowl',
            variantName: null,
            quantity: 1,
            unitPriceCents: 99900,
          },
        ],
      };

      // Reordered with intentionally re-labeled display names — the
      // canonical hash must ignore both order AND productName /
      // variantName (D9).
      const reordered = {
        ...multiItemInput,
        items: [
          {
            ...multiItemInput.items[1],
            productName: 'Stainless Bowl RENAMED',
          },
          {
            ...multiItemInput.items[0],
            productName: 'Royal Canin Mini RENAMED',
            variantName: '3 kg REPACKED',
          },
        ],
      };

      salesService.confirmBotSale.mockResolvedValue({
        saleId: 'sale-bot-1',
        folio: 'A-2606-000001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents: 619700,
        discountCents: 0,
        paidCents: 0,
        debtCents: 619700,
        confirmedAt: '2026-06-11T00:00:00.000Z',
      });

      await service.registerBotSale(multiItemInput);
      // Different item order, different display names, but the
      // same core fields — the canonical hash must be byte-identical.
      await expect(service.registerBotSale(reordered)).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });

      const firstHash =
        saleRepository.acquireSaleRegistrationIdempotency.mock.calls[0]?.[1];
      const secondHash =
        saleRepository.acquireSaleRegistrationIdempotency.mock.calls[1]?.[1];
      expect(firstHash).toBeDefined();
      expect(secondHash).toBeDefined();
      expect(firstHash).toBe(secondHash);
    });

    it('produces a different requestHash when the same key ships a different quantity (true payload mismatch)', async () => {
      // Sanity counter-test to the order-independence assertion:
      // quantity changes MUST change the hash, otherwise a retried
      // accidental cart-edit would silently replay the original
      // sale (D9 + spec "requestHash mismatch" scenario).
      saleRepository.acquireSaleRegistrationIdempotency
        .mockResolvedValueOnce({ kind: 'acquired', token: 'idem-A' })
        .mockResolvedValueOnce({ kind: 'conflict' });

      salesService.confirmBotSale.mockResolvedValue({
        saleId: 'sale-bot-1',
        folio: 'A-2606-000001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents: 519800,
        discountCents: 0,
        paidCents: 0,
        debtCents: 519800,
        confirmedAt: '2026-06-11T00:00:00.000Z',
      });

      await service.registerBotSale(botSaleInput);

      const edited = {
        ...botSaleInput,
        items: [
          {
            productId: 'prod-1',
            variantId: 'var-1',
            productName: 'Royal Canin Mini',
            variantName: '3 kg',
            quantity: 3, // was 2
            unitPriceCents: 259900,
          },
        ],
      };
      await expect(service.registerBotSale(edited)).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });

      const firstHash =
        saleRepository.acquireSaleRegistrationIdempotency.mock.calls[0]?.[1];
      const secondHash =
        saleRepository.acquireSaleRegistrationIdempotency.mock.calls[1]?.[1];
      expect(firstHash).not.toBe(secondHash);
    });

    // Q2 / WU3-09 expectedTotalCents pass-through + replay normalization

    it('passes expectedTotalCents through to confirmBotSale (D7 re-quote guard)', async () => {
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'acquired',
        token: 'idem-req',
      });
      salesService.confirmBotSale.mockResolvedValue({
        saleId: 'sale-bot-1',
        folio: 'A-2606-000001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents: 1800,
        discountCents: 200,
        paidCents: 0,
        debtCents: 1800,
        confirmedAt: '2026-06-11T00:00:00.000Z',
      });

      await service.registerBotSale({
        ...botSaleInput,
        expectedTotalCents: 1800,
      });

      expect(salesService.confirmBotSale).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedTotalCents: 1800,
        }),
      );
    });

    it('propagates PROMO_RE_QUOTE rejection from confirmBotSale through to the wire (no replay normalization swallows the 409)', async () => {
      // The service MUST NOT mask engine rejections as a replay or a
      // generic 500; PROMO_RE_QUOTE bubbles up so the DomainExceptionFilter
      // renders 409 with the details spread.
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'acquired',
        token: 'idem-promo',
      });
      salesService.confirmBotSale.mockRejectedValue(
        new BusinessRuleViolationError(
          'Promotion re-quote required',
          'PROMO_RE_QUOTE',
          {
            recomputedTotalCents: 1800,
            expectedTotalCents: 2000,
            discountCents: 200,
          },
        ),
      );

      await expect(
        service.registerBotSale({
          ...botSaleInput,
          expectedTotalCents: 2000,
        }),
      ).rejects.toMatchObject({
        code: 'PROMO_RE_QUOTE',
        details: {
          recomputedTotalCents: 1800,
          expectedTotalCents: 2000,
          discountCents: 200,
        },
      });
      // The acquire slot is NOT stamped SUCCEEDED -- the engine raised
      // before any side effect. The next acquire for the same key will
      // return 'in_flight' (D10: no FAILED marking).
      expect(
        saleRepository.markSaleRegistrationIdempotencySucceeded,
      ).not.toHaveBeenCalled();
    });

    it('returns the engine-recomputed discountCents in the wire response on acquired (Q2 surface)', async () => {
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'acquired',
        token: 'idem-discount',
      });
      salesService.confirmBotSale.mockResolvedValue({
        saleId: 'sale-bot-1',
        folio: 'A-2606-000001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents: 1800,
        discountCents: 200,
        paidCents: 0,
        debtCents: 1800,
        confirmedAt: '2026-06-11T00:00:00.000Z',
      });

      const result = await service.registerBotSale(botSaleInput);

      expect(result.discountCents).toBe(200);
      expect(result.totalCents).toBe(1800);
    });

    it('normalizes a legacy cached replay (no discountCents key) with discountCents=0 (WU3-06 backward compat)', async () => {
      // Pre-WU3 cached rows lack discountCents. The service MUST
      // normalize additively so legacy responses still match the
      // current BotSaleResponse shape (design risk mitigation in tasks.md).
      const legacyCached = {
        saleId: 'sale-bot-legacy',
        folio: 'BOT-OLD-1',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        totalCents: 519800,
        // discountCents intentionally missing
        paidCents: 0,
        debtCents: 519800,
        deliveryStatus: 'PENDING',
        confirmedAt: '2026-05-01T00:00:00.000Z',
      };
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'replay',
        payload: legacyCached,
      });

      const result = await service.registerBotSale(botSaleInput);

      expect(result.saleId).toBe('sale-bot-legacy');
      expect(result.discountCents).toBe(0); // normalized to 0
      expect(result.totalCents).toBe(519800);
      expect(result.deliveryStatus).toBe('PENDING');
      expect(salesService.confirmBotSale).not.toHaveBeenCalled();
    });

    it('preserves discountCents on a current replay (does not zero out a positive value)', async () => {
      const cached = {
        saleId: 'sale-bot-current',
        folio: 'BOT-NEW-1',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        totalCents: 1800,
        discountCents: 200, // current shape
        paidCents: 0,
        debtCents: 1800,
        deliveryStatus: 'PENDING',
        confirmedAt: '2026-06-11T00:00:00.000Z',
      };
      saleRepository.acquireSaleRegistrationIdempotency.mockResolvedValue({
        kind: 'replay',
        payload: cached,
      });

      const result = await service.registerBotSale(botSaleInput);

      expect(result.discountCents).toBe(200);
      expect(result.totalCents).toBe(1800);
    });
  });

  describe('setDeliveryMetadata', () => {
    const deliveryInput = {
      saleId: 'sale-bot-1',
      carrierName: 'DHL',
      trackingRef: 'DHL-1234567890',
      estimatedDeliveryAt: new Date('2026-06-20T00:00:00.000Z'),
    };

    const saleRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'sale-bot-1',
      tenantId: 'tenant-1',
      status: 'CONFIRMED',
      paymentStatus: 'PAID',
      deliveryStatus: 'PENDING',
      channel: 'ONLINE',
      ...overrides,
    });

    it('rejects pending-payment sales at write time and writes no delivery metadata', async () => {
      const client = tenantPrisma.getClient();
      const row = saleRow({ paymentStatus: 'CREDIT' });
      client.sale.updateMany.mockImplementation(conditionalSaleUpdate(row));

      await expect(
        service.setDeliveryMetadata(deliveryInput),
      ).rejects.toMatchObject({
        code: 'SALE_DELIVERY_NOT_READY',
        message:
          'Delivery metadata can only be set on paid confirmed ONLINE sales before delivery',
      });

      expect(client.sale.updateMany).toHaveBeenCalledTimes(1);
      // No metadata written on the losing row.
      expect(row).not.toHaveProperty('carrierName');
      expect(row).not.toHaveProperty('trackingRef');
      expect(row.deliveryStatus).toBe('PENDING');
      // The stale readiness read is gone — the conditional write is the gate.
      expect(client.sale.findUnique).not.toHaveBeenCalled();
      expect(client.sale.update).not.toHaveBeenCalled();
    });

    it('reserved-stock T1 (S4): an AT_DELIVERY sale converts its reservation as the Bot, in the same transaction; AT_SALE does not', async () => {
      const client = tenantPrisma.getClient();
      client.sale.updateMany.mockImplementation(
        conditionalSaleUpdate(saleRow()),
      );
      client.sale.findFirst.mockResolvedValueOnce({
        userId: 'cashier-1',
        stockMode: 'AT_DELIVERY',
      });

      await service.setDeliveryMetadata(deliveryInput);

      expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
      expect(salesService.convertStockReservation).toHaveBeenCalledWith(
        'sale-bot-1',
        { kind: 'bot', userId: 'cashier-1' },
      );

      salesService.convertStockReservation.mockClear();
      client.sale.updateMany.mockImplementation(
        conditionalSaleUpdate(saleRow()),
      );
      await service.setDeliveryMetadata(deliveryInput);
      expect(salesService.convertStockReservation).not.toHaveBeenCalled();
    });

    it('updates sale with carrier name, tracking ref, and estimated delivery date', async () => {
      const client = tenantPrisma.getClient();
      const row = saleRow();
      client.sale.updateMany.mockImplementation(conditionalSaleUpdate(row));

      await service.setDeliveryMetadata(deliveryInput);

      expect(client.sale.updateMany).toHaveBeenCalledTimes(1);
      expect(client.sale.updateMany.mock.calls[0]?.[0]).toEqual({
        where: {
          id: 'sale-bot-1',
          tenantId: 'tenant-1',
          status: 'CONFIRMED',
          paymentStatus: 'PAID',
          channel: 'ONLINE',
          deliveryStatus: { not: 'DELIVERED' },
        },
        data: {
          carrierName: 'DHL',
          trackingRef: 'DHL-1234567890',
          estimatedDeliveryAt: new Date('2026-06-20T00:00:00.000Z'),
          deliveryStatus: 'SHIPPED',
        },
      });
      expect(row.deliveryStatus).toBe('SHIPPED');
      expect(row['carrierName']).toBe('DHL');
      expect(client.sale.findUnique).not.toHaveBeenCalled();
      expect(client.sale.update).not.toHaveBeenCalled();
    });

    it('Given a cancellation committed first, when delivery metadata is set, then SALE_DELIVERY_NOT_READY is preserved and no metadata is written', async () => {
      const client = tenantPrisma.getClient();
      const row = saleRow({ status: 'CANCELED' });
      client.sale.updateMany.mockImplementation(conditionalSaleUpdate(row));

      await expect(
        service.setDeliveryMetadata(deliveryInput),
      ).rejects.toMatchObject({
        code: 'SALE_DELIVERY_NOT_READY',
      });

      expect(row.status).toBe('CANCELED');
      expect(row.deliveryStatus).toBe('PENDING');
      expect(row).not.toHaveProperty('carrierName');
      expect(client.sale.update).not.toHaveBeenCalled();
    });

    it('Given a route delivery committed first, when delivery metadata is set, then the DELIVERED → SHIPPED downgrade is rejected and the sale stays DELIVERED', async () => {
      const client = tenantPrisma.getClient();
      const row = saleRow({ deliveryStatus: 'DELIVERED' });
      client.sale.updateMany.mockImplementation(conditionalSaleUpdate(row));

      await expect(
        service.setDeliveryMetadata(deliveryInput),
      ).rejects.toMatchObject({
        code: 'SALE_DELIVERY_NOT_READY',
      });

      expect(row.deliveryStatus).toBe('DELIVERED');
      expect(row).not.toHaveProperty('trackingRef');
    });

    it('Given a sale from another tenant, when delivery metadata is set, then zero rows match and no metadata is written', async () => {
      const client = tenantPrisma.getClient();
      const row = saleRow({ tenantId: 'tenant-2' });
      client.sale.updateMany.mockImplementation(conditionalSaleUpdate(row));

      await expect(
        service.setDeliveryMetadata(deliveryInput),
      ).rejects.toMatchObject({
        code: 'SALE_DELIVERY_NOT_READY',
      });

      expect(row).not.toHaveProperty('carrierName');
      expect(row.deliveryStatus).toBe('PENDING');
    });
  });

  describe('getOrderHistoryByPhone', () => {
    it('returns recent confirmed ONLINE sales for a customer found by phone', async () => {
      const client = tenantPrisma.getClient();
      const existingCustomer = Customer.fromPersistence({
        id: 'cust-1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phoneCountryCode: '52',
        phone: '5512345678',
        email: null,
        globalPriceListId: null,
        preferredPaymentMethod: 'transfer',
        comments: null,
        businessName: null,
        fiscalZipCode: null,
        rfc: null,
        fiscalRegime: null,
        billingStreet: null,
        billingExteriorNumber: null,
        billingInteriorNumber: null,
        billingZipCode: null,
        billingNeighborhood: null,
        billingMunicipality: null,
        billingCity: null,
        billingState: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      customerRepository.findByPhone.mockResolvedValue(existingCustomer);
      client.sale.findMany.mockResolvedValue([
        {
          id: 'sale-bot-1',
          folio: 'BOT-0001',
          status: 'CONFIRMED',
          paymentStatus: 'CREDIT',
          deliveryStatus: 'PENDING',
          channel: 'ONLINE',
          totalCents: 519800,
          paidCents: 0,
          debtCents: 519800,
          confirmedAt: new Date('2026-06-11T00:00:00.000Z'),
          customerId: 'cust-1',
          items: [
            {
              productId: 'prod-1',
              variantId: 'var-1',
              productName: 'Royal Canin Mini',
              variantName: '3 kg',
              quantity: 2,
              unitPriceCents: 259900,
            },
          ],
          payments: [],
          shippingAddress: null,
        },
      ]);

      const result = await service.getOrderHistoryByPhone({
        phoneCountryCode: '52',
        phone: '5512345678',
      });

      expect(customerRepository.findByPhone.mock.calls[0]).toEqual([
        'tenant-1',
        '52',
        '5512345678',
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].saleId).toBe('sale-bot-1');
      expect(result[0].totalCents).toBe(519800);
      expect(result[0].items).toHaveLength(1);
      expect(result[0].items[0].productName).toBe('Royal Canin Mini');
    });

    it('returns empty array when customer has no prior orders', async () => {
      const client = tenantPrisma.getClient();
      customerRepository.findByPhone.mockResolvedValue(null);
      client.sale.findMany.mockResolvedValue([]);

      const result = await service.getOrderHistoryByPhone({
        phoneCountryCode: '52',
        phone: '5599999999',
      });

      expect(client.sale.findMany).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });

    // fulfillmentMode per order: the bot's own Sale.fulfillmentMode wins;
    // otherwise it is derived from the POS Sale.deliveryMethod; else null.
    describe('fulfillmentMode', () => {
      const saleRow = (overrides: Record<string, unknown>) => ({
        id: 'sale-x',
        folio: null,
        status: 'CONFIRMED',
        paymentStatus: null,
        deliveryStatus: 'PENDING',
        channel: 'ONLINE',
        totalCents: 1000,
        paidCents: 0,
        debtCents: 1000,
        confirmedAt: new Date('2026-06-11T00:00:00.000Z'),
        customerId: 'cust-1',
        fulfillmentMode: null,
        deliveryMethod: null,
        items: [],
        payments: [],
        ...overrides,
      });

      it.each([
        ['bot DELIVERY', { fulfillmentMode: 'DELIVERY' }, 'DELIVERY'],
        ['bot PICKUP', { fulfillmentMode: 'PICKUP' }, 'PICKUP'],
        [
          'bot mode wins over deliveryMethod',
          { fulfillmentMode: 'PICKUP', deliveryMethod: 'CARRIER' },
          'PICKUP',
        ],
        [
          'POS STORE_PICKUP',
          { channel: 'POS', deliveryMethod: 'STORE_PICKUP' },
          'PICKUP',
        ],
        [
          'POS CARRIER',
          { channel: 'POS', deliveryMethod: 'CARRIER' },
          'DELIVERY',
        ],
        [
          'POS OWN_ROUTE',
          { channel: 'POS', deliveryMethod: 'OWN_ROUTE' },
          'DELIVERY',
        ],
        ['old sale without either', {}, null],
      ])('%s', async (_label, overrides, expected) => {
        const client = tenantPrisma.getClient();
        customerRepository.findByPhone.mockResolvedValue({
          id: 'cust-1',
        } as never);
        client.sale.findMany.mockResolvedValue([saleRow(overrides)]);

        const [order] = await service.getOrderHistoryByPhone({
          phoneCountryCode: '52',
          phone: '5512345678',
        });

        expect(order.fulfillmentMode).toBe(expected);
      });
    });
  });

  describe('cancelBotSale', () => {
    // bot-sale-cancel / T1 — ownership, actor, idempotency and the stock
    // reversal as "Bot" live in SalesService.cancelSaleForBot.
    it('delegates to cancelSaleForBot with the phone, the optional cashier and key', async () => {
      const canceled = { saleId: 'sale-1', status: 'CANCELED' as const };
      salesService.cancelSaleForBot.mockResolvedValue(canceled as never);

      const result = await service.cancelBotSale({
        saleId: 'sale-1',
        phoneCountryCode: '52',
        phone: '5512349901',
        cashierUserId: 'cashier-1',
        reason: 'ORDER_ERROR',
        refundDestination: {
          type: 'BANK_TRANSFER',
          clabe: '012180001234567899',
          holderName: 'Juan',
        },
        idempotency: { credentialId: 'cred-1', key: 'k-1' },
      });

      expect(result).toBe(canceled);
      expect(salesService.cancelSaleForBot).toHaveBeenCalledWith({
        saleId: 'sale-1',
        phoneCountryCode: '52',
        phone: '5512349901',
        cashierUserId: 'cashier-1',
        reason: 'ORDER_ERROR',
        idempotency: { credentialId: 'cred-1', key: 'k-1' },
        // bot-sale-cancel / T3 (S10) — the validated destination is stored.
        refundDestination: {
          type: 'BANK_TRANSFER',
          clabe: '012180001234567899',
          holderName: 'Juan',
        },
      });
    });

    it.each([
      [
        {
          type: 'BANK_TRANSFER' as const,
          clabe: '012180001234567891',
          holderName: 'Juan',
        },
        'CLABE_INVALID',
      ],
      [
        {
          type: 'BANK_TRANSFER' as const,
          clabe: '0121800012345678',
          holderName: 'Juan',
        },
        'CLABE_INVALID',
      ],
    ])(
      'refundDestination %j → 422 %s, nothing cancelled',
      async (refundDestination, code) => {
        await expect(
          service.cancelBotSale({
            saleId: 'sale-1',
            phoneCountryCode: '52',
            phone: '5512349901',
            reason: 'CUSTOMER_REQUEST',
            refundDestination,
          }),
        ).rejects.toMatchObject({ code });
        expect(salesService.cancelSaleForBot).not.toHaveBeenCalled();
      },
    );
  });

  // ── customer-pets / T2 (S6 by-phone pets, S8 order history by pet) ──────

  describe('customer pets', () => {
    const phoneInput = { phoneCountryCode: '52', phone: '5512345678' };

    function petCustomer(): Customer {
      return Customer.fromPersistence({
        id: 'cust-1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phoneCountryCode: '52',
        phone: '5512345678',
        email: null,
        globalPriceListId: null,
        preferredPaymentMethod: null,
        comments: null,
        businessName: null,
        fiscalZipCode: null,
        rfc: null,
        fiscalRegime: null,
        billingStreet: null,
        billingExteriorNumber: null,
        billingInteriorNumber: null,
        billingZipCode: null,
        billingNeighborhood: null,
        billingMunicipality: null,
        billingCity: null,
        billingState: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    function petRow(over: Record<string, unknown> = {}): MockPetRow {
      return {
        id: 'pet-1',
        tenantId: 'tenant-1',
        customerId: 'cust-1',
        name: 'Bruno',
        nameKey: 'bruno',
        species: 'DOG',
        speciesOther: null,
        breed: 'Chihuahua',
        size: 'SMALL',
        birthDate: new Date('2026-01-01T00:00:00.000Z'),
        birthDatePrecision: 'MONTH',
        allergies: 'Pollo',
        notes: null,
        status: 'ACTIVE',
        archivedAt: null,
        archivedReason: null,
        createdVia: 'CHATBOT',
        version: 3,
        createdAt: new Date('2026-02-01T00:00:00.000Z'),
        updatedAt: new Date('2026-03-01T00:00:00.000Z'),
        ...over,
      };
    }

    function saleRow(items: MockSaleRecord['items']): MockSaleRecord {
      return {
        id: 'sale-1',
        folio: 'BOT-0001',
        status: 'CONFIRMED',
        paymentStatus: 'CREDIT',
        deliveryStatus: 'PENDING',
        channel: 'ONLINE',
        totalCents: 1000,
        paidCents: 0,
        debtCents: 1000,
        confirmedAt: new Date('2026-06-11T00:00:00.000Z'),
        customerId: 'cust-1',
        items,
        payments: [],
        shippingAddress: null,
      };
    }

    const line = (over: Partial<MockSaleRecord['items'][number]> = {}) => ({
      productId: 'prod-1',
      variantId: null,
      productName: 'Croquetas',
      variantName: null,
      quantity: 1,
      unitPriceCents: 1000,
      ...over,
    });

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-11-23T18:00:00.000Z'));
      customerRepository.findByPhone.mockResolvedValue(petCustomer());
      tenantPrisma
        .getClient()
        .customerAddress.findFirst.mockResolvedValue(null);
    });

    afterEach(() => jest.useRealTimers());

    describe('findCustomerByPhone', () => {
      it('adds the ACTIVE pets with the full view and derived age when includePets is set', async () => {
        const client = tenantPrisma.getClient();
        client.customerPet.findMany.mockResolvedValue([petRow()]);

        const result = await service.findCustomerByPhone(phoneInput, {
          includePets: true,
        });

        expect(client.customerPet.findMany.mock.calls).toEqual([
          [
            {
              where: {
                tenantId: 'tenant-1',
                customerId: 'cust-1',
                status: 'ACTIVE',
              },
              orderBy: [
                { nameKey: 'asc' },
                { createdAt: 'asc' },
                { id: 'asc' },
              ],
            },
          ],
        ]);
        expect(result.customer?.pets).toEqual([
          {
            id: 'pet-1',
            customerId: 'cust-1',
            name: 'Bruno',
            species: 'DOG',
            speciesOther: null,
            breed: 'Chihuahua',
            size: 'SMALL',
            birthDate: '2026-01-01',
            birthDatePrecision: 'MONTH',
            ageMonths: 10,
            ageLabel: '~10 meses',
            allergies: 'Pollo',
            notes: null,
            status: 'ACTIVE',
            archivedAt: null,
            archivedReason: null,
            createdVia: 'CHATBOT',
            version: 3,
            createdAt: '2026-02-01T00:00:00.000Z',
            updatedAt: '2026-03-01T00:00:00.000Z',
          },
        ]);
      });

      it('returns pets: [] (key present) for a customer without active pets', async () => {
        tenantPrisma.getClient().customerPet.findMany.mockResolvedValue([]);

        const result = await service.findCustomerByPhone(phoneInput, {
          includePets: true,
        });

        expect(result.customer?.pets).toEqual([]);
      });

      it.each([[undefined], [{}], [{ includePets: false }]])(
        'omits the pets key and never reads pets without includePets (%j)',
        async (options) => {
          const client = tenantPrisma.getClient();

          const result = await service.findCustomerByPhone(phoneInput, options);

          expect(result.found).toBe(true);
          expect(result.customer).not.toHaveProperty('pets');
          expect(Object.keys(result.customer ?? {})).toEqual([
            'customerId',
            'firstName',
            'lastName',
            'phoneCountryCode',
            'phone',
            'preferredPaymentMethod',
            'address',
            // bot-sale-cancel / T4 (bot contract §8.1).
            'storeCreditBalanceCents',
          ]);
          expect(client.customerPet.findMany).not.toHaveBeenCalled();
        },
      );
    });

    describe('getOrderHistoryByPhone', () => {
      it('maps the pet of each line: snapshot + current status, null without snapshot, status null when the row is gone', async () => {
        const client = tenantPrisma.getClient();
        client.sale.findMany.mockResolvedValue([
          saleRow([
            line({
              petId: 'pet-1',
              petNameSnapshot: 'Bruno',
              petSpeciesSnapshot: 'DOG',
              pet: { status: 'ARCHIVED' },
            }),
            line({ productId: 'prod-2' }),
            line({
              productId: 'prod-3',
              petId: null,
              petNameSnapshot: 'Michi',
              petSpeciesSnapshot: 'CAT',
              pet: null,
            }),
          ]),
        ]);

        const result = await service.getOrderHistoryByPhone(phoneInput);

        expect(result[0].items.map((item) => item.pet)).toEqual([
          { id: 'pet-1', name: 'Bruno', species: 'DOG', status: 'ARCHIVED' },
          null,
          { id: null, name: 'Michi', species: 'CAT', status: null },
        ]);
        expect(client.customerPet.findFirst).not.toHaveBeenCalled();
        const [query] = client.sale.findMany.mock.calls[0] as [
          { where: Record<string, unknown> },
        ];
        expect(query.where).toEqual({
          tenantId: 'tenant-1',
          customerId: 'cust-1',
          status: 'CONFIRMED',
        });
      });

      it('filters by petId, keeps every line of the matching orders', async () => {
        const client = tenantPrisma.getClient();
        client.customerPet.findFirst.mockResolvedValue({ id: 'pet-1' });
        client.sale.findMany.mockResolvedValue([
          saleRow([
            line({
              petId: 'pet-1',
              petNameSnapshot: 'Bruno',
              petSpeciesSnapshot: 'DOG',
              pet: { status: 'ACTIVE' },
            }),
            line({ productId: 'prod-2' }),
          ]),
        ]);

        const result = await service.getOrderHistoryByPhone({
          ...phoneInput,
          petId: 'pet-1',
        });

        expect(client.customerPet.findFirst.mock.calls).toEqual([
          [
            {
              where: {
                id: 'pet-1',
                customerId: 'cust-1',
                tenantId: 'tenant-1',
              },
              select: { id: true },
            },
          ],
        ]);
        const [query] = client.sale.findMany.mock.calls[0] as [
          { where: Record<string, unknown> },
        ];
        expect(query.where).toEqual({
          tenantId: 'tenant-1',
          customerId: 'cust-1',
          status: 'CONFIRMED',
          items: { some: { petId: 'pet-1' } },
        });
        expect(result).toHaveLength(1);
        expect(result[0].items).toHaveLength(2);
      });

      it('rejects a petId that is not a pet of the customer with PET_NOT_FOUND, never an empty list', async () => {
        const client = tenantPrisma.getClient();
        client.customerPet.findFirst.mockResolvedValue(null);

        await expect(
          service.getOrderHistoryByPhone({ ...phoneInput, petId: 'foreign' }),
        ).rejects.toMatchObject({ code: 'PET_NOT_FOUND', status: 404 });
        expect(client.sale.findMany).not.toHaveBeenCalled();
      });

      it('rejects a petId with PET_NOT_FOUND when no customer matches the phone', async () => {
        const client = tenantPrisma.getClient();
        customerRepository.findByPhone.mockResolvedValue(null);

        await expect(
          service.getOrderHistoryByPhone({ ...phoneInput, petId: 'pet-1' }),
        ).rejects.toMatchObject({ code: 'PET_NOT_FOUND' });
        expect(client.customerPet.findFirst).not.toHaveBeenCalled();
        expect(client.sale.findMany).not.toHaveBeenCalled();
      });
    });
  });

  // ── Q1 / WU1 — getActivePaymentDetail (bot read endpoint) ──────────────

  describe('getActivePaymentDetail', () => {
    it('returns the active tenant account projection', async () => {
      const client = tenantPrisma.getClient();
      const updatedAt = new Date('2026-08-24T12:00:00.000Z');
      client.paymentDetail.findFirst.mockResolvedValue({
        id: 'pd-1',
        tenantId: 'tenant-1',
        bankName: 'BBVA',
        beneficiary: 'Tienda XYZ',
        clabe: '012345678901234567',
        accountNumber: '1234567890',
        isActive: true,
        createdAt: updatedAt,
        updatedAt,
      });

      const result = await service.getActivePaymentDetail();

      expect(client.paymentDetail.findFirst).toHaveBeenCalledWith({
        where: { tenantId: 'tenant-1', isActive: true },
        orderBy: { updatedAt: 'desc' },
      });
      expect(result).toEqual({
        id: 'pd-1',
        bankName: 'BBVA',
        beneficiary: 'Tienda XYZ',
        clabe: '012345678901234567',
        accountNumber: '1234567890',
        isActive: true,
        updatedAt: '2026-08-24T12:00:00.000Z',
      });
      // tenantId is intentionally NOT exposed on the wire (admin-only).
      expect(result).not.toHaveProperty('tenantId');
    });

    it('throws NO_ACTIVE_PAYMENT_DETAIL when no active row exists', async () => {
      const client = tenantPrisma.getClient();
      client.paymentDetail.findFirst.mockResolvedValue(null);

      await expect(service.getActivePaymentDetail()).rejects.toMatchObject({
        code: 'NO_ACTIVE_PAYMENT_DETAIL',
      });
    });
  });
});

// shipping-zones / T7 (S8, S10) — POST /chatbot-api/sales with
// shipping { quoteId } | { mode: "pickup" }.
describe('ChatbotApiService.registerBotSale — backend shipping', () => {
  const QUOTE = `shq_${'S'.repeat(43)}`;
  const base = {
    cashierUserId: 'user-cashier-1',
    customerId: 'cust-1',
    shippingAddressId: 'addr-1',
    items: [
      {
        productId: 'prod-1',
        variantId: null,
        productName: 'Croquetas',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
      },
    ],
    idempotencyKey: 'bot-order-t7',
    expectedTotalCents: 5000,
  };
  const confirmed = {
    saleId: 'sale-t7',
    folio: 'BOT-7',
    paymentStatus: 'CREDIT',
    channel: 'ONLINE',
    deliveryStatus: 'PENDING',
    totalCents: 5000,
    discountCents: 0,
    paidCents: 0,
    debtCents: 5000,
    confirmedAt: '2026-11-06T00:00:00.000Z',
  };
  const location = { name: 'Sucursal Centro', address: null, hours: null };

  function harness() {
    const acquire = jest
      .fn<Promise<unknown>, [string, string]>()
      .mockResolvedValue({ kind: 'acquired', token: 'slot-1' });
    const stamp = jest
      .fn<Promise<void>, [string, string, unknown]>()
      .mockResolvedValue(undefined);
    const release = jest
      .fn<Promise<void>, [string]>()
      .mockResolvedValue(undefined);
    const confirmBotSale = jest
      .fn<Promise<unknown>, [Record<string, unknown>]>()
      .mockResolvedValue({
        ...confirmed,
        subtotalCents: 2000,
        shippingChargeCents: 3000,
        fulfillmentMode: 'DELIVERY',
      });
    const customerFindFirst = jest
      .fn<Promise<unknown>, [unknown]>()
      .mockResolvedValue({ phoneCountryCode: '52', phone: '5512345678' });
    const addressFindFirst = jest
      .fn<Promise<unknown>, [unknown]>()
      .mockResolvedValue({
        zipCode: '64000',
        state: 'Nuevo León',
        municipality: 'Monterrey',
        neighborhood: 'Centro',
      });
    const verify = jest
      .fn<Promise<unknown>, [string, unknown]>()
      .mockResolvedValue({
        status: 'OK',
        quote: {
          id: 'quote-row-1',
          costCents: 3000,
          creditCents: 0,
          customerChargeCents: 3000,
          currency: 'MXN',
          expiresAt: new Date(),
        },
      });
    const resolve = jest
      .fn<Promise<unknown>, [string]>()
      .mockResolvedValue(location);
    const config = { get: jest.fn<unknown, [string]>() };
    const service = new ChatbotApiService(
      {} as never,
      {} as never,
      {} as never,
      { confirmBotSale } as never,
      {
        acquireSaleRegistrationIdempotency: acquire,
        markSaleRegistrationIdempotencySucceeded: stamp,
        releaseSaleRegistrationIdempotency: release,
      } as never,
      {
        getTenantId: () => 'tenant-1',
        getClient: () => ({
          customer: { findFirst: customerFindFirst },
          customerAddress: { findFirst: addressFindFirst },
        }),
      } as never,
      config as never,
      { verify } as never,
      { resolve } as never,
    );
    return {
      service,
      acquire,
      stamp,
      release,
      confirmBotSale,
      verify,
      resolve,
      config,
      addressFindFirst,
    };
  }

  it('verifies the quote with the customer phone and saved address, charges it, and never reads the legacy ceiling', async () => {
    const h = harness();

    const result = await h.service.registerBotSale({
      ...base,
      shipping: { quoteId: QUOTE },
    });

    expect(h.addressFindFirst.mock.calls[0]?.[0]).toEqual({
      where: { id: 'addr-1', tenantId: 'tenant-1', customerId: 'cust-1' },
      select: {
        zipCode: true,
        state: true,
        municipality: true,
        neighborhood: true,
      },
    });
    expect(h.verify.mock.calls[0]).toEqual([
      QUOTE,
      {
        tenantId: 'tenant-1',
        customer: { phoneCountryCode: '52', phone: '5512345678' },
        lines: [{ productId: 'prod-1', variantId: null, quantity: 2 }],
        destination: {
          zipCode: '64000',
          state: 'Nuevo León',
          municipality: 'Monterrey',
          neighborhood: 'Centro',
        },
      },
    ]);
    expect(h.confirmBotSale.mock.calls[0]?.[0]).toMatchObject({
      shippingAddressId: 'addr-1',
      shippingQuote: { quoteRecordId: 'quote-row-1', chargeCents: 3000 },
      fulfillmentMode: 'DELIVERY',
    });
    expect(h.confirmBotSale.mock.calls[0]?.[0].shipping).toBeUndefined();
    expect(h.config.get.mock.calls).toHaveLength(0);
    expect(result).toMatchObject({
      subtotalCents: 2000,
      shippingChargeCents: 3000,
      totalCents: 5000,
      debtCents: 5000,
      fulfillmentMode: 'DELIVERY',
    });
    expect(h.stamp.mock.calls[0]?.[2]).toEqual(result);
  });

  it.each([
    [{ status: 'NOT_FOUND' }, 404, 'SHIPPING_QUOTE_NOT_FOUND'],
    [{ status: 'EXPIRED' }, 409, 'SHIPPING_QUOTE_EXPIRED'],
    [
      { status: 'MISMATCH', mismatches: ['DESTINATION'] },
      409,
      'SHIPPING_QUOTE_MISMATCH',
    ],
  ])(
    'rejects %j, frees the idempotency slot and writes no sale',
    async (outcome, status, code) => {
      const h = harness();
      h.verify.mockResolvedValue(outcome);

      const error = (await h.service
        .registerBotSale({ ...base, shipping: { quoteId: QUOTE } })
        .catch((caught: unknown) => caught)) as {
        getStatus: () => number;
        getResponse: () => Record<string, unknown>;
      };

      expect(error.getStatus()).toBe(status);
      expect(error.getResponse().error).toBe(code);
      expect(h.release.mock.calls).toEqual([['slot-1']]);
      expect(h.confirmBotSale.mock.calls).toHaveLength(0);
      expect(h.stamp.mock.calls).toHaveLength(0);
    },
  );

  it('maps a quote already backing a sale to 409 and frees the slot', async () => {
    const h = harness();
    h.confirmBotSale.mockRejectedValue(
      new BusinessRuleViolationError(
        'Shipping quote already backs a sale',
        'SHIPPING_QUOTE_ALREADY_USED',
      ),
    );

    const error = (await h.service
      .registerBotSale({ ...base, shipping: { quoteId: QUOTE } })
      .catch((caught: unknown) => caught)) as {
      getStatus: () => number;
      getResponse: () => Record<string, unknown>;
    };

    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().error).toBe('SHIPPING_QUOTE_ALREADY_USED');
    expect(h.release.mock.calls).toEqual([['slot-1']]);
  });

  it('maps a quote expired under the sale lock to 409 SHIPPING_QUOTE_EXPIRED and frees the slot', async () => {
    const h = harness();
    h.confirmBotSale.mockRejectedValue(
      new BusinessRuleViolationError(
        'Shipping quote expired',
        'SHIPPING_QUOTE_EXPIRED',
      ),
    );

    const error = (await h.service
      .registerBotSale({ ...base, shipping: { quoteId: QUOTE } })
      .catch((caught: unknown) => caught)) as {
      getStatus: () => number;
      getResponse: () => Record<string, unknown>;
    };

    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().error).toBe('SHIPPING_QUOTE_EXPIRED');
    expect(h.release.mock.calls).toEqual([['slot-1']]);
    expect(h.stamp.mock.calls).toHaveLength(0);
  });

  it('keeps D10 for other failures (slot not released)', async () => {
    const h = harness();
    const failure = new BusinessRuleViolationError(
      'PRICE_OUT_OF_DATE',
      'PRICE_OUT_OF_DATE',
    );
    h.confirmBotSale.mockRejectedValue(failure);

    await expect(
      h.service.registerBotSale({ ...base, shipping: { quoteId: QUOTE } }),
    ).rejects.toBe(failure);
    expect(h.release.mock.calls).toHaveLength(0);
  });

  it.each([
    [
      'without a shipping address',
      { shippingAddressId: null },
      'SHIPPING_ADDRESS_REQUIRED',
    ],
    [
      'without the expected total',
      { expectedTotalCents: undefined },
      'SHIPPING_EXPECTED_TOTAL_REQUIRED',
    ],
  ])(
    'rejects a quote %s before acquiring the slot',
    async (_label, change, code) => {
      const h = harness();
      await expect(
        h.service.registerBotSale({
          ...base,
          ...change,
          shipping: { quoteId: QUOTE },
        }),
      ).rejects.toMatchObject({ code });
      expect(h.acquire.mock.calls).toHaveLength(0);
    },
  );

  it('registers a pickup with customerId only and returns the pickup location', async () => {
    const h = harness();
    h.confirmBotSale.mockResolvedValue({
      ...confirmed,
      totalCents: 2000,
      debtCents: 2000,
      fulfillmentMode: 'PICKUP',
    });

    const result = await h.service.registerBotSale({
      ...base,
      shippingAddressId: null,
      expectedTotalCents: undefined,
      shipping: { mode: 'pickup' },
    });

    expect(h.verify.mock.calls).toHaveLength(0);
    expect(h.confirmBotSale.mock.calls[0]?.[0]).toMatchObject({
      shippingAddressId: null,
      fulfillmentMode: 'PICKUP',
    });
    expect(result).toMatchObject({
      fulfillmentMode: 'PICKUP',
      deliveryStatus: 'PENDING',
      pickupLocation: location,
    });
    expect(result).not.toHaveProperty('shippingChargeCents');
  });

  it('rejects a pickup with a shipping address before acquiring the slot', async () => {
    const h = harness();
    await expect(
      h.service.registerBotSale({ ...base, shipping: { mode: 'pickup' } }),
    ).rejects.toMatchObject({
      code: 'SHIPPING_ADDRESS_NOT_ALLOWED_FOR_PICKUP',
    });
    expect(h.acquire.mock.calls).toHaveLength(0);
  });

  it('replays a cached quote or pickup response with its additive keys', async () => {
    const h = harness();
    const cached = {
      ...confirmed,
      totalCents: 2000,
      debtCents: 2000,
      subtotalCents: 2000,
      shippingChargeCents: 0,
      fulfillmentMode: 'DELIVERY',
    };
    h.acquire.mockResolvedValue({ kind: 'replay', payload: cached });

    const result = await h.service.registerBotSale({
      ...base,
      expectedTotalCents: 2000,
      shipping: { quoteId: QUOTE },
    });

    expect(result).toEqual(cached);
    expect(h.verify.mock.calls).toHaveLength(0);

    const pickupCached = {
      ...confirmed,
      fulfillmentMode: 'PICKUP',
      pickupLocation: location,
    };
    h.acquire.mockResolvedValue({ kind: 'replay', payload: pickupCached });
    expect(
      await h.service.registerBotSale({
        ...base,
        shippingAddressId: null,
        shipping: { mode: 'pickup' },
      }),
    ).toEqual(pickupCached);
  });

  it('hashes the legacy shape exactly as before T7 and the new shapes apart', () => {
    const legacy = computeRegisterBotSaleRequestHash({
      ...base,
      shipping: { chargeCents: 500, approvalId: ' a-1 ' },
    });
    const frozen = createHash('sha256')
      .update(
        JSON.stringify({
          cashierUserId: 'user-cashier-1',
          customerId: 'cust-1',
          shippingAddressId: 'addr-1',
          shipping: { chargeCents: 500, approvalId: 'a-1', quoteId: null },
          items: [
            {
              productId: 'prod-1',
              variantId: null,
              quantity: 2,
              unitPriceCents: 1000,
            },
          ],
        }),
      )
      .digest('hex');
    expect(legacy).toBe(frozen);
    const quote = computeRegisterBotSaleRequestHash({
      ...base,
      shipping: { quoteId: QUOTE },
    });
    const pickup = computeRegisterBotSaleRequestHash({
      ...base,
      shipping: { mode: 'pickup' },
    });
    expect(new Set([legacy, quote, pickup]).size).toBe(3);
  });
});
