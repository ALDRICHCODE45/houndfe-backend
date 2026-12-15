/**
 * QuotationsService — Application Layer Tests.
 *
 * WU2 covers T012–T017 (service core + draft CRUD + customer + price-list
 * mutation + lazy EXPIRED on read + cross-tenant 404).
 *
 * WU3 covers T022–T039 (item CRUD + promotion toggle + price override +
 * expiry + cancel + engine widening). The recompute pipeline is now
 * wired through `ProductsService` + `IPosEvaluatePromotionsUseCase` —
 * the test mocks provide stubbed no-op implementations so the existing
 * WU2 assertions (which don't exercise items/promotions) keep their
 * green-pass contract.
 *
 * WU4 covers T042–T045 + T047 (atomic send flow). The mailer and PDF
 * service are mocked at the port level (`MAILER` + `PdfGenerationService`)
 * so the tests don't boot the real Resend adapter or the Yoga WASM
 * engine.
 */
import { randomUUID } from 'node:crypto';
import { QuotationsService } from './quotations.service';
import { Quotation } from '../domain/quotation.entity';
import {
  QuotationCustomerHasNoEmailError,
  QuotationHasNoItemsError,
  QuotationNotFoundError,
  QuotationSellerNotFoundError,
} from '../domain/quotation.errors';
import type {
  IQuotationRepository,
  QuotationFindAllQuery,
} from '../domain/quotation.repository';
import {
  EntityNotFoundError,
  BusinessRuleViolationError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { ProductsService } from '../../products/products.service';
import type { QuotationIvaRateClassification } from '../domain/quotation-tax.types';
import type { IPosEvaluatePromotionsUseCase } from '../../promotions/application/ports/pos-evaluate-promotions.port';
import type {
  IMailer,
  SendMailInput,
} from '../../notifications/email/mailer.port';
import type { PdfGenerationService } from '../../pdf-generation/pdf-generation.service';
import { ServiceUnavailableException } from '@nestjs/common';

const SELLER = 'seller-1';
const TENANT = 'tenant-1';

const newQuotationId = () => randomUUID();

const basePersistence = (overrides: Record<string, unknown> = {}) => ({
  id: newQuotationId(),
  sellerUserId: SELLER,
  customerId: null,
  globalPriceListId: null,
  priceListExplicitlySet: false,
  status: 'DRAFT' as const,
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
  ...overrides,
});

const makeQuotation = (overrides: Record<string, unknown> = {}) =>
  Quotation.fromPersistence(basePersistence(overrides) as any);

const makeRepo = (overrides: Partial<IQuotationRepository> = {}) =>
  ({
    save: jest.fn(),
    findById: jest.fn(),
    findAll: jest.fn(),
    delete: jest.fn(),
    ...overrides,
  }) as jest.Mocked<IQuotationRepository>;

const makeTenantPrisma = (
  client: Record<string, unknown> = {},
  tenantId: string | null = TENANT,
): jest.Mocked<Pick<TenantPrismaService, 'getClient' | 'getTenantId'>> =>
  ({
    getClient: jest.fn(
      () =>
        ({
          // move-user-customer / T7 — the CUSTOMER_MOVED re-check under
          // FOR KEY SHARE when a customer is put on a quotation (not moved).
          $queryRaw: jest.fn(async () => []),
          customer: { findUnique: jest.fn(async () => null) },
          globalPriceList: {
            findFirst: jest.fn(async () => null),
            findUnique: jest.fn(async () => null),
          },
          promotion: {
            findUnique: jest.fn(async () => ({ id: 'any', method: 'MANUAL' })),
          },
          // User lookup used by `loadSellerNameForWire` when composing
          // the quotation email. Defaults to null so send() falls back
          // to the raw seller UUID unless a test overrides it.
          user: { findUnique: jest.fn(async () => null) },
          ...client,
        }) as never,
    ),
    getTenantId: jest.fn(() => tenantId),
    runInTransaction: jest.fn(async <T>(fn: () => Promise<T>) => fn()),
  }) as never;

const makeProductsService = (): jest.Mocked<
  Pick<
    ProductsService,
    | 'getProductInfoForSale'
    | 'batchResolvePriceMap'
    | 'resolvePriceListGlobalIds'
    | 'resolveProductCategoryBrandIds'
  >
> =>
  ({
    getProductInfoForSale: jest.fn(),
    batchResolvePriceMap: jest.fn(async () => new Map()),
    resolvePriceListGlobalIds: jest.fn(async () => new Map<string, string>()),
    resolveProductCategoryBrandIds: jest.fn(async () => new Map()),
  }) as never;

const makeEngine = (): jest.Mocked<IPosEvaluatePromotionsUseCase> =>
  ({
    evaluate: jest.fn(async (input: any) => ({
      lines: [],
      order: null,
      availableManualPromotions: [],
      // Self-heal: echo the opted-in ids back so the service does NOT
      // prune them. Tests that exercise the self-heal can override this
      // mock to return an empty list.
      targetableManualPromotionIds: [
        ...(input?.optedInManualPromotionIds ?? []),
      ],
    })),
  }) as never;

const makeMailer = (): jest.Mocked<IMailer> =>
  ({
    send: jest.fn(async () => undefined),
  }) as jest.Mocked<IMailer>;

const makePdfService = (): jest.Mocked<
  Pick<PdfGenerationService, 'renderQuotationPdfToBuffer'>
> =>
  ({
    renderQuotationPdfToBuffer: jest.fn(async () =>
      Buffer.from('%PDF-1.4 fake'),
    ),
  }) as never;

const buildService = (
  repo: jest.Mocked<IQuotationRepository>,
  tenantPrisma: ReturnType<typeof makeTenantPrisma>,
  productsService: ReturnType<
    typeof makeProductsService
  > = makeProductsService(),
  engine: ReturnType<typeof makeEngine> = makeEngine(),
  mailer: jest.Mocked<IMailer> = makeMailer(),
  pdfService: jest.Mocked<
    Pick<PdfGenerationService, 'renderQuotationPdfToBuffer'>
  > = makePdfService(),
) =>
  new QuotationsService(
    repo,
    tenantPrisma as never,
    productsService as never,
    engine as never,
    mailer,
    pdfService as never,
  );

describe('QuotationsService — WU2', () => {
  describe('openDraft (T012)', () => {
    it('creates a DRAFT quotation with no customer when no customerId is provided', async () => {
      const repo = makeRepo({
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.openDraft(SELLER);

      expect(repo.save).toHaveBeenCalledTimes(1);
      const saved = (repo.save as jest.Mock).mock.calls[0][0] as Quotation;
      expect(saved.status).toBe('DRAFT');
      expect(saved.sellerUserId).toBe(SELLER);
      expect(saved.customerId).toBeNull();
      expect(saved.globalPriceListId).toBeNull();
      expect(saved.id).toEqual(expect.any(String));
      expect(result).toMatchObject({
        id: saved.id,
        status: 'DRAFT',
        sellerUserId: SELLER,
        customerId: null,
        globalPriceListId: null,
      });
    });

    it('auto-seeds globalPriceListId from customer.globalPriceListId when customerId is provided', async () => {
      const repo = makeRepo({
        save: jest.fn(async (q) => q),
      });
      const customerId = randomUUID();
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => ({
            id: customerId,
            globalPriceListId: 'gpl-mayoreo',
          })),
        },
      });
      const service = buildService(repo, prisma);

      const result = await service.openDraft(SELLER, { customerId });

      expect(prisma.getClient().customer.findUnique).toHaveBeenCalledWith({
        where: { id: customerId },
        // move-user-customer / T7 — movedToTenantId: the CUSTOMER_MOVED check.
        select: { id: true, globalPriceListId: true, movedToTenantId: true },
      });
      const saved = (repo.save as jest.Mock).mock.calls[0][0] as Quotation;
      expect(saved.customerId).toBe(customerId);
      expect(saved.globalPriceListId).toBe('gpl-mayoreo');
      expect(result.customerId).toBe(customerId);
      expect(result.globalPriceListId).toBe('gpl-mayoreo');
    });

    it('leaves globalPriceListId null when customer has no default list', async () => {
      const repo = makeRepo({
        save: jest.fn(async (q) => q),
      });
      const customerId = randomUUID();
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => ({
            id: customerId,
            globalPriceListId: null,
          })),
        },
      });
      const service = buildService(repo, prisma);

      const result = await service.openDraft(SELLER, { customerId });

      expect(result.customerId).toBe(customerId);
      expect(result.globalPriceListId).toBeNull();
    });

    it('uses explicit globalPriceListId over the customer default', async () => {
      const repo = makeRepo({
        save: jest.fn(async (q) => q),
      });
      const customerId = randomUUID();
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => ({
            id: customerId,
            globalPriceListId: 'gpl-customer-default',
          })),
        },
      });
      const service = buildService(repo, prisma);

      await service.openDraft(SELLER, {
        customerId,
        globalPriceListId: 'gpl-explicit',
      });

      const saved = (repo.save as jest.Mock).mock.calls[0][0] as Quotation;
      expect(saved.customerId).toBe(customerId);
      expect(saved.globalPriceListId).toBe('gpl-explicit');
      // Cashier's explicit choice — assignCustomer MUST NOT re-seed later.
      expect(saved.priceListExplicitlySet).toBe(true);
    });

    it('throws 404 when customerId is provided but the customer does not exist', async () => {
      const repo = makeRepo({
        save: jest.fn(),
      });
      const customerId = randomUUID();
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => null),
        },
      });
      const service = buildService(repo, prisma);

      await expect(
        service.openDraft(SELLER, { customerId }),
      ).rejects.toBeInstanceOf(EntityNotFoundError);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('assignCustomer (T015)', () => {
    it('auto-seeds the price list from customer.globalPriceListId', async () => {
      const draft = makeQuotation();
      const customerId = randomUUID();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => ({
            id: customerId,
            globalPriceListId: 'gpl-mayoreo',
          })),
        },
      });
      const service = buildService(repo, prisma);

      const result = await service.assignCustomer(draft.id, { customerId });

      expect(prisma.getClient().customer.findUnique).toHaveBeenCalledWith({
        where: { id: customerId },
        // move-user-customer / T7 — movedToTenantId: the CUSTOMER_MOVED check.
        select: { id: true, globalPriceListId: true, movedToTenantId: true },
      });
      expect(draft.customerId).toBe(customerId);
      expect(draft.globalPriceListId).toBe('gpl-mayoreo');
      expect(draft.priceListExplicitlySet).toBe(false); // auto-seed
      expect(repo.save).toHaveBeenCalledWith(draft);
      expect(result.customerId).toBe(customerId);
      expect(result.globalPriceListId).toBe('gpl-mayoreo');
    });

    it('does not re-seed an explicitly-set price list', async () => {
      const draft = makeQuotation({
        globalPriceListId: 'gpl-cashier',
        priceListExplicitlySet: true,
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const customerId = randomUUID();
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => ({
            id: customerId,
            globalPriceListId: 'gpl-mayoreo',
          })),
        },
      });
      const service = buildService(repo, prisma);

      await service.assignCustomer(draft.id, { customerId });

      expect(draft.customerId).toBe(customerId);
      // Cashier's explicit choice is preserved.
      expect(draft.globalPriceListId).toBe('gpl-cashier');
    });

    it('throws 404 when the draft does not exist in the current tenant', async () => {
      const draft = makeQuotation();
      const customerId = randomUUID();
      const repo = makeRepo({
        findById: jest.fn(async () => null),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => ({
            id: customerId,
            globalPriceListId: null,
          })),
        },
      });
      const service = buildService(repo, prisma);

      await expect(
        service.assignCustomer(draft.id, { customerId }),
      ).rejects.toBeInstanceOf(QuotationNotFoundError);
    });

    it('throws 404 when the customer does not exist', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => null),
        },
      });
      const service = buildService(repo, prisma);

      await expect(
        service.assignCustomer(draft.id, { customerId: randomUUID() }),
      ).rejects.toBeInstanceOf(EntityNotFoundError);
    });

    it('rejects non-DRAFT quotations (already SENT)', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.assignCustomer(sent.id, { customerId: randomUUID() }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('setPriceList (T016)', () => {
    it('binds the draft to the new global price list and triggers recompute', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma({
        globalPriceList: {
          findUnique: jest.fn(async () => ({ id: 'gpl-mayoreo' })),
        },
      });
      const service = buildService(repo, prisma);

      const result = await service.setPriceList(draft.id, {
        globalPriceListId: 'gpl-mayoreo',
      });

      expect(
        prisma.getClient().globalPriceList.findUnique,
      ).toHaveBeenCalledWith({
        where: { id: 'gpl-mayoreo' },
        select: { id: true },
      });
      expect(draft.globalPriceListId).toBe('gpl-mayoreo');
      expect(draft.priceListExplicitlySet).toBe(true); // cashier explicit
      expect(repo.save).toHaveBeenCalledWith(draft);
      expect(result.globalPriceListId).toBe('gpl-mayoreo');
    });

    it('rejects an unknown global price list with 400 and leaves the draft unchanged', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma({
        globalPriceList: {
          findUnique: jest.fn(async () => null),
        },
      });
      const service = buildService(repo, prisma);

      await expect(
        service.setPriceList(draft.id, {
          globalPriceListId: 'gpl-does-not-exist',
        }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
      expect(draft.globalPriceListId).toBeNull();
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma({
        globalPriceList: {
          findUnique: jest.fn(async () => ({ id: 'gpl-mayoreo' })),
        },
      });
      const service = buildService(repo, prisma);

      await expect(
        service.setPriceList(sent.id, { globalPriceListId: 'gpl-mayoreo' }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  // pos-sale-ux-fixes / S3 — a line the new list cannot price (no row, or
  // a 0 non-default price the resolver omits) is quoted from PUBLICO.
  describe('setPriceList — default (PUBLICO) list fallback (S3)', () => {
    const staleLine = (overrides: Record<string, unknown> = {}) => ({
      id: 'item-1',
      quotationId: 'q-s3',
      productId: 'prod-1',
      variantId: null,
      productName: 'Croqueta',
      variantName: null,
      quantity: 5,
      // Price left by an older list (e.g. "Especial").
      unitPriceCents: 700,
      unitPriceCurrency: 'MXN',
      priceSource: 'PRICE_LIST',
      appliedPriceListId: null,
      customPriceCents: null,
      discountType: null,
      discountValue: null,
      discountAmountCents: 0,
      promotionId: null,
      taxableBaseCents: null,
      ivaRateClassification: null,
      chargeProductTaxesSnapshot: null,
      ...overrides,
    });

    const setup = (item: Record<string, unknown>) => {
      const draft = makeQuotation({ id: 'q-s3', items: [item] });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const prisma = makeTenantPrisma({
        globalPriceList: {
          findFirst: jest.fn(() => Promise.resolve({ id: 'gpl-publico' })),
          findUnique: jest.fn(() => Promise.resolve({ id: 'gpl-mayoreo' })),
        },
      });
      const productsService = makeProductsService();
      const service = buildService(repo, prisma, productsService);
      return { draft, service, productsService };
    };

    const priceMap = (key: string, quantity: number, cents: number) =>
      new Map([[key, new Map([[quantity, cents]])]]) as never;

    it('reprices a line Mayoreo cannot price from the tier-aware PUBLICO price', async () => {
      const { draft, service, productsService } = setup(staleLine());
      productsService.batchResolvePriceMap
        .mockResolvedValueOnce(new Map() as never)
        .mockResolvedValueOnce(priceMap('prod-1::::gpl-publico', 5, 800));

      await service.setPriceList(draft.id, {
        globalPriceListId: 'gpl-mayoreo',
      });

      expect(productsService.batchResolvePriceMap).toHaveBeenCalledTimes(2);
      expect(productsService.batchResolvePriceMap).toHaveBeenLastCalledWith([
        {
          productId: 'prod-1',
          variantId: null,
          priceListId: 'gpl-publico',
          globalPriceListId: 'gpl-publico',
          quantity: 5,
        },
      ]);
      expect(draft.items[0]).toMatchObject({
        unitPriceCents: 800,
        priceSource: 'PRICE_LIST',
      });
    });

    it('keeps the Mayoreo price when Mayoreo prices the line (no fallback call)', async () => {
      const { draft, service, productsService } = setup(staleLine());
      productsService.batchResolvePriceMap.mockResolvedValueOnce(
        priceMap('prod-1::::gpl-mayoreo', 5, 600),
      );

      await service.setPriceList(draft.id, {
        globalPriceListId: 'gpl-mayoreo',
      });

      expect(productsService.batchResolvePriceMap).toHaveBeenCalledTimes(1);
      expect(draft.items[0].unitPriceCents).toBe(600);
    });

    it('keeps the current price when PUBLICO cannot price the line either', async () => {
      const { draft, service, productsService } = setup(staleLine());
      productsService.batchResolvePriceMap.mockResolvedValue(
        new Map() as never,
      );

      await service.setPriceList(draft.id, {
        globalPriceListId: 'gpl-mayoreo',
      });

      expect(productsService.batchResolvePriceMap).toHaveBeenCalledTimes(2);
      expect(draft.items[0].unitPriceCents).toBe(700);
    });

    it('never reprices a CUSTOM line', async () => {
      const { draft, service, productsService } = setup(
        staleLine({
          priceSource: 'CUSTOM',
          customPriceCents: 700,
        }),
      );

      await service.setPriceList(draft.id, {
        globalPriceListId: 'gpl-mayoreo',
      });

      expect(productsService.batchResolvePriceMap).not.toHaveBeenCalled();
      expect(draft.items[0]).toMatchObject({
        unitPriceCents: 700,
        priceSource: 'CUSTOM',
      });
    });
  });

  describe('findOne (T013)', () => {
    it('returns the full quotation with lazy EXPIRED transition on read', async () => {
      const sent = makeQuotation({
        status: 'SENT',
        expiresAt: new Date('2020-01-01T00:00:00Z'),
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.findOne(sent.id);

      expect(result.status).toBe('SENT'); // persisted
      expect(result.effectiveStatus).toBe('EXPIRED'); // lazy
    });

    it('keeps SENT status when expiresAt is null', async () => {
      const sent = makeQuotation({ status: 'SENT', expiresAt: null });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.findOne(sent.id);

      expect(result.status).toBe('SENT');
      expect(result.effectiveStatus).toBe('SENT');
    });

    it('returns 404 (cross-tenant simulation) when the quotation is missing', async () => {
      const repo = makeRepo({
        findById: jest.fn(async () => null),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(service.findOne('non-existent-id')).rejects.toBeInstanceOf(
        QuotationNotFoundError,
      );
    });
  });

  describe('saleStatus of the linked sale ("Ver venta")', () => {
    const converted = (saleId: string | null) =>
      makeQuotation({
        status: 'CONVERTED_TO_SALE',
        convertedSaleId: saleId,
        convertedAt: new Date(),
      });

    it('findAll resolves every linked sale status with ONE tenant-scoped batched query (no N+1)', async () => {
      const rows = [
        converted('sale-draft'),
        converted('sale-confirmed'),
        converted('sale-deleted'),
        converted(null),
        makeQuotation(),
      ];
      const repo = makeRepo({
        findAll: jest.fn(async () => ({ data: rows, total: rows.length })),
      });
      const sale = {
        findMany: jest.fn(async () => [
          { id: 'sale-draft', status: 'DRAFT' },
          { id: 'sale-confirmed', status: 'CONFIRMED' },
        ]),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      };
      const prisma = makeTenantPrisma({ sale });
      const service = buildService(repo, prisma);

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(result.data.map((q) => q.saleStatus)).toEqual([
        'DRAFT',
        'CONFIRMED',
        null,
        null,
        null,
      ]);
      expect(sale.findMany).toHaveBeenCalledTimes(1);
      expect(sale.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['sale-draft', 'sale-confirmed', 'sale-deleted'] },
          tenantId: TENANT,
        },
        select: { id: true, status: true },
      });
      expect(sale.findUnique).not.toHaveBeenCalled();
      expect(sale.findFirst).not.toHaveBeenCalled();
    });

    it('findAll does not query sales when no row is linked', async () => {
      const repo = makeRepo({
        findAll: jest.fn(async () => ({
          data: [makeQuotation()],
          total: 1,
        })),
      });
      const sale = { findMany: jest.fn() };
      const service = buildService(repo, makeTenantPrisma({ sale }));

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(result.data[0]?.saleStatus).toBeNull();
      expect(sale.findMany).not.toHaveBeenCalled();
    });

    it('findOne exposes the linked sale status (CANCELED), null when the sale is gone', async () => {
      const q = converted('sale-1');
      const repo = makeRepo({ findById: jest.fn(async () => q) });
      const sale = {
        findMany: jest.fn(async () => [{ id: 'sale-1', status: 'CANCELED' }]),
      };
      const service = buildService(repo, makeTenantPrisma({ sale }));

      expect((await service.findOne(q.id)).saleStatus).toBe('CANCELED');

      sale.findMany.mockResolvedValueOnce([]);
      expect((await service.findOne(q.id)).saleStatus).toBeNull();
    });

    it('findOne on a non-converted quotation is null without a sale query', async () => {
      const q = makeQuotation();
      const repo = makeRepo({ findById: jest.fn(async () => q) });
      const sale = { findMany: jest.fn() };
      const service = buildService(repo, makeTenantPrisma({ sale }));

      expect((await service.findOne(q.id)).saleStatus).toBeNull();
      expect(sale.findMany).not.toHaveBeenCalled();
    });
  });

  describe('findAll (T014)', () => {
    it('returns paginated data + total', async () => {
      const items = [makeQuotation(), makeQuotation(), makeQuotation()];
      const repo = makeRepo({
        findAll: jest.fn(async () => ({ data: items, total: 3 })),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(repo.findAll).toHaveBeenCalledWith({
        page: 1,
        limit: 20,
        status: undefined,
        customerId: undefined,
        createdFrom: undefined,
        createdTo: undefined,
        sortBy: 'createdAt',
        sortOrder: 'desc',
      });
      expect(result.data).toHaveLength(3);
      expect(result.pagination).toEqual({
        page: 1,
        limit: 20,
        total: 3,
        totalPages: 1,
      });
    });

    it('computes totalPages = ceil(total/limit) and 0 when no rows', async () => {
      const repo = makeRepo({
        findAll: jest.fn(async () => ({ data: [], total: 0 })),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.findAll({ page: 1, limit: 20 });
      expect(result.pagination.totalPages).toBe(0);

      (repo.findAll as jest.Mock).mockResolvedValueOnce({
        data: [],
        total: 75,
      });
      const result2 = await service.findAll({ page: 1, limit: 20 });
      expect(result2.pagination.totalPages).toBe(4);
    });

    it('passes filters down to the repository (status, customerId, date range, sort)', async () => {
      const repo = makeRepo({
        findAll: jest.fn(async () => ({ data: [], total: 0 })),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const createdFrom = new Date('2026-01-01T00:00:00Z');
      const createdTo = new Date('2026-12-31T23:59:59Z');
      await service.findAll({
        page: 2,
        limit: 10,
        status: 'DRAFT',
        customerId: randomUUID(),
        createdFrom,
        createdTo,
        sortBy: 'totalCents',
        sortOrder: 'asc',
      });

      const passed = (repo.findAll as jest.Mock).mock
        .calls[0][0] as QuotationFindAllQuery;
      expect(passed).toMatchObject({
        page: 2,
        limit: 10,
        status: 'DRAFT',
        customerId: expect.any(String),
        createdFrom,
        createdTo,
        sortBy: 'totalCents',
        sortOrder: 'asc',
      });
    });

    it('forwards the advanced filters to the repository (search, status[], customerId[], expiry + total ranges)', async () => {
      const repo = makeRepo({
        findAll: jest.fn(async () => ({ data: [], total: 0 })),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const expiresFrom = new Date('2026-07-01T00:00:00Z');
      const expiresTo = new Date('2026-07-31T23:59:59Z');
      await service.findAll({
        page: 1,
        limit: 20,
        search: '  Maria  ',
        status: ['DRAFT', 'SENT'],
        customerId: [randomUUID(), randomUUID()],
        expiresFrom,
        expiresTo,
        minTotalCents: 0,
        maxTotalCents: 50000,
      });

      const passed = (repo.findAll as jest.Mock).mock
        .calls[0][0] as QuotationFindAllQuery;
      expect(passed).toMatchObject({
        page: 1,
        limit: 20,
        search: '  Maria  ',
        status: ['DRAFT', 'SENT'],
        customerId: expect.any(Array),
        expiresFrom,
        expiresTo,
        minTotalCents: 0,
        maxTotalCents: 50000,
        sortBy: 'createdAt',
        sortOrder: 'desc',
      });
    });

    it('applies lazy EXPIRED transition on each SENT row after the read', async () => {
      const sent = makeQuotation({
        status: 'SENT',
        expiresAt: new Date('2020-01-01T00:00:00Z'),
      });
      const draft = makeQuotation({ status: 'DRAFT' });
      const repo = makeRepo({
        findAll: jest.fn(async () => ({ data: [sent, draft], total: 2 })),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(result.data[0].effectiveStatus).toBe('EXPIRED');
      expect(result.data[1].effectiveStatus).toBe('DRAFT');
    });
  });

  describe('default sort/sortOrder when omitted', () => {
    it('uses createdAt desc on the repo call when query omits both', async () => {
      const repo = makeRepo({
        findAll: jest.fn(async () => ({ data: [], total: 0 })),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await service.findAll({ page: 1, limit: 20 });

      const passed = (repo.findAll as jest.Mock).mock.calls[0][0];
      expect(passed.sortBy ?? 'createdAt').toBe('createdAt');
      expect(passed.sortOrder ?? 'desc').toBe('desc');
    });
  });

  // ================================================================
  // WU3 — items + promotions + price override + expiry + cancel
  // ================================================================

  describe('WU3 — addItem', () => {
    it('resolves price via ProductsService and triggers a recompute with context=QUOTATION', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Product 1',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
        imageUrl: null,
        // WU2 (T2.1) — widened parent-product tax pair.
        ivaRate: 'IVA_16',
        chargeProductTaxes: true,
      });
      const engine = makeEngine();
      const service = buildService(repo, prisma, productsService, engine);

      const result = await service.addItem(draft.id, {
        productId: 'prod-1',
        quantity: 2,
      });

      expect(productsService.getProductInfoForSale).toHaveBeenCalledWith(
        'prod-1',
        null,
      );
      expect(draft.items).toHaveLength(1);
      expect(draft.items[0]?.productId).toBe('prod-1');
      expect(draft.items[0]?.quantity).toBe(2);
      expect(draft.items[0]?.unitPriceCents).toBe(1000);
      expect(draft.items[0]?.priceSource).toBe('PRICE_LIST');
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
      const engineInput = (engine.evaluate as jest.Mock).mock.calls[0][0];
      expect(engineInput.context).toBe('QUOTATION');
      expect(engineInput.lines).toHaveLength(1);
      expect(engineInput.lines[0].effectiveUnitPriceCents).toBe(1000);
      expect(repo.save).toHaveBeenCalledWith(draft);
      expect(result.id).toBe(draft.id);
    });

    it('does NOT call checkStockAvailability (stock check bypassed per spec)', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Product 1',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
        imageUrl: null,
        // WU2 (T2.1) — widened parent-product tax pair.
        ivaRate: 'IVA_16',
        chargeProductTaxes: true,
      });
      const engine = makeEngine();
      const service = buildService(repo, prisma, productsService, engine);

      await service.addItem(draft.id, { productId: 'prod-1', quantity: 1 });

      // No `checkStockAvailability` method on the products service mock —
      // strict-mode existence check (would FAIL if the service tried to
      // call it).
      expect(
        (productsService as unknown as { checkStockAvailability?: unknown })
          .checkStockAvailability,
      ).toBeUndefined();
    });

    it('throws 404 when the draft does not exist', async () => {
      const repo = makeRepo({
        findById: jest.fn(async () => null),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.addItem('missing', { productId: 'prod-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(QuotationNotFoundError);
    });

    it('throws 404 when the product does not exist', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockRejectedValue(
        new EntityNotFoundError('Product', 'prod-missing'),
      );
      const service = buildService(repo, prisma, productsService);

      await expect(
        service.addItem(draft.id, { productId: 'prod-missing', quantity: 1 }),
      ).rejects.toBeInstanceOf(EntityNotFoundError);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('refuses a new line for an archived product (PRODUCTOS-08)', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Product 1',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
        imageUrl: null,
        ivaRate: 'IVA_16',
        chargeProductTaxes: true,
        archived: true,
      });
      const service = buildService(repo, prisma, productsService);

      await expect(
        service.addItem(draft.id, { productId: 'prod-1', quantity: 1 }),
      ).rejects.toMatchObject({ code: 'PRODUCT_ARCHIVED' });
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.addItem(sent.id, { productId: 'prod-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('WU3 — updateItemQuantity', () => {
    it('updates the quantity and triggers a recompute', async () => {
      const draft = makeQuotation({
        items: [
          {
            id: 'item-1',
            quotationId: 'q-1',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      await service.updateItemQuantity(draft.id, 'item-1', { quantity: 5 });

      expect(draft.items[0]?.quantity).toBe(5);
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
      const engineInput = (engine.evaluate as jest.Mock).mock.calls[0][0];
      expect(engineInput.lines[0].quantity).toBe(5);
      expect(repo.save).toHaveBeenCalled();
    });

    it('rejects quantity < 1', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.updateItemQuantity(draft.id, 'item-1', { quantity: 0 }),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.updateItemQuantity(sent.id, 'item-1', { quantity: 2 }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
    });
  });

  describe('WU3 — removeItem', () => {
    it('removes the item and triggers a recompute', async () => {
      const draft = makeQuotation({
        items: [
          {
            id: 'item-1',
            quotationId: 'q-1',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
          {
            id: 'item-2',
            quotationId: 'q-1',
            productId: 'prod-2',
            variantId: null,
            productName: 'Product 2',
            variantName: null,
            quantity: 1,
            unitPriceCents: 2000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      await service.removeItem(draft.id, 'item-1');

      expect(draft.items).toHaveLength(1);
      expect(draft.items[0]?.id).toBe('item-2');
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.removeItem(sent.id, 'item-1'),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
    });
  });

  describe('WU3 — overrideItemPrice', () => {
    it('marks the item CUSTOM and triggers a recompute', async () => {
      const draft = makeQuotation({
        items: [
          {
            id: 'item-1',
            quotationId: 'q-1',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      await service.overrideItemPrice(draft.id, 'item-1', {
        unitPriceCents: 2500,
      });

      expect(draft.items[0]?.unitPriceCents).toBe(2500);
      expect(draft.items[0]?.priceSource).toBe('CUSTOM');
      expect(draft.items[0]?.customPriceCents).toBe(2500);
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
      // The engine still receives the persisted line (post-override
      // values) so it can re-evaluate per-line promos on the new
      // baseline. The reprice step (which would skip CUSTOM lines) is
      // a separate pass; the engine input is the post-reprice state.
      const engineInput = (engine.evaluate as jest.Mock).mock.calls[0][0];
      expect(engineInput.lines).toHaveLength(1);
      expect(engineInput.lines[0].effectiveUnitPriceCents).toBe(2500);
      expect(engineInput.context).toBe('QUOTATION');
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.overrideItemPrice(sent.id, 'item-1', { unitPriceCents: 100 }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
    });
  });

  describe('WU3 — applyManualPromotion / removeManualPromotion', () => {
    it('applyManualPromotion adds the id to the opt-in set and recomputes', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      await service.applyManualPromotion(draft.id, 'promo-m-1');

      expect(draft.optedInManualPromotionIds).toEqual(['promo-m-1']);
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
      const engineInput = (engine.evaluate as jest.Mock).mock.calls[0][0];
      expect(engineInput.optedInManualPromotionIds).toEqual(['promo-m-1']);
    });

    it('applyManualPromotion cross-clears the veto set (reactivation path)', async () => {
      const draft = makeQuotation({
        vetoedPromotionIds: ['promo-x'],
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await service.applyManualPromotion(draft.id, 'promo-x');

      expect(draft.optedInManualPromotionIds).toEqual(['promo-x']);
      expect(draft.vetoedPromotionIds).toEqual([]);
    });

    it('removeManualPromotion removes the id from the opt-in set and recomputes', async () => {
      const draft = makeQuotation({
        optedInManualPromotionIds: ['promo-m-1'],
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      await service.removeManualPromotion(draft.id, 'promo-m-1');

      expect(draft.optedInManualPromotionIds).toEqual([]);
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.applyManualPromotion(sent.id, 'promo-1'),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
      await expect(
        service.removeManualPromotion(sent.id, 'promo-1'),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
    });
  });

  describe('WU3 — vetoPromotion / optInPromotion', () => {
    it('vetoPromotion adds the id to the veto set and recomputes', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      await service.vetoPromotion(draft.id, 'promo-a-1');

      expect(draft.vetoedPromotionIds).toEqual(['promo-a-1']);
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
      const engineInput = (engine.evaluate as jest.Mock).mock.calls[0][0];
      expect(engineInput.vetoedPromotionIds).toEqual(['promo-a-1']);
    });

    it('optInPromotion removes the id from the veto set and recomputes', async () => {
      const draft = makeQuotation({
        vetoedPromotionIds: ['promo-a-1'],
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      await service.optInPromotion(draft.id, 'promo-a-1');

      expect(draft.vetoedPromotionIds).toEqual([]);
      expect(engine.evaluate).toHaveBeenCalledTimes(1);
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.vetoPromotion(sent.id, 'promo-1'),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
    });
  });

  describe('WU3 — setExpiry', () => {
    it('sets the expiry on a DRAFT quotation', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const expiry = new Date('2026-12-31T00:00:00Z');
      await service.setExpiry(draft.id, {
        expiresAt: expiry.toISOString(),
      });

      expect(draft.expiresAt).toEqual(expiry);
      expect(repo.save).toHaveBeenCalled();
    });

    it('null clears the expiry', async () => {
      const draft = makeQuotation({
        expiresAt: new Date('2026-12-31T00:00:00Z'),
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await service.setExpiry(draft.id, { expiresAt: null });

      expect(draft.expiresAt).toBeNull();
    });

    it('rejects non-DRAFT quotations', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.setExpiry(sent.id, {
          expiresAt: new Date('2026-12-31T00:00:00Z').toISOString(),
        }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
    });
  });

  describe('WU3 — cancel', () => {
    it('transitions a DRAFT quotation to CANCELLED with the given reason', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.cancel(draft.id, {
        cancelReason: 'CUSTOMER_REQUEST',
      });

      expect(result.status).toBe('CANCELLED');
      expect(result.cancelReason).toBe('CUSTOMER_REQUEST');
      expect(repo.save).toHaveBeenCalled();
      const saved = (repo.save as jest.Mock).mock.calls[0][0] as Quotation;
      expect(saved.status).toBe('CANCELLED');
    });

    it('is idempotent on CANCELLED (re-cancel returns the same instance)', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      // First cancel flips DRAFT to CANCELLED.
      const first = await service.cancel(draft.id, {
        cancelReason: 'CUSTOMER_REQUEST',
      });
      expect(first.status).toBe('CANCELLED');

      // Replace the repo mock so the next call returns the CANCELLED
      // entity (simulating a real persistence round-trip — the entity
      // layer is the source of truth).
      const persistedFirst = (repo.save as jest.Mock).mock
        .calls[0][0] as Quotation;
      expect(persistedFirst.status).toBe('CANCELLED');
      (repo.findById as jest.Mock).mockResolvedValueOnce(persistedFirst);
      const second = await service.cancel(persistedFirst.id, {
        cancelReason: 'OTHER',
      });
      expect(second.status).toBe('CANCELLED');
      // The pre-existing cancelReason is preserved — the entity's
      // `cancel` is idempotent on CANCELLED.
      expect(second.cancelReason).toBe('CUSTOMER_REQUEST');
    });

    it('can transition from SENT to CANCELLED', async () => {
      const sent = makeQuotation({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      const result = await service.cancel(sent.id, { cancelReason: 'OTHER' });
      expect(result.status).toBe('CANCELLED');
    });

    it('throws 404 when the draft does not exist', async () => {
      const repo = makeRepo({
        findById: jest.fn(async () => null),
        save: jest.fn(),
      });
      const prisma = makeTenantPrisma();
      const service = buildService(repo, prisma);

      await expect(
        service.cancel('missing', { cancelReason: 'OTHER' }),
      ).rejects.toBeInstanceOf(QuotationNotFoundError);
    });
  });

  describe('WU3 — recompute idempotency (T039)', () => {
    it('two back-to-back recomputes on the same draft yield the same applied state', async () => {
      const draft = makeQuotation({
        items: [
          {
            id: 'item-1',
            quotationId: 'q-1',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma();
      const engine = makeEngine();
      const service = buildService(repo, prisma, undefined, engine);

      const first = await service.updateItemQuantity(draft.id, 'item-1', {
        quantity: 3,
      });
      const itemsBefore = JSON.stringify(draft.items);
      const firstTotals = {
        subtotal: first.subtotalCents,
        discount: first.discountCents,
        total: first.totalCents,
      };
      const engineCallsBefore = (engine.evaluate as jest.Mock).mock.calls
        .length;

      // Second recompute via updateItemQuantity with the same value —
      // items stay the same; engine still runs but the input is byte-
      // equal to the previous run.
      const second = await service.updateItemQuantity(draft.id, 'item-1', {
        quantity: 3,
      });
      const itemsAfter = JSON.stringify(draft.items);

      expect(itemsAfter).toBe(itemsBefore);
      expect(second.subtotalCents).toBe(firstTotals.subtotal);
      expect(second.discountCents).toBe(firstTotals.discount);
      expect(second.totalCents).toBe(firstTotals.total);
      expect((engine.evaluate as jest.Mock).mock.calls.length).toBe(
        engineCallsBefore + 1,
      );
    });
  });

  // ── WU4 — send() atomic flow ───────────────────────────────────────

  describe('WU4 — send() (T042–T045, T047)', () => {
    const draftWithItemAndCustomer = (
      overrides: Record<string, unknown> = {},
    ) =>
      makeQuotation({
        items: [
          {
            id: 'item-1',
            quotationId: 'q-1',
            productId: 'prod-1',
            variantId: null,
            productName: 'Camisa',
            variantName: null,
            quantity: 2,
            unitPriceCents: 5000,
            unitPriceCurrency: 'MXN',
          },
        ],
        customerId: 'cust-1',
        ...overrides,
      });

    const customerWithEmail = {
      id: 'cust-1',
      firstName: 'Maria',
      lastName: null,
      globalPriceListId: null,
    };

    const makeCustomerPrisma = (customer: typeof customerWithEmail | null) =>
      makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () =>
            customer ? { ...customer, email: 'maria@example.com' } : null,
          ),
        },
      });

    it('send flips a DRAFT quotation to SENT on Resend success (T042)', async () => {
      const draft = draftWithItemAndCustomer();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      // Seller exists in the tenant user table → the email must render
      // the display name, not the raw UUID.
      const prisma = makeTenantPrisma({
        user: {
          findUnique: jest.fn(async () => ({
            id: SELLER,
            name: 'Berlín Pérez',
          })),
        },
        customer: {
          findUnique: jest.fn(async () => ({
            ...customerWithEmail,
            email: 'maria@example.com',
          })),
        },
      });
      const service = buildService(
        repo,
        prisma,
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      const result = await service.send(draft.id);

      // audit COT-05 — the answer is now the full quotation + sentTo.
      expect(result).toMatchObject({
        id: draft.id,
        status: 'SENT',
        effectiveStatus: 'SENT',
        sentTo: 'maria@example.com',
      });
      // The mailer MUST have been called with the rendered HTML +
      // PDF attachment.
      expect(mailer.send).toHaveBeenCalledTimes(1);
      const mailInput = (mailer.send as jest.Mock).mock
        .calls[0][0] as SendMailInput;
      expect(mailInput.to).toEqual(['maria@example.com']);
      expect(mailInput.subject).toContain('Cotización');
      expect(mailInput.attachments).toHaveLength(1);
      expect(mailInput.attachments![0].filename).toMatch(
        /^cotizacion-.+\.pdf$/,
      );
      expect(mailInput.attachments![0].contentType).toBe('application/pdf');
      // The rendered HTML must carry the seller's display name (not
      // the UUID) and a readable localized date (not the raw ISO).
      const createdAtIso = (draft.createdAt ?? new Date()).toISOString();
      expect(mailInput.html).toContain('Berlín Pérez');
      expect(mailInput.html).not.toContain(SELLER);
      // Localized date renders as DD/MM/YYYY — the raw ISO never leaks.
      expect(mailInput.html).toMatch(/\d{2}\/\d{2}\/\d{4}/);
      expect(mailInput.html).not.toContain(createdAtIso);
      // The save MUST carry the SENT entity — verify by inspecting the
      // save call args.
      expect(repo.save).toHaveBeenCalledTimes(1);
      const persistedArg = (repo.save as jest.Mock).mock
        .calls[0][0] as Quotation;
      expect(persistedArg.status).toBe('SENT');
    });

    it('send rejects with 422 QUOTATION_CUSTOMER_HAS_NO_EMAIL when customer has no email (T043)', async () => {
      const draft = draftWithItemAndCustomer();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      // Customer exists but with email=null
      const prisma = makeTenantPrisma({
        customer: {
          findUnique: jest.fn(async () => ({
            id: 'cust-1',
            firstName: 'Maria',
            lastName: null,
            email: null,
          })),
        },
      });
      const service = buildService(
        repo,
        prisma,
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      await expect(service.send(draft.id)).rejects.toBeInstanceOf(
        QuotationCustomerHasNoEmailError,
      );
      // No email was sent; no PDF was rendered; no save happened.
      expect(mailer.send).not.toHaveBeenCalled();
      expect(pdfService.renderQuotationPdfToBuffer).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('send rejects with 422 QUOTATION_CUSTOMER_HAS_NO_EMAIL when customer is missing (T043)', async () => {
      const draft = draftWithItemAndCustomer();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      const service = buildService(
        repo,
        makeCustomerPrisma(null),
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      await expect(service.send(draft.id)).rejects.toBeInstanceOf(
        QuotationCustomerHasNoEmailError,
      );
      expect(mailer.send).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('send returns 502 ServiceUnavailableException on Resend failure — status stays DRAFT (T044)', async () => {
      const draft = draftWithItemAndCustomer();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const mailer = makeMailer();
      mailer.send.mockRejectedValueOnce(new Error('Resend 502: bad gateway'));
      const pdfService = makePdfService();
      const service = buildService(
        repo,
        makeCustomerPrisma(customerWithEmail),
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      await expect(service.send(draft.id)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      // The PDF was rendered (the render precedes the mailer call),
      // but the SENT transition never happened.
      expect(pdfService.renderQuotationPdfToBuffer).toHaveBeenCalledTimes(1);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('send throws 409 QUOTATION_NOT_DRAFT when called on a SENT quotation (T045)', async () => {
      const sent = draftWithItemAndCustomer({ status: 'SENT' });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === sent.id ? sent : null)),
        save: jest.fn(),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      const service = buildService(
        repo,
        makeCustomerPrisma(customerWithEmail),
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      try {
        await service.send(sent.id);
        fail('expected BusinessRuleViolationError');
      } catch (err) {
        expect(err).toBeInstanceOf(BusinessRuleViolationError);
        expect((err as BusinessRuleViolationError).code).toBe(
          'QUOTATION_NOT_DRAFT',
        );
      }
      expect(mailer.send).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('send throws 422 QUOTATION_HAS_NO_ITEMS when the draft has zero items (T045)', async () => {
      const draft = makeQuotation({ items: [] });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      const service = buildService(
        repo,
        makeCustomerPrisma(customerWithEmail),
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      await expect(service.send(draft.id)).rejects.toBeInstanceOf(
        QuotationHasNoItemsError,
      );
      expect(mailer.send).not.toHaveBeenCalled();
      expect(pdfService.renderQuotationPdfToBuffer).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('send throws 404 QuotationNotFoundError when the id does not exist', async () => {
      const repo = makeRepo({
        findById: jest.fn(async () => null),
        save: jest.fn(),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      const service = buildService(
        repo,
        makeTenantPrisma(),
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      await expect(
        service.send('00000000-0000-4000-8000-000000000099'),
      ).rejects.toBeInstanceOf(QuotationNotFoundError);
      expect(mailer.send).not.toHaveBeenCalled();
    });

    it('send with sendEmail=false skips the mailer and still flips to SENT (T047)', async () => {
      // A "finalize without email" path for sales reps who deliver
      // the PDF in person. The SENT transition is identical; only
      // the mailer call is skipped.
      const draft = draftWithItemAndCustomer();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      const service = buildService(
        repo,
        makeTenantPrisma(), // no customer — fine when sendEmail=false
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      const result = await service.send(draft.id, false);

      // audit COT-05 — the answer is now the full quotation + sentTo.
      expect(result).toMatchObject({
        id: draft.id,
        status: 'SENT',
        effectiveStatus: 'SENT',
        sentTo: null,
      });
      expect(mailer.send).not.toHaveBeenCalled();
      // PDF still rendered (it's a side-effect — even a finalize-without-
      // email path produces the PDF for the in-person handoff).
      expect(pdfService.renderQuotationPdfToBuffer).toHaveBeenCalledTimes(1);
      expect(repo.save).toHaveBeenCalledTimes(1);
      expect(
        ((repo.save as jest.Mock).mock.calls[0][0] as Quotation).status,
      ).toBe('SENT');
    });

    it('send renders the PDF in the correct format with the wire DTO', async () => {
      const draft = draftWithItemAndCustomer();
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const mailer = makeMailer();
      const pdfService = makePdfService();
      const service = buildService(
        repo,
        makeCustomerPrisma(customerWithEmail),
        undefined,
        undefined,
        mailer,
        pdfService,
      );

      await service.send(draft.id, false);

      expect(pdfService.renderQuotationPdfToBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          id: draft.id,
          status: 'DRAFT',
          customerId: 'cust-1',
        }),
        'quotation-a4',
      );
    });
  });

  describe('assignSeller', () => {
    it('assigns a different seller on a DRAFT quotation and returns the response with the seller name', async () => {
      const draft = makeQuotation({ sellerUserId: SELLER });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(async (q) => q),
      });
      const prisma = makeTenantPrisma({
        user: {
          findUnique: jest.fn(async () => ({
            id: 'seller-2',
            name: 'Pedro Pérez',
          })),
        },
      });
      const service = buildService(repo, prisma);

      const result = await service.assignSeller(draft.id, {
        sellerUserId: 'seller-2',
      });

      expect(repo.save).toHaveBeenCalledTimes(1);
      const saved = (repo.save as jest.Mock).mock.calls[0][0] as Quotation;
      expect(saved.sellerUserId).toBe('seller-2');
      expect(result.sellerUserId).toBe('seller-2');
      expect(result.seller).toEqual({ id: 'seller-2', name: 'Pedro Pérez' });
    });

    it('falls back to the raw seller id on the wire when the user record is missing', async () => {
      // The seller-name fallback lives in `loadSellerNameForWire` (used
      // by `toResponse`) — a quotation whose seller user was later
      // deleted still renders the UUID as the display name.
      const draft = makeQuotation({ sellerUserId: SELLER });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
      });
      // Default `makeTenantPrisma` user.findUnique → null.
      const service = buildService(repo, makeTenantPrisma());

      const result = await service.findOne(draft.id);

      expect(result.seller).toEqual({ id: SELLER, name: SELLER });
    });

    it('throws 404 QuotationNotFoundError when the quotation is missing', async () => {
      const repo = makeRepo({
        findById: jest.fn(async () => null),
      });
      const service = buildService(repo, makeTenantPrisma());

      await expect(
        service.assignSeller('missing-id', { sellerUserId: 'seller-2' }),
      ).rejects.toBeInstanceOf(QuotationNotFoundError);
    });

    it('throws 404 QuotationSellerNotFoundError when the seller user does not exist', async () => {
      const draft = makeQuotation({ sellerUserId: SELLER });
      const repo = makeRepo({
        findById: jest.fn(async (id) => (id === draft.id ? draft : null)),
        save: jest.fn(),
      });
      // Default `makeTenantPrisma` user.findUnique → null (seller missing).
      const service = buildService(repo, makeTenantPrisma());

      await expect(
        service.assignSeller(draft.id, { sellerUserId: 'ghost-user' }),
      ).rejects.toBeInstanceOf(QuotationSellerNotFoundError);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  // ── WU2 — T2.2 snapshot orchestration (addItem + DRAFT reprice) ─────

  describe('WU2 T2.2 — product tax snapshot orchestration', () => {
    /** Full `getProductInfoForSale` payload including the T2.1 tax pair. */
    const productInfoPayload = (overrides: Record<string, unknown> = {}) => ({
      productId: 'prod-1',
      productName: 'Product 1',
      variantId: null,
      variantName: null,
      unitPriceCents: 1000,
      imageUrl: null,
      ivaRate: 'IVA_16' as QuotationIvaRateClassification,
      chargeProductTaxes: true,
      ...overrides,
    });

    /** A persisted PRICE_LIST line fixture for recompute tests. */
    const priceListItem = (overrides: Record<string, unknown> = {}) => ({
      id: 'item-1',
      quotationId: 'q-x',
      productId: 'prod-1',
      variantId: null,
      productName: 'Product 1',
      variantName: null,
      quantity: 1,
      unitPriceCents: 1000,
      unitPriceCurrency: 'MXN',
      priceSource: 'PRICE_LIST',
      appliedPriceListId: 'pl-1',
      customPriceCents: null,
      discountType: null,
      discountValue: null,
      discountAmountCents: 0,
      promotionId: null,
      taxableBaseCents: null,
      ivaRateClassification: null,
      chargeProductTaxesSnapshot: null,
      ...overrides,
    });

    /** Resolver stub: resolves `(productId, variantId) → priceMap@qty`. */
    const resolvePriceFor = (
      productsService: ReturnType<typeof makeProductsService>,
      key: string,
      quantity: number,
      priceCents: number,
    ) => {
      const inner = new Map<number, number>([[quantity, priceCents]]);
      const outer = new Map<string, Map<number, number>>([[key, inner]]);
      (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
        outer,
      );
    };

    it('addItem snapshots all three tax fields from the parent product', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload(),
      );
      const service = buildService(repo, makeTenantPrisma(), productsService);

      await service.addItem(draft.id, { productId: 'prod-1', quantity: 2 });

      const line = draft.items[0];
      expect(line.ivaRateClassification).toBe('IVA_16');
      expect(line.chargeProductTaxesSnapshot).toBe(true);
      // 1000c × 2 @ IVA_16 → base = floor((200000 + 50) / 116) = 1724c.
      expect(line.taxableBaseCents).toBe(1724);
      expect(line.hasCompleteTaxSnapshot).toBe(true);
    });

    it('variant line inherits the parent product tax pair', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload({
          variantId: 'var-1',
          variantName: 'Roja M',
          // The product-service widening guarantees the parent's pair
          // even on the variant branch (T2.1).
          ivaRate: 'IVA_8',
          chargeProductTaxes: true,
        }),
      );
      const service = buildService(repo, makeTenantPrisma(), productsService);

      await service.addItem(draft.id, {
        productId: 'prod-1',
        variantId: 'var-1',
        quantity: 1,
      });

      const line = draft.items[0];
      expect(line.ivaRateClassification).toBe('IVA_8');
      expect(line.chargeProductTaxesSnapshot).toBe(true);
    });

    it('rejects a non-DRAFT add before any product lookup or persistence', async () => {
      const sent = makeQuotation({ status: 'SENT', id: 'q-sent' });
      // Named local mock handle: asserting on this jest.fn (not on
      // `repo.save`'s method reference) keeps the unbound-method
      // diagnostic out of the NEW test surface.
      const save = jest.fn();
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === sent.id ? sent : null),
        ),
        save,
      });
      const productsService = makeProductsService();
      const service = buildService(repo, makeTenantPrisma(), productsService);

      await expect(
        service.addItem(sent.id, { productId: 'prod-1', quantity: 1 }),
      ).rejects.toBeInstanceOf(BusinessRuleViolationError);
      expect(productsService.getProductInfoForSale).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    });

    it('a successful PRICE_LIST reprice re-snapshots the classification from the CURRENT product and re-derives the base', async () => {
      // Historic line was snapshotted at IVA_16; the admin has since
      // re-classified the product to IVA_0. A DRAFT reprice re-reads
      // the CURRENT metadata (the line is being repriced, not just
      // re-taxed).
      const draft = makeQuotation({
        id: 'q-x',
        items: [
          priceListItem({
            quantity: 1,
            unitPriceCents: 1000,
            ivaRateClassification: 'IVA_16',
            chargeProductTaxesSnapshot: true,
            taxableBaseCents: 862,
          }),
        ],
      });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      // The product's CURRENT tax state (post-edit).
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload({ ivaRate: 'IVA_0' }),
      );
      resolvePriceFor(productsService, 'prod-1::::pl-1', 2, 2000);
      const service = buildService(repo, makeTenantPrisma(), productsService);

      await service.updateItemQuantity(draft.id, 'item-1', { quantity: 2 });

      const line = draft.items[0];
      expect(line.ivaRateClassification).toBe('IVA_0');
      expect(line.chargeProductTaxesSnapshot).toBe(true);
      // Repriced to 2000c/unit × qty 2 = 4000c inclusive @ IVA_0 →
      // base = floor((400000 + 50) / 100) = 4000c.
      expect(line.taxableBaseCents).toBe(4000);
    });

    it('seeds the request-local metadata cache from addItem so a repriced new line is not looked up twice', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload(),
      );
      // The fresh line resolves its price in the SAME recompute.
      resolvePriceFor(productsService, 'prod-1::::pl-1', 2, 1000);
      const service = buildService(repo, makeTenantPrisma(), productsService);

      await service.addItem(draft.id, { productId: 'prod-1', quantity: 2 });

      expect(productsService.getProductInfoForSale).toHaveBeenCalledTimes(1);
      expect(draft.items[0].ivaRateClassification).toBe('IVA_16');
    });

    it('dedupes one metadata lookup per recompute and starts a FRESH cache on the next mutation', async () => {
      // Two duplicate PRICE_LIST lines sharing (productId, variantId);
      // historic rows carry null snapshots so the recompute must
      // complete both from the CURRENT product metadata.
      const draft = makeQuotation({
        id: 'q-x',
        items: [
          priceListItem({ id: 'item-1', quantity: 1, unitPriceCents: 1000 }),
          priceListItem({ id: 'item-2', quantity: 1, unitPriceCents: 1000 }),
        ],
      });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload(),
      );
      // Both lines resolve a price in both mutations (qty 1 and 2).
      const tierMap = new Map([
        [
          'prod-1::::pl-1',
          new Map([
            [1, 1000],
            [2, 1000],
          ]),
        ],
      ]);
      (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
        tierMap,
      );
      const service = buildService(repo, makeTenantPrisma(), productsService);

      const first = await service.updateItemQuantity(draft.id, 'item-1', {
        quantity: 2,
      });

      // Exactly ONE deduplicated metadata lookup across both duplicate
      // lines within the single recompute.
      expect(productsService.getProductInfoForSale).toHaveBeenCalledTimes(1);
      // Both lines persist complete snapshots + re-derived bases.
      for (const line of draft.items) {
        expect(line.ivaRateClassification).toBe('IVA_16');
        expect(line.chargeProductTaxesSnapshot).toBe(true);
        expect(line.hasCompleteTaxSnapshot).toBe(true);
      }
      // 2000c @ IVA_16 → base 1724c (IVA 276c); 1000c @ IVA_16 → base
      // 862c (IVA 138c).
      expect(draft.items[0].taxableBaseCents).toBe(1724);
      expect(draft.items[1].taxableBaseCents).toBe(862);
      expect(
        (first as unknown as Record<string, unknown>).ivaBreakdown,
      ).toEqual([{ classification: 'IVA_16', amountCents: 414 }]);

      // SECOND public mutation — the admin re-classified the product to
      // IVA_8 since the first recompute. The per-invocation cache must
      // NOT leak: exactly one NEW lookup, and the classification
      // refreshes to the CURRENT metadata.
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload({ ivaRate: 'IVA_8' }),
      );

      const second = await service.updateItemQuantity(draft.id, 'item-2', {
        quantity: 2,
      });

      expect(productsService.getProductInfoForSale).toHaveBeenCalledTimes(2);
      for (const line of draft.items) {
        expect(line.ivaRateClassification).toBe('IVA_8');
        expect(line.chargeProductTaxesSnapshot).toBe(true);
      }
      // 2000c @ IVA_8 → base = floor(200050 / 108) = 1852c (IVA 148c).
      expect(draft.items[0].taxableBaseCents).toBe(1852);
      expect(draft.items[1].taxableBaseCents).toBe(1852);
      expect(
        (second as unknown as Record<string, unknown>).ivaBreakdown,
      ).toEqual([{ classification: 'IVA_8', amountCents: 296 }]);
    });

    it('a CUSTOM line keeps its classification but re-derives the base from the final post-discount amount, with no product lookup', async () => {
      const draft = makeQuotation({
        id: 'q-x',
        items: [
          priceListItem({
            priceSource: 'CUSTOM',
            customPriceCents: 1000,
            ivaRateClassification: 'IVA_16',
            chargeProductTaxesSnapshot: true,
            taxableBaseCents: 862,
          }),
        ],
      });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload({ ivaRate: 'IVA_0' }),
      );
      const service = buildService(repo, makeTenantPrisma(), productsService);

      await service.updateItemQuantity(draft.id, 'item-1', { quantity: 2 });

      // Sticky line: never re-classified (the admin's IVA_0 edit does
      // NOT leak onto the CUSTOM line).
      expect(draft.items[0].ivaRateClassification).toBe('IVA_16');
      // Base re-derived from 1000c × 2 @ IVA_16 → 1724c.
      expect(draft.items[0].taxableBaseCents).toBe(1724);
      expect(productsService.getProductInfoForSale).not.toHaveBeenCalled();
    });

    it('an incomplete historic row stays incomplete when its line is not repriced', async () => {
      const draft = makeQuotation({
        id: 'q-x',
        items: [priceListItem({ quantity: 1, unitPriceCents: 1000 })],
      });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      // No resolvable price → the line is NOT repriced → no resnapshot.
      productsService.batchResolvePriceMap.mockResolvedValue(
        new Map() as never,
      );
      const service = buildService(repo, makeTenantPrisma(), productsService);

      await service.updateItemQuantity(draft.id, 'item-1', { quantity: 2 });

      expect(draft.items[0].ivaRateClassification).toBeNull();
      expect(draft.items[0].taxableBaseCents).toBeNull();
    });

    it.each(['SENT', 'EXPIRED'] as const)(
      'a %s quotation read performs no product lookup and uses the stored snapshots',
      async (status) => {
        const frozen = makeQuotation({
          status,
          id: 'q-frozen',
          items: [
            priceListItem({
              ivaRateClassification: 'IVA_16',
              chargeProductTaxesSnapshot: true,
              taxableBaseCents: 862,
            }),
          ],
        });
        const repo = makeRepo({
          findById: jest.fn((id) =>
            Promise.resolve(id === frozen.id ? frozen : null),
          ),
        });
        const productsService = makeProductsService();
        // Even though the admin edited the product since send time.
        productsService.getProductInfoForSale.mockResolvedValue(
          productInfoPayload({ ivaRate: 'IVA_8' }),
        );
        const service = buildService(repo, makeTenantPrisma(), productsService);

        const result = await service.findOne(frozen.id);

        // No product metadata lookup and no price re-resolution on any
        // read path.
        expect(productsService.getProductInfoForSale).not.toHaveBeenCalled();
        expect(productsService.batchResolvePriceMap).not.toHaveBeenCalled();
        // Stored snapshots survive the read untouched.
        expect(frozen.items[0].ivaRateClassification).toBe('IVA_16');
        expect(frozen.items[0].chargeProductTaxesSnapshot).toBe(true);
        expect(frozen.items[0].taxableBaseCents).toBe(862);
        expect(result.items).toHaveLength(1);
        // The wire response reflects the STORED snapshot
        // (1000c − 862c = 138c @ IVA_16), not the admin's current IVA_8
        // state.
        expect(
          (result as unknown as Record<string, unknown>).ivaBreakdown,
        ).toEqual([{ classification: 'IVA_16', amountCents: 138 }]);
      },
    );
  });

  // ── WU2 — T2.3 activated wire contract (service-level) ─────────────

  describe('WU2 T2.3 — externally observable wire activation', () => {
    const productInfoPayload = (overrides: Record<string, unknown> = {}) => ({
      productId: 'prod-1',
      productName: 'Product 1',
      variantId: null,
      variantName: null,
      unitPriceCents: 1000,
      imageUrl: null,
      ivaRate: 'IVA_16' as QuotationIvaRateClassification,
      chargeProductTaxes: true,
      ...overrides,
    });

    it('addItem read paths expose ivaBreakdown and no longer carry taxRate/taxCents', async () => {
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload(),
      );
      const service = buildService(repo, makeTenantPrisma(), productsService);

      // Produce the snapshot via the addItem pipeline, then READ the
      // quotation through the public service surface.
      await service.addItem(draft.id, { productId: 'prod-1', quantity: 2 });
      const result = await service.findOne(draft.id);

      const wire = result as unknown as Record<string, unknown>;
      // The legacy root rate + informational taxCents are GONE from
      // every read path (they never participated in the totals).
      expect(wire).not.toHaveProperty('taxRate');
      expect(wire).not.toHaveProperty('taxCents');
      // Line total = 1000c × 2 = 2000c; base =
      // floor((200000 + 50) / 116) = 1724c → included IVA = 276c.
      expect(wire.ivaBreakdown).toEqual([
        { classification: 'IVA_16', amountCents: 276 },
      ]);
    });

    it('an incomplete line keeps the breakdown empty on the wire (no fabricated zero)', async () => {
      const legacy = makeQuotation({
        items: [
          {
            id: 'item-1',
            quotationId: 'q-x',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === legacy.id ? legacy : null),
        ),
      });
      const service = buildService(repo, makeTenantPrisma());

      const result = await service.findOne(legacy.id);

      expect(
        (result as unknown as Record<string, unknown>).ivaBreakdown,
      ).toEqual([]);
    });
  });

  // ── WU2 — T2.4 triangulation: legacy PATCH isolation (service) ─────

  describe('WU2 T2.4 — deprecated setTaxRate persists only the root rate', () => {
    const productInfoPayload = (overrides: Record<string, unknown> = {}) => ({
      productId: 'prod-1',
      productName: 'Product 1',
      variantId: null,
      variantName: null,
      unitPriceCents: 1000,
      imageUrl: null,
      ivaRate: 'IVA_16' as QuotationIvaRateClassification,
      chargeProductTaxes: true,
      ...overrides,
    });

    it('persists only the root taxRate and leaves the next breakdown/PDF input byte-identical', async () => {
      // Snapshot-complete draft produced through the real addItem
      // pipeline so the breakdown is populated by the producer.
      const draft = makeQuotation();
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const productsService = makeProductsService();
      productsService.getProductInfoForSale.mockResolvedValue(
        productInfoPayload(),
      );
      const service = buildService(repo, makeTenantPrisma(), productsService);
      await service.addItem(draft.id, { productId: 'prod-1', quantity: 2 });

      // The state that drives `ivaBreakdown[]` AND the PDF aggregate
      // input (Σ breakdown via toResponse) — captured BEFORE the
      // deprecated PATCH.
      const breakdownBefore = draft.computeIvaBreakdown();
      const wireBefore = draft.toResponse();
      const snapshotsBefore = draft.items.map((i) => ({
        ivaRateClassification: i.ivaRateClassification,
        chargeProductTaxesSnapshot: i.chargeProductTaxesSnapshot,
        taxableBaseCents: i.taxableBaseCents,
      }));

      const result = await service.setTaxRate(draft.id, 0.08);

      // Only the legacy root column moved.
      expect(draft.taxRate).toBe(0.08);
      expect(
        (result as unknown as Record<string, unknown>).taxRate,
      ).toBeUndefined(); // wire removed in T2.3
      // Byte-identical breakdown and wire (the PDF aggregate input).
      expect(draft.computeIvaBreakdown()).toEqual(breakdownBefore);
      expect(JSON.stringify(draft.toResponse())).toBe(
        JSON.stringify(wireBefore),
      );
      // No line snapshot was touched.
      expect(
        draft.items.map((i) => ({
          ivaRateClassification: i.ivaRateClassification,
          chargeProductTaxesSnapshot: i.chargeProductTaxesSnapshot,
          taxableBaseCents: i.taxableBaseCents,
        })),
      ).toEqual(snapshotsBefore);
    });

    it('a root taxRate differing from every line snapshot does not move any service-read total', async () => {
      const draft = makeQuotation({
        items: [
          {
            id: 'item-1',
            quotationId: 'q-x',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 11600,
            unitPriceCurrency: 'MXN',
            ivaRateClassification: 'IVA_16',
            chargeProductTaxesSnapshot: true,
            taxableBaseCents: 10000,
          },
        ],
      });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
        save: jest.fn((q) => Promise.resolve(q)),
      });
      const service = buildService(repo, makeTenantPrisma());

      const before = await service.findOne(draft.id);
      const after = await service.setTaxRate(draft.id, 0.42);

      expect(before.totalCents).toBe(11600);
      expect(after.totalCents).toBe(before.totalCents);
      expect(after.subtotalCents).toBe(before.subtotalCents);
      expect(after.discountCents).toBe(before.discountCents);
      expect(after.ivaBreakdown).toEqual(before.ivaBreakdown);
    });

    it('keeps Σ ivaBreakdown = totalCents − Σ taxableBaseCents on a mixed-discount service read', async () => {
      const draft = makeQuotation({
        items: [
          {
            id: 'item-d16',
            quotationId: 'q-x',
            productId: 'prod-1',
            variantId: null,
            productName: 'Product 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 10440, // post 10% promo
            unitPriceCurrency: 'MXN',
            ivaRateClassification: 'IVA_16',
            chargeProductTaxesSnapshot: true,
            taxableBaseCents: 9000,
          },
          {
            id: 'item-nt',
            quotationId: 'q-x',
            productId: 'prod-2',
            variantId: null,
            productName: 'Product 2',
            variantName: null,
            quantity: 1,
            unitPriceCents: 900,
            unitPriceCurrency: 'MXN',
            ivaRateClassification: 'IVA_16',
            chargeProductTaxesSnapshot: false,
            taxableBaseCents: 900,
          },
        ],
      });
      const repo = makeRepo({
        findById: jest.fn((id) =>
          Promise.resolve(id === draft.id ? draft : null),
        ),
      });
      const service = buildService(repo, makeTenantPrisma());

      const result = await service.findOne(draft.id);

      const sumIva = result.ivaBreakdown.reduce((s, b) => s + b.amountCents, 0);
      const sumBases = draft.items.reduce(
        (s, item) => s + (item.taxableBaseCents ?? 0),
        0,
      );
      // 1440 (IVA_16 post-discount) + 0 (NOT_TAXABLE) = 11340 − 9900.
      expect(sumIva).toBe(1440);
      expect(sumBases).toBe(9900);
      expect(sumIva).toBe(result.totalCents - sumBases);
    });
  });
});

// ── quotation-sale-conversion / T1 follow-up — send vs conversion race ──
describe('QuotationsService.send — a quotation converted mid-send is never emailed', () => {
  it('re-reads the status right before emailing and rejects with QUOTATION_NOT_DRAFT without calling the mailer or saving', async () => {
    const item = {
      id: 'item-1',
      quotationId: 'q-1',
      productId: 'prod-1',
      variantId: null,
      productName: 'Camisa',
      variantName: null,
      quantity: 1,
      unitPriceCents: 5000,
      unitPriceCurrency: 'MXN',
    };
    const draft = makeQuotation({ items: [item], customerId: 'cust-1' });
    const converted = makeQuotation({
      id: draft.id,
      items: [item],
      customerId: 'cust-1',
      status: 'CONVERTED_TO_SALE',
      convertedSaleId: 'sale-1',
    });
    const repo = makeRepo({
      // First read: still DRAFT. A conversion commits while the PDF renders.
      findById: jest
        .fn()
        .mockResolvedValueOnce(draft)
        .mockResolvedValue(converted),
      save: jest.fn(async (q) => q),
    });
    const mailer = makeMailer();
    const prisma = makeTenantPrisma({
      customer: {
        findUnique: jest.fn(async () => ({
          id: 'cust-1',
          firstName: 'Maria',
          lastName: null,
          email: 'maria@example.com',
        })),
      },
    });
    const service = buildService(repo, prisma, undefined, undefined, mailer);

    await expect(service.send(draft.id)).rejects.toMatchObject({
      code: 'QUOTATION_NOT_DRAFT',
    });
    expect(mailer.send).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });
});
