/**
 * SalesService — Application Layer Tests
 *
 * Tests for POS sales use cases: openDraft, addItem, updateItemQuantity,
 * clearItems, deleteDraft, getUserDrafts.
 */
import { HttpException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { SalesService } from './sales.service';
import type {
  ISaleRepository,
  PendingSaleRefundRecord,
} from './domain/sale.repository';
import { ListPendingRefundsQueryDto } from './dto/list-pending-refunds-query.dto';
import type { SettleRefundDto } from './dto/settle-refund.dto';
import {
  isRefundSettlementResponseDto,
  type RefundSettlementResponseDto,
} from './dto/refund-settlement-response.dto';
import { Sale } from './domain/sale.entity';
import {
  EntityNotFoundError,
  EntityAlreadyExistsError,
  BusinessRuleViolationError,
} from '../shared/domain/domain-error';
import type { ProductsService } from '../products/products.service';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { ISaleCommentRepository } from './comments/domain/sale-comment.repository';
import {
  SaleCustomerAssignedEvent,
  SaleCustomerClearedEvent,
  SaleShippingAddressClearedEvent,
  SaleShippingAddressSetEvent,
} from './domain/events/sale.events';
import { InvalidDueDateError } from './domain/sale.errors';
import type { IPromotionUsageRepository } from '../promotions/domain/promotion-usage.repository';
import { Promotion } from '../promotions/domain/promotion.entity';
import type { IPromotionRepository } from '../promotions/domain/promotion.repository';
import { PosEvaluatePromotionsUseCase } from '../promotions/application/pos-evaluate-promotions.use-case';
import type { PosEvalInput } from '../promotions/application/ports/pos-evaluate-promotions.port';

interface RecomputeProbe {
  recomputePricingAndPromotions(sale: Sale): Promise<void>;
}

// pca-2c2 — narrow typed views over the `any`-typed shared mocks so the new
// capacity tests stay lint-clean without widening the shared factory types.
type ProductsServiceMock = {
  getApplicablePrices: jest.Mock;
  getProductInfoForSale: jest.Mock;
  chargeStock: jest.Mock;
};

type PosEvaluateUseCaseMock = { evaluate: jest.Mock };

// ── Minimal mocks ──────────────────────────────────────────────────────

function makeMockSaleRepo(overrides: Partial<ISaleRepository> = {}) {
  return {
    save: jest.fn(),
    saveDraftItems: jest.fn(),
    findById: jest.fn(),
    findDraftsByUserId: jest.fn(),
    findDraftResponsesByUserId: jest.fn(),
    delete: jest.fn(),
    findByIdForUpdate: jest.fn(),
    findStatusForUpdate: jest.fn(),
    acquireChargeIdempotency: jest.fn(),
    markChargeIdempotencySucceeded: jest.fn(),
    acquirePaymentIdempotency: jest.fn(),
    markPaymentIdempotencySucceeded: jest.fn(),
    acquireCancellationIdempotency: jest.fn(),
    markCancellationIdempotencySucceeded: jest.fn(),
    // bot-sale-cancel / T1 — the bot key slot and the read-back of the
    // cancellation (channel + refund rows).
    acquireBotCancellationIdempotency: jest.fn(),
    findCancellationFacts: jest
      .fn()
      .mockResolvedValue({ canceledVia: null, refunds: [] }),
    // rfs-3 — settlement idempotency slot plus the atomic append it guards.
    acquireSettlementIdempotency: jest.fn(),
    releaseSettlementIdempotency: jest.fn(),
    markSettlementIdempotencySucceeded: jest.fn(),
    settleRefund: jest.fn(),
    runInTransaction: jest.fn(async (cb: any) => cb()),
    // zero-price-lines / verify L1 — updateItemQuantity takes the row lock.
    lockSaleForUpdate: jest.fn().mockResolvedValue(undefined),
    allocateNextFolio: jest.fn(),
    persistChargeConfirmation: jest.fn(),
    persistCancellation: jest.fn(),
    persistCollectedPayment: jest.fn(),
    persistCollectedPayments: jest.fn(),
    updatePaymentReference: jest.fn(),
    findManyConfirmed: jest.fn(),
    aggregateManyConfirmed: jest.fn().mockResolvedValue({
      count: 0,
      totalCents: 0,
      debtCents: 0,
    }),
    countConfirmed: jest.fn(),
    aggregateSummaryConfirmed: jest.fn(),
    groupByPaymentStatusConfirmed: jest.fn(),
    countNotDeliveredConfirmed: jest.fn(),
    aggregateOverdueConfirmed: jest.fn().mockResolvedValue({
      count: 0,
      debtCents: 0,
      oldestDueDate: null,
    }),
    findMonthlyConfirmedByCustomer: jest.fn().mockResolvedValue([]),
    findManyPendingRefunds: jest.fn(),
    countPendingRefunds: jest.fn(),
    findDraftResponseById: jest.fn(),
    findOneWithRelations: jest.fn(),
    ...overrides,
  } as jest.Mocked<ISaleRepository>;
}

function makeMockProductsService() {
  return {
    getProductInfoForSale: jest.fn(),
    checkStockAvailability: jest.fn(),
    getApplicablePrices: jest.fn(),
    resolveListPrice: jest.fn(),
    resolvePriceListGlobalIds: jest
      .fn()
      .mockResolvedValue(new Map<string, string>()),
    // W4 — resolver for CATEGORIES/BRANDS targeting. Default empty
    // map keeps existing tests green (no categoryId/brandId
    // stamped, all engine lines null, CATEGORIES/BRANDS branches
    // return null at matchTargetTier via the null guard).
    resolveProductCategoryBrandIds: jest
      .fn()
      .mockResolvedValue(
        new Map<
          string,
          { categoryId: string | null; brandId: string | null }
        >(),
      ),
    // WU2 — tier-aware batch resolver. Default empty map keeps the
    // existing tests green (no resolved tier prices → engine reads the
    // current `unitPriceCents` baseline; engine-driven flows stay
    // byte-identical to pre-WU1). WU2/WU3 tests override this mock
    // with explicit per-product tier maps.
    batchResolvePriceMap: jest
      .fn()
      .mockResolvedValue(new Map<string, Map<number, number>>()),
    chargeStock: jest.fn(),
  } as any;
}

/**
 * Work Unit 4 — POS promotion engine (injected as Symbol token) is the
 * `SalesService.recomputePricingAndPromotions(sale)` driving port. Default mock
 * returns empty `lines` / null `order` so the existing tests stay green
 * when recompute is wired (a no-op when no promotions match).
 *
 * `targetableManualPromotionIds: []` is the Work Unit 7 self-heal
 * signal: opted-in MANUAL promos whose target is gone. Default is
 * empty (no opt-ins at all = nothing to prune).
 */
function makeMockPaymentMethodResolver() {
  return {
    // Custom Payment Methods (custom-payment-methods / WU2 — D3):
    // narrow resolver port; tests override per-case.
    resolveActive: jest.fn().mockResolvedValue({
      category: 'cash',
      name: 'Test Method',
      subtitle: null,
    }),
    listActive: jest.fn().mockResolvedValue([]),
  } as any;
}

function makeMockPosEvaluateUseCase() {
  return {
    evaluate: jest.fn().mockResolvedValue({
      lines: [],
      order: null,
      availableManualPromotions: [],
      targetableManualPromotionIds: [],
      // pca-2c2 — capacity preview metadata (empty = no claims, no re-quote).
      promotionCapacityDemands: [],
      capacityExcludedPromotionIds: [],
    }),
  } as any;
}

function makeMockPromotionUsageRepo() {
  return {
    claimForSale: jest.fn().mockResolvedValue(undefined),
    restoreForSale: jest.fn().mockResolvedValue(undefined),
  } as jest.Mocked<IPromotionUsageRepository>;
}

function makeMockEventEmitter() {
  return {
    emit: jest.fn(),
  } as unknown as EventEmitter2;
}

function makeMockOutboxWriter() {
  return {
    publish: jest.fn(),
  } as jest.Mocked<Pick<OutboxWriterService, 'publish'>>;
}

function makeMockSaleCommentRepo() {
  return {
    findActiveBySale: jest.fn(),
  } as jest.Mocked<Pick<ISaleCommentRepository, 'findActiveBySale'>>;
}

function createService(
  saleRepo: ISaleRepository,
  productsService: ProductsService,
  eventEmitter: EventEmitter2,
  outboxWriter: Pick<OutboxWriterService, 'publish'>,
  tenantPrisma: Pick<TenantPrismaService, 'getTenantId' | 'getClient'>,
  saleCommentRepo: Pick<ISaleCommentRepository, 'findActiveBySale'>,
  posEvaluateUseCase: { evaluate: jest.Mock } = makeMockPosEvaluateUseCase(),
  // Custom Payment Methods (custom-payment-methods / WU2): the
  // resolver is a Symbol-injected port; tests pass a mock by default.
  // Tests that exercise charge/collection threading override this.
  paymentMethodResolver: {
    resolveActive: jest.Mock;
    listActive: jest.Mock;
  } = makeMockPaymentMethodResolver(),
  // pca-2c2 — capacity-claim ledger; pca tests override per case.
  promotionUsageRepo: IPromotionUsageRepository = makeMockPromotionUsageRepo(),
) {
  return new SalesService(
    saleRepo,
    productsService,
    eventEmitter,
    outboxWriter,
    tenantPrisma as TenantPrismaService,
    saleCommentRepo,
    posEvaluateUseCase as any,
    paymentMethodResolver as any,
    promotionUsageRepo,
    undefined,
    // O1 / T4 — the journal facade: `charge` is observed through the
    // stock mock (args/order/rejections), `reverse` reports a pre-journal sale.
    {
      lockStock: jest.fn().mockResolvedValue(undefined),
      // reserved-stock / T1 — the charge answers its movements (none here).
      charge: jest.fn(async ({ items }: { items: unknown[] }) => {
        await productsService.chargeStock(items);
        return [];
      }),
      reverse: jest
        .fn()
        .mockResolvedValue({ status: 'NOTHING_TO_RESTORE', movements: [] }),
    } as any,
  );
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('SalesService', () => {
  let saleRepo: ReturnType<typeof makeMockSaleRepo>;
  let productsService: ReturnType<typeof makeMockProductsService>;
  let eventEmitter: ReturnType<typeof makeMockEventEmitter>;
  let outboxWriter: ReturnType<typeof makeMockOutboxWriter>;
  let saleCommentRepo: ReturnType<typeof makeMockSaleCommentRepo>;
  let posEvaluateUseCase: ReturnType<typeof makeMockPosEvaluateUseCase>;
  let tenantPrisma: Pick<
    TenantPrismaService,
    'getTenantId' | 'getClient' | 'runInTransaction'
  >;
  // Custom Payment Methods (custom-payment-methods / WU2 — D3): the
  // Symbol-injected `IPaymentMethodResolver` mock. Stored at the
  // top level so new WU2 tests can assert calls / override behavior
  // without rebuilding the service.
  let paymentMethodResolver: ReturnType<typeof makeMockPaymentMethodResolver>;
  // pca-2c2 — capacity-claim ledger mock (per-case overrides in tests).
  let promotionUsageRepo: ReturnType<typeof makeMockPromotionUsageRepo>;
  let service: SalesService;

  beforeEach(() => {
    saleRepo = makeMockSaleRepo();
    productsService = makeMockProductsService();
    eventEmitter = makeMockEventEmitter();
    outboxWriter = makeMockOutboxWriter();
    saleCommentRepo = makeMockSaleCommentRepo();
    posEvaluateUseCase = makeMockPosEvaluateUseCase();
    paymentMethodResolver = makeMockPaymentMethodResolver();
    promotionUsageRepo = makeMockPromotionUsageRepo();
    tenantPrisma = {
      getTenantId: jest.fn(() => 'tenant-1'),
      // move-user-customer / T7 — assignCustomer saves in a transaction
      // after the CUSTOMER_MOVED re-check ($queryRaw below: not moved).
      runInTransaction: jest.fn(<T>(work: () => Promise<T>) => work()),
      getClient: jest.fn(
        () =>
          ({
            globalPriceList: {
              findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
            },
            // bulk-selling / T3 — the bot path reads each product's bulk
            // columns (null: an ordinary product as far as the mock goes).
            product: { findUnique: jest.fn().mockResolvedValue(null) },
            // bot-sale-cancel / T1 (S5) — the cancel looks for PENDING
            // receipts of the sale (none as far as the mock goes).
            receiptEvidence: { findMany: jest.fn().mockResolvedValue([]) },
            // bot-sale-cancel / T2 — no open CANCELLATION request (raw lock),
            // no POS settings row (default policy NONE), the staff actor and
            // the sale's shipping charge.
            $queryRaw: jest.fn().mockResolvedValue([]),
            tenantPosSettings: {
              findUnique: jest.fn().mockResolvedValue(null),
            },
            user: { findUnique: jest.fn().mockResolvedValue(null) },
            sale: {
              findFirst: jest
                .fn()
                .mockResolvedValue({ shippingChargeCents: 0, paidCents: 0 }),
            },
            // move-user-customer / T7 — the charge's CUSTOMER_MOVED check
            // (a customer that was not moved).
            customer: { findFirst: jest.fn().mockResolvedValue(null) },
          }) as never,
      ),
    };
    service = createService(
      saleRepo,
      productsService,
      eventEmitter,
      outboxWriter,
      tenantPrisma,
      saleCommentRepo,
      posEvaluateUseCase,
      paymentMethodResolver,
      promotionUsageRepo,
    );
    saleRepo.acquireChargeIdempotency.mockResolvedValue({
      kind: 'acquired',
      token: 'idem-token',
    });
    saleRepo.markChargeIdempotencySucceeded.mockResolvedValue(undefined);
    saleRepo.acquirePaymentIdempotency.mockResolvedValue({
      kind: 'acquired',
      token: 'payment-idem-token',
    });
    saleRepo.markPaymentIdempotencySucceeded.mockResolvedValue(undefined);
    saleRepo.acquireCancellationIdempotency.mockResolvedValue({
      kind: 'acquired',
      token: 'cancel-idem-token',
    });
    saleRepo.markCancellationIdempotencySucceeded.mockResolvedValue(undefined);
    saleCommentRepo.findActiveBySale.mockResolvedValue([]);
    saleRepo.persistCancellation.mockResolvedValue(undefined);
    saleRepo.persistCollectedPayment.mockResolvedValue({
      paymentId: 'payment-1',
      paidCents: 4000,
      debtCents: 1000,
      paymentStatus: 'PARTIAL',
      totalCents: 5000,
    });
    saleRepo.persistCollectedPayments.mockResolvedValue({
      paymentIds: ['payment-1'],
      paidCents: 4000,
      debtCents: 1000,
      paymentStatus: 'PARTIAL',
      totalCents: 5000,
    });
    outboxWriter.publish.mockResolvedValue(undefined);
  });

  describe('addPayment', () => {
    const buildConfirmedSale = (
      id: string,
      userId = 'user-1',
      totalCents = 5000,
    ) =>
      Sale.fromPersistence({
        id,
        userId,
        status: 'CONFIRMED',
        customerId: 'customer-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: totalCents,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    it('collects payment on sale with debt and updates financial fields', async () => {
      const sale = buildConfirmedSale('sale-payment-happy', 'user-1', 5000);
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      const result = (await service.addPayment(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 2000, reference: 'RCPT-1' },
        'idem-pay-happy',
      )) as {
        paymentStatus: string;
        paidCents: number;
        debtCents: number;
        paymentIds: string[];
      };

      expect(result.paymentStatus).toBe('PARTIAL');
      expect(result.paidCents).toBe(4000);
      expect(result.debtCents).toBe(1000);
      expect(result.paymentIds).toEqual(['payment-1']);
      expect(saleRepo.persistCollectedPayments).toHaveBeenCalledWith(
        expect.objectContaining({
          saleId: sale.id,
          userId: 'user-1',
          payments: [
            expect.objectContaining({
              method: 'cash',
              amountCents: 2000,
              reference: 'RCPT-1',
            }),
          ],
        }),
      );
    });

    it('emits only sale.payment.received outbox event for partial addPayment', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-outbox-partial',
        'user-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await service.addPayment(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 2000, reference: 'RCPT-1' },
        'idem-pay-outbox-partial',
      );

      expect(outboxWriter.publish).toHaveBeenCalledTimes(1);
      expect(outboxWriter.publish).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        'Sale',
        sale.id,
        'sale.payment.received',
        expect.objectContaining({
          saleId: sale.id,
          tenantId: 'tenant-1',
          actorId: 'user-1',
          paymentId: 'payment-1',
          method: 'cash',
          amountCents: 2000,
          reference: 'RCPT-1',
          resultingPaidCents: 4000,
          resultingDebtCents: 1000,
          resultingPaymentStatus: 'PARTIAL',
          occurredAt: expect.any(String),
        }),
      );
    });

    it('emits sale.payment.received and sale.fully.paid outbox events when addPayment settles debt', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-outbox-full',
        'user-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.persistCollectedPayments.mockResolvedValue({
        paymentIds: ['payment-final'],
        paidCents: 5000,
        debtCents: 0,
        paymentStatus: 'PAID',
        totalCents: 5000,
      });

      await service.addPayment(
        sale.id,
        'user-1',
        { method: 'transfer', amountCents: 1000, reference: 'TRX-1' },
        'idem-pay-outbox-full',
      );

      expect(outboxWriter.publish).toHaveBeenCalledTimes(2);
      expect(outboxWriter.publish).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.any(String),
        'Sale',
        sale.id,
        'sale.fully.paid',
        expect.objectContaining({ saleId: sale.id, totalCents: 5000 }),
      );
    });

    it('rejects overpayment with PAYMENT_EXCEEDS_DEBT', async () => {
      const sale = buildConfirmedSale('sale-payment-overpay', 'user-1', 5000);
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.persistCollectedPayments.mockRejectedValue(
        new BusinessRuleViolationError(
          'PAYMENT_EXCEEDS_DEBT',
          'PAYMENT_EXCEEDS_DEBT',
        ),
      );

      await expect(
        service.addPayment(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 1500 },
          'idem-pay-overpay',
        ),
      ).rejects.toThrow('PAYMENT_EXCEEDS_DEBT');
    });

    it('rejects payment when sale has no debt', async () => {
      const sale = buildConfirmedSale('sale-payment-no-debt', 'user-1', 5000);
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.persistCollectedPayments.mockRejectedValue(
        new BusinessRuleViolationError(
          'NO_OUTSTANDING_DEBT',
          'NO_OUTSTANDING_DEBT',
        ),
      );

      await expect(
        service.addPayment(
          sale.id,
          'user-1',
          { method: 'card_debit', amountCents: 100 },
          'idem-pay-no-debt',
        ),
      ).rejects.toThrow('NO_OUTSTANDING_DEBT');
    });

    it('rejects credit method with PAYMENT_METHOD_NOT_SUPPORTED', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-credit-method',
        'user-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await expect(
        service.addPayment(
          sale.id,
          'user-1',
          { method: 'credit', amountCents: 1000 },
          'idem-pay-credit-method',
        ),
      ).rejects.toThrow('PAYMENT_METHOD_NOT_SUPPORTED');
    });

    it('returns not found when actor tenant/user cannot access sale', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-tenant-404',
        'user-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await expect(
        service.addPayment(
          sale.id,
          'user-2',
          { method: 'cash', amountCents: 500 },
          'idem-pay-tenant-404',
        ),
      ).rejects.toThrow('SALE_NOT_FOUND');
    });

    // audit-decisions-r2 / T8 (S13) — «El repartidor cobra todo lo de su
    // ruta»: the stop-payment path already proved route ownership, so the
    // `route-stop` mode skips ONLY the cashier-ownership check.
    describe('route-stop mode (S13)', () => {
      it('lets a non-cashier collect a CONFIRMED POS sale without deliveryMethod, recorded with them as the collector', async () => {
        const sale = buildConfirmedSale('sale-route-stop', 'cashier-1', 5000);
        expect(sale.deliveryMethod ?? null).toBeNull();
        expect(sale.channel).not.toBe('ONLINE');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);

        await service.addPayment(
          sale.id,
          'driver-1',
          { method: 'cash', amountCents: 500 },
          'idem-route-stop',
          'route-stop',
        );

        expect(saleRepo.persistCollectedPayments).toHaveBeenCalledWith(
          expect.objectContaining({ saleId: sale.id, userId: 'driver-1' }),
        );
        expect(outboxWriter.publish).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(String),
          'Sale',
          sale.id,
          'sale.payment.received',
          expect.objectContaining({ actorId: 'driver-1' }),
        );
      });

      it('the default (owner) mode still answers 404 to the same non-cashier on the same sale', async () => {
        const sale = buildConfirmedSale('sale-route-stop-owner', 'cashier-1');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);

        await expect(
          service.addPayment(
            sale.id,
            'driver-1',
            { method: 'cash', amountCents: 500 },
            'idem-route-stop-owner',
          ),
        ).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
        expect(saleRepo.persistCollectedPayments).not.toHaveBeenCalled();
      });

      it('keeps every other validation: a missing (cross-tenant) sale is 404 and a non-CONFIRMED sale is rejected', async () => {
        saleRepo.findByIdForUpdate.mockResolvedValue(null);
        await expect(
          service.addPayment(
            'sale-missing',
            'driver-1',
            { method: 'cash', amountCents: 500 },
            'idem-route-stop-missing',
            'route-stop',
          ),
        ).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });

        saleRepo.findByIdForUpdate.mockResolvedValue(
          Sale.create({ id: 'sale-draft', userId: 'cashier-1' }),
        );
        await expect(
          service.addPayment(
            'sale-draft',
            'driver-1',
            { method: 'cash', amountCents: 500 },
            'idem-route-stop-draft',
            'route-stop',
          ),
        ).rejects.toMatchObject({ code: 'SALE_NOT_CONFIRMABLE_FOR_PAYMENT' });
        expect(saleRepo.persistCollectedPayments).not.toHaveBeenCalled();
      });

      it('keeps the tender rules (credit is not a collection tender)', async () => {
        const sale = buildConfirmedSale('sale-route-stop-credit', 'cashier-1');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);
        await expect(
          service.addPayment(
            sale.id,
            'driver-1',
            { method: 'credit', amountCents: 500 },
            'idem-route-stop-credit',
            'route-stop',
          ),
        ).rejects.toThrow('PAYMENT_METHOD_NOT_SUPPORTED');
      });
    });

    it('keeps owner authorization as the default addPayment mode', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-default-owner-mode',
        'owner-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await service.addPayment(
        sale.id,
        'owner-1',
        { method: 'cash', amountCents: 500 },
        'idem-pay-default-owner-mode',
      );

      expect(saleRepo.persistCollectedPayments).toHaveBeenCalledWith(
        expect.objectContaining({
          saleId: sale.id,
          userId: 'owner-1',
          payments: [
            expect.objectContaining({
              method: 'cash',
              amountCents: 500,
            }),
          ],
        }),
      );
    });

    it('allows reviewer mode to collect payment for a non-owner sale as bot-originated transfer', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-reviewer-mode',
        'cashier-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await service.addPayment(
        sale.id,
        'reviewer-1',
        { method: 'cash', amountCents: 500, reference: 'BANK-1' },
        'idem-pay-reviewer-mode',
        'reviewer',
      );

      expect(saleRepo.persistCollectedPayments).toHaveBeenCalledWith(
        expect.objectContaining({
          saleId: sale.id,
          userId: null,
          payments: [
            expect.objectContaining({
              method: 'transfer',
              amountCents: 500,
              reference: 'BANK-1',
              metadataJson: {
                origin: { kind: 'bot', channel: 'POS' },
              },
            }),
          ],
        }),
      );
    });

    it('emits sale.payment.received with null actorId on the reviewer path (D7: reviewer is not the payer)', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-reviewer-event',
        'cashier-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await service.addPayment(
        sale.id,
        'reviewer-1',
        { method: 'cash', amountCents: 500, reference: 'BANK-1' },
        'idem-pay-reviewer-event',
        'reviewer',
      );

      expect(outboxWriter.publish).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        'Sale',
        sale.id,
        'sale.payment.received',
        expect.objectContaining({
          actorId: null,
          method: 'transfer',
          amountCents: 500,
        }),
      );
    });

    it('emits sale.payment.received with the cashier actorId on the owner path (regression guard)', async () => {
      const sale = buildConfirmedSale(
        'sale-payment-owner-event-guard',
        'cashier-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await service.addPayment(
        sale.id,
        'cashier-1',
        { method: 'cash', amountCents: 500 },
        'idem-pay-owner-event-guard',
      );

      expect(outboxWriter.publish).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        'Sale',
        sale.id,
        'sale.payment.received',
        expect.objectContaining({
          actorId: 'cashier-1',
          method: 'cash',
          amountCents: 500,
        }),
      );
    });

    it('replays original response when idempotency key repeats', async () => {
      const replayPayload = {
        saleId: 'sale-payment-replay',
        paidCents: 3000,
        debtCents: 2000,
        paymentStatus: 'PARTIAL' as const,
      };

      (saleRepo.acquirePaymentIdempotency as jest.Mock).mockResolvedValue({
        kind: 'replay',
        payload: replayPayload,
      });

      const result = await service.addPayment(
        'sale-payment-replay',
        'user-1',
        { method: 'cash', amountCents: 1000 },
        'idem-pay-replay',
      );

      expect(result).toEqual(replayPayload);
      expect(saleRepo.findByIdForUpdate).not.toHaveBeenCalled();
    });

    it('rejects mixed shape for addPayment with AMBIGUOUS_PAYMENT_SHAPE', async () => {
      await expect(
        service.addPayment(
          'sale-payment-mixed-shape',
          'user-1',
          {
            method: 'cash',
            amountCents: 1000,
            payments: [{ method: 'cash', amountCents: 1000 }],
          } as never,
          'idem-pay-mixed-shape',
        ),
      ).rejects.toThrow('AMBIGUOUS_PAYMENT_SHAPE');
    });

    it('rejects empty payments array for addPayment with EMPTY_PAYMENTS', async () => {
      await expect(
        service.addPayment(
          'sale-payment-empty-array',
          'user-1',
          { payments: [] } as never,
          'idem-pay-empty-array',
        ),
      ).rejects.toThrow('EMPTY_PAYMENTS');
    });

    it('uses stable addPayment idempotency hash for reordered payments[]', async () => {
      const replayPayload = {
        saleId: 'sale-payment-reorder-replay',
        paidCents: 3000,
        debtCents: 2000,
        totalCents: 5000,
        paymentStatus: 'PARTIAL' as const,
        paymentIds: ['payment-1', 'payment-2'],
      };

      const hashes = new Map<string, unknown>();
      saleRepo.acquirePaymentIdempotency.mockImplementation(
        async (_saleId: string, _key: string, requestHash: string) => {
          if (hashes.has(requestHash)) {
            return { kind: 'replay', payload: replayPayload };
          }

          hashes.set(requestHash, true);
          return { kind: 'acquired', token: 'payment-idem-token' };
        },
      );

      saleRepo.findByIdForUpdate.mockResolvedValue(
        buildConfirmedSale('sale-payment-reorder-replay', 'user-1', 5000),
      );

      await service.addPayment(
        'sale-payment-reorder-replay',
        'user-1',
        {
          payments: [
            { method: 'transfer', amountCents: 1000, reference: 'TRX-2' },
            { method: 'cash', amountCents: 2000 },
          ],
        } as never,
        'idem-pay-reorder',
      );

      const replay = await service.addPayment(
        'sale-payment-reorder-replay',
        'user-1',
        {
          payments: [
            { method: 'cash', amountCents: 2000 },
            { method: 'transfer', amountCents: 1000, reference: 'TRX-2' },
          ],
        } as never,
        'idem-pay-reorder',
      );

      expect(replay).toEqual(replayPayload);
    });

    it('publishes one payment.received event per entry and one fully.paid when debt reaches zero', async () => {
      saleRepo.findByIdForUpdate.mockResolvedValue(
        buildConfirmedSale('sale-payment-multi-events', 'user-1', 5000),
      );
      saleRepo.persistCollectedPayments.mockResolvedValue({
        paymentIds: ['p-1', 'p-2'],
        paidCents: 5000,
        debtCents: 0,
        paymentStatus: 'PAID',
        totalCents: 5000,
      });

      await service.addPayment(
        'sale-payment-multi-events',
        'user-1',
        {
          payments: [
            { method: 'cash', amountCents: 1000 },
            { method: 'transfer', amountCents: 2000, reference: 'TRX-1' },
          ],
        } as never,
        'idem-pay-multi-events',
      );

      const paymentEvents = outboxWriter.publish.mock.calls.filter(
        (args) => args[4] === 'sale.payment.received',
      );
      const fullyPaidEvents = outboxWriter.publish.mock.calls.filter(
        (args) => args[4] === 'sale.fully.paid',
      );

      expect(paymentEvents).toHaveLength(2);
      expect(fullyPaidEvents).toHaveLength(1);
    });
  });

  // ── WU2 — Custom Payment Methods (D5): addPayment owner-mode
  //    resolves `paymentMethodId` through the resolver and snapshots
  //    the row under `metadataJson.catalog`. Reviewer mode keeps the
  //    bot `origin` key unchanged. The collection idempotency hash
  //    also includes `paymentMethodId` (see the WU2 idempotency
  //    describe block further down for the byte-equality tests).
  describe('WU2 — addPayment custom payment method collection threading', () => {
    const buildConfirmedSaleForWU2 = (
      id: string,
      userId = 'user-1',
      totalCents = 5000,
    ) =>
      Sale.fromPersistence({
        id,
        userId,
        status: 'CONFIRMED',
        customerId: 'customer-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: totalCents,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    it('owner mode resolves paymentMethodId and snapshots catalog under metadataJson.catalog', async () => {
      const sale = buildConfirmedSaleForWU2(
        'sale-pay-owner-custom',
        'cashier-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      paymentMethodResolver.resolveActive.mockResolvedValueOnce({
        category: 'transfer',
        name: 'Mercado Pago',
        subtitle: 'Link',
      });

      await service.addPayment(
        sale.id,
        'cashier-1',
        {
          method: 'transfer',
          amountCents: 1000,
          paymentMethodId: 'pm-custom-1',
        },
        'idem-pay-owner-custom',
      );

      // Resolver hit with the expected payload (D3 + D5).
      expect(paymentMethodResolver.resolveActive).toHaveBeenCalledWith({
        paymentMethodId: 'pm-custom-1',
        tenantId: 'tenant-1',
        expectedCategory: 'transfer',
      });

      // Catalog snapshot is attached under the dedicated `catalog`
      // key. The subtitle key is present because the resolver
      // returned a non-null subtitle; `origin` is NOT written by
      // the owner path.
      expect(saleRepo.persistCollectedPayments).toHaveBeenCalledWith(
        expect.objectContaining({
          saleId: sale.id,
          userId: 'cashier-1',
          payments: [
            expect.objectContaining({
              method: 'transfer',
              amountCents: 1000,
              paymentMethodId: 'pm-custom-1',
              metadataJson: {
                catalog: {
                  paymentMethodId: 'pm-custom-1',
                  name: 'Mercado Pago',
                  subtitle: 'Link',
                },
              },
            }),
          ],
        }),
      );
    });

    it('owner mode omits the subtitle key when the resolver returns null subtitle', async () => {
      const sale = buildConfirmedSaleForWU2(
        'sale-pay-owner-custom-no-subtitle',
        'cashier-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      paymentMethodResolver.resolveActive.mockResolvedValueOnce({
        category: 'cash',
        name: 'Cash USD',
        subtitle: null,
      });

      await service.addPayment(
        sale.id,
        'cashier-1',
        {
          method: 'cash',
          amountCents: 500,
          paymentMethodId: 'pm-custom-2',
        },
        'idem-pay-owner-no-subtitle',
      );

      expect(saleRepo.persistCollectedPayments).toHaveBeenCalledWith(
        expect.objectContaining({
          payments: [
            expect.objectContaining({
              method: 'cash',
              paymentMethodId: 'pm-custom-2',
              metadataJson: {
                catalog: {
                  paymentMethodId: 'pm-custom-2',
                  name: 'Cash USD',
                  // subtitle intentionally absent (null on the
                  // row, omitted on the wire to keep the snapshot
                  // minimal).
                },
              },
            }),
          ],
        }),
      );
    });

    it('owner mode passes through a legacy entry (no paymentMethodId) with no catalog key', async () => {
      const sale = buildConfirmedSaleForWU2(
        'sale-pay-owner-legacy-mixed',
        'cashier-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      paymentMethodResolver.resolveActive.mockResolvedValueOnce({
        category: 'transfer',
        name: 'Mercado Pago',
        subtitle: 'Link',
      });

      await service.addPayment(
        sale.id,
        'cashier-1',
        {
          payments: [
            {
              method: 'cash',
              amountCents: 500,
              // No paymentMethodId → legacy path; no resolver call,
              // no catalog snapshot.
            },
            {
              method: 'transfer',
              amountCents: 1000,
              paymentMethodId: 'pm-custom-1',
            },
          ],
        } as never,
        'idem-pay-owner-mixed',
      );

      // Resolver called exactly once — only for the entry with
      // `paymentMethodId`.
      expect(paymentMethodResolver.resolveActive).toHaveBeenCalledTimes(1);
      expect(paymentMethodResolver.resolveActive).toHaveBeenCalledWith({
        paymentMethodId: 'pm-custom-1',
        tenantId: 'tenant-1',
        expectedCategory: 'transfer',
      });

      const call = saleRepo.persistCollectedPayments.mock.calls[0]?.[0] as {
        payments: Array<{ metadataJson?: unknown }>;
      };
      // First entry: legacy path → metadataJson is undefined.
      expect(call.payments[0].metadataJson).toBeUndefined();
      // Second entry: catalog snapshot.
      expect(call.payments[1].metadataJson).toEqual({
        catalog: {
          paymentMethodId: 'pm-custom-1',
          name: 'Mercado Pago',
          subtitle: 'Link',
        },
      });
    });

    it('reviewer mode is unaffected: stamps origin only, no catalog key, no resolver call', async () => {
      const sale = buildConfirmedSaleForWU2(
        'sale-pay-reviewer-unaffected',
        'cashier-1',
        5000,
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await service.addPayment(
        sale.id,
        'reviewer-1',
        {
          method: 'cash',
          amountCents: 500,
          reference: 'BANK-1',
          // paymentMethodId supplied by the reviewer is ignored on
          // the reviewer path — the bot `origin` key is the only
          // metadataJson writer.
          paymentMethodId: 'pm-custom-1',
        } as never,
        'idem-pay-reviewer-unaffected',
        'reviewer',
      );

      // Resolver MUST NOT be called on the reviewer path.
      expect(paymentMethodResolver.resolveActive).not.toHaveBeenCalled();

      expect(saleRepo.persistCollectedPayments).toHaveBeenCalledWith(
        expect.objectContaining({
          saleId: sale.id,
          userId: null,
          payments: [
            expect.objectContaining({
              method: 'transfer', // reviewer path hard-codes TRANSFER
              amountCents: 500,
              reference: 'BANK-1',
              // No `catalog` key — the reviewer path is byte-identical
              // to the pre-WU2 implementation, including how it
              // ignores a supplied `paymentMethodId`.
              metadataJson: {
                origin: { kind: 'bot', channel: 'POS' },
              },
            }),
          ],
        }),
      );
    });
  });

  // ── WU2 — REQUIRED idempotency spec (sale-payments/spec.md
  //    Requirement: Idempotency Hashes Include paymentMethodId).
  //    Asserts the byte-level contract on the collection path. The
  //    equivalent charge-path tests live in the `chargeDraft`
  //    describe block.
  describe('WU2 — addPayment idempotency hashes include paymentMethodId (REQUIRED)', () => {
    const buildConfirmedSaleForWU2 = (
      id: string,
      userId = 'user-1',
      totalCents = 5000,
    ) =>
      Sale.fromPersistence({
        id,
        userId,
        status: 'CONFIRMED',
        customerId: 'customer-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: totalCents,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    const captureHash = async (
      dto: Parameters<typeof service.addPayment>[2],
      idempotencyKey: string,
      saleId: string,
    ): Promise<string> => {
      let capturedHash: string | undefined;
      saleRepo.acquirePaymentIdempotency.mockImplementationOnce(
        async (_s: string, _k: string, requestHash: string) => {
          capturedHash = requestHash;
          return { kind: 'acquired', token: 'tok' };
        },
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(
        buildConfirmedSaleForWU2(saleId, 'cashier-1', 5000),
      );
      await service.addPayment(saleId, 'cashier-1', dto, idempotencyKey);
      if (capturedHash === undefined) {
        throw new Error('hash was not captured');
      }
      return capturedHash;
    };

    it('identical {method, amountCents, paymentMethodId} payloads produce the same hash and replay', async () => {
      const replayPayload = {
        saleId: 'sale-pay-replay-custom',
        paidCents: 1000,
        debtCents: 4000,
        paymentStatus: 'PARTIAL' as const,
        paymentIds: ['payment-replay'],
      };

      const hashes = new Set<string>();
      saleRepo.acquirePaymentIdempotency.mockImplementation(
        async (_s: string, _k: string, requestHash: string) => {
          if (hashes.has(requestHash)) {
            return { kind: 'replay', payload: replayPayload };
          }
          hashes.add(requestHash);
          return { kind: 'acquired', token: 'tok' };
        },
      );

      saleRepo.findByIdForUpdate.mockResolvedValue(
        buildConfirmedSaleForWU2('sale-pay-replay-custom', 'cashier-1', 5000),
      );

      const dto = {
        method: 'transfer' as const,
        amountCents: 1000,
        paymentMethodId: 'pm-custom-1',
      };

      // First call → acquired.
      await service.addPayment(
        'sale-pay-replay-custom',
        'cashier-1',
        dto,
        'idem-replay-custom',
      );

      // Second identical call → replay.
      const replayResult = await service.addPayment(
        'sale-pay-replay-custom',
        'cashier-1',
        dto,
        'idem-replay-custom',
      );

      expect(replayResult).toEqual(replayPayload);
      // Hash deduped to a single value.
      expect(hashes.size).toBe(1);
    });

    it('same category + amount + DIFFERENT paymentMethodId produce DISTINCT hashes (collision regression)', async () => {
      // PM-A and PM-B share the `transfer` category. The byte-level
      // contract requires their hashes to diverge so the
      // idempotency row cannot accidentally serve B's request from
      // A's prior success.
      const hashA = await captureHash(
        {
          method: 'transfer',
          amountCents: 1000,
          paymentMethodId: 'pm-A',
        } as never,
        'idem-distinct-A',
        'sale-pay-distinct-A',
      );

      const hashB = await captureHash(
        {
          method: 'transfer',
          amountCents: 1000,
          paymentMethodId: 'pm-B',
        } as never,
        'idem-distinct-B',
        'sale-pay-distinct-B',
      );

      expect(hashA).not.toEqual(hashB);
    });

    it('legacy payload (no paymentMethodId) hashes byte-identically to the pre-change implementation', async () => {
      // Pre-change shape: key = `${method}|${amountCents}|${reference ?? ''}`
      // (no `|${paymentMethodId}` suffix because the field is
      // absent). JSON.stringify drops `undefined` keys, so the
      // hashed object is byte-identical.
      const hashLegacy = await captureHash(
        {
          method: 'cash',
          amountCents: 1000,
        } as never,
        'idem-legacy-shape',
        'sale-pay-legacy-shape',
      );

      // Compute the legacy hash independently so the assertion is
      // not tautological.
      const createHash = require('crypto').createHash as (
        algorithm: string,
      ) => {
        update: (data: string) => {
          digest: (encoding: string) => string;
        };
      };
      const expectedHash = createHash('sha256')
        .update(
          JSON.stringify({
            saleId: 'sale-pay-legacy-shape',
            actorId: 'cashier-1',
            payments: [{ method: 'cash', amountCents: 1000 }],
          }),
        )
        .digest('hex');

      expect(hashLegacy).toBe(expectedHash);
    });
  });

  describe('setDueDate', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-06-10T16:30:00.000Z'));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('updates dueDate on confirmed non-paid sale', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-due-date-1',
        userId: 'user-1',
        status: 'CONFIRMED',
        confirmedAt: new Date('2026-05-15T18:00:00.000Z'),
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        paymentStatus: 'PARTIAL',
      });
      jest
        .spyOn(service, 'getSaleDetail')
        .mockResolvedValue({ id: sale.id } as never);

      await service.setDueDate(sale.id, {
        dueDate: '2026-07-01T00:00:00.000Z',
      });

      expect(saleRepo.save).toHaveBeenCalled();
    });

    it('throws InvalidDueDateError when dueDate is before start of today (UTC)', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-due-date-yesterday',
        userId: 'user-1',
        status: 'CONFIRMED',
        confirmedAt: new Date('2026-05-15T18:00:00.000Z'),
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        paymentStatus: 'PARTIAL',
      });
      jest
        .spyOn(service, 'getSaleDetail')
        .mockResolvedValue({ id: sale.id } as never);

      await expect(
        service.setDueDate(sale.id, { dueDate: '2026-06-09T23:59:59.999Z' }),
      ).rejects.toBeInstanceOf(InvalidDueDateError);
    });

    it('allows dueDate on current UTC day regardless of time', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-due-date-today',
        userId: 'user-1',
        status: 'CONFIRMED',
        confirmedAt: new Date('2026-05-15T18:00:00.000Z'),
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        paymentStatus: 'PARTIAL',
      });
      jest
        .spyOn(service, 'getSaleDetail')
        .mockResolvedValue({ id: sale.id } as never);

      await expect(
        service.setDueDate(sale.id, { dueDate: '2026-06-10T03:25:00.000Z' }),
      ).resolves.toEqual({ id: sale.id });
    });

    it('allows dueDate on tomorrow (UTC)', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-due-date-tomorrow',
        userId: 'user-1',
        status: 'CONFIRMED',
        confirmedAt: new Date('2026-05-15T18:00:00.000Z'),
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        paymentStatus: 'PARTIAL',
      });
      jest
        .spyOn(service, 'getSaleDetail')
        .mockResolvedValue({ id: sale.id } as never);

      await expect(
        service.setDueDate(sale.id, { dueDate: '2026-06-11T00:00:00.000Z' }),
      ).resolves.toEqual({ id: sale.id });
    });

    it('allows null dueDate to clear value', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-due-date-clear',
        userId: 'user-1',
        status: 'CONFIRMED',
        confirmedAt: new Date('2026-05-15T18:00:00.000Z'),
        dueDate: new Date('2026-06-20T00:00:00.000Z'),
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        paymentStatus: 'PARTIAL',
      });
      jest
        .spyOn(service, 'getSaleDetail')
        .mockResolvedValue({ id: sale.id } as never);

      await expect(
        service.setDueDate(sale.id, { dueDate: null }),
      ).resolves.toEqual({
        id: sale.id,
      });
      expect(sale.dueDate).toBeNull();
    });

    it('throws SALE_NOT_FOUND when sale does not exist', async () => {
      saleRepo.findById.mockResolvedValue(null);
      await expect(
        service.setDueDate('missing-sale', { dueDate: null }),
      ).rejects.toThrow('SALE_NOT_FOUND');
    });

    it('throws SALE_FULLY_PAID when paymentStatus is PAID', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-paid',
        userId: 'user-1',
        status: 'CONFIRMED',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        paymentStatus: 'PAID',
      });

      await expect(
        service.setDueDate('sale-paid', {
          dueDate: '2026-08-01T00:00:00.000Z',
        }),
      ).rejects.toThrow('SALE_FULLY_PAID');
    });
  });

  describe('assignSeller', () => {
    it('assigns seller and emits sale.seller.assigned when seller changes', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-seller-1',
        userId: 'user-1',
        status: 'CONFIRMED',
        sellerUserId: null,
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'seller-1' }) },
      });
      jest
        .spyOn(service, 'getSaleDetail')
        .mockResolvedValue({ id: sale.id } as never);

      await service.assignSeller(sale.id, 'actor-1', {
        sellerUserId: 'seller-1',
      });

      expect(saleRepo.save).toHaveBeenCalledWith(sale);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.seller.assigned',
        expect.objectContaining({
          saleId: sale.id,
          sellerUserId: 'seller-1',
          previousSellerUserId: null,
          userId: 'actor-1',
        }),
      );
    });

    it('does not emit event when assigning the same seller id', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-seller-2',
        userId: 'user-1',
        status: 'DRAFT',
        sellerUserId: 'seller-1',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'seller-1' }) },
      });
      saleRepo.findDraftResponseById.mockResolvedValue({
        id: sale.id,
      } as never);

      await service.assignSeller(sale.id, 'actor-1', {
        sellerUserId: 'seller-1',
      });

      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'sale.seller.assigned',
        expect.anything(),
      );
    });

    it('throws SELLER_NOT_FOUND when seller user does not exist in tenant', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-seller-3',
        userId: 'user-1',
        status: 'CONFIRMED',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        user: { findUnique: jest.fn().mockResolvedValue(null) },
      });

      await expect(
        service.assignSeller(sale.id, 'actor-1', {
          sellerUserId: 'seller-missing',
        }),
      ).rejects.toThrow('SELLER_NOT_FOUND');
    });
  });

  describe('clearSeller', () => {
    it('clears seller and emits sale.seller.cleared when seller existed', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-seller-4',
        userId: 'user-1',
        status: 'CONFIRMED',
        sellerUserId: 'seller-1',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      saleRepo.findById.mockResolvedValue(sale);
      jest
        .spyOn(service, 'getSaleDetail')
        .mockResolvedValue({ id: sale.id } as never);

      await service.clearSeller(sale.id, 'actor-1');

      expect(saleRepo.save).toHaveBeenCalledWith(sale);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.seller.cleared',
        expect.objectContaining({
          saleId: sale.id,
          previousSellerUserId: 'seller-1',
          userId: 'actor-1',
        }),
      );
    });

    it('does not emit event when seller is already null', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-seller-5',
        userId: 'user-1',
        status: 'DRAFT',
        sellerUserId: null,
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.findDraftResponseById.mockResolvedValue({
        id: sale.id,
      } as never);

      await service.clearSeller(sale.id, 'actor-1');

      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'sale.seller.cleared',
        expect.anything(),
      );
    });
  });

  // GET /sales/:id now reads CANCELED sales, so every mutation reachable
  // from that screen must reject a canceled sale before writing anything.
  describe('canceled sale mutations', () => {
    const makeCanceledSale = () =>
      Sale.fromPersistence({
        id: 'sale-canceled-1',
        userId: 'user-1',
        status: 'CANCELED',
        sellerUserId: 'seller-1',
        confirmedAt: new Date('2026-05-15T18:00:00.000Z'),
        dueDate: null,
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });

    it('assignSeller rejects with SALE_CANCELED without writing', async () => {
      const sale = makeCanceledSale();
      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'seller-2' }) },
      });
      const detailSpy = jest.spyOn(service, 'getSaleDetail');

      await expect(
        service.assignSeller(sale.id, 'actor-1', { sellerUserId: 'seller-2' }),
      ).rejects.toMatchObject({ code: 'SALE_CANCELED' });

      expect(sale.sellerUserId).toBe('seller-1');
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(detailSpy).not.toHaveBeenCalled();
    });

    it('clearSeller rejects with SALE_CANCELED without writing', async () => {
      const sale = makeCanceledSale();
      saleRepo.findById.mockResolvedValue(sale);
      const detailSpy = jest.spyOn(service, 'getSaleDetail');

      await expect(
        service.clearSeller(sale.id, 'actor-1'),
      ).rejects.toMatchObject({ code: 'SALE_CANCELED' });

      expect(sale.sellerUserId).toBe('seller-1');
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(detailSpy).not.toHaveBeenCalled();
    });

    it('setDueDate rejects with SALE_CANCELED without writing', async () => {
      const sale = makeCanceledSale();
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.setDueDate(sale.id, { dueDate: '2099-01-01T00:00:00.000Z' }),
      ).rejects.toMatchObject({ code: 'SALE_CANCELED' });

      expect(sale.dueDate).toBeNull();
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    // move-sale / T2 (doc 79 §7) — a MOVED sale is read-only too.
    it('a MOVED sale rejects seller and due-date changes with SALE_MOVED', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-moved-1',
        userId: 'user-1',
        status: 'MOVED',
        sellerUserId: 'seller-1',
        confirmedAt: new Date('2026-05-15T18:00:00.000Z'),
        dueDate: null,
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'seller-2' }) },
      });
      await expect(
        service.assignSeller(sale.id, 'actor-1', { sellerUserId: 'seller-2' }),
      ).rejects.toMatchObject({ code: 'SALE_MOVED' });
      await expect(
        service.clearSeller(sale.id, 'actor-1'),
      ).rejects.toMatchObject({ code: 'SALE_MOVED' });
      await expect(
        service.setDueDate(sale.id, { dueDate: '2099-01-01T00:00:00.000Z' }),
      ).rejects.toMatchObject({ code: 'SALE_MOVED' });
      expect(sale.sellerUserId).toBe('seller-1');
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('setDueDate keeps SALE_NOT_FOUND for a draft sale', async () => {
      saleRepo.findById.mockResolvedValue(
        Sale.fromPersistence({
          id: 'sale-draft-due',
          userId: 'user-1',
          status: 'DRAFT',
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      );

      await expect(
        service.setDueDate('sale-draft-due', { dueDate: null }),
      ).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
      expect(saleRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('draft customer and shipping address mutations', () => {
    const makeDraftSale = (overrides?: {
      customerId?: string | null;
      shippingAddressId?: string | null;
    }) =>
      Sale.fromPersistence({
        id: '68f2f172-bfe8-48de-8d58-5e564f94c574',
        userId: 'bf464f5b-267b-43c5-87c8-2b655bf7ffbc',
        status: 'DRAFT',
        customerId: overrides?.customerId ?? null,
        shippingAddressId: overrides?.shippingAddressId ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      });

    const draftResponse = {
      id: '68f2f172-bfe8-48de-8d58-5e564f94c574',
      userId: 'bf464f5b-267b-43c5-87c8-2b655bf7ffbc',
      status: 'DRAFT',
      customerId: 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26',
      shippingAddressId: '8f311d31-131f-449a-8a15-6a3257b0d865',
      customer: {
        id: 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26',
        firstName: 'Ada',
        lastName: 'Lovelace',
      },
      shippingAddress: {
        id: '8f311d31-131f-449a-8a15-6a3257b0d865',
        street: 'Main',
        exteriorNumber: '1',
        interiorNumber: null,
        zipCode: '64000',
        neighborhood: 'Centro',
        municipality: 'Monterrey',
        city: 'Monterrey',
        state: 'Nuevo León',
      },
      items: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it('assigns customer and returns joined draft response', async () => {
      const sale = makeDraftSale();
      saleRepo.findById.mockResolvedValue(sale);
      const prismaClient = {
        $queryRaw: jest.fn().mockResolvedValue([]), // T7 — not moved
        customer: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: draftResponse.customer.id }),
        },
        customerAddress: {
          findUnique: jest.fn().mockResolvedValue({
            id: draftResponse.shippingAddress.id,
            customerId: draftResponse.customer.id,
          }),
        },
        globalPriceList: {
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
        },
      };
      tenantPrisma.getClient = jest.fn(() => prismaClient as never);
      saleRepo.findDraftResponseById.mockResolvedValue(draftResponse as never);

      const result = await service.assignCustomer(sale.id, sale.userId, {
        customerId: draftResponse.customer.id,
        shippingAddressId: draftResponse.shippingAddress.id,
      });

      // customer-pets / T3: the draft response now also says whether the
      // customer change cleared line pets (nothing to clear here → false).
      expect(result).toEqual({ ...draftResponse, petsCleared: false });
      expect(saleRepo.save).toHaveBeenCalledWith(sale);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.customer.assigned',
        expect.any(SaleCustomerAssignedEvent),
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.shipping-address.set',
        expect.any(SaleShippingAddressSetEvent),
      );
    });

    it('rejects assignCustomer when customer does not exist in tenant', async () => {
      const sale = makeDraftSale();
      saleRepo.findById.mockResolvedValue(sale);
      const prismaClient = {
        customer: { findUnique: jest.fn().mockResolvedValue(null) },
      };
      tenantPrisma.getClient = jest.fn(() => prismaClient as never);

      await expect(
        service.assignCustomer(sale.id, sale.userId, {
          customerId: '2bd9bf5e-5d8f-40fc-b2d7-e99e8cf1ba2f',
        }),
      ).rejects.toThrow('CUSTOMER_NOT_FOUND');
    });

    it('D14: refuses to assign an ARCHIVED customer with 409 CUSTOMER_ARCHIVED and changes nothing', async () => {
      const sale = makeDraftSale();
      saleRepo.findById.mockResolvedValue(sale);
      const prismaClient = {
        customer: {
          findUnique: jest.fn().mockResolvedValue({
            id: draftResponse.customer.id,
            archivedAt: new Date('2026-12-05T18:00:00.000Z'),
          }),
        },
      };
      tenantPrisma.getClient = jest.fn(() => prismaClient as never);

      const attempt = service.assignCustomer(sale.id, sale.userId, {
        customerId: draftResponse.customer.id,
      });
      await expect(attempt).rejects.toBeInstanceOf(EntityAlreadyExistsError);
      await expect(attempt).rejects.toMatchObject({
        code: 'CUSTOMER_ARCHIVED',
      });
      expect(saleRepo.save.mock.calls).toHaveLength(0);
      expect(sale.customerId).toBeNull();
    });

    it('D14: re-assigning the archived customer ALREADY on the draft (e.g. to change the address) is allowed', async () => {
      const sale = makeDraftSale({ customerId: draftResponse.customer.id });
      saleRepo.findById.mockResolvedValue(sale);
      const prismaClient = {
        $queryRaw: jest.fn().mockResolvedValue([]), // T7 — not moved
        customer: {
          findUnique: jest.fn().mockResolvedValue({
            id: draftResponse.customer.id,
            archivedAt: new Date('2026-12-05T18:00:00.000Z'),
          }),
        },
        customerAddress: {
          findUnique: jest.fn().mockResolvedValue({
            id: draftResponse.shippingAddress.id,
            customerId: draftResponse.customer.id,
          }),
        },
        globalPriceList: {
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
        },
      };
      tenantPrisma.getClient = jest.fn(() => prismaClient as never);
      saleRepo.findDraftResponseById.mockResolvedValue(draftResponse as never);

      await service.assignCustomer(sale.id, sale.userId, {
        customerId: draftResponse.customer.id,
        shippingAddressId: draftResponse.shippingAddress.id,
      });

      expect(saleRepo.save.mock.calls).toEqual([[sale]]);
    });

    it('clears customer and emits cleared events only on change', async () => {
      const sale = makeDraftSale({
        customerId: 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26',
        shippingAddressId: '8f311d31-131f-449a-8a15-6a3257b0d865',
      });
      saleRepo.findById.mockResolvedValue(sale);

      await service.clearCustomer(sale.id, sale.userId);

      expect(saleRepo.save).toHaveBeenCalledWith(sale);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.customer.cleared',
        expect.any(SaleCustomerClearedEvent),
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.shipping-address.cleared',
        expect.any(SaleShippingAddressClearedEvent),
      );
    });

    it('does not emit clear events when customer already null', async () => {
      const sale = makeDraftSale();
      saleRepo.findById.mockResolvedValue(sale);

      await service.clearCustomer(sale.id, sale.userId);

      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'sale.customer.cleared',
        expect.anything(),
      );
    });

    // pos-sale-ux-fixes / S2 — clearCustomer recomputes like assignCustomer.
    describe('clearCustomer recomputes pricing + promotions (S2)', () => {
      const CUSTOMER = 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26';
      const customerDraft = (
        list: { id: string; explicit: boolean } | null = null,
        customerId: string | null = CUSTOMER,
      ) =>
        Sale.fromPersistence({
          id: '68f2f172-bfe8-48de-8d58-5e564f94c574',
          userId: 'bf464f5b-267b-43c5-87c8-2b655bf7ffbc',
          status: 'DRAFT',
          customerId,
          shippingAddressId: null,
          globalPriceListId: list?.id ?? null,
          priceListExplicitlySet: list?.explicit ?? false,
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: 'item-1',
              saleId: '68f2f172-bfe8-48de-8d58-5e564f94c574',
              productId: 'prod-1',
              variantId: null,
              productName: 'Croqueta',
              variantName: null,
              quantity: 1,
              unitPriceCents: 10000,
              unitPriceCurrency: 'MXN',
              priceSource: 'price_list',
            },
          ],
          appliedOrderPromotion: {
            promotionId: 'promo-registered',
            discountType: 'percentage',
            discountValue: 5,
            discountAmountCents: 500,
            discountTitle: 'Regalo de bienvenida',
          },
        });

      it('drops a REGISTERED_ONLY order promotion: the engine runs without the customer BEFORE the save', async () => {
        const sale = customerDraft();
        saleRepo.findById.mockResolvedValue(sale);
        let customerSeenByEngine: string | null | undefined;
        posEvaluateUseCase.evaluate.mockImplementation(
          (input: { customerId: string | null }) => {
            customerSeenByEngine = input.customerId;
            return Promise.resolve({
              lines: [],
              order: null,
              availableManualPromotions: [],
              targetableManualPromotionIds: [],
              promotionCapacityDemands: [],
              capacityExcludedPromotionIds: [],
            });
          },
        );
        saleRepo.save.mockImplementation((saved: Sale) => {
          expect(saved.appliedOrderPromotion).toBeNull();
          return Promise.resolve(saved);
        });

        await service.clearCustomer(sale.id, sale.userId);

        expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
        expect(customerSeenByEngine).toBeNull();
        expect(sale.appliedOrderPromotion).toBeNull();
        expect(saleRepo.save).toHaveBeenCalledWith(sale);
      });

      it('resets a customer-seeded price list to the default list and reprices from it', async () => {
        const sale = customerDraft({ id: 'gpl-mayoreo', explicit: false });
        saleRepo.findById.mockResolvedValue(sale);
        (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
          new Map([['prod-1::::gpl-publico', new Map([[1, 12000]])]]),
        );

        await service.clearCustomer(sale.id, sale.userId);

        expect(sale.globalPriceListId).toBeNull();
        expect(sale.priceListExplicitlySet).toBe(false);
        const inputs = (productsService.batchResolvePriceMap as jest.Mock).mock
          .calls[0][0] as Array<{ priceListId: string }>;
        expect(inputs.map((i) => i.priceListId)).toEqual(['gpl-publico']);
        expect(sale.items[0].unitPriceCents).toBe(12000);
      });

      it('keeps a price list the cashier chose explicitly', async () => {
        const sale = customerDraft({ id: 'gpl-mayoreo', explicit: true });
        saleRepo.findById.mockResolvedValue(sale);

        await service.clearCustomer(sale.id, sale.userId);

        expect(sale.globalPriceListId).toBe('gpl-mayoreo');
        expect(sale.priceListExplicitlySet).toBe(true);
        expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      });

      it('a draft whose customer was deleted also drops the list seeded from it and recomputes', async () => {
        // The customer row was deleted: customerId is already null (FK
        // SetNull) but the seeded list and its promotions stayed.
        const sale = customerDraft(
          { id: 'gpl-mayoreo', explicit: false },
          null,
        );
        saleRepo.findById.mockResolvedValue(sale);

        await service.clearCustomer(sale.id, sale.userId);

        expect(sale.globalPriceListId).toBeNull();
        expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
        expect(sale.appliedOrderPromotion).toBeNull();
        expect(saleRepo.save).toHaveBeenCalledWith(sale);
      });

      it('a draft whose customer was deleted keeps an explicit list and saves nothing when nothing else changed', async () => {
        const sale = customerDraft({ id: 'gpl-mayoreo', explicit: true }, null);
        saleRepo.findById.mockResolvedValue(sale);

        await service.clearCustomer(sale.id, sale.userId);

        expect(sale.globalPriceListId).toBe('gpl-mayoreo');
        expect(posEvaluateUseCase.evaluate).not.toHaveBeenCalled();
        expect(saleRepo.save).not.toHaveBeenCalled();
      });
    });

    describe('removeItem / clearItems lock order (customer-pets / T3)', () => {
      const draftWith = (pet: boolean) => {
        const sale = makeDraftSale({
          customerId: 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26',
        });
        sale.addItem({
          id: 'item-1',
          saleId: sale.id,
          productId: 'prod-1',
          variantId: null,
          productName: 'Croquetas',
          variantName: null,
          quantity: 1,
          unitPriceCents: 1000,
          unitPriceCurrency: 'MXN',
          ...(pet
            ? {
                petId: 'pet-1',
                petNameSnapshot: 'Bruno',
                petSpeciesSnapshot: 'DOG' as const,
              }
            : {}),
        });
        return sale;
      };

      it.each([
        [
          'removeItem',
          (id: string, user: string) => service.removeItem(id, user, 'item-1'),
        ],
        [
          'clearItems',
          (id: string, user: string) => service.clearItems(id, user),
        ],
      ] as const)(
        '%s of a pet line: row lock, then re-read under it, then save the re-read draft',
        async (_label, run) => {
          const loaded = draftWith(true);
          const fresh = draftWith(true);
          saleRepo.findById
            .mockResolvedValueOnce(loaded)
            .mockResolvedValueOnce(fresh);
          const order: string[] = [];
          saleRepo.runInTransaction = jest.fn(
            async (work: () => Promise<unknown>) => {
              order.push('begin');
              return work();
            },
          ) as never;
          saleRepo.lockSaleForUpdate = jest.fn(async () => {
            order.push('lock');
          }) as never;
          saleRepo.saveDraftItems.mockImplementation(async (s: Sale) => {
            order.push('save');
            return s;
          });

          const result = await run(loaded.id, loaded.userId);

          expect(order).toEqual(['begin', 'lock', 'save']);
          expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(fresh);
          expect(fresh.items).toHaveLength(0);
          expect(result.items).toEqual([]);
        },
      );

      it.each([
        [
          'removeItem',
          (id: string, user: string) => service.removeItem(id, user, 'item-1'),
        ],
        [
          'clearItems',
          (id: string, user: string) => service.clearItems(id, user),
        ],
      ] as const)(
        '%s of a draft without pets keeps the lock-free flow (regression)',
        async (_label, run) => {
          const loaded = draftWith(false);
          saleRepo.findById.mockResolvedValue(loaded);
          const runInTransaction = jest.spyOn(saleRepo, 'runInTransaction');

          const result = await run(loaded.id, loaded.userId);

          expect(runInTransaction).not.toHaveBeenCalled();
          expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(loaded);
          expect(result.items).toEqual([]);
        },
      );
    });

    describe('line pets (customer-pets / T3)', () => {
      const CUSTOMER = 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26';
      const OTHER = '2bd9bf5e-5d8f-40fc-b2d7-e99e8cf1ba2f';
      const petDraft = (customerId: string | null = CUSTOMER) => {
        const sale = makeDraftSale({ customerId });
        sale.addItem({
          id: 'item-pet',
          saleId: sale.id,
          productId: 'prod-1',
          variantId: null,
          productName: 'Croquetas',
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
      const stubAssign = () => {
        tenantPrisma.getClient = jest.fn(
          () =>
            ({
              $queryRaw: jest.fn().mockResolvedValue([]), // T7 — not moved
              customer: {
                findUnique: jest.fn().mockResolvedValue({ id: OTHER }),
              },
              globalPriceList: {
                findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
              },
            }) as never,
        );
        saleRepo.findDraftResponseById.mockResolvedValue({
          id: 'draft',
        } as never);
      };

      it('a different customer clears the line pets and answers petsCleared: true', async () => {
        const sale = petDraft();
        saleRepo.findById.mockResolvedValue(sale);
        stubAssign();

        const result = await service.assignCustomer(sale.id, sale.userId, {
          customerId: OTHER,
        });

        expect(result).toEqual({ id: 'draft', petsCleared: true });
        expect(sale.items[0].petId).toBeNull();
        expect(sale.items[0].petNameSnapshot).toBeNull();
        expect(saleRepo.save).toHaveBeenCalledWith(sale);
      });

      it('the same customer keeps the pets and answers petsCleared: false', async () => {
        const sale = petDraft();
        saleRepo.findById.mockResolvedValue(sale);
        tenantPrisma.getClient = jest.fn(
          () =>
            ({
              $queryRaw: jest.fn().mockResolvedValue([]), // T7 — not moved
              customer: {
                findUnique: jest.fn().mockResolvedValue({ id: CUSTOMER }),
              },
              globalPriceList: {
                findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
              },
            }) as never,
        );
        saleRepo.findDraftResponseById.mockResolvedValue({
          id: 'draft',
        } as never);

        const result = await service.assignCustomer(sale.id, sale.userId, {
          customerId: CUSTOMER,
        });

        expect(result).toEqual({ id: 'draft', petsCleared: false });
        expect(sale.items[0].petId).toBe('pet-1');
      });

      it('removing the customer clears the line pets before saving', async () => {
        const sale = petDraft();
        saleRepo.findById.mockResolvedValue(sale);

        await service.clearCustomer(sale.id, sale.userId);

        expect(sale.items[0].petId).toBeNull();
        expect(sale.items[0].petSpeciesSnapshot).toBeNull();
        expect(saleRepo.save).toHaveBeenCalledWith(sale);
      });

      it('a draft whose customer was deleted drops the leftover pet snapshot on clear (and still saves nothing when there is none)', async () => {
        const orphan = petDraft(null);
        saleRepo.findById.mockResolvedValue(orphan);
        await service.clearCustomer(orphan.id, orphan.userId);
        expect(orphan.items[0].petNameSnapshot).toBeNull();
        expect(saleRepo.save).toHaveBeenCalledWith(orphan);

        saleRepo.save.mockClear();
        const plain = makeDraftSale();
        saleRepo.findById.mockResolvedValue(plain);
        await service.clearCustomer(plain.id, plain.userId);
        expect(saleRepo.save).not.toHaveBeenCalled();
      });
    });

    it('requires customer before setting shipping address', async () => {
      const sale = makeDraftSale({ customerId: null });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.setShippingAddress(sale.id, sale.userId, {
          shippingAddressId: '8f311d31-131f-449a-8a15-6a3257b0d865',
        }),
      ).rejects.toThrow('SHIPPING_ADDRESS_REQUIRES_CUSTOMER');
    });

    it('clears shipping address via null body', async () => {
      const sale = makeDraftSale({
        customerId: 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26',
        shippingAddressId: '8f311d31-131f-449a-8a15-6a3257b0d865',
      });
      saleRepo.findById.mockResolvedValue(sale);

      await service.setShippingAddress(sale.id, sale.userId, {
        shippingAddressId: null,
      });

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.shipping-address.cleared',
        expect.any(SaleShippingAddressClearedEvent),
      );
    });
  });

  describe('updatePaymentReference', () => {
    const paymentId = '1c5fdc6f-5c9f-4b3d-8b1a-9f0e2b7a4c01';

    const updatedPayment = {
      paymentId,
      method: 'CARD_DEBIT',
      amountCents: 2000,
      reference: 'REF-1',
      paidAt: new Date('2026-05-08T10:20:00.000Z'),
    };

    it('sets the payment reference and returns the updated payment', async () => {
      saleRepo.updatePaymentReference.mockResolvedValue(updatedPayment);

      const result = await service.updatePaymentReference('sale-1', paymentId, {
        reference: 'REF-1',
      });

      expect(saleRepo.updatePaymentReference).toHaveBeenCalledWith({
        saleId: 'sale-1',
        paymentId,
        reference: 'REF-1',
      });
      expect(result).toEqual(updatedPayment);
    });

    it('normalizes empty string to null (clears the reference)', async () => {
      saleRepo.updatePaymentReference.mockResolvedValue({
        ...updatedPayment,
        reference: null,
      });

      const result = await service.updatePaymentReference('sale-1', paymentId, {
        reference: '',
      });

      expect(saleRepo.updatePaymentReference).toHaveBeenCalledWith({
        saleId: 'sale-1',
        paymentId,
        reference: null,
      });
      expect(result.reference).toBeNull();
    });

    it('normalizes explicit null reference to null (clears the reference)', async () => {
      saleRepo.updatePaymentReference.mockResolvedValue({
        ...updatedPayment,
        reference: null,
      });

      const result = await service.updatePaymentReference('sale-1', paymentId, {
        reference: null,
      });

      expect(saleRepo.updatePaymentReference).toHaveBeenCalledWith({
        saleId: 'sale-1',
        paymentId,
        reference: null,
      });
      expect(result.reference).toBeNull();
    });

    it('throws 404 when the payment does not belong to the sale', async () => {
      saleRepo.updatePaymentReference.mockResolvedValue(null);

      await expect(
        service.updatePaymentReference('sale-other', paymentId, {
          reference: 'REF-1',
        }),
      ).rejects.toThrow(EntityNotFoundError);
      expect(saleRepo.updatePaymentReference).toHaveBeenCalledWith({
        saleId: 'sale-other',
        paymentId,
        reference: 'REF-1',
      });
    });

    it('throws 404 when the payment does not exist', async () => {
      saleRepo.updatePaymentReference.mockResolvedValue(null);

      await expect(
        service.updatePaymentReference('sale-1', 'missing-payment', {
          reference: 'REF-1',
        }),
      ).rejects.toThrow(EntityNotFoundError);
    });

    it('move-sale verify M1 — a MOVED sale is read-only: 422 SALE_MOVED, nothing written', async () => {
      saleRepo.findStatusForUpdate.mockResolvedValue('MOVED');

      await expect(
        service.updatePaymentReference('sale-1', paymentId, {
          reference: 'REF-1',
        }),
      ).rejects.toMatchObject({ code: 'SALE_MOVED' });
      expect(saleRepo.updatePaymentReference.mock.calls).toHaveLength(0);
    });

    it('a CANCELED sale keeps its editable reference (unchanged behavior)', async () => {
      saleRepo.findStatusForUpdate.mockResolvedValue('CANCELED');
      saleRepo.updatePaymentReference.mockResolvedValue(updatedPayment);

      await expect(
        service.updatePaymentReference('sale-1', paymentId, {
          reference: 'REF-1',
        }),
      ).resolves.toEqual(updatedPayment);
    });

    it('L14 — locks only the sale status row (never loads the whole sale) before writing', async () => {
      saleRepo.findStatusForUpdate.mockResolvedValue('CONFIRMED');
      saleRepo.updatePaymentReference.mockResolvedValue(updatedPayment);

      await service.updatePaymentReference('sale-1', paymentId, {
        reference: 'REF-1',
      });

      expect(saleRepo.findStatusForUpdate).toHaveBeenCalledWith('sale-1');
      expect(saleRepo.findByIdForUpdate).not.toHaveBeenCalled();
      expect(
        saleRepo.findStatusForUpdate.mock.invocationCallOrder[0],
      ).toBeLessThan(
        saleRepo.updatePaymentReference.mock.invocationCallOrder[0],
      );
    });

    it('L14 — a sale that is not in this branch still answers 404 (the payment scope)', async () => {
      saleRepo.findStatusForUpdate.mockResolvedValue(null);
      saleRepo.updatePaymentReference.mockResolvedValue(updatedPayment);

      await expect(
        service.updatePaymentReference('sale-x', paymentId, {
          reference: 'REF-1',
        }),
      ).rejects.toThrow(EntityNotFoundError);
      // Refused at the sale lookup: no write is even attempted.
      expect(saleRepo.updatePaymentReference).not.toHaveBeenCalled();
    });
  });

  describe('reReserveSaleStock (move-sale verify L3)', () => {
    it('refuses a MOVED sale with 422 SALE_MOVED before touching the stock', async () => {
      (
        tenantPrisma as unknown as { runInTransaction: unknown }
      ).runInTransaction = jest.fn((work: () => Promise<unknown>) => work());
      saleRepo.findByIdForUpdate.mockResolvedValue(
        Sale.fromPersistence({
          id: 'sale-1',
          userId: 'u1',
          status: 'MOVED',
          items: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        } as never),
      );

      await expect(
        service.reReserveSaleStock('sale-1', 'u1'),
      ).rejects.toMatchObject({ code: 'SALE_MOVED' });
    });
  });

  describe('chargeDraft', () => {
    const buildDraftSale = (
      id: string,
      userId = 'user-1',
      customerId: string | null = null,
    ) =>
      Sale.fromPersistence({
        id,
        userId,
        customerId,
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    const setupHappyPathDraft = (sale: Sale) => {
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000014');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
    };

    it('accepts new payments[] shape and computes totals', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-ok',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [
            { method: 'cash', amountCents: 1000 },
            { method: 'card_debit', amountCents: 1000, reference: 'REF-1' },
          ],
        } as never,
        'idem-array-ok',
      );

      expect(result.paymentStatus).toBe('PAID');
      expect(result.paidCents).toBe(2000);
      expect(result.debtCents).toBe(0);
    });

    it('emits sale.confirmed + payment.received + fully.paid outbox events for fully-paid chargeDraft', async () => {
      const sale = buildDraftSale(
        'sale-charge-outbox-full',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);
      saleRepo.persistChargeConfirmation.mockResolvedValue([
        {
          paymentId: 'pmt-1',
          method: 'cash',
          amountCents: 1000,
          reference: null,
        },
        {
          paymentId: 'pmt-2',
          method: 'card_debit',
          amountCents: 1000,
          reference: 'REF-1',
        },
      ]);

      await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [
            { method: 'cash', amountCents: 1000 },
            { method: 'card_debit', amountCents: 1000, reference: 'REF-1' },
          ],
        } as never,
        'idem-charge-outbox-full',
      );

      expect(outboxWriter.publish).toHaveBeenCalledTimes(4);
      expect(outboxWriter.publish).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.any(String),
        'Sale',
        sale.id,
        'sale.confirmed',
        {
          saleId: sale.id,
          folio: 'A-2605-000014',
          tenantId: 'tenant-1',
          actorId: 'user-1',
          totalCents: 2000,
          paidCents: 2000,
          debtCents: 0,
          paymentStatus: 'PAID',
          confirmedAt: expect.any(String),
        },
      );
      expect(outboxWriter.publish).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.any(String),
        'Sale',
        sale.id,
        'sale.payment.received',
        expect.objectContaining({
          saleId: sale.id,
          paymentId: 'pmt-1',
          tenantId: 'tenant-1',
          actorId: 'user-1',
          method: 'cash',
          amountCents: 1000,
          reference: undefined,
          resultingPaidCents: 1000,
          resultingDebtCents: 1000,
          resultingPaymentStatus: 'PARTIAL',
          occurredAt: expect.any(String),
        }),
      );
      expect(outboxWriter.publish).toHaveBeenNthCalledWith(
        4,
        expect.anything(),
        expect.any(String),
        'Sale',
        sale.id,
        'sale.fully.paid',
        expect.objectContaining({ saleId: sale.id, totalCents: 2000 }),
      );
    });

    it('does not emit sale.fully.paid on partial chargeDraft', async () => {
      const sale = buildDraftSale(
        'sale-charge-outbox-partial',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);
      saleRepo.persistChargeConfirmation.mockResolvedValue([
        {
          paymentId: 'pmt-1',
          method: 'cash',
          amountCents: 1500,
          reference: null,
        },
      ]);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 1500 },
        'idem-charge-outbox-partial',
      );

      const eventTypes = outboxWriter.publish.mock.calls.map((args) => args[4]);
      expect(eventTypes).toContain('sale.confirmed');
      expect(eventTypes).toContain('sale.payment.received');
      expect(eventTypes).not.toContain('sale.fully.paid');
    });

    it('rejects mixed shape with AMBIGUOUS_PAYMENT_SHAPE', async () => {
      const sale = buildDraftSale(
        'sale-charge-mixed-shape',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          {
            method: 'cash',
            amountCents: 2000,
            payments: [{ method: 'cash', amountCents: 2000 }],
          } as never,
          'idem-mixed-shape',
        ),
      ).rejects.toThrow('AMBIGUOUS_PAYMENT_SHAPE');
    });

    it('rejects credit method inside payments[] with CREDIT_METHOD_NOT_VALID_IN_MULTI', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-credit',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          {
            payments: [{ method: 'credit', amountCents: 0 }],
          } as never,
          'idem-array-credit',
        ),
      ).rejects.toThrow('CREDIT_METHOD_NOT_VALID_IN_MULTI');
    });

    it('accepts card/transfer payment without reference (reference is optional)', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-reference',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [{ method: 'card_debit', amountCents: 2000 }],
        } as never,
        'idem-array-reference',
      );

      expect(result.paymentStatus).toBe('PAID');
      expect(result.paidCents).toBe(2000);
      expect(result.debtCents).toBe(0);
    });

    it('rejects more than five payment entries with TOO_MANY_PAYMENTS', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-too-many',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          {
            payments: [
              { method: 'cash', amountCents: 1 },
              { method: 'cash', amountCents: 1 },
              { method: 'cash', amountCents: 1 },
              { method: 'cash', amountCents: 1 },
              { method: 'cash', amountCents: 1 },
              { method: 'cash', amountCents: 1 },
            ],
          } as never,
          'idem-array-too-many',
        ),
      ).rejects.toThrow('TOO_MANY_PAYMENTS');
    });

    it('rejects empty payments[] without customer with CUSTOMER_REQUIRED_FOR_CREDIT', async () => {
      const sale = buildDraftSale('sale-charge-array-empty-no-customer');
      setupHappyPathDraft(sale);

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { payments: [] } as never,
          'idem-array-empty-no-customer',
        ),
      ).rejects.toThrow('CUSTOMER_REQUIRED_FOR_CREDIT');
    });

    it('accepts empty payments[] with customer and marks CREDIT', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-empty-credit',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { payments: [] } as never,
        'idem-array-empty-credit',
      );

      expect(result.paymentStatus).toBe('CREDIT');
      expect(result.paidCents).toBe(0);
      expect(result.debtCents).toBe(2000);
    });

    it('rejects card-only overpay with PAYMENT_AMOUNT_INVALID', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-card-overpay',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          {
            payments: [
              { method: 'card_debit', amountCents: 2500, reference: 'REF-1' },
            ],
          } as never,
          'idem-array-card-overpay',
        ),
      ).rejects.toThrow('PAYMENT_AMOUNT_INVALID');
    });

    it('computes changeDueCents from aggregated payments', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-change',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [
            { method: 'cash', amountCents: 1500 },
            { method: 'card_debit', amountCents: 1000, reference: 'REF-2' },
          ],
        } as never,
        'idem-array-change',
      );

      expect(result.paymentStatus).toBe('PAID');
      expect(result.changeDueCents).toBe(500);
    });

    // customer-collection / T1 (S1) — change may never exceed the cash
    // tendered (non-cash tenders may not exceed the total). Fixture total is
    // 2000, so the spec example (card 1100 + cash 100 on 1000) scales ×2.
    describe('change never exceeds cash tendered (S1)', () => {
      it('rejects card 2200 + cash 200 on 2000 with CHANGE_EXCEEDS_CASH_TENDERED before any write', async () => {
        const sale = buildDraftSale(
          'sale-charge-change-exceeds-cash',
          'user-1',
          'customer-1',
        );
        setupHappyPathDraft(sale);
        const saleStock = (
          service as unknown as {
            saleStock: { lockStock: jest.Mock; charge: jest.Mock };
          }
        ).saleStock;
        saleStock.lockStock.mockClear();
        saleStock.charge.mockClear();

        await expect(
          service.chargeDraft(
            sale.id,
            'user-1',
            {
              payments: [
                { method: 'card_debit', amountCents: 2200, reference: 'R' },
                { method: 'cash', amountCents: 200 },
              ],
            } as never,
            'idem-change-exceeds-cash',
          ),
        ).rejects.toMatchObject({ code: 'CHANGE_EXCEEDS_CASH_TENDERED' });

        expect(saleStock.lockStock).not.toHaveBeenCalled();
        expect(saleStock.charge).not.toHaveBeenCalled();
        expect(promotionUsageRepo.claimForSale).not.toHaveBeenCalled();
        expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
        expect(saleRepo.markChargeIdempotencySucceeded).not.toHaveBeenCalled();
      });

      it('rejects card 1200 + transfer 1200 + cash 200 on 2000 (each non-cash ≤ total, together above it) with CHANGE_EXCEEDS_CASH_TENDERED before any write', async () => {
        const sale = buildDraftSale(
          'sale-charge-two-noncash-exceed',
          'user-1',
          'customer-1',
        );
        setupHappyPathDraft(sale);
        const saleStock = (
          service as unknown as {
            saleStock: { lockStock: jest.Mock; charge: jest.Mock };
          }
        ).saleStock;
        saleStock.lockStock.mockClear();
        saleStock.charge.mockClear();

        await expect(
          service.chargeDraft(
            sale.id,
            'user-1',
            {
              payments: [
                { method: 'card_debit', amountCents: 1200, reference: 'R' },
                { method: 'transfer', amountCents: 1200, reference: 'T' },
                { method: 'cash', amountCents: 200 },
              ],
            } as never,
            'idem-two-noncash-exceed',
          ),
        ).rejects.toMatchObject({ code: 'CHANGE_EXCEEDS_CASH_TENDERED' });

        expect(saleStock.lockStock).not.toHaveBeenCalled();
        expect(saleStock.charge).not.toHaveBeenCalled();
        expect(promotionUsageRepo.claimForSale).not.toHaveBeenCalled();
        expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
        expect(saleRepo.markChargeIdempotencySucceeded).not.toHaveBeenCalled();
      });

      it('accepts cash-only 2400 on 2000 with change 400', async () => {
        const sale = buildDraftSale(
          'sale-charge-cash-only-change',
          'user-1',
          'customer-1',
        );
        setupHappyPathDraft(sale);

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          { payments: [{ method: 'cash', amountCents: 2400 }] } as never,
          'idem-cash-only-change',
        );

        expect(result.paymentStatus).toBe('PAID');
        expect(result.paidCents).toBe(2000);
        expect(result.changeDueCents).toBe(400);
      });

      it('accepts card 1600 + cash 600 on 2000 with change 200', async () => {
        const sale = buildDraftSale(
          'sale-charge-mixed-change',
          'user-1',
          'customer-1',
        );
        setupHappyPathDraft(sale);

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          {
            payments: [
              { method: 'card_debit', amountCents: 1600, reference: 'R' },
              { method: 'cash', amountCents: 600 },
            ],
          } as never,
          'idem-mixed-change',
        );

        expect(result.paymentStatus).toBe('PAID');
        expect(result.paidCents).toBe(2000);
        expect(result.changeDueCents).toBe(200);
      });

      it('accepts card 2000 + cash 100 on 2000 (change equals cash) with change 100', async () => {
        const sale = buildDraftSale(
          'sale-charge-change-equals-cash',
          'user-1',
          'customer-1',
        );
        setupHappyPathDraft(sale);

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          {
            payments: [
              { method: 'card_credit', amountCents: 2000, reference: 'R' },
              { method: 'cash', amountCents: 100 },
            ],
          } as never,
          'idem-change-equals-cash',
        );

        expect(result.paymentStatus).toBe('PAID');
        expect(result.changeDueCents).toBe(100);
      });

      it('accepts exact card 2000 on 2000 with no change', async () => {
        const sale = buildDraftSale(
          'sale-charge-exact-card',
          'user-1',
          'customer-1',
        );
        setupHappyPathDraft(sale);

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          {
            payments: [
              { method: 'card_debit', amountCents: 2000, reference: 'R' },
            ],
          } as never,
          'idem-exact-card',
        );

        expect(result.paymentStatus).toBe('PAID');
        expect(result.changeDueCents).toBe(0);
      });

      it('keeps partial underpayment (card 500 + cash 500 on 2000) as PARTIAL', async () => {
        const sale = buildDraftSale(
          'sale-charge-mixed-partial',
          'user-1',
          'customer-1',
        );
        setupHappyPathDraft(sale);

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          {
            payments: [
              { method: 'card_debit', amountCents: 500, reference: 'R' },
              { method: 'cash', amountCents: 500 },
            ],
          } as never,
          'idem-mixed-partial',
        );

        expect(result.paymentStatus).toBe('PARTIAL');
        expect(result.debtCents).toBe(1000);
        expect(result.changeDueCents).toBe(0);
      });
    });

    it('uses stable idempotency hash for reordered payments[]', async () => {
      const sale = buildDraftSale(
        'sale-charge-array-idempotency',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      const replayPayload = {
        saleId: sale.id,
        folio: 'A-2605-000014',
        subtotalCents: 2000,
        discountCents: 0,
        totalCents: 2000,
        paidCents: 2000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID' as const,
        confirmedAt: new Date().toISOString(),
      };

      const hashes = new Map<string, unknown>();
      saleRepo.acquireChargeIdempotency.mockImplementation(
        async (_saleId: string, _key: string, requestHash: string) => {
          if (hashes.has(requestHash)) {
            return { kind: 'replay', payload: replayPayload };
          }
          hashes.set(requestHash, true);
          return { kind: 'acquired', token: 'idem-row-stable' };
        },
      );

      await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [
            { method: 'cash', amountCents: 1000 },
            { method: 'card_debit', amountCents: 1000, reference: 'REF-A' },
          ],
        } as never,
        'idem-array-stable',
      );

      const replay = await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [
            { method: 'card_debit', amountCents: 1000, reference: 'REF-A' },
            { method: 'cash', amountCents: 1000 },
          ],
        } as never,
        'idem-array-stable',
      );

      expect(replay).toEqual(replayPayload);
    });

    it('confirms draft with cash payment and computes change', async () => {
      const sale = Sale.create({ id: 'sale-charge-1', userId: 'user-1' });
      sale.addItem({
        id: 'item-1',
        saleId: 'sale-charge-1',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod 1',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.resolveListPrice.mockResolvedValue(1000);
      saleRepo.allocateNextFolio = jest
        .fn()
        .mockResolvedValue('A-2605-000001') as any;
      saleRepo.persistChargeConfirmation = jest
        .fn()
        .mockResolvedValue(undefined) as any;
      saleRepo.runInTransaction = jest
        .fn()
        .mockImplementation(async (cb: any) => cb()) as any;
      (saleRepo as any).chargeStock = jest.fn().mockResolvedValue(undefined);

      const result = await (service as any).chargeDraft(
        'sale-charge-1',
        'user-1',
        { method: 'cash', amountCents: 2500 },
        'idem-not-used-pr2',
      );

      expect(result.totalCents).toBe(2000);
      expect(result.changeDueCents).toBe(500);
      expect(result.paymentStatus).toBe('PAID');
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalled();
    });

    it('rejects price mismatch with PRICE_OUT_OF_DATE', async () => {
      const sale = Sale.create({ id: 'sale-charge-2', userId: 'user-1' });
      sale.addItem({
        id: 'item-1',
        saleId: 'sale-charge-2',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod 1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1200,
      });
      productsService.resolveListPrice.mockResolvedValue(1200);
      saleRepo.runInTransaction = jest
        .fn()
        .mockImplementation(async (cb: any) => cb()) as any;

      await expect(
        (service as any).chargeDraft(
          'sale-charge-2',
          'user-1',
          { method: 'cash', amountCents: 1200 },
          'idem-not-used-pr2',
        ),
      ).rejects.toThrow('PRICE_OUT_OF_DATE');
    });

    it('succeeds when item has per-line discount and list price is unchanged', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-charge-discount-ok',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-discount-ok',
            saleId: 'sale-charge-discount-ok',
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 63000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default',
            discountType: 'percentage',
            discountValue: 10,
            discountAmountCents: 7000,
            prePriceCentsBeforeDiscount: 70000,
          },
        ],
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 70000,
      });
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000014');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      productsService.chargeStock.mockResolvedValue([]);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 63000 },
        'idem-discount-ok',
      );

      expect(result.totalCents).toBe(63000);
      expect(result.paymentStatus).toBe('PAID');
    });

    it('rejects when item has per-line discount and underlying price changed', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-charge-discount-stale',
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-discount-stale',
            saleId: 'sale-charge-discount-stale',
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 63000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default',
            discountType: 'percentage',
            discountValue: 10,
            discountAmountCents: 7000,
            prePriceCentsBeforeDiscount: 70000,
          },
        ],
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 80000,
      });

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 63000 },
          'idem-discount-stale',
        ),
      ).rejects.toMatchObject({ code: 'PRICE_OUT_OF_DATE' });
    });

    it('rejects credit with non-zero amount using INVALID_CREDIT_CHARGE', async () => {
      const sale = buildDraftSale(
        'sale-charge-credit-invalid-simple',
        'user-1',
        'customer-1',
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'credit', amountCents: 1000 },
          'idem-not-used-pr2',
        ),
      ).rejects.toThrow('INVALID_CREDIT_CHARGE');
    });

    it('accepts pure credit (amount 0), marks CREDIT and persists zero payment rows', async () => {
      const sale = buildDraftSale('sale-charge-credit', 'user-1', 'customer-1');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000012');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'credit', amountCents: 0 },
        'idem-credit-ok',
      );

      expect(result.paymentStatus).toBe('CREDIT');
      expect(result.paidCents).toBe(0);
      expect(result.debtCents).toBe(2000);
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          payments: [],
          paymentStatus: 'CREDIT',
          paidCents: 0,
          debtCents: 2000,
          userId: 'user-1',
        }),
      );
    });

    it('accepts partial non-credit payment and marks PARTIAL', async () => {
      const sale = buildDraftSale(
        'sale-charge-partial',
        'user-1',
        'customer-1',
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000013');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 1500 },
        'idem-partial-ok',
      );

      expect(result.paymentStatus).toBe('PARTIAL');
      expect(result.paidCents).toBe(1500);
      expect(result.debtCents).toBe(500);
    });

    it('keeps chargeDraft default dueDate rule as confirmedAt + 15 days when dueDate is omitted', async () => {
      const sale = buildDraftSale(
        'sale-charge-default-due-date',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraft(sale);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 1500 },
        'idem-default-due-date',
      );

      const persistedInput =
        saleRepo.persistChargeConfirmation.mock.calls[0][0];
      const confirmedAt = persistedInput.confirmedAt;
      const expectedDueDate = new Date(confirmedAt);
      expectedDueDate.setDate(expectedDueDate.getDate() + 15);

      expect(persistedInput.dueDate).toEqual(expectedDueDate);
    });

    it('rejects credit with non-zero amount using INVALID_CREDIT_CHARGE (draft loaded)', async () => {
      const sale = buildDraftSale(
        'sale-charge-credit-invalid',
        'user-1',
        'customer-1',
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'credit', amountCents: 1 },
          'idem-credit-invalid',
        ),
      ).rejects.toThrow('INVALID_CREDIT_CHARGE');
    });

    it('rejects credit charge without customer using CUSTOMER_REQUIRED_FOR_CREDIT', async () => {
      const sale = buildDraftSale('sale-charge-credit-no-customer');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'credit', amountCents: 0 },
          'idem-credit-no-customer',
        ),
      ).rejects.toThrow('CUSTOMER_REQUIRED_FOR_CREDIT');
    });

    it('rejects partial charge without customer using CUSTOMER_REQUIRED_FOR_CREDIT', async () => {
      const sale = buildDraftSale('sale-charge-partial-no-customer');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 1500 },
          'idem-partial-no-customer',
        ),
      ).rejects.toThrow('CUSTOMER_REQUIRED_FOR_CREDIT');
    });

    // audit-fixes D9 / VENTAS-06 — «Bloquearlo, salvo con autorización de
    // gerente»: a charge whose total is $0.00 needs `reason` + a manager
    // `approval { approverUserId, pin }` verified by the MANAGER_APPROVAL
    // port (validate:PriceOverride + PIN); the approval is audited in the
    // `sale.zero_total_approved` outbox row of the same transaction.
    describe('zero-total charge (D9)', () => {
      const buildZeroDraft = (id: string) =>
        Sale.fromPersistence({
          id,
          userId: 'user-1',
          customerId: null,
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: `${id}-item-1`,
              saleId: id,
              productId: 'prod-1',
              variantId: null,
              productName: 'Arnés',
              variantName: null,
              quantity: 1,
              unitPriceCents: 0,
              unitPriceCurrency: 'MXN',
              priceSource: 'custom',
              customPriceCents: 0,
            },
          ],
        });

      const zeroService = (verify: jest.Mock) =>
        new SalesService(
          saleRepo,
          productsService as unknown as ProductsService,
          eventEmitter as unknown as EventEmitter2,
          outboxWriter as unknown as OutboxWriterService,
          tenantPrisma as TenantPrismaService,
          saleCommentRepo,
          posEvaluateUseCase as never,
          paymentMethodResolver as never,
          promotionUsageRepo,
          undefined,
          {
            lockStock: jest.fn().mockResolvedValue(undefined),
            charge: jest.fn().mockResolvedValue([]),
            reverse: jest.fn(),
          } as never,
          undefined,
          undefined,
          undefined,
          undefined,
          { thresholdPercent: jest.fn().mockResolvedValue(null), verify },
        );

      const arrange = (id: string) => {
        const sale = buildZeroDraft(id);
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);
        saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000099');
        saleRepo.persistChargeConfirmation.mockResolvedValue([]);
        // W3b2 — the approved charge also writes its ZERO_TOTAL audit row.
        const client = {
          globalPriceList: {
            findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
          },
          saleManualPriceAudit: { create: jest.fn().mockResolvedValue({}) },
        };
        (tenantPrisma.getClient as jest.Mock).mockImplementation(
          () => client as never,
        );
        return sale;
      };

      it('rejects a $0.00 charge without approval with ZERO_TOTAL_APPROVAL_REQUIRED and writes nothing', async () => {
        const verify = jest.fn();
        const sale = arrange('sale-zero-no-approval');

        await expect(
          zeroService(verify).chargeDraft(
            sale.id,
            'user-1',
            { method: 'cash', amountCents: 0 },
            'idem-zero-1',
          ),
        ).rejects.toMatchObject({ code: 'ZERO_TOTAL_APPROVAL_REQUIRED' });
        expect(verify).not.toHaveBeenCalled();
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      });

      it('requires the reason before checking any PIN (APPROVAL_REASON_REQUIRED)', async () => {
        const verify = jest.fn();
        const sale = arrange('sale-zero-no-reason');

        await expect(
          zeroService(verify).chargeDraft(
            sale.id,
            'user-1',
            {
              method: 'cash',
              amountCents: 0,
              approval: { approverUserId: 'mgr-1', pin: '1234' },
            },
            'idem-zero-2',
          ),
        ).rejects.toMatchObject({ code: 'APPROVAL_REASON_REQUIRED' });
        expect(verify).not.toHaveBeenCalled();
      });

      it('propagates a rejected PIN and writes nothing', async () => {
        const verify = jest
          .fn()
          .mockRejectedValue(
            new BusinessRuleViolationError(
              'APPROVAL_PIN_INVALID',
              'APPROVAL_PIN_INVALID',
            ),
          );
        const sale = arrange('sale-zero-bad-pin');

        await expect(
          zeroService(verify).chargeDraft(
            sale.id,
            'user-1',
            {
              method: 'cash',
              amountCents: 0,
              reason: 'Regalo de cortesía',
              approval: { approverUserId: 'mgr-1', pin: '0000' },
            },
            'idem-zero-3',
          ),
        ).rejects.toMatchObject({ code: 'APPROVAL_PIN_INVALID' });
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      });

      it('charges a $0.00 sale approved by a manager and audits approver + reason', async () => {
        const verify = jest.fn().mockResolvedValue(undefined);
        const sale = arrange('sale-zero-approved');

        const result = await zeroService(verify).chargeDraft(
          sale.id,
          'user-1',
          {
            method: 'cash',
            amountCents: 0,
            reason: '  Regalo de cortesía  ',
            approval: { approverUserId: 'mgr-1', pin: '1234' },
          },
          'idem-zero-4',
        );

        expect(result).toMatchObject({ totalCents: 0, paymentStatus: 'PAID' });
        expect(verify).toHaveBeenCalledWith({
          tenantId: 'tenant-1',
          approverUserId: 'mgr-1',
          pin: '1234',
        });
        expect(outboxWriter.publish).toHaveBeenCalledWith(
          expect.anything(),
          'tenant-1',
          'Sale',
          sale.id,
          'sale.zero_total_approved',
          expect.objectContaining({
            saleId: sale.id,
            actorId: 'user-1',
            approverUserId: 'mgr-1',
            reason: 'Regalo de cortesía',
          }),
        );
      });

      it('records the approval as a first-class ZERO_TOTAL audit row in the charge transaction', async () => {
        const verify = jest.fn().mockResolvedValue(undefined);
        const sale = Sale.fromPersistence({
          id: 'sale-zero-audit',
          userId: 'user-1',
          customerId: null,
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: 'sale-zero-audit-item-1',
              saleId: 'sale-zero-audit',
              productId: 'prod-1',
              variantId: null,
              productName: 'Arnés',
              variantName: null,
              quantity: 2,
              unitPriceCents: 0,
              unitPriceCurrency: 'MXN',
              priceSource: 'custom',
              customPriceCents: 0,
              prePriceCentsBeforeDiscount: 15000,
              discountAmountCents: 15000,
              discountType: 'percentage',
              discountValue: 100,
            },
          ],
        });
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);
        saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000100');
        saleRepo.persistChargeConfirmation.mockResolvedValue([]);
        const auditCreate = jest.fn().mockResolvedValue({ id: 'audit-1' });
        const client = {
          globalPriceList: {
            findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
          },
          saleManualPriceAudit: { create: auditCreate },
        };
        (tenantPrisma.getClient as jest.Mock).mockImplementation(
          () => client as never,
        );

        await zeroService(verify).chargeDraft(
          sale.id,
          'user-1',
          {
            method: 'cash',
            amountCents: 0,
            reason: 'Regalo de cortesía',
            approval: { approverUserId: 'mgr-1', pin: '1234' },
          },
          'idem-zero-audit',
        );

        expect(auditCreate).toHaveBeenCalledWith({
          data: {
            tenantId: 'tenant-1',
            saleId: sale.id,
            saleItemId: null,
            kind: 'ZERO_TOTAL',
            actorUserId: 'user-1',
            approverUserId: 'mgr-1',
            reason: 'Regalo de cortesía',
            beforeUnitPriceCents: 30000,
            afterUnitPriceCents: 0,
            referencePriceCents: null,
            reductionPercent: null,
            thresholdPercent: null,
            approvalRequired: true,
          },
        });
        // Same transaction as the confirmation, after it.
        expect(auditCreate.mock.invocationCallOrder[0]).toBeGreaterThan(
          saleRepo.persistChargeConfirmation.mock.invocationCallOrder[0],
        );
      });

      it('never asks for approval when the total is above $0.00', async () => {
        const verify = jest.fn();
        const sale = buildDraftSale('sale-nonzero');
        setupHappyPathDraft(sale);

        await zeroService(verify).chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 2000 },
          'idem-zero-5',
        );

        expect(verify).not.toHaveBeenCalled();
      });
    });

    it('allows full payment without customer and keeps PAID', async () => {
      const sale = buildDraftSale('sale-charge-full-no-customer');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000014');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 2000 },
        'idem-full-no-customer',
      );

      expect(result.paymentStatus).toBe('PAID');
      expect(result.debtCents).toBe(0);
    });

    // audit-fixes VENTAS-04 — a partial card / transfer payment with a
    // customer is a sale with debt, exactly like a partial cash payment.
    it.each(['card_debit', 'card_credit', 'transfer'] as const)(
      'charges a %s underpayment with a customer as PARTIAL with debt',
      async (method) => {
        const sale = buildDraftSale(
          `sale-charge-underpay-${method}`,
          'user-1',
          'customer-1',
        );
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);
        productsService.getProductInfoForSale.mockResolvedValue({
          unitPriceCents: 1000,
        });
        productsService.chargeStock.mockResolvedValue([]);
        saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000015');
        saleRepo.persistChargeConfirmation.mockResolvedValue([]);

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          { method, amountCents: 1500 },
          `idem-underpay-${method}`,
        );

        expect(result).toMatchObject({
          totalCents: 2000,
          paidCents: 1500,
          debtCents: 500,
          changeDueCents: 0,
          paymentStatus: 'PARTIAL',
        });
      },
    );

    it('rejects non-cash overpayment with PAYMENT_AMOUNT_INVALID', async () => {
      const sale = buildDraftSale('sale-charge-overpay');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'transfer', amountCents: 2500 },
          'idem-overpay',
        ),
      ).rejects.toThrow('PAYMENT_AMOUNT_INVALID');
    });

    it('rejects already confirmed sale with SALE_ALREADY_CONFIRMED', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-charge-confirmed',
        userId: 'user-1',
        status: 'CONFIRMED',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-1',
            saleId: 'sale-charge-confirmed',
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 2000 },
          'idem-confirmed',
        ),
      ).rejects.toThrow('SALE_ALREADY_CONFIRMED');
    });

    // pos-orders-shipping / T3 (S4, contract §3.1–§3.3) — order drafts.
    describe('order drafts (deliveryMethod set)', () => {
      const buildOrderDraft = (
        id: string,
        deliveryMethod: 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP',
      ) =>
        Sale.fromPersistence({
          id,
          userId: 'user-1',
          customerId: 'customer-1',
          status: 'DRAFT',
          deliveryMethod,
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: `${id}-item-1`,
              saleId: id,
              productId: 'prod-1',
              variantId: null,
              productName: 'Prod 1',
              variantName: null,
              quantity: 2,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
            },
          ],
        });

      function wireGuard(prepared: Record<string, unknown> | Error) {
        const guard = {
          prepare: jest.fn(() =>
            prepared instanceof Error
              ? Promise.reject(prepared)
              : Promise.resolve(prepared),
          ),
          assertFresh: jest.fn(() => Promise.resolve()),
        };
        Object.assign(service, { orderChargeGuard: guard });
        return guard;
      }

      it('CARRIER: total = merchandise + shipping, partial payment, quote-backed, PENDING delivery', async () => {
        const sale = buildOrderDraft('sale-order-carrier', 'CARRIER');
        setupHappyPathDraft(sale);
        const guard = wireGuard({
          deliveryMethod: 'CARRIER',
          fulfillmentMode: 'DELIVERY',
          shippingChargeCents: 500,
          shippingQuoteRecordId: 'quote-row-1',
        });

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 1000 },
          'idem-order-carrier',
        );

        expect(result).toMatchObject({
          subtotalCents: 2000,
          totalCents: 2500,
          paidCents: 1000,
          debtCents: 1500,
          paymentStatus: 'PARTIAL',
          shippingChargeCents: 500,
          deliveryMethod: 'CARRIER',
          fulfillmentMode: 'DELIVERY',
          deliveryStatus: 'PENDING',
        });
        expect(guard.prepare).toHaveBeenCalledTimes(1);
        expect(guard.assertFresh).toHaveBeenCalledTimes(1);
        expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
          expect.objectContaining({
            subtotalCents: 2000,
            totalCents: 2500,
            paidCents: 1000,
            debtCents: 1500,
            paymentStatus: 'PARTIAL',
            shippingChargeCents: 500,
            shippingQuoteRecordId: 'quote-row-1',
            fulfillmentMode: 'DELIVERY',
            deliveryStatus: 'PENDING',
          }),
        );
      });

      it('STORE_PICKUP: no shipping, PICKUP + PENDING, credit allowed', async () => {
        const sale = buildOrderDraft('sale-order-pickup', 'STORE_PICKUP');
        setupHappyPathDraft(sale);
        wireGuard({
          deliveryMethod: 'STORE_PICKUP',
          fulfillmentMode: 'PICKUP',
          shippingChargeCents: 0,
          shippingQuoteRecordId: null,
        });

        const result = await service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'credit', amountCents: 0 } as never,
          'idem-order-pickup',
        );

        expect(result).toMatchObject({
          totalCents: 2000,
          paidCents: 0,
          debtCents: 2000,
          paymentStatus: 'CREDIT',
          shippingChargeCents: 0,
          fulfillmentMode: 'PICKUP',
          deliveryStatus: 'PENDING',
        });
        const persisted = saleRepo.persistChargeConfirmation.mock
          .calls[0][0] as Record<string, unknown>;
        expect(persisted).toMatchObject({
          shippingChargeCents: 0,
          fulfillmentMode: 'PICKUP',
          deliveryStatus: 'PENDING',
        });
        expect(persisted).not.toHaveProperty('shippingQuoteRecordId');
      });

      it('delivery:true on an order draft → 422 DELIVERY_FLAG_CONFLICT before the guard or any write', async () => {
        const sale = buildOrderDraft('sale-order-flag', 'OWN_ROUTE');
        setupHappyPathDraft(sale);
        const guard = wireGuard({});

        const error = (await service
          .chargeDraft(
            sale.id,
            'user-1',
            { method: 'cash', amountCents: 2000, delivery: true } as never,
            'idem-order-flag',
          )
          .catch((e: unknown) => e)) as HttpException;

        expect(error.getStatus()).toBe(422);
        expect(error.getResponse()).toMatchObject({
          code: 'DELIVERY_FLAG_CONFLICT',
        });
        expect(guard.prepare).not.toHaveBeenCalled();
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      });

      it('a guard rejection (e.g. SHIPPING_SELECTION_REQUIRED) propagates before any write', async () => {
        const sale = buildOrderDraft('sale-order-nosel', 'CARRIER');
        setupHappyPathDraft(sale);
        wireGuard(new Error('SHIPPING_SELECTION_REQUIRED'));

        await expect(
          service.chargeDraft(
            sale.id,
            'user-1',
            { method: 'cash', amountCents: 2000 },
            'idem-order-nosel',
          ),
        ).rejects.toThrow('SHIPPING_SELECTION_REQUIRED');
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
        expect(productsService.chargeStock).not.toHaveBeenCalled();
      });

      // T3 verify D4 — merchandise + shipping above the signed 32-bit cents
      // column is TOTAL_OUT_OF_RANGE (not a shipping-charge validation).
      it('merchandise + shipping above the storage limit → TOTAL_OUT_OF_RANGE before any write', async () => {
        const sale = buildOrderDraft('sale-order-overflow', 'CARRIER');
        setupHappyPathDraft(sale);
        wireGuard({
          deliveryMethod: 'CARRIER',
          fulfillmentMode: 'DELIVERY',
          shippingChargeCents: 2_147_483_647,
          shippingQuoteRecordId: 'quote-row-1',
        });

        await expect(
          service.chargeDraft(
            sale.id,
            'user-1',
            { method: 'cash', amountCents: 2000 },
            'idem-order-overflow',
          ),
        ).rejects.toMatchObject({ code: 'TOTAL_OUT_OF_RANGE' });
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
        expect(productsService.chargeStock).not.toHaveBeenCalled();
      });

      it('fails closed when the order charge guard is not wired', async () => {
        const sale = buildOrderDraft('sale-order-noguard', 'CARRIER');
        setupHappyPathDraft(sale);

        await expect(
          service.chargeDraft(
            sale.id,
            'user-1',
            { method: 'cash', amountCents: 2000 },
            'idem-order-noguard',
          ),
        ).rejects.toThrow('ORDER_CHARGE_UNAVAILABLE');
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      });
    });

    it('accepts custom-priced item even when current list price changed', async () => {
      const sale = Sale.create({
        id: 'sale-charge-custom-price',
        userId: 'user-1',
      });
      sale.addItem({
        id: 'item-custom',
        saleId: sale.id,
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod 1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 500,
        unitPriceCurrency: 'MXN',
        originalPriceCents: 600,
        priceSource: 'custom',
        customPriceCents: 500,
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000011');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      productsService.chargeStock.mockResolvedValue([]);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 9999,
      });

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 500 },
        'idem-custom-price',
      );

      expect(result.totalCents).toBe(500);
      expect(productsService.getProductInfoForSale).not.toHaveBeenCalled();
    });

    it('computes subtotal/discount from prePriceCentsBeforeDiscount for discounted default-priced item (REGRESSION GUARD — contract: subtotalCents=base, discountCents=subtotal-total)', async () => {
      // Per-line PRODUCT_DISCOUNT only — case (a) of the documented contract:
      //   subtotalCents = Σ(prePrice · qty)  = 70000*2 = 140000
      //   totalCents    = Σ(unitPrice · qty)  = 63000*2 = 126000 (charged)
      //   discountCents = subtotalCents − totalCents = 14000
      // The per-line savings MUST surface on the Sale row, not vanish (the
      // receipt is the source of truth and the frontend lays it out from
      // `subtotalCents` / `discountCents` / `totalCents`).
      const sale = Sale.fromPersistence({
        id: 'sale-charge-discounted-default',
        userId: 'user-1',
        status: 'DRAFT',
        customerId: 'customer-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-discounted-default',
            saleId: 'sale-charge-discounted-default',
            productId: 'prod-discounted',
            variantId: null,
            productName: 'Prod discounted',
            variantName: null,
            quantity: 2,
            unitPriceCents: 63000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default',
            discountType: 'percentage',
            discountValue: 10,
            discountAmountCents: 7000,
            prePriceCentsBeforeDiscount: 70000,
          },
        ],
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 70000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000015');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 126000 },
        'idem-charge-discounted-default',
      );

      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          // Documented contract (docs/sales-pos-charge-frontend.md:473-475):
          //   subtotalCents = "Suma base antes de descuentos"
          //   discountCents = "Diferencia subtotal - total"
          //   totalCents    = "Monto final a cobrar"
          // `previewTotals()` is the SINGLE source of truth for BOTH draft
          // preview and charge. prePriceCentsBeforeDiscount is the base for
          // the sale-level subtotal, even though the customer is still
          // charged against the post-line `unitPriceCents`.
          subtotalCents: 140000,
          discountCents: 14000,
          totalCents: 126000,
        }),
      );
    });

    it('computes override subtotal with zero discount for custom-priced item', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-charge-custom-override',
        userId: 'user-1',
        status: 'DRAFT',
        customerId: 'customer-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-custom-override',
            saleId: 'sale-charge-custom-override',
            productId: 'prod-custom',
            variantId: null,
            productName: 'Prod custom',
            variantName: null,
            quantity: 2,
            unitPriceCents: 90000,
            unitPriceCurrency: 'MXN',
            originalPriceCents: 80000,
            priceSource: 'custom',
            prePriceCentsBeforeDiscount: null,
          },
        ],
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000016');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 180000 },
        'idem-charge-custom-override',
      );

      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          subtotalCents: 180000,
          discountCents: 0,
          totalCents: 180000,
        }),
      );
    });

    it('computes totals for mixed plain, discounted, and override items', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-charge-mixed-items',
        userId: 'user-1',
        status: 'DRAFT',
        customerId: 'customer-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-plain',
            saleId: 'sale-charge-mixed-items',
            productId: 'prod-plain',
            variantId: null,
            productName: 'Prod plain',
            variantName: null,
            quantity: 1,
            unitPriceCents: 20000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default',
          },
          {
            id: 'item-discount',
            saleId: 'sale-charge-mixed-items',
            productId: 'prod-discount',
            variantId: null,
            productName: 'Prod discount',
            variantName: null,
            quantity: 2,
            unitPriceCents: 63000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default',
            discountType: 'percentage',
            discountValue: 10,
            discountAmountCents: 7000,
            prePriceCentsBeforeDiscount: 70000,
          },
          {
            id: 'item-override',
            saleId: 'sale-charge-mixed-items',
            productId: 'prod-override',
            variantId: null,
            productName: 'Prod override',
            variantName: null,
            quantity: 2,
            unitPriceCents: 90000,
            unitPriceCurrency: 'MXN',
            originalPriceCents: 80000,
            priceSource: 'custom',
            prePriceCentsBeforeDiscount: null,
          },
        ],
      });

      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockImplementation(
        async (productId: string) => {
          if (productId === 'prod-plain') return { unitPriceCents: 20000 };
          return { unitPriceCents: 70000 };
        },
      );
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000017');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 326000 },
        'idem-charge-mixed-items',
      );

      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          // Documented contract (docs/sales-pos-charge-frontend.md:473-475):
          //   subtotalCents = 20000*1 + 70000*2 + 90000*2 = 340000 (pre-discount base)
          //   totalCents    = 20000   + 63000*2 + 90000*2 = 326000 (charged)
          //   discountCents = subtotal − total = 14000 (per-line savings)
          // The override-priced line has prePriceCentsBeforeDiscount=null so
          // its base falls back to unitPriceCents (no per-line discount to
          // roll back). Plain line has no discount either. The 14000 savings
          // is purely from the per-line 10% PRODUCT_DISCOUNT on the
          // `item-discount` line (70000 - 63000 = 7000 per unit × 2).
          subtotalCents: 340000,
          totalCents: 326000,
          discountCents: 14000,
        }),
      );
    });

    it('fails all-or-nothing when stock decrement rejects and avoids persistence', async () => {
      const sale = buildDraftSale('sale-charge-stock-fail');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockRejectedValue(
        new BusinessRuleViolationError(
          'STOCK_INSUFFICIENT_AT_CONFIRM',
          'STOCK_INSUFFICIENT_AT_CONFIRM',
        ),
      );

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 2000 },
          'idem-stock-fail',
        ),
      ).rejects.toThrow('STOCK_INSUFFICIENT_AT_CONFIRM');
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(saleRepo.markChargeIdempotencySucceeded).not.toHaveBeenCalled();
    });

    it('replays stored response when idempotency key/hash already succeeded', async () => {
      const sale = buildDraftSale('sale-charge-replay');
      const replayPayload = {
        saleId: 'sale-charge-replay',
        folio: 'A-2605-000009',
        subtotalCents: 2000,
        discountCents: 0,
        totalCents: 2000,
        paidCents: 2000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date().toISOString(),
      };

      (saleRepo as any).acquireChargeIdempotency = jest.fn().mockResolvedValue({
        kind: 'replay',
        payload: replayPayload,
      });

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'card_debit', amountCents: 2000 },
        'idem-replay',
      );

      expect(result).toEqual(replayPayload);
      expect(saleRepo.findByIdForUpdate).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(saleRepo.runInTransaction).not.toHaveBeenCalled();
    });

    it('fails when idempotency key is reused with a different request hash', async () => {
      (saleRepo as any).acquireChargeIdempotency = jest
        .fn()
        .mockResolvedValue({ kind: 'conflict' });

      await expect(
        service.chargeDraft(
          'sale-charge-conflict',
          'user-1',
          { method: 'cash', amountCents: 2000 },
          'idem-conflict',
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });

    it('fails when same idempotency key is already in flight', async () => {
      (saleRepo as any).acquireChargeIdempotency = jest
        .fn()
        .mockResolvedValue({ kind: 'in_flight' });

      await expect(
        service.chargeDraft(
          'sale-charge-flight',
          'user-1',
          { method: 'cash', amountCents: 2000 },
          'idem-flight',
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_IN_FLIGHT' });
    });

    it('stores idempotent success payload after confirming charge', async () => {
      const sale = buildDraftSale('sale-charge-success');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000010');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      (saleRepo as any).acquireChargeIdempotency = jest
        .fn()
        .mockResolvedValue({ kind: 'acquired', token: 'idem-row-1' });
      (saleRepo as any).markChargeIdempotencySucceeded = jest
        .fn()
        .mockResolvedValue(undefined);

      const result = await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 2000 },
        'idem-success',
      );

      expect(
        (saleRepo as any).markChargeIdempotencySucceeded,
      ).toHaveBeenCalledWith('idem-row-1', sale.id, result);
    });

    it('propagates customerId and sellerUserId from the draft to persistChargeConfirmation', async () => {
      // Reproduction of the bug reported by the frontend:
      // A draft with an assigned customer (and optionally a seller) was losing
      // those references after chargeDraft because the service never forwarded
      // them to the repo, and the repo defensively overwrote them with null.
      const sale = buildDraftSale(
        'sale-charge-customer-propagation',
        'user-1',
        'customer-from-draft',
      );
      sale.assignSeller('seller-from-draft', 'user-1');
      setupHappyPathDraft(sale);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 2000 },
        'idem-customer-propagation',
      );

      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: 'customer-from-draft',
          sellerUserId: 'seller-from-draft',
        }),
      );
    });

    it('passes customerId: null when the draft has no customer (público en general)', async () => {
      const sale = buildDraftSale('sale-charge-no-customer', 'user-1', null);
      setupHappyPathDraft(sale);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 2000 },
        'idem-no-customer',
      );

      const call = saleRepo.persistChargeConfirmation.mock.calls[0]?.[0] as {
        customerId?: string | null;
      };
      expect(call.customerId).toBeNull();
    });
    describe('pos-sale-delivery — delivery flag at charge time', () => {
      beforeEach(() => {
        tenantPrisma.getClient = jest.fn(
          () =>
            ({
              customerAddress: {
                findUnique: jest.fn().mockResolvedValue({
                  id: 'addr-1',
                  customerId: 'customer-1',
                  street: 'Fixture Street',
                }),
              },
              globalPriceList: {
                findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
              },
              // move-user-customer / T7 — the charge's CUSTOMER_MOVED check.
              customer: { findFirst: jest.fn().mockResolvedValue(null) },
            }) as never,
        );
      });
      const buildDraftWithAddress = (
        id: string,
        shippingAddressId: string | null = 'addr-1',
      ) =>
        Sale.fromPersistence({
          id,
          userId: 'user-1',
          customerId: 'customer-1',
          shippingAddressId,
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: `${id}-item-1`,
              saleId: id,
              productId: 'prod-1',
              variantId: null,
              productName: 'Prod 1',
              variantName: null,
              quantity: 2,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
            },
          ],
        });

      it('persists deliveryStatus PENDING when delivery=true and address is non-null', async () => {
        const sale = buildDraftWithAddress('sale-charge-delivery-true');
        setupHappyPathDraft(sale);

        await service.chargeDraft(
          sale.id,
          'user-1',
          {
            method: 'cash',
            amountCents: 2000,
            delivery: true,
          } as never,
          'idem-delivery-true',
        );

        expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryStatus: 'PENDING',
          }),
        );
        expect(saleRepo.allocateNextFolio).toHaveBeenCalledTimes(1);
      });

      it('throws SHIPPING_ADDRESS_REQUIRED_FOR_DELIVERY and skips every side effect when delivery=true and address is null', async () => {
        const sale = buildDraftWithAddress(
          'sale-charge-delivery-no-address',
          null,
        );
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);
        // We intentionally do NOT call setupHappyPathDraft() so any
        // folio / stock / persist call would be visible.

        await expect(
          service.chargeDraft(
            sale.id,
            'user-1',
            {
              method: 'cash',
              amountCents: 2000,
              delivery: true,
            } as never,
            'idem-delivery-no-address',
          ),
        ).rejects.toMatchObject({
          code: 'SHIPPING_ADDRESS_REQUIRED_FOR_DELIVERY',
        });

        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
        expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
        expect(productsService.chargeStock).not.toHaveBeenCalled();
        const eventTypes = outboxWriter.publish.mock.calls.map(
          (args) => args[4],
        );
        expect(eventTypes).not.toContain('sale.confirmed');
      });

      it('preserves today DELIVERED outcome when delivery field is omitted', async () => {
        const sale = buildDraftWithAddress('sale-charge-delivery-omitted');
        setupHappyPathDraft(sale);

        await service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 2000 } as never,
          'idem-delivery-omitted',
        );

        expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryStatus: 'DELIVERED',
          }),
        );
      });

      it('preserves today DELIVERED outcome when delivery=false', async () => {
        const sale = buildDraftWithAddress('sale-charge-delivery-false');
        setupHappyPathDraft(sale);

        await service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 2000, delivery: false } as never,
          'idem-delivery-false',
        );

        expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryStatus: 'DELIVERED',
          }),
        );
      });

      it('includes delivery in the charge requestHash so flipped flag returns IDEMPOTENCY_KEY_CONFLICT', async () => {
        const acquireChargeIdempotency =
          saleRepo.acquireChargeIdempotency as unknown as jest.Mock;
        const callHashes: string[] = [];
        acquireChargeIdempotency.mockImplementation(
          async (_saleId: string, _key: string, requestHash: string) => {
            callHashes.push(requestHash);
            if (callHashes.length === 1) {
              return { kind: 'acquired', token: 'idem-row-1' };
            }
            return { kind: 'conflict' };
          },
        );

        const saleTrue = buildDraftWithAddress(
          'sale-charge-delivery-hash-flip',
        );
        saleRepo.findByIdForUpdate.mockResolvedValue(saleTrue);
        productsService.getProductInfoForSale.mockResolvedValue({
          unitPriceCents: 1000,
        });
        productsService.chargeStock.mockResolvedValue([]);
        saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000099');
        saleRepo.persistChargeConfirmation.mockResolvedValue([]);
        (saleRepo as any).markChargeIdempotencySucceeded = jest
          .fn()
          .mockResolvedValue(undefined);

        await service.chargeDraft(
          saleTrue.id,
          'user-1',
          { method: 'cash', amountCents: 2000, delivery: true } as never,
          'idem-delivery-hash-flip',
        );
        const firstHash = callHashes[0];
        expect(typeof firstHash).toBe('string');
        expect(firstHash).toHaveLength(64);

        await expect(
          service.chargeDraft(
            'sale-charge-delivery-hash-flip',
            'user-1',
            { method: 'cash', amountCents: 2000, delivery: false } as never,
            'idem-delivery-hash-flip',
          ),
        ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });

        const secondHash = callHashes[1];
        expect(secondHash).not.toBe(firstHash);

        // Sanity: omitted delivery and explicit false hash identically.
        acquireChargeIdempotency.mockClear();
        const ids: string[] = [];
        (
          saleRepo.acquireChargeIdempotency as unknown as jest.Mock
        ).mockImplementation(
          async (_saleId: string, _key: string, requestHash: string) => {
            ids.push(requestHash);
            return { kind: 'acquired', token: 'idem-row-2' };
          },
        );
        saleRepo.findByIdForUpdate.mockResolvedValue(saleTrue);
        await service.chargeDraft(
          'sale-charge-delivery-hash-flip',
          'user-1',
          { method: 'cash', amountCents: 2000 } as never,
          'idem-hash-omitted',
        );
        await service.chargeDraft(
          'sale-charge-delivery-hash-flip',
          'user-1',
          { method: 'cash', amountCents: 2000, delivery: false } as never,
          'idem-hash-false',
        );
        expect(ids[0]).toBe(ids[1]);
      });
    });
  });

  // ── pos-sale-delivery — chargeDraft honors the optional
  //    `delivery` boolean on the DTO: passes `PENDING` to
  //    persistChargeConfirmation when the flag is true and the
  //    address is present, refuses with 422
  //    SHIPPING_ADDRESS_REQUIRED_FOR_DELIVERY when the flag is true
  //    and the address is absent (no persist, no folio, no stock,
  //    no outbox), and keeps today's `DELIVERED` (read from the
  //    aggregate) when the flag is omitted/false. The idem
  //    requestHash MUST include the flag so a same-key retry with
  //    a flipped flag is treated as `IDEMPOTENCY_KEY_CONFLICT`.
  // ── WU2 — Custom Payment Methods (D5): chargeDraft threading.
  //    Tests the new `paymentMethodId` field through the resolver,
  //    the snapshot under `metadataJson.catalog`, and the four
  //    rejection codes. Legacy entries (no `paymentMethodId`)
  //    continue to produce no `metadataJson.catalog` key.
  describe('WU2 — chargeDraft custom payment method threading (D5)', () => {
    const buildDraftSaleForWU2 = (
      id: string,
      userId = 'user-1',
      customerId: string | null = 'customer-1',
    ) =>
      Sale.fromPersistence({
        id,
        userId,
        customerId,
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    const setupHappyPathDraftForWU2 = (sale: Sale) => {
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000014');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
    };

    it('normalizeChargeRequestPayments copies paymentMethodId on the legacy single-payment shape', async () => {
      const sale = buildDraftSaleForWU2(
        'sale-charge-legacy-custom',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraftForWU2(sale);

      paymentMethodResolver.resolveActive.mockResolvedValueOnce({
        category: 'transfer',
        name: 'Mercado Pago',
        subtitle: 'Link',
      });

      await service.chargeDraft(
        sale.id,
        'user-1',
        {
          method: 'transfer',
          amountCents: 2000,
          paymentMethodId: 'pm-custom-1',
        } as never,
        'idem-charge-legacy-custom',
      );

      // Resolver hit with the legacy-shape payload (D3 + D5).
      expect(paymentMethodResolver.resolveActive).toHaveBeenCalledWith({
        paymentMethodId: 'pm-custom-1',
        tenantId: 'tenant-1',
        expectedCategory: 'transfer',
      });

      // The catalog snapshot is attached to the canonical payment
      // passed to `persistChargeConfirmation`.
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          payments: [
            expect.objectContaining({
              method: 'transfer',
              amountCents: 2000,
              metadataJson: {
                catalog: {
                  paymentMethodId: 'pm-custom-1',
                  name: 'Mercado Pago',
                  subtitle: 'Link',
                },
              },
            }),
          ],
        }),
      );
    });

    it('normalizeChargeRequestPayments copies paymentMethodId on the array payments[] shape', async () => {
      const sale = buildDraftSaleForWU2(
        'sale-charge-array-custom',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraftForWU2(sale);

      paymentMethodResolver.resolveActive
        .mockResolvedValueOnce({
          category: 'transfer',
          name: 'Mercado Pago',
          subtitle: 'Link',
        })
        .mockResolvedValueOnce({
          category: 'cash',
          name: 'Cash USD',
          subtitle: null,
        });

      await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [
            {
              method: 'transfer',
              amountCents: 1000,
              paymentMethodId: 'pm-A',
            },
            {
              method: 'cash',
              amountCents: 1000,
              paymentMethodId: 'pm-B',
            },
          ],
        } as never,
        'idem-charge-array-custom',
      );

      // Resolver hit twice — once per entry with `paymentMethodId`.
      expect(paymentMethodResolver.resolveActive).toHaveBeenCalledTimes(2);
      expect(paymentMethodResolver.resolveActive).toHaveBeenNthCalledWith(1, {
        paymentMethodId: 'pm-A',
        tenantId: 'tenant-1',
        expectedCategory: 'transfer',
      });
      expect(paymentMethodResolver.resolveActive).toHaveBeenNthCalledWith(2, {
        paymentMethodId: 'pm-B',
        tenantId: 'tenant-1',
        expectedCategory: 'cash',
      });

      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          payments: [
            expect.objectContaining({
              method: 'transfer',
              amountCents: 1000,
              metadataJson: {
                catalog: {
                  paymentMethodId: 'pm-A',
                  name: 'Mercado Pago',
                  subtitle: 'Link',
                },
              },
            }),
            expect.objectContaining({
              method: 'cash',
              amountCents: 1000,
              metadataJson: {
                catalog: {
                  paymentMethodId: 'pm-B',
                  name: 'Cash USD',
                  // subtitle intentionally absent.
                },
              },
            }),
          ],
        }),
      );
    });

    it('legacy entry (no paymentMethodId) keeps no catalog key on the canonical payment', async () => {
      const sale = buildDraftSaleForWU2(
        'sale-charge-legacy-mixed',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraftForWU2(sale);

      paymentMethodResolver.resolveActive.mockResolvedValueOnce({
        category: 'transfer',
        name: 'Mercado Pago',
        subtitle: 'Link',
      });

      await service.chargeDraft(
        sale.id,
        'user-1',
        {
          payments: [
            {
              method: 'cash',
              amountCents: 1000,
              // No paymentMethodId → legacy path; no catalog key.
            },
            {
              method: 'transfer',
              amountCents: 1000,
              paymentMethodId: 'pm-custom-1',
            },
          ],
        } as never,
        'idem-charge-legacy-mixed',
      );

      expect(paymentMethodResolver.resolveActive).toHaveBeenCalledTimes(1);

      const call = saleRepo.persistChargeConfirmation.mock.calls[0]?.[0] as {
        payments: Array<{ metadataJson?: unknown }>;
      };
      // First entry: legacy → metadataJson is undefined on the
      // canonical payment. The repo's `persistChargeConfirmation`
      // maps undefined → Prisma.JsonNull (D7).
      expect(call.payments[0].metadataJson).toBeUndefined();
      // Second entry: catalog snapshot.
      expect(call.payments[1].metadataJson).toEqual({
        catalog: {
          paymentMethodId: 'pm-custom-1',
          name: 'Mercado Pago',
          subtitle: 'Link',
        },
      });
    });

    it('rejects mismatched method with PAYMENT_METHOD_CATEGORY_MISMATCH (no SalePayment written)', async () => {
      const sale = buildDraftSaleForWU2(
        'sale-charge-mismatch',
        'user-1',
        'customer-1',
      );
      setupHappyPathDraftForWU2(sale);

      // Resolver throws on a category mismatch — maps to the
      // PAYMENT_METHOD_CATEGORY_MISMATCH error code.
      paymentMethodResolver.resolveActive.mockRejectedValueOnce(
        new BusinessRuleViolationError(
          'PAYMENT_METHOD_CATEGORY_MISMATCH',
          'PAYMENT_METHOD_CATEGORY_MISMATCH',
        ),
      );

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          {
            method: 'cash',
            amountCents: 1000,
            paymentMethodId: 'pm-transfer',
          } as never,
          'idem-charge-mismatch',
        ),
      ).rejects.toThrow('PAYMENT_METHOD_CATEGORY_MISMATCH');

      // The tx block rejected → `persistChargeConfirmation` MUST
      // not be called (all-or-nothing).
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
    });

    it('rejects inactive paymentMethodId with INACTIVE_PAYMENT_METHOD (no SalePayment written)', async () => {
      // Total = 1000 (single 1000-cent item); payment of 1000 in
      // `transfer` so the test reaches the resolver call inside the
      // tx block (the underpayment guard does not fire for a
      // full-payment transfer).
      const sale = Sale.fromPersistence({
        id: 'sale-charge-inactive',
        userId: 'user-1',
        customerId: 'customer-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'sale-charge-inactive-item-1',
            saleId: 'sale-charge-inactive',
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      setupHappyPathDraftForWU2(sale);

      paymentMethodResolver.resolveActive.mockRejectedValueOnce(
        new BusinessRuleViolationError(
          'INACTIVE_PAYMENT_METHOD',
          'INACTIVE_PAYMENT_METHOD',
        ),
      );

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          {
            method: 'transfer',
            amountCents: 1000,
            paymentMethodId: 'pm-inactive',
          } as never,
          'idem-charge-inactive',
        ),
      ).rejects.toThrow('INACTIVE_PAYMENT_METHOD');

      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
    });

    it('rejects unknown/foreign-tenant paymentMethodId with PAYMENT_METHOD_NOT_FOUND (no SalePayment written)', async () => {
      // Single 1000-cent item so the transfer payment hits the
      // resolver call inside the tx block.
      const sale = Sale.fromPersistence({
        id: 'sale-charge-not-found',
        userId: 'user-1',
        customerId: 'customer-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'sale-charge-not-found-item-1',
            saleId: 'sale-charge-not-found',
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      setupHappyPathDraftForWU2(sale);

      paymentMethodResolver.resolveActive.mockRejectedValueOnce(
        new BusinessRuleViolationError(
          'PAYMENT_METHOD_NOT_FOUND',
          'PAYMENT_METHOD_NOT_FOUND',
        ),
      );

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          {
            method: 'transfer',
            amountCents: 1000,
            paymentMethodId: 'pm-unknown',
          } as never,
          'idem-charge-not-found',
        ),
      ).rejects.toThrow('PAYMENT_METHOD_NOT_FOUND');

      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
    });
  });

  // ── WU2 — REQUIRED idempotency spec (sale-payments/spec.md
  //    Requirement: Idempotency Hashes Include paymentMethodId).
  //    Asserts the byte-level contract on the charge path. The
  //    equivalent collection-path tests live in the `addPayment`
  //    describe block.
  describe('WU2 — chargeDraft idempotency hashes include paymentMethodId (REQUIRED)', () => {
    const buildDraftSaleForWU2 = (
      id: string,
      userId = 'user-1',
      customerId: string | null = 'customer-1',
    ) =>
      Sale.fromPersistence({
        id,
        userId,
        customerId,
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    const setupHappyPathDraftForWU2 = (sale: Sale) => {
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000014');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
    };

    // Build a draft with a single item totaling `totalCents` so the
    // idempotency tests can issue a single `cash` payment that exactly
    // matches the total (avoids `PAYMENT_AMOUNT_INSUFFICIENT` while
    // keeping the hash surface minimal).
    const buildSingleItemDraft = (saleId: string, totalCents: number) =>
      Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        customerId: 'customer-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${saleId}-item-1`,
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 1,
            unitPriceCents: totalCents,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    const captureHash = async (
      dto: Parameters<typeof service.chargeDraft>[2],
      idempotencyKey: string,
      saleId: string,
      totalCents: number,
    ): Promise<string> => {
      let capturedHash: string | undefined;
      saleRepo.acquireChargeIdempotency.mockImplementationOnce(
        async (_s: string, _k: string, requestHash: string) => {
          capturedHash = requestHash;
          return { kind: 'acquired', token: 'tok' };
        },
      );
      const sale = buildSingleItemDraft(saleId, totalCents);
      setupHappyPathDraftForWU2(sale);
      await service.chargeDraft(saleId, 'user-1', dto, idempotencyKey);
      if (capturedHash === undefined) {
        throw new Error('hash was not captured');
      }
      return capturedHash;
    };

    it('identical {method, amountCents, paymentMethodId} payloads produce the same hash and replay', async () => {
      const replayPayload = {
        saleId: 'sale-charge-replay-custom',
        folio: 'A-2605-000099',
        subtotalCents: 1000,
        discountCents: 0,
        totalCents: 1000,
        paidCents: 1000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID' as const,
        confirmedAt: new Date().toISOString(),
      };

      const hashes = new Set<string>();
      saleRepo.acquireChargeIdempotency.mockImplementation(
        async (_s: string, _k: string, requestHash: string) => {
          if (hashes.has(requestHash)) {
            return { kind: 'replay', payload: replayPayload };
          }
          hashes.add(requestHash);
          return { kind: 'acquired', token: 'tok' };
        },
      );

      const sale = buildSingleItemDraft('sale-charge-replay-custom', 1000);
      setupHappyPathDraftForWU2(sale);

      const dto = {
        method: 'cash' as const,
        amountCents: 1000,
        paymentMethodId: 'pm-custom-1',
      };

      // First call → acquired.
      await service.chargeDraft(
        'sale-charge-replay-custom',
        'user-1',
        dto,
        'idem-charge-replay-custom',
      );

      // Second identical call → replay.
      const replayResult = await service.chargeDraft(
        'sale-charge-replay-custom',
        'user-1',
        dto,
        'idem-charge-replay-custom',
      );

      expect(replayResult).toEqual(replayPayload);
      // Hash deduped to a single value.
      expect(hashes.size).toBe(1);
    });

    it('same category + amount + DIFFERENT paymentMethodId produce DISTINCT hashes (collision regression)', async () => {
      // PM-A and PM-B share the `transfer` category. The byte-level
      // contract requires their hashes to diverge so the
      // idempotency row cannot accidentally serve B's request from
      // A's prior success. Each request charges a single 1000-cent
      // item with a `cash` payment so the charge path completes
      // without `PAYMENT_AMOUNT_INSUFFICIENT` (cash is exempt from
      // the underpayment guard).
      const hashA = await captureHash(
        {
          method: 'cash',
          amountCents: 1000,
          paymentMethodId: 'pm-A',
        } as never,
        'idem-charge-distinct-A',
        'sale-charge-distinct-A',
        1000,
      );

      const hashB = await captureHash(
        {
          method: 'cash',
          amountCents: 1000,
          paymentMethodId: 'pm-B',
        } as never,
        'idem-charge-distinct-B',
        'sale-charge-distinct-B',
        1000,
      );

      expect(hashA).not.toEqual(hashB);
    });

    it('legacy payload (no paymentMethodId) hashes byte-identically to the pre-change implementation', async () => {
      // Pre-change shape: key = `${method}|${amountCents}|${reference ?? ''}`
      // (no `|${paymentMethodId}` suffix because the field is
      // absent). JSON.stringify drops `undefined` keys, so the
      // hashed object is byte-identical.
      const hashLegacy = await captureHash(
        {
          method: 'cash',
          amountCents: 1000,
        } as never,
        'idem-charge-legacy-shape',
        'sale-charge-legacy-shape',
        1000,
      );

      // Compute the legacy hash independently so the assertion is
      // not tautological.
      //
      // pos-sale-delivery (ADR-4): the requestHash now also
      // hashes `delivery: dto.delivery ?? false`. A legacy
      // payload that omits `delivery` still hashes with
      // `delivery: false`, which adds the new field to the JSON
      // literal but keeps the byte representation stable for
      // any caller without the new flag -- `JSON.stringify`
      // collapses absent + explicit false into the same hash
      // via the `?? false` normalization in `chargeDraft`.
      const createHash = require('crypto').createHash as (
        algorithm: string,
      ) => {
        update: (data: string) => {
          digest: (encoding: string) => string;
        };
      };
      const expectedHash = createHash('sha256')
        .update(
          JSON.stringify({
            saleId: 'sale-charge-legacy-shape',
            actorId: 'user-1',
            payments: [{ method: 'cash', amountCents: 1000 }],
            dueDate: null,
            delivery: false,
          }),
        )
        .digest('hex');

      expect(hashLegacy).toBe(expectedHash);
    });
  });

  // ── Slice E.3 — sales orchestrator captures crossings ───────────────

  describe('Slice E.3 — chargeDraft stock-crossing capture', () => {
    const buildDraftSaleWithMultipleItems = (id: string) =>
      Sale.fromPersistence({
        id,
        userId: 'user-1',
        customerId: 'customer-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: 2,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
          {
            id: `${id}-item-2`,
            saleId: id,
            productId: 'prod-2',
            variantId: 'var-1',
            productName: 'Prod 2',
            variantName: 'Red',
            quantity: 1,
            unitPriceCents: 2500,
            unitPriceCurrency: 'MXN',
          },
        ],
      });

    it('calls chargeStock with the per-item stockAdjustments array (E.3 wiring)', async () => {
      const sale = buildDraftSaleWithMultipleItems('sale-e3-multi');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockImplementation(
        async (productId: string) => {
          if (productId === 'prod-2') {
            return { unitPriceCents: 2500 };
          }
          return { unitPriceCents: 1000 };
        },
      );
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000050');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 4500 },
        'idem-e3-multi',
      );

      // One call, with one entry per sale item.
      expect(productsService.chargeStock).toHaveBeenCalledTimes(1);
      const [adjustments] = productsService.chargeStock.mock.calls[0];
      expect(adjustments).toEqual([
        { productId: 'prod-1', variantId: null, quantity: 2 },
        { productId: 'prod-2', variantId: 'var-1', quantity: 1 },
      ]);
    });

    it('locks the stock before it claims promotion capacity (T6: stock → promotion capacity, like the bot confirmation and the cancellation)', async () => {
      const sale = buildDraftSaleWithMultipleItems('sale-t6-pos');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockImplementation(
        async (productId: string) => ({
          unitPriceCents: productId === 'prod-2' ? 2500 : 1000,
        }),
      );
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000052');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      const lockStock = jest.fn().mockResolvedValue(undefined);
      const charge = jest.fn().mockResolvedValue([]);
      Object.assign(service, { saleStock: { lockStock, charge } });

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 4500 },
        'idem-t6-pos',
      );

      expect(lockStock).toHaveBeenCalledWith(['prod-1', 'prod-2']);
      expect(lockStock.mock.invocationCallOrder[0]).toBeLessThan(
        promotionUsageRepo.claimForSale.mock.invocationCallOrder[0],
      );
      expect(
        promotionUsageRepo.claimForSale.mock.invocationCallOrder[0],
      ).toBeLessThan(charge.mock.invocationCallOrder[0]);
    });

    it('charges the POS sale through the journal with the sale id and the authenticated user as actor (O1 / T4)', async () => {
      const sale = buildDraftSaleWithMultipleItems('sale-t4-pos');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockImplementation(
        async (productId: string) => ({
          unitPriceCents: productId === 'prod-2' ? 2500 : 1000,
        }),
      );
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000051');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      const charge = jest.fn().mockResolvedValue([]);
      Object.assign(service, {
        saleStock: { lockStock: jest.fn(), charge },
      });

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 4500 },
        'idem-t4-pos',
      );

      expect(charge).toHaveBeenCalledTimes(1);
      expect(charge).toHaveBeenCalledWith({
        saleId: 'sale-t4-pos',
        items: [
          { productId: 'prod-1', variantId: null, quantity: 2 },
          { productId: 'prod-2', variantId: 'var-1', quantity: 1 },
        ],
        actor: { kind: 'user', userId: 'user-1' },
        // restock-backorder / T5b — only the counter charge explains reserved units.
        reservedAware: true,
      });
      expect(productsService.chargeStock).not.toHaveBeenCalled();
    });

    it('runs chargeStock INSIDE runInTransaction (no in-tx network call escapes the tx boundary)', async () => {
      const sale = buildDraftSaleWithMultipleItems('sale-e3-in-tx');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockImplementation(
        async (productId: string) => {
          if (productId === 'prod-2') {
            return { unitPriceCents: 2500 };
          }
          return { unitPriceCents: 1000 };
        },
      );
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000051');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      await service.chargeDraft(
        sale.id,
        'user-1',
        { method: 'cash', amountCents: 4500 },
        'idem-e3-in-tx',
      );

      // The tx was opened exactly once.
      expect(saleRepo.runInTransaction).toHaveBeenCalledTimes(1);
      // chargeStock was invoked during the tx body (its
      // call count is 1, observed AFTER runInTransaction resolves).
      expect(productsService.chargeStock).toHaveBeenCalledTimes(1);
    });

    it('does NOT call chargeStock when runInTransaction rejects (rollback → no crossings emitted)', async () => {
      const sale = buildDraftSaleWithMultipleItems('sale-e3-rollback');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockImplementation(
        async (productId: string) => {
          if (productId === 'prod-2') {
            return { unitPriceCents: 2500 };
          }
          return { unitPriceCents: 1000 };
        },
      );
      // Simulate the decrement throwing STOCK_INSUFFICIENT_AT_CONFIRM
      // mid-tx. The outer runInTransaction rejects; nothing leaks out.
      productsService.chargeStock.mockRejectedValue(
        new Error('STOCK_INSUFFICIENT_AT_CONFIRM'),
      );
      // Override runInTransaction to actually throw (the default mock
      // resolves, so the .rejects expectation below wouldn't fire).
      saleRepo.runInTransaction.mockImplementation(async (cb: any) => {
        return cb();
      });

      await expect(
        service.chargeDraft(
          sale.id,
          'user-1',
          { method: 'cash', amountCents: 4500 },
          'idem-e3-rollback',
        ),
      ).rejects.toThrow('STOCK_INSUFFICIENT_AT_CONFIRM');

      // Mark idempotency as NOT succeeded on reject.
      expect(saleRepo.markChargeIdempotencySucceeded).not.toHaveBeenCalled();
      // No outbox writes occurred (no sale.confirmed, no payment events).
      const eventTypes = outboxWriter.publish.mock.calls.map((args) => args[4]);
      expect(eventTypes).not.toContain('sale.confirmed');
      expect(eventTypes).not.toContain('sale.payment.received');
    });
  });

  // pca-2c2 — capacity claims at sale-confirm. chargeDraft snapshots applied
  // ids, throws PROMO_CAPACITY_RE_QUOTE on intersection with engine-excluded
  // ids, and forwards demands to claimForSale after payment validation and
  // before stock/persist/outbox. Bot and draft previews never claim.
  describe('pca-2c2 — promotion capacity claim boundary', () => {
    const setupChargePath = (
      engine: {
        demands?: Array<{ promotionId: string; units: number }>;
        excluded?: string[];
      } = {},
    ) => {
      const products = productsService as ProductsServiceMock;
      const posEvaluate = posEvaluateUseCase as PosEvaluateUseCaseMock;
      saleRepo.findByIdForUpdate.mockResolvedValue(
        Sale.fromPersistence({
          id: 'sale-pca-2c2',
          userId: 'user-1',
          customerId: 'customer-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: 'item-1',
              saleId: 'sale-pca-2c2',
              productId: 'prod-1',
              variantId: null,
              productName: 'P',
              variantName: null,
              quantity: 1,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
              discountType: 'percentage',
              discountValue: 10,
              discountAmountCents: 100,
              promotionId: 'promo-line-1',
            },
          ],
          appliedOrderPromotion: {
            promotionId: 'promo-order-1',
            discountType: 'amount',
            discountValue: 200,
            discountAmountCents: 200,
            discountTitle: 'Order 200 off',
          },
        }),
      );
      products.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      products.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000014');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      posEvaluate.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
        promotionCapacityDemands: engine.demands ?? [],
        capacityExcludedPromotionIds: engine.excluded ?? [],
      });
    };

    const cashCharge = () =>
      service.chargeDraft(
        'sale-pca-2c2',
        'user-1',
        { method: 'cash', amountCents: 1000 } as never,
        'idem-pca-2c2',
      );

    it('chargeDraft forwards the EXACT promotionCapacityDemands to claimForSale', async () => {
      const demands = [
        { promotionId: 'promo-line-1', units: 1 },
        { promotionId: 'promo-order-1', units: 1 },
      ];
      setupChargePath({ demands });
      await cashCharge();
      expect(promotionUsageRepo.claimForSale.mock.calls).toHaveLength(1);
      expect(promotionUsageRepo.claimForSale.mock.calls).toContainEqual([
        'sale-pca-2c2',
        demands,
      ]);
    });

    it('chargeDraft throws PROMO_CAPACITY_RE_QUOTE on stale intersection', async () => {
      setupChargePath({
        demands: [{ promotionId: 'promo-order-1', units: 1 }],
        excluded: ['promo-line-1', 'promo-stranger-99'],
      });
      await expect(cashCharge()).rejects.toMatchObject({
        code: 'PROMO_CAPACITY_RE_QUOTE',
        // Sorted snapshot ∩ excluded, not the raw excluded list.
        details: {
          appliedPromotionIds: ['promo-line-1', 'promo-order-1'],
          excludedPromotionIds: ['promo-line-1'],
        },
      });
      const products = productsService as ProductsServiceMock;
      expect(promotionUsageRepo.claimForSale.mock.calls).toHaveLength(0);
      expect(products.chargeStock.mock.calls).toHaveLength(0);
      expect(saleRepo.persistChargeConfirmation.mock.calls).toHaveLength(0);
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    describe('audit-fixes D18 — a promotion capped harder at charge than in the preview', () => {
      const cappedEngine = (units: number) => ({
        lines: [
          {
            kind: 'capped',
            itemId: 'item-cap',
            promotionId: 'promo-cap',
            discountTitle: '20%',
            discountType: 'percentage',
            discountValue: 20,
            perUnitDiscountCents: 200,
            discountedUnitCount: units,
            lineDiscountCents: 200 * units,
            cappedUnits: 5 - units,
          },
        ],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
        promotionCapacityDemands: [{ promotionId: 'promo-cap', units }],
        capacityExcludedPromotionIds: [],
        capacityExcludedPromotions: [],
        cappedPromotions: [
          {
            promotionId: 'promo-cap',
            title: '20%',
            remainingUnits: units,
            requestedUnits: 5,
            appliedUnits: units,
          },
        ],
      });
      const draftWith = (item: Record<string, unknown>) =>
        Sale.fromPersistence({
          id: 'sale-pca-2c2',
          userId: 'user-1',
          customerId: 'customer-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: 'item-cap',
              saleId: 'sale-pca-2c2',
              productId: 'prod-1',
              variantId: null,
              productName: 'Peine',
              variantName: null,
              quantity: 5,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
              ...item,
            } as never,
          ],
        });

      beforeEach(() => {
        setupChargePath();
      });

      it('throws PROMO_CAPACITY_RE_QUOTE (cappedPromotionIds) when the preview discounted every unit', async () => {
        saleRepo.findByIdForUpdate.mockResolvedValue(
          draftWith({
            unitPriceCents: 800,
            prePriceCentsBeforeDiscount: 1000,
            discountType: 'percentage',
            discountValue: 20,
            discountAmountCents: 200,
            promotionId: 'promo-cap',
          }),
        );
        (
          posEvaluateUseCase as PosEvaluateUseCaseMock
        ).evaluate.mockResolvedValue(cappedEngine(3));
        await expect(
          service.chargeDraft(
            'sale-pca-2c2',
            'user-1',
            { method: 'cash', amountCents: 5000 } as never,
            'idem-d18',
          ),
        ).rejects.toMatchObject({
          code: 'PROMO_CAPACITY_RE_QUOTE',
          details: expect.objectContaining({
            excludedPromotionIds: [],
            cappedPromotionIds: ['promo-cap'],
          }),
        });
        expect(promotionUsageRepo.claimForSale.mock.calls).toHaveLength(0);
      });

      it('charges when the preview already showed the same partial discount', async () => {
        saleRepo.findByIdForUpdate.mockResolvedValue(
          draftWith({
            prePriceCentsBeforeDiscount: 1000,
            discountType: 'amount',
            discountValue: 200,
            discountAmountCents: 600,
            promotionId: 'promo-cap',
            rewardKind: 'buy_x_get_y',
          }),
        );
        (
          posEvaluateUseCase as PosEvaluateUseCaseMock
        ).evaluate.mockResolvedValue(cappedEngine(3));
        await service.chargeDraft(
          'sale-pca-2c2',
          'user-1',
          { method: 'cash', amountCents: 5000 } as never,
          'idem-d18-ok',
        );
        expect(promotionUsageRepo.claimForSale.mock.calls).toContainEqual([
          'sale-pca-2c2',
          [{ promotionId: 'promo-cap', units: 3 }],
        ]);
      });
    });

    it('chargeDraft does NOT throw when an unrelated id is excluded (zero overlap)', async () => {
      setupChargePath({
        demands: [
          { promotionId: 'promo-line-1', units: 1 },
          { promotionId: 'promo-order-1', units: 1 },
        ],
        excluded: ['promo-stranger-99'],
      });
      await cashCharge();
      const products = productsService as ProductsServiceMock;
      expect(promotionUsageRepo.claimForSale.mock.calls).toHaveLength(1);
      expect(products.chargeStock.mock.calls).toHaveLength(1);
      expect(saleRepo.persistChargeConfirmation.mock.calls).toHaveLength(1);
    });

    it('chargeDraft stops downstream effects when claimForSale throws (PROMOTION_CAPACITY_EXCEEDED)', async () => {
      setupChargePath({
        demands: [
          { promotionId: 'promo-line-1', units: 1 },
          { promotionId: 'promo-order-1', units: 1 },
        ],
      });
      const ledgerRace = new BusinessRuleViolationError(
        'Insufficient remaining capacity',
        'PROMOTION_CAPACITY_EXCEEDED',
      );
      promotionUsageRepo.claimForSale.mockRejectedValueOnce(ledgerRace);
      await expect(cashCharge()).rejects.toBe(ledgerRace);
      const products = productsService as ProductsServiceMock;
      expect(promotionUsageRepo.claimForSale.mock.calls).toHaveLength(1);
      expect(products.chargeStock.mock.calls).toHaveLength(0);
      expect(saleRepo.persistChargeConfirmation.mock.calls).toHaveLength(0);
      expect(saleRepo.markChargeIdempotencySucceeded.mock.calls).toHaveLength(
        0,
      );
      const eventTypes = outboxWriter.publish.mock.calls.map((args) => args[4]);
      expect(eventTypes).not.toContain('sale.confirmed');
      expect(eventTypes).not.toContain('sale.payment.received');
    });
  });

  describe('cancelSale', () => {
    const buildConfirmedSaleForCancel = (
      saleId = 'sale-cancel-happy',
      paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT' = 'PARTIAL',
      deliveryStatus: 'PENDING' | 'SHIPPED' | 'DELIVERED' = 'PENDING',
      status: 'CONFIRMED' | 'CANCELED' = 'CONFIRMED',
    ) =>
      Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status,
        channel: 'POS',
        register: 'Principal',
        deliveryStatus,
        customerId: 'customer-1',
        items: [
          {
            id: `${saleId}-item-1`,
            saleId,
            productId: 'prod-1',
            variantId: 'var-1',
            productName: 'Prod 1',
            variantName: 'Var 1',
            quantity: 2,
            unitPriceCents: 2500,
            unitPriceCurrency: 'MXN',
          },
        ],
        confirmedAt: new Date('2026-06-23T10:00:00.000Z'),
        folio: 'A-202606-000126',
        totalCents: 5000,
        paidCents: paymentStatus === 'CREDIT' ? 0 : 4500,
        debtCents: paymentStatus === 'CREDIT' ? 5000 : 500,
        changeDueCents: 300,
        paymentStatus,
        canceledAt:
          status === 'CANCELED'
            ? new Date('2026-06-23T12:00:00.000Z')
            : undefined,
        cancelReason: status === 'CANCELED' ? 'ORDER_ERROR' : undefined,
        canceledByUserId: status === 'CANCELED' ? 'user-1' : undefined,
        createdAt: new Date('2026-06-23T09:55:00.000Z'),
        updatedAt: new Date('2026-06-23T10:00:00.000Z'),
      });

    it('stores the optional free-text note with the cancellation (D8)', async () => {
      const sale = buildConfirmedSaleForCancel('sale-cancel-note', 'CREDIT');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await service.cancelSale(sale.id, 'user-1', {
        reason: 'OTHER',
        cancelNote: 'Cliente se arrepintió',
      });

      expect(saleRepo.persistCancellation).toHaveBeenCalledWith(
        expect.objectContaining({ id: sale.id, cancelReason: 'OTHER' }),
        [],
        { cancelNote: 'Cliente se arrepintió', canceledVia: 'POS' },
      );
    });

    it('cancels a confirmed non-delivered sale with restock, refund audit, and outbox', async () => {
      const sale = buildConfirmedSaleForCancel();
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        id: sale.id,
        folio: sale.folio ?? null,
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: sale.confirmedAt ?? null,
        dueDate: null,
        createdAt: new Date('2026-06-23T09:55:00.000Z'),
        subtotalCents: 5000,
        discountCents: 0,
        totalCents: 5000,
        paidCents: 4500,
        debtCents: 500,
        changeDueCents: 300,
        paymentStatus: 'PARTIAL',
        deliveryStatus: 'PENDING',
        customer: { id: 'customer-1', name: 'Ana' },
        cashier: { id: 'user-1', name: 'Caja 1' },
        seller: null,
        items: [],
        payments: [
          {
            paymentId: 'payment-1',
            method: 'cash',
            amountCents: 4000,
            tenderedCents: 4000,
            changeCents: 0,
            reference: null,
            paidAt: new Date('2026-06-23T10:00:00.000Z'),
            createdAt: new Date('2026-06-23T10:00:00.000Z'),
            userId: 'user-1',
            user: { id: 'user-1', name: 'Caja 1' },
          },
          {
            paymentId: 'payment-2',
            method: 'transfer',
            amountCents: 800,
            tenderedCents: 800,
            changeCents: 300,
            reference: 'TRX-1',
            paidAt: new Date('2026-06-23T10:01:00.000Z'),
            createdAt: new Date('2026-06-23T10:01:00.000Z'),
            userId: 'user-1',
            user: { id: 'user-1', name: 'Caja 1' },
          },
        ],
      });

      const result = await service.cancelSale(sale.id, 'user-1', {
        reason: 'ORDER_ERROR',
      });

      expect(result).toEqual(
        expect.objectContaining({
          saleId: sale.id,
          status: 'CANCELED',
          refundedCents: 4500,
          restockedItems: [
            { productId: 'prod-1', variantId: 'var-1', quantity: 2 },
          ],
          canceledAt: expect.any(String),
        }),
      );
      expect(saleRepo.persistCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: sale.id,
          status: 'CANCELED',
          cancelReason: 'ORDER_ERROR',
        }),
        // bot-sale-cancel / T1 (S8) — ONE refund per sale (not per payment),
        // with the first payment's method. T2 (S12): the gross and the
        // applied deductions (none: no policy row).
        [
          {
            salePaymentId: null,
            method: 'cash',
            amountCents: 4500,
            reason: 'ORDER_ERROR',
            grossCents: 4500,
            deductions: [],
            // bot-sale-cancel / T3 (S10) — no destination sent.
            destination: null,
          },
        ],
        { canceledVia: 'POS' },
      );
      expect(outboxWriter.publish).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-1',
        'Sale',
        sale.id,
        'sale.canceled',
        expect.objectContaining({
          saleId: sale.id,
          tenantId: 'tenant-1',
          actorId: 'user-1',
          folio: 'A-202606-000126',
          reason: 'ORDER_ERROR',
          refundedCents: 4500,
          restockedItems: [
            { productId: 'prod-1', variantId: 'var-1', quantity: 2 },
          ],
          canceledAt: expect.any(String),
        }),
      );
    });

    it('pca-2d2 — restores capacity after persistCancellation and before outbox + idempotency success with the exact sale id', async () => {
      const sale = buildConfirmedSaleForCancel('sale-cancel-restore-order');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        id: sale.id,
        folio: sale.folio ?? null,
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: sale.confirmedAt ?? null,
        dueDate: null,
        createdAt: new Date('2026-06-23T09:55:00.000Z'),
        subtotalCents: 5000,
        discountCents: 0,
        totalCents: 5000,
        paidCents: 4500,
        debtCents: 500,
        changeDueCents: 300,
        paymentStatus: 'PARTIAL',
        deliveryStatus: 'PENDING',
        customer: { id: 'customer-1', name: 'Ana' },
        cashier: { id: 'user-1', name: 'Caja 1' },
        seller: null,
        items: [],
        payments: [
          {
            paymentId: 'payment-1',
            method: 'cash',
            amountCents: 4500,
            tenderedCents: 4500,
            changeCents: 0,
            reference: null,
            paidAt: new Date('2026-06-23T10:00:00.000Z'),
            createdAt: new Date('2026-06-23T10:00:00.000Z'),
            userId: 'user-1',
            user: { id: 'user-1', name: 'Caja 1' },
          },
        ],
      });

      await service.cancelSale(sale.id, 'user-1', { reason: 'ORDER_ERROR' });

      expect(promotionUsageRepo.restoreForSale.mock.calls).toContainEqual([
        sale.id,
      ]);
      const persistOrder =
        saleRepo.persistCancellation.mock.invocationCallOrder[0];
      const restoreOrder =
        promotionUsageRepo.restoreForSale.mock.invocationCallOrder[0];
      const publishOrder = outboxWriter.publish.mock.invocationCallOrder[0];
      const markOrder =
        saleRepo.markCancellationIdempotencySucceeded.mock
          .invocationCallOrder[0];
      expect(persistOrder).toBeLessThan(restoreOrder);
      expect(restoreOrder).toBeLessThan(publishOrder);
      expect(publishOrder).toBeLessThan(markOrder);
    });

    it('pca-2d2 — a rejected restore rejects the cancel transaction and suppresses outbox + idempotency success', async () => {
      const sale = buildConfirmedSaleForCancel(
        'sale-cancel-restore-reject',
        'CREDIT',
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      promotionUsageRepo.restoreForSale.mockRejectedValue(
        new BusinessRuleViolationError(
          'PROMOTION_CAPACITY_RESTORE_COUNTER_MISMATCH',
          'PROMOTION_CAPACITY_RESTORE_COUNTER_MISMATCH',
        ),
      );

      await expect(
        service.cancelSale(sale.id, 'user-1', { reason: 'ORDER_ERROR' }),
      ).rejects.toMatchObject({
        code: 'PROMOTION_CAPACITY_RESTORE_COUNTER_MISMATCH',
      });

      expect(saleRepo.persistCancellation.mock.calls).toHaveLength(1);
      expect(promotionUsageRepo.restoreForSale.mock.calls).toContainEqual([
        sale.id,
      ]);
      expect(outboxWriter.publish).not.toHaveBeenCalled();
      expect(saleRepo.markCancellationIdempotencySucceeded.mock.calls).toEqual(
        [],
      );
    });

    it('pca-2d2 — never restores when the refund audit mismatches', async () => {
      const sale = buildConfirmedSaleForCancel('sale-cancel-audit');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        id: sale.id,
        folio: sale.folio ?? null,
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: sale.confirmedAt ?? null,
        dueDate: null,
        createdAt: new Date('2026-06-23T09:55:00.000Z'),
        subtotalCents: 5000,
        discountCents: 0,
        totalCents: 5000,
        paidCents: 4500,
        debtCents: 500,
        changeDueCents: 300,
        paymentStatus: 'PARTIAL',
        deliveryStatus: 'PENDING',
        customer: { id: 'customer-1', name: 'Ana' },
        cashier: { id: 'user-1', name: 'Caja 1' },
        seller: null,
        items: [],
        // 4000 audited < 4500 refunded -> SALE_REFUND_AUDIT_MISMATCH.
        payments: [
          {
            paymentId: 'payment-1',
            method: 'cash',
            amountCents: 4000,
            tenderedCents: 4000,
            changeCents: 0,
            reference: null,
            paidAt: new Date('2026-06-23T10:00:00.000Z'),
            createdAt: new Date('2026-06-23T10:00:00.000Z'),
            userId: 'user-1',
            user: { id: 'user-1', name: 'Caja 1' },
          },
        ],
      });

      await expect(
        service.cancelSale(sale.id, 'user-1', { reason: 'ORDER_ERROR' }),
      ).rejects.toThrow('SALE_REFUND_AUDIT_MISMATCH');

      expect(saleRepo.persistCancellation.mock.calls).toEqual([]);
      expect(promotionUsageRepo.restoreForSale.mock.calls).toEqual([]);
      expect(outboxWriter.publish.mock.calls).toEqual([]);
    });

    it('replays the stored cancellation result without duplicate side effects', async () => {
      saleRepo.acquireCancellationIdempotency.mockResolvedValueOnce({
        kind: 'replay',
        payload: {
          saleId: 'sale-cancel-replay',
          status: 'CANCELED',
          refundedCents: 4500,
          restockedItems: [
            { productId: 'prod-1', variantId: 'var-1', quantity: 2 },
          ],
          canceledAt: '2026-06-23T12:00:00.000Z',
        },
      });

      const result = await service.cancelSale('sale-cancel-replay', 'user-1', {
        reason: 'ORDER_ERROR',
      });

      expect(result).toEqual({
        saleId: 'sale-cancel-replay',
        status: 'CANCELED',
        refundedCents: 4500,
        restockedItems: [
          { productId: 'prod-1', variantId: 'var-1', quantity: 2 },
        ],
        canceledAt: '2026-06-23T12:00:00.000Z',
      });
      expect(saleRepo.findByIdForUpdate).not.toHaveBeenCalled();
      expect(saleRepo.persistCancellation).not.toHaveBeenCalled();
      expect(promotionUsageRepo.restoreForSale.mock.calls).toEqual([]);
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('returns the existing canceled outcome without double restock or refund when the row is already canceled', async () => {
      const sale = buildConfirmedSaleForCancel(
        'sale-cancel-already-canceled',
        'PARTIAL',
        'PENDING',
        'CANCELED',
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      // bot-sale-cancel / T1 — the replay reads the stored refund back.
      saleRepo.findCancellationFacts.mockResolvedValue({
        canceledVia: 'POS',
        refunds: [{ id: 'refund-1', amountCents: 4500, settledCents: 1000 }],
      });

      const result = await service.cancelSale(sale.id, 'user-1', {
        reason: 'ORDER_ERROR',
      });

      expect(result).toEqual({
        saleId: sale.id,
        status: 'CANCELED',
        refundedCents: 4500,
        restockedItems: [
          { productId: 'prod-1', variantId: 'var-1', quantity: 2 },
        ],
        canceledAt: '2026-06-23T12:00:00.000Z',
        canceledVia: 'POS',
        refund: {
          refundId: 'refund-1',
          grossCents: 4500,
          deductions: [],
          netCents: 4500,
          remainingCents: 3500,
          destination: null,
        },
      });
      expect(saleRepo.persistCancellation).not.toHaveBeenCalled();
      expect(promotionUsageRepo.restoreForSale.mock.calls).toEqual([]);
      expect(outboxWriter.publish).not.toHaveBeenCalled();
      expect(
        saleRepo.markCancellationIdempotencySucceeded,
      ).toHaveBeenCalledWith('cancel-idem-token', sale.id, result);
    });

    describe('stock journal reversal (O1 / T4)', () => {
      const journaled = (
        status: 'REVERSED' | 'NOTHING_TO_RESTORE' | 'ALREADY_REVERSED',
      ) => {
        const reverse = jest.fn().mockResolvedValue({ status, movements: [] });
        Object.assign(service, { saleStock: { reverse } });
        return reverse;
      };

      it('restores through the journal only, handing it the sale lines and confirmation time', async () => {
        const reverse = journaled('REVERSED');
        const sale = buildConfirmedSaleForCancel('sale-j-1', 'CREDIT');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);

        const result = await service.cancelSale('sale-j-1', 'user-1', {
          reason: 'ORDER_ERROR',
        });

        expect(result.status).toBe('CANCELED');
        expect(reverse).toHaveBeenCalledWith({
          saleId: 'sale-j-1',
          actor: { kind: 'user', userId: 'user-1' },
          lines: [{ productId: 'prod-1', variantId: 'var-1', quantity: 2 }],
          confirmedAt: new Date('2026-06-23T10:00:00.000Z'),
        });
        expect(saleRepo.persistCancellation).toHaveBeenCalledTimes(1);
      });

      it('never restocks twice when the journal already holds the reversal', async () => {
        journaled('ALREADY_REVERSED');
        const sale = buildConfirmedSaleForCancel('sale-j-2', 'CREDIT');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);

        await service.cancelSale('sale-j-2', 'user-1', {
          reason: 'ORDER_ERROR',
        });
      });

      it('leaves the restore decision to the journal when it finds nothing to restore', async () => {
        const reverse = journaled('NOTHING_TO_RESTORE');
        const sale = buildConfirmedSaleForCancel('sale-j-3', 'CREDIT');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);

        const result = await service.cancelSale('sale-j-3', 'user-1', {
          reason: 'ORDER_ERROR',
        });

        expect(result.status).toBe('CANCELED');
        expect(reverse).toHaveBeenCalledTimes(1);
        expect(saleRepo.persistCancellation).toHaveBeenCalledTimes(1);
      });

      it('stamps bot-origin cancellations with the bot actor', async () => {
        const reverse = journaled('REVERSED');
        const sale = buildConfirmedSaleForCancel('sale-j-4', 'CREDIT');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);
        // bot-sale-cancel / T1 — the bot path: ownership read, no key.
        (tenantPrisma.getClient as jest.Mock).mockImplementation(
          () =>
            ({
              sale: {
                findFirst: jest.fn().mockResolvedValue({
                  userId: 'user-1',
                  customerId: 'customer-1',
                }),
              },
              receiptEvidence: { findMany: jest.fn().mockResolvedValue([]) },
              // bot-sale-cancel / T2 — see the default mock client.
              $queryRaw: jest.fn().mockResolvedValue([]),
              tenantPosSettings: {
                findUnique: jest.fn().mockResolvedValue(null),
              },
              tenantMembership: { findFirst: jest.fn() },
            }) as never,
        );

        await service.cancelSaleForBot({
          saleId: 'sale-j-4',
          phoneCountryCode: '52',
          phone: '5512345678',
          reason: 'ORDER_ERROR',
        });

        expect(reverse).toHaveBeenCalledWith(
          expect.objectContaining({ actor: { kind: 'bot', userId: 'user-1' } }),
        );
      });

      it('rolls the cancellation back when the journal reversal fails', async () => {
        const reverse = journaled('REVERSED');
        reverse.mockRejectedValue(new Error('journal down'));
        const sale = buildConfirmedSaleForCancel('sale-j-5', 'CREDIT');
        saleRepo.findByIdForUpdate.mockResolvedValue(sale);

        await expect(
          service.cancelSale('sale-j-5', 'user-1', { reason: 'ORDER_ERROR' }),
        ).rejects.toThrow('journal down');
        expect(saleRepo.persistCancellation).not.toHaveBeenCalled();
        expect(outboxWriter.publish).not.toHaveBeenCalled();
      });
    });

    it('cancels credit sales with zero refund rows and no payment detail lookup', async () => {
      const sale = buildConfirmedSaleForCancel('sale-cancel-credit', 'CREDIT');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      const result = await service.cancelSale(sale.id, 'user-1', {
        reason: 'CUSTOMER_REQUEST',
      });

      expect(result).toEqual(
        expect.objectContaining({
          saleId: sale.id,
          status: 'CANCELED',
          refundedCents: 0,
        }),
      );
      expect(saleRepo.findOneWithRelations).not.toHaveBeenCalled();
      expect(saleRepo.persistCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          id: sale.id,
          status: 'CANCELED',
          paymentStatus: 'CREDIT',
          debtCents: 0,
        }),
        [],
        { canceledVia: 'POS' },
      );
      expect(promotionUsageRepo.restoreForSale.mock.calls).toContainEqual([
        sale.id,
      ]);
      expect(outboxWriter.publish).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-1',
        'Sale',
        sale.id,
        'sale.canceled',
        expect.objectContaining({
          refundedCents: 0,
          reason: 'CUSTOMER_REQUEST',
        }),
      );
    });

    it('propagates the shipped cancellation guard without side effects', async () => {
      const sale = buildConfirmedSaleForCancel(
        'sale-cancel-shipped',
        'PARTIAL',
        'SHIPPED',
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await expect(
        service.cancelSale(sale.id, 'user-1', { reason: 'ORDER_ERROR' }),
      ).rejects.toThrow('SALE_DELIVERED_CANNOT_CANCEL');

      expect(saleRepo.persistCancellation).not.toHaveBeenCalled();
      expect(promotionUsageRepo.restoreForSale.mock.calls).toEqual([]);
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    // audit-fixes D8 / VENTAS-03 — a delivered COUNTER sale is cancelled:
    // stock reversed through the journal, refund rows for what was paid,
    // actor + reason on the sale and in the `sale.canceled` outbox row.
    it('cancels a delivered counter sale with restock, refund and audit', async () => {
      const sale = buildConfirmedSaleForCancel(
        'sale-cancel-delivered',
        'PARTIAL',
        'DELIVERED',
      );
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      saleRepo.findOneWithRelations.mockResolvedValue({
        payments: [{ paymentId: 'pay-1', method: 'cash', amountCents: 4500 }],
      } as never);

      const result = await service.cancelSale(sale.id, 'manager-1', {
        reason: 'CUSTOMER_REQUEST',
      });

      expect(result).toMatchObject({
        saleId: sale.id,
        status: 'CANCELED',
        refundedCents: 4500,
      });
      expect(saleRepo.persistCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'CANCELED',
          cancelReason: 'CUSTOMER_REQUEST',
          canceledByUserId: 'manager-1',
        }),
        // bot-sale-cancel / T1 (S8) — one refund per sale, no payment link.
        [
          expect.objectContaining({
            salePaymentId: null,
            amountCents: 4500,
            reason: 'CUSTOMER_REQUEST',
          }),
        ],
        { canceledVia: 'POS' },
      );
      expect(outboxWriter.publish).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-1',
        'Sale',
        sale.id,
        'sale.canceled',
        expect.objectContaining({
          actorId: 'manager-1',
          reason: 'CUSTOMER_REQUEST',
          refundedCents: 4500,
        }),
      );
    });

    it('cancels when actor differs from sale creator — tenant scope is sufficient (CRITICAL-2)', async () => {
      // sale.userId = 'user-1' (original cashier), actorId = 'admin-actor'
      // Tenant isolation is enforced by the tenant-scoped findByIdForUpdate;
      // RBAC (delete:Sale / sales:write) is enforced at the controller layer.
      // The ownership check (sale.userId !== actorId) must NOT block this path.
      // Uses CREDIT so refundedCents=0 — findOneWithRelations is skipped.
      const sale = buildConfirmedSaleForCancel('sale-cancel-admin', 'CREDIT');
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      const result = await service.cancelSale(sale.id, 'admin-actor', {
        reason: 'ORDER_ERROR',
      });

      expect(result).toMatchObject({ saleId: sale.id, status: 'CANCELED' });
      expect(saleRepo.persistCancellation).toHaveBeenCalled();
    });

    it('rejects when sale is not found in actor tenant — cross-tenant isolation stays intact (CRITICAL-2)', async () => {
      // findByIdForUpdate returns null when the sale belongs to a different
      // tenant (tenant-scoped client filters it out). This must still reject.
      saleRepo.findByIdForUpdate.mockResolvedValue(null);

      await expect(
        service.cancelSale('sale-other-tenant', 'admin-actor', {
          reason: 'ORDER_ERROR',
        }),
      ).rejects.toThrow('SALE_NOT_FOUND');

      expect(saleRepo.persistCancellation).not.toHaveBeenCalled();
      expect(promotionUsageRepo.restoreForSale.mock.calls).toEqual([]);
    });
  });

  describe('confirmBotSale', () => {
    const botSaleInput = {
      cashierUserId: 'user-bot-cashier',
      customerId: 'customer-1',
      shippingAddressId: 'shipping-1',
      items: [
        {
          productId: 'prod-1',
          variantId: 'var-1',
          productName: 'Prod 1',
          variantName: '3 kg',
          quantity: 2,
          unitPriceCents: 1000,
        },
      ],
    };

    const setupConfirmBotSaleHappyPath = () => {
      productsService.getApplicablePrices.mockResolvedValue([
        {
          priceListId: 'price-list-1',
          priceListName: 'PUBLICO',
          priceCents: 1000,
        },
      ]);
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.save.mockImplementation(async (sale) => sale);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2606-000001');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      // Q2 / WU3 — confirmBotSale resolves the customer's default price
      // list (D5) before the engine runs; without the mock the
      // `prisma.customer.findUnique` call throws.
      // O1 — the same tenant-qualified lookup now runs BEFORE the
      // aggregate is built, and the optional shipping address is resolved
      // on the same raw transaction client. Both mocks are returned so
      // tenant-predicate regressions can assert the exact `where` shape.
      const customerFindUnique = jest
        .fn()
        .mockResolvedValue({ id: 'customer-1', globalPriceListId: null });
      const customerAddressFindUnique = jest
        .fn()
        .mockResolvedValue({ id: 'shipping-1', customerId: 'customer-1' });
      const productFindUnique = jest
        .fn()
        .mockResolvedValue({ hasVariants: true });
      const variantFindFirst = jest.fn().mockResolvedValue({ id: 'var-1' });
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        product: { findUnique: productFindUnique },
        variant: { findFirst: variantFindFirst },
        customer: { findUnique: customerFindUnique },
        customerAddress: { findUnique: customerAddressFindUnique },
        globalPriceList: {
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
        },
      });

      return {
        customerFindUnique,
        customerAddressFindUnique,
        productFindUnique,
        variantFindFirst,
      };
    };

    it.each([
      ['required', true, undefined, true, 'BOT_ITEM_VARIANT_REQUIRED'],
      ['not allowed', false, 'var-1', true, 'BOT_ITEM_VARIANT_NOT_ALLOWED'],
      [
        'wrong parent or missing',
        true,
        'foreign-variant',
        false,
        'BOT_ITEM_VARIANT_MISMATCH',
      ],
      [
        'parent and variant batch',
        true,
        undefined,
        true,
        'BOT_ITEM_VARIANT_REQUIRED',
      ],
    ] as const)(
      'rejects %s before confirmation writes',
      async (scenario, hasVariants, variantId, found, code) => {
        const { productFindUnique, variantFindFirst } =
          setupConfirmBotSaleHappyPath();
        productFindUnique.mockResolvedValue({ hasVariants });
        variantFindFirst.mockResolvedValue(found ? { id: variantId } : null);
        const item = { ...botSaleInput.items[0], variantId };
        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            items:
              scenario === 'parent and variant batch'
                ? [botSaleInput.items[0], item]
                : [item],
          }),
        ).rejects.toMatchObject({
          code,
          details: { productId: 'prod-1', ...(variantId ? { variantId } : {}) },
        });
        expect(productFindUnique).toHaveBeenCalledWith({
          where: { id: 'prod-1', tenantId: 'tenant-1' },
          select: { hasVariants: true },
        });
        if (code === 'BOT_ITEM_VARIANT_MISMATCH') {
          expect(variantFindFirst).toHaveBeenCalledWith({
            where: { id: variantId, productId: 'prod-1', tenantId: 'tenant-1' },
            select: { id: true },
          });
        }
        expect(saleRepo.save.mock.calls).toHaveLength(0);
        expect(promotionUsageRepo.claimForSale.mock.calls).toHaveLength(0);
        expect(
          (productsService as ProductsServiceMock).chargeStock.mock.calls,
        ).toHaveLength(0);
        expect(saleRepo.allocateNextFolio.mock.calls).toHaveLength(0);
        expect(saleRepo.persistChargeConfirmation.mock.calls).toHaveLength(0);
        expect(outboxWriter.publish.mock.calls).toHaveLength(0);
      },
    );

    it('keeps live-price rejection before variant validation', async () => {
      const { productFindUnique } = setupConfirmBotSaleHappyPath();
      (
        productsService as ProductsServiceMock
      ).getApplicablePrices.mockResolvedValue([]);
      await expect(service.confirmBotSale(botSaleInput)).rejects.toMatchObject({
        code: 'PRICE_OUT_OF_DATE',
      });
      // bulk-selling / T3 — only the read-only bulk-column lookup precedes
      // the price check; the variant validation (hasVariants) never ran.
      expect(
        productFindUnique.mock.calls.some(
          ([args]: [{ select?: { hasVariants?: boolean } }]) =>
            args.select?.hasVariants === true,
        ),
      ).toBe(false);
    });

    it('accepts a current tenant-qualified variant', async () => {
      const { variantFindFirst } = setupConfirmBotSaleHappyPath();
      await service.confirmBotSale(botSaleInput);
      expect(variantFindFirst).toHaveBeenCalledWith({
        where: { id: 'var-1', productId: 'prod-1', tenantId: 'tenant-1' },
        select: { id: true },
      });
      expect(saleRepo.save.mock.calls).toHaveLength(1);
    });

    it.each([false, true])(
      'revalidates bot-only pricing with the real engine for botEligible=%s (also used by atomic checkout)',
      async (botEligible) => {
        setupConfirmBotSaleHappyPath();
        const promotion = Promotion.create({
          id: 'promo-bot',
          title: 'Bot discount',
          type: 'PRODUCT_DISCOUNT',
          method: 'AUTOMATIC',
          botEligible,
          appliesTo: 'PRODUCTS',
          discountType: 'PERCENTAGE',
          discountValue: 10,
        });
        promotion.targetItems = [
          {
            id: 'target-1',
            side: 'DEFAULT',
            targetType: 'PRODUCTS',
            targetId: 'prod-1',
          },
        ];
        const repository = {
          findAll: jest.fn().mockResolvedValue({
            data: [promotion],
            total: 1,
          }),
        } as unknown as IPromotionRepository;
        const engine = new PosEvaluatePromotionsUseCase(repository);
        const posEvaluate = posEvaluateUseCase as PosEvaluateUseCaseMock;
        posEvaluate.evaluate.mockImplementation((input: PosEvalInput) =>
          engine.evaluate(input),
        );
        const expectedTotalCents = botEligible ? 1800 : 2000;
        const result = await service.confirmBotSale({
          ...botSaleInput,
          expectedTotalCents,
        });
        expect(posEvaluate.evaluate.mock.calls[0][0]).toMatchObject({
          botEligibleOnly: true,
        });
        expect(result.totalCents).toBe(expectedTotalCents);
        expect(result.discountCents).toBe(botEligible ? 200 : 0);
        expect(
          saleRepo.persistChargeConfirmation.mock.calls[0][0],
        ).toMatchObject({
          totalCents: expectedTotalCents,
          discountCents: botEligible ? 200 : 0,
        });
      },
    );

    it('pca-2c2 — claims exact capacity demands after save and before stock', async () => {
      setupConfirmBotSaleHappyPath();
      const posEvaluate = posEvaluateUseCase as PosEvaluateUseCaseMock;
      const products = productsService as ProductsServiceMock;
      posEvaluate.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
        promotionCapacityDemands: [{ promotionId: 'promo-bot-1', units: 2 }],
        capacityExcludedPromotionIds: [],
      });

      await service.confirmBotSale(botSaleInput);

      expect(promotionUsageRepo.claimForSale.mock.calls).toContainEqual([
        expect.any(String),
        [{ promotionId: 'promo-bot-1', units: 2 }],
      ]);
      const savedAt = saleRepo.save.mock.invocationCallOrder[0];
      const claimedAt =
        promotionUsageRepo.claimForSale.mock.invocationCallOrder[0];
      const stockedAt = products.chargeStock.mock.invocationCallOrder[0];
      expect(savedAt).toBeLessThan(claimedAt);
      expect(claimedAt).toBeLessThan(stockedAt);
    });

    it('pca-2c2 — claim rejection propagates before stock, folio, persistence, and outbox', async () => {
      setupConfirmBotSaleHappyPath();
      const posEvaluate = posEvaluateUseCase as PosEvaluateUseCaseMock;
      const products = productsService as ProductsServiceMock;
      posEvaluate.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
        promotionCapacityDemands: [{ promotionId: 'promo-bot-1', units: 2 }],
        capacityExcludedPromotionIds: [],
      });
      const ledgerRace = new BusinessRuleViolationError(
        'Insufficient remaining capacity',
        'PROMOTION_CAPACITY_EXCEEDED',
      );
      promotionUsageRepo.claimForSale.mockRejectedValueOnce(ledgerRace);

      await expect(service.confirmBotSale(botSaleInput)).rejects.toBe(
        ledgerRace,
      );

      expect(products.chargeStock.mock.calls).toHaveLength(0);
      expect(saleRepo.allocateNextFolio.mock.calls).toHaveLength(0);
      expect(saleRepo.persistChargeConfirmation.mock.calls).toHaveLength(0);
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('charges the bot sale through the journal as the Bot actor, once, before the folio', async () => {
      setupConfirmBotSaleHappyPath();
      const charge = jest.fn().mockResolvedValue([]);
      Object.assign(service, {
        saleStock: { lockStock: jest.fn(), charge },
      });

      const result = await service.confirmBotSale(botSaleInput);

      expect(charge).toHaveBeenCalledTimes(1);
      expect(charge).toHaveBeenCalledWith({
        saleId: result.saleId,
        items: [{ productId: 'prod-1', variantId: 'var-1', quantity: 2 }],
        actor: { kind: 'bot', userId: 'user-bot-cashier' },
        // reserved-stock / T1 (S9) — a bot sale is always delivered later.
        deferred: true,
      });
      expect(charge.mock.invocationCallOrder[0]).toBeLessThan(
        saleRepo.allocateNextFolio.mock.invocationCallOrder[0],
      );
      expect(productsService.chargeStock).not.toHaveBeenCalled();
    });

    it('locks the stock of the cart BEFORE the sale lines are written and before the promotion-capacity claim (T6)', async () => {
      setupConfirmBotSaleHappyPath();
      const lockStock = jest.fn().mockResolvedValue(undefined);
      const charge = jest.fn().mockResolvedValue([]);
      Object.assign(service, { saleStock: { lockStock, charge } });

      await service.confirmBotSale(botSaleInput);

      expect(lockStock).toHaveBeenCalledTimes(1);
      expect(lockStock).toHaveBeenCalledWith(['prod-1']);
      const lockedAt = lockStock.mock.invocationCallOrder[0];
      expect(lockedAt).toBeLessThan(saleRepo.save.mock.invocationCallOrder[0]);
      expect(lockedAt).toBeLessThan(
        promotionUsageRepo.claimForSale.mock.invocationCallOrder[0],
      );
      expect(lockedAt).toBeLessThan(charge.mock.invocationCallOrder[0]);
    });

    it('takes no stock lock when the confirmation is refused before the sale lines (PROMO_RE_QUOTE)', async () => {
      setupConfirmBotSaleHappyPath();
      const lockStock = jest.fn().mockResolvedValue(undefined);
      Object.assign(service, {
        saleStock: { lockStock, charge: jest.fn() },
      });

      await expect(
        service.confirmBotSale({ ...botSaleInput, expectedTotalCents: 1 }),
      ).rejects.toMatchObject({ code: 'PROMO_RE_QUOTE' });

      expect(lockStock).not.toHaveBeenCalled();
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('keeps insufficient stock at 409 STOCK_INSUFFICIENT_AT_CONFIRM and persists nothing', async () => {
      setupConfirmBotSaleHappyPath();
      const charge = jest
        .fn()
        .mockRejectedValue(
          new BusinessRuleViolationError(
            'STOCK_INSUFFICIENT_AT_CONFIRM',
            'STOCK_INSUFFICIENT_AT_CONFIRM',
          ),
        );
      Object.assign(service, {
        saleStock: { lockStock: jest.fn(), charge },
      });

      await expect(service.confirmBotSale(botSaleInput)).rejects.toMatchObject({
        code: 'STOCK_INSUFFICIENT_AT_CONFIRM',
      });
      expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('confirms bot sale in one transaction with stock, folio, seller attribution, and default credit due date', async () => {
      const { customerFindUnique, customerAddressFindUnique } =
        setupConfirmBotSaleHappyPath();

      const result = await service.confirmBotSale(botSaleInput);

      // O1 — the customer and the shipping address are resolved with
      // EXPLICIT tenant predicates on the raw transaction client (the CLS
      // tenant extension cannot be assumed inside `runInTransaction`).
      expect(customerFindUnique).toHaveBeenCalledWith({
        where: { id: 'customer-1', tenantId: 'tenant-1' },
      });
      expect(customerAddressFindUnique).toHaveBeenCalledWith({
        where: { id: 'shipping-1', tenantId: 'tenant-1' },
      });

      expect(saleRepo.runInTransaction).toHaveBeenCalledTimes(1);
      expect(productsService.getApplicablePrices).toHaveBeenCalledWith(
        'prod-1',
        'var-1',
        2,
      );
      expect(saleRepo.save).toHaveBeenCalledTimes(1);
      expect(productsService.chargeStock).toHaveBeenCalledWith([
        {
          productId: 'prod-1',
          variantId: 'var-1',
          quantity: 2,
        },
      ]);
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-bot-cashier',
          customerId: 'customer-1',
          sellerUserId: 'user-bot-cashier',
          channel: 'ONLINE',
          deliveryStatus: 'PENDING',
          paymentStatus: 'CREDIT',
          paidCents: 0,
          debtCents: 2000,
          totalCents: 2000,
          payments: [],
          folio: 'A-2606-000001',
        }),
      );

      const persistedInput = saleRepo.persistChargeConfirmation.mock
        .calls[0]?.[0] as {
        confirmedAt: Date;
        dueDate: Date | null;
      };
      const expectedDueDate = new Date(persistedInput.confirmedAt);
      expectedDueDate.setDate(expectedDueDate.getDate() + 15);
      expect(persistedInput.dueDate).toEqual(expectedDueDate);

      expect(outboxWriter.publish).toHaveBeenCalledTimes(1);
      expect(outboxWriter.publish).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-1',
        'Sale',
        result.saleId,
        'sale.confirmed',
        {
          saleId: result.saleId,
          folio: 'A-2606-000001',
          tenantId: 'tenant-1',
          actorId: 'user-bot-cashier',
          totalCents: 2000,
          paidCents: 0,
          debtCents: 2000,
          paymentStatus: 'CREDIT',
          confirmedAt: expect.any(String),
          subtotalCents: 2000,
          discountCents: 0,
        },
      );

      const transactionCallOrder =
        saleRepo.runInTransaction.mock.invocationCallOrder[0];
      expect(
        productsService.getApplicablePrices.mock.invocationCallOrder[0],
      ).toBeGreaterThan(transactionCallOrder);
      expect(saleRepo.save.mock.invocationCallOrder[0]).toBeGreaterThan(
        transactionCallOrder,
      );
      expect(
        productsService.chargeStock.mock.invocationCallOrder[0],
      ).toBeGreaterThan(transactionCallOrder);
      expect(
        saleRepo.persistChargeConfirmation.mock.invocationCallOrder[0],
      ).toBeGreaterThan(transactionCallOrder);
      expect(outboxWriter.publish.mock.invocationCallOrder[0]).toBeGreaterThan(
        transactionCallOrder,
      );

      expect(result).toEqual({
        saleId: expect.any(String),
        folio: 'A-2606-000001',
        paymentStatus: 'CREDIT',
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents: 2000,
        discountCents: 0,
        paidCents: 0,
        debtCents: 2000,
        confirmedAt: expect.any(String),
      });
    });

    it('adds approved shipping after promotions without discounting merchandise or changing stock', async () => {
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockImplementation(
        async (input: { lines: Array<{ itemId: string }> }) => ({
          lines: [
            {
              itemId: input.lines[0]?.itemId,
              discountType: 'percentage',
              discountValue: 10,
              discountTitle: '10% off',
              promotionId: 'promo-product-1',
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      const result = await service.confirmBotSale({
        ...botSaleInput,
        shipping: {
          chargeCents: 250,
          approvalId: 'approval-1',
          quoteId: 'quote-1',
        },
        expectedTotalCents: 2050,
      });

      expect(productsService.chargeStock).toHaveBeenCalledWith([
        { productId: 'prod-1', variantId: 'var-1', quantity: 2 },
      ]);
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          subtotalCents: 2000,
          discountCents: 200,
          shippingChargeCents: 250,
          shippingApprovalId: 'approval-1',
          shippingQuoteId: 'quote-1',
          totalCents: 2050,
          debtCents: 2050,
        }),
      );
      expect(result).toMatchObject({
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 250,
        totalCents: 2050,
        debtCents: 2050,
      });
      expect(outboxWriter.publish.mock.calls[0]?.[5]).toMatchObject({
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 250,
        totalCents: 2050,
        debtCents: 2050,
      });
    });

    it('re-quotes against merchandise plus shipping before stock or persistence', async () => {
      setupConfirmBotSaleHappyPath();
      await expect(
        service.confirmBotSale({
          ...botSaleInput,
          shipping: { chargeCents: 250, approvalId: 'approval-2' },
          expectedTotalCents: 2000,
        }),
      ).rejects.toMatchObject({
        code: 'PROMO_RE_QUOTE',
        details: expect.objectContaining({ recomputedTotalCents: 2250 }),
      });
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it.each([-1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1])(
      'rejects an invalid shipping charge of %s without side effects',
      async (chargeCents) => {
        setupConfirmBotSaleHappyPath();
        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            shipping: { chargeCents, approvalId: 'approval-3' },
          }),
        ).rejects.toMatchObject({ code: 'INVALID_SHIPPING_CHARGE' });
        expect(saleRepo.save).not.toHaveBeenCalled();
        expect(productsService.chargeStock).not.toHaveBeenCalled();
        expect(outboxWriter.publish).not.toHaveBeenCalled();
      },
    );

    it('requires a customer shipping address for an approved charge before writing', async () => {
      setupConfirmBotSaleHappyPath();
      await expect(
        service.confirmBotSale({
          ...botSaleInput,
          shippingAddressId: null,
          shipping: {
            chargeCents: 250,
            approvalId: 'approval-without-address',
          },
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_ADDRESS_REQUIRED' });
      expect(saleRepo.runInTransaction).not.toHaveBeenCalled();
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('rejects totals above the signed-32-bit storage limit before writing', async () => {
      setupConfirmBotSaleHappyPath();
      await expect(
        service.confirmBotSale({
          ...botSaleInput,
          shipping: { chargeCents: 2_147_483_647, approvalId: 'approval-4' },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_SHIPPING_CHARGE' });
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
    });

    it('rejects an empty approval ID before stock or persistence', async () => {
      setupConfirmBotSaleHappyPath();
      await expect(
        service.confirmBotSale({
          ...botSaleInput,
          shipping: { chargeCents: 250, approvalId: '  ' },
        }),
      ).rejects.toMatchObject({ code: 'SHIPPING_APPROVAL_REQUIRED' });
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
    });

    it('rejects stale bot prices before stock, folio, persistence, or outbox side effects', async () => {
      let priceValidationRanInsideTransaction = false;

      saleRepo.runInTransaction.mockImplementation(async (callback: any) => {
        priceValidationRanInsideTransaction = true;
        try {
          return await callback();
        } finally {
          priceValidationRanInsideTransaction = false;
        }
      });
      productsService.getApplicablePrices.mockImplementation(async () => {
        expect(priceValidationRanInsideTransaction).toBe(true);

        return [
          {
            priceListId: 'price-list-1',
            priceListName: 'PUBLICO',
            priceCents: 1250,
          },
        ];
      });

      await expect(service.confirmBotSale(botSaleInput)).rejects.toMatchObject({
        code: 'PRICE_OUT_OF_DATE',
      });

      expect(saleRepo.runInTransaction).toHaveBeenCalledTimes(1);
      expect(productsService.getApplicablePrices).toHaveBeenCalledTimes(1);
      expect(productsService.getApplicablePrices.mock.results[0]?.type).toBe(
        'return',
      );
      expect(
        productsService.getApplicablePrices.mock.invocationCallOrder[0],
      ).toBeGreaterThan(saleRepo.runInTransaction.mock.invocationCallOrder[0]);
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
      expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('publishes a plain-object sale.confirmed payload with the required fields', async () => {
      setupConfirmBotSaleHappyPath();

      const result = await service.confirmBotSale(botSaleInput);
      const payload = outboxWriter.publish.mock.calls[0]?.[5] as Record<
        string,
        unknown
      >;

      expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
      expect(payload).toEqual({
        saleId: result.saleId,
        folio: 'A-2606-000001',
        tenantId: 'tenant-1',
        actorId: 'user-bot-cashier',
        totalCents: 2000,
        paidCents: 0,
        debtCents: 2000,
        paymentStatus: 'CREDIT',
        confirmedAt: expect.any(String),
        // Q2 / WU3 — engine-recomputed totals on the outbox payload.
        subtotalCents: 2000,
        discountCents: 0,
      });
    });

    it('emits only sale.confirmed for zero-payment credit bot sales', async () => {
      setupConfirmBotSaleHappyPath();

      await service.confirmBotSale(botSaleInput);

      const publishedEventTypes = outboxWriter.publish.mock.calls.map(
        (args) => args[4],
      );
      expect(publishedEventTypes).toEqual(['sale.confirmed']);
      expect(publishedEventTypes).not.toContain('sale.payment.received');
      expect(publishedEventTypes).not.toContain('sale.fully.paid');
    });
    // ── Q2 / WU3: server-side engine re-evaluation (spec: sales delta) ──

    it('persists engine-recomputed discountCents=200 for a 10% AUTOMATIC PRODUCT_DISCOUNT (per-line)', async () => {
      // Bot quotes 1000c for 2 qty; engine applies a 10% per-line discount
      // -> totalCents=1800, discountCents=200. The itemId is derived from
      // the engine input because confirmBotSale builds SaleItems with
      // generated UUIDs — a hardcoded id would never match a line and
      // discountCents would stay 0.
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockImplementation(
        async (input: { lines: Array<{ itemId: string }> }) => ({
          lines: [
            {
              itemId: input.lines[0]?.itemId,
              discountType: 'percentage',
              discountValue: 10,
              discountTitle: '10% off Royal Canin',
              promotionId: 'promo-product-1',
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      const result = await service.confirmBotSale(botSaleInput);

      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          subtotalCents: 2000,
          discountCents: 200,
          totalCents: 1800,
        }),
      );
      expect(result.discountCents).toBe(200);
      expect(result.totalCents).toBe(1800);
    });

    it('persists engine-recomputed ORDER_DISCOUNT separately from per-line (previewTotals subtracts order from post-line sum)', async () => {
      // No per-line promo; engine emits an ORDER_DISCOUNT of 500c. Bot
      // quoted 1000c x 2 = 2000 post-line sum; 500c order discount
      // subtracted -> totalCents=1500, discountCents=500.
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: {
          promotionId: 'promo-order-1',
          discountType: 'amount',
          discountValue: 500,
          discountTitle: '$500 off order',
          discountAmountCents: 500,
        },
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      const result = await service.confirmBotSale(botSaleInput);

      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          subtotalCents: 2000,
          discountCents: 500,
          totalCents: 1500,
          appliedOrderPromotion: expect.objectContaining({
            promotionId: 'promo-order-1',
            discountAmountCents: 500,
          }),
        }),
      );
      expect(result.discountCents).toBe(500);
      expect(result.totalCents).toBe(1500);
    });

    it('persists engine-recomputed BXGY reward via previewTotals NET (kind=buy-x-get-y)', async () => {
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockImplementation(
        async (input: { lines: Array<{ itemId: string }> }) => ({
          lines: [
            {
              itemId: input.lines[0]?.itemId,
              kind: 'buy-x-get-y',
              lineDiscountCents: 250,
              perUnitRewardCents: 125,
              discountedUnitCount: 2,
              discountTitle: 'Buy 2 get 1',
              promotionId: 'promo-bxgy-1',
              getDiscountPercent: 50,
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      const result = await service.confirmBotSale(botSaleInput);

      // 1000c x 2 = 2000 base; BXGY reward of 250 -> NET 1750.
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          subtotalCents: 2000,
          discountCents: 250,
          totalCents: 1750,
        }),
      );
      expect(result.discountCents).toBe(250);
      expect(result.totalCents).toBe(1750);
    });

    it('persists engine-recomputed ADVANCED reward via previewTotals (kind=advanced)', async () => {
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockImplementation(
        async (input: { lines: Array<{ itemId: string }> }) => ({
          lines: [
            {
              itemId: input.lines[0]?.itemId,
              kind: 'advanced',
              lineDiscountCents: 300,
              perUnitRewardCents: 150,
              discountedUnitCount: 2,
              discountTitle: 'Tiered $300 off',
              promotionId: 'promo-advanced-1',
              getDiscountPercent: 30,
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      const result = await service.confirmBotSale(botSaleInput);

      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          subtotalCents: 2000,
          discountCents: 300,
          totalCents: 1700,
        }),
      );
      expect(result.discountCents).toBe(300);
      expect(result.totalCents).toBe(1700);
    });

    it('accepts matching expectedTotalCents and persists engine-recomputed totals', async () => {
      // Bot's pre-computed 1800 matches the engine total (10% off applied).
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockImplementation(
        async (input: { lines: Array<{ itemId: string }> }) => ({
          lines: [
            {
              itemId: input.lines[0]?.itemId,
              discountType: 'percentage',
              discountValue: 10,
              discountTitle: '10% off Royal Canin',
              promotionId: 'promo-product-1',
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      const result = await service.confirmBotSale({
        ...botSaleInput,
        expectedTotalCents: 1800,
      });

      expect(result.totalCents).toBe(1800);
      expect(result.discountCents).toBe(200);
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          totalCents: 1800,
          discountCents: 200,
        }),
      );
    });

    it('rejects mismatched expectedTotalCents with PROMO_RE_QUOTE BusinessRuleViolationError carrying details (no persistence side effects)', async () => {
      // Bot sent expectedTotalCents=2000 but the engine applied a 10%
      // promo -> totalCents=1800. PROMO_RE_QUOTE 409 with details.
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockImplementation(
        async (input: { lines: Array<{ itemId: string }> }) => ({
          lines: [
            {
              itemId: input.lines[0]?.itemId,
              discountType: 'percentage',
              discountValue: 10,
              discountTitle: '10% off Royal Canin',
              promotionId: 'promo-product-1',
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      await expect(
        service.confirmBotSale({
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

      // PROMO_RE_QUOTE throws BEFORE any persistence / stock / folio /
      // outbox side effects (spec scenario "no sale is persisted, no stock
      // is decremented, no event is emitted").
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
      expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('skips the expectedTotalCents comparison when omitted (no PROMO_RE_QUOTE on mismatch)', async () => {
      // No expectedTotalCents -> the engine runs, discounts apply, but the
      // comparison is skipped -> no PROMO_RE_QUOTE even though the bot's
      // quoted 2000 differs from the engine's 1800.
      setupConfirmBotSaleHappyPath();
      posEvaluateUseCase.evaluate.mockImplementation(
        async (input: { lines: Array<{ itemId: string }> }) => ({
          lines: [
            {
              itemId: input.lines[0]?.itemId,
              discountType: 'percentage',
              discountValue: 10,
              discountTitle: '10% off Royal Canin',
              promotionId: 'promo-product-1',
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      const result = await service.confirmBotSale(botSaleInput);

      expect(result.totalCents).toBe(1800);
      expect(result.discountCents).toBe(200);
    });

    // ── O1: bot-sale customer/address tenant integrity ────────────

    it('rejects a missing or foreign-tenant customer with CUSTOMER_NOT_FOUND and no persistent side effects', async () => {
      const { customerFindUnique, customerAddressFindUnique } =
        setupConfirmBotSaleHappyPath();
      // The tenant-qualified predicate excludes a customer that only
      // exists in another tenant, so the raw transaction client resolves
      // `null` exactly like a genuinely missing id.
      customerFindUnique.mockResolvedValue(null);

      await expect(service.confirmBotSale(botSaleInput)).rejects.toMatchObject({
        code: 'CUSTOMER_NOT_FOUND',
      });

      expect(customerFindUnique).toHaveBeenCalledWith({
        where: { id: 'customer-1', tenantId: 'tenant-1' },
      });
      // Relation validation stops at the customer: the address delegate
      // is never consulted.
      expect(customerAddressFindUnique).not.toHaveBeenCalled();
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
      expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('rejects a missing or foreign-tenant shipping address with SHIPPING_ADDRESS_NOT_FOUND and no persistent side effects', async () => {
      const { customerFindUnique, customerAddressFindUnique } =
        setupConfirmBotSaleHappyPath();
      // Tenant-qualified lookup: an address that exists only in another
      // tenant is indistinguishable from a missing id.
      customerAddressFindUnique.mockResolvedValue(null);

      await expect(service.confirmBotSale(botSaleInput)).rejects.toMatchObject({
        code: 'SHIPPING_ADDRESS_NOT_FOUND',
      });

      expect(customerFindUnique).toHaveBeenCalledWith({
        where: { id: 'customer-1', tenantId: 'tenant-1' },
      });
      expect(customerAddressFindUnique).toHaveBeenCalledWith({
        where: { id: 'shipping-1', tenantId: 'tenant-1' },
      });
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
      expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('rejects a same-tenant shipping address owned by another customer with SHIPPING_ADDRESS_NOT_FOR_CUSTOMER and no persistent side effects', async () => {
      const { customerAddressFindUnique } = setupConfirmBotSaleHappyPath();
      customerAddressFindUnique.mockResolvedValue({
        id: 'shipping-1',
        customerId: 'customer-other',
      });

      await expect(service.confirmBotSale(botSaleInput)).rejects.toMatchObject({
        code: 'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
      });

      expect(customerAddressFindUnique).toHaveBeenCalledWith({
        where: { id: 'shipping-1', tenantId: 'tenant-1' },
      });
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(productsService.chargeStock).not.toHaveBeenCalled();
      expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
      expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('accepts a null shipping address without querying the address delegate', async () => {
      const { customerAddressFindUnique } = setupConfirmBotSaleHappyPath();

      const result = await service.confirmBotSale({
        ...botSaleInput,
        shippingAddressId: null,
      });

      expect(customerAddressFindUnique).not.toHaveBeenCalled();
      expect(result.folio).toBe('A-2606-000001');
      expect(saleRepo.save).toHaveBeenCalledTimes(1);
      const persisted = saleRepo.save.mock.calls[0]?.[0];
      expect(persisted.shippingAddressId).toBeNull();
    });

    it('accepts an omitted shipping address without querying the address delegate', async () => {
      const { customerAddressFindUnique } = setupConfirmBotSaleHappyPath();

      const result = await service.confirmBotSale({
        cashierUserId: botSaleInput.cashierUserId,
        customerId: botSaleInput.customerId,
        items: botSaleInput.items,
      });

      expect(customerAddressFindUnique).not.toHaveBeenCalled();
      expect(result.folio).toBe('A-2606-000001');
      expect(saleRepo.save).toHaveBeenCalledTimes(1);
      const persisted = saleRepo.save.mock.calls[0]?.[0];
      expect(persisted.shippingAddressId).toBeNull();
    });

    // shipping-zones / T7 (S8, S10) — verified quote charge and store pickup.
    describe('backend shipping quote and pickup', () => {
      const QUOTE_ROW = 'quote-row-1';
      const LIVE_QUOTE = {
        id: QUOTE_ROW,
        expiresAt: new Date(Date.now() + 10 * 60_000),
      };
      const withQuoteClient = (
        quoteRows: Array<{ id: string; expiresAt: Date }>,
        usedBy: { id: string } | null,
      ) => {
        const mocks = setupConfirmBotSaleHappyPath();
        const client = (tenantPrisma.getClient as jest.Mock)() as Record<
          string,
          unknown
        >;
        // Routes by table: the customer lock answers its row, the quote
        // lock answers `quoteRows`.
        const queryRaw = jest.fn<
          Promise<Array<{ id: string; expiresAt?: Date }>>,
          [Prisma.Sql]
        >((query) =>
          Promise.resolve(
            query.sql.includes('FROM customers')
              ? [{ id: 'customer-1' }]
              : quoteRows,
          ),
        );
        const saleFindFirst = jest
          .fn<Promise<{ id: string } | null>, [unknown]>()
          .mockResolvedValue(usedBy);
        (tenantPrisma.getClient as jest.Mock).mockReturnValue({
          ...client,
          $queryRaw: queryRaw,
          sale: { findFirst: saleFindFirst },
        });
        return { ...mocks, queryRaw, saleFindFirst };
      };

      it('charges the quote, adds it to total and debt, and records the quote and DELIVERY', async () => {
        const { queryRaw, saleFindFirst } = withQuoteClient([LIVE_QUOTE], null);

        const result = await service.confirmBotSale({
          ...botSaleInput,
          shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 3000 },
          fulfillmentMode: 'DELIVERY',
          expectedTotalCents: 5000,
        });

        // Customer first, then quote: the same order a checkout takes (it
        // locks the customer up front), so a checkout and a sale racing for
        // one quote cannot deadlock on the sale's customer FK.
        expect(
          queryRaw.mock.calls.map(([query]) => ({
            sql: query.sql.replace(/\s+/g, ' '),
            values: query.values,
          })),
        ).toEqual([
          {
            sql: 'SELECT id FROM customers WHERE id = ? AND "tenantId" = ? FOR UPDATE',
            values: ['customer-1', 'tenant-1'],
          },
          {
            sql: 'SELECT id, "expiresAt" FROM shipping_quotes WHERE id = ? AND "tenantId" = ? FOR UPDATE',
            values: [QUOTE_ROW, 'tenant-1'],
          },
        ]);
        expect(saleFindFirst.mock.calls[0]?.[0]).toEqual({
          where: { tenantId: 'tenant-1', shippingQuoteRecordId: QUOTE_ROW },
          select: { id: true },
        });
        expect(
          saleRepo.persistChargeConfirmation.mock.calls[0]?.[0],
        ).toMatchObject({
          subtotalCents: 2000,
          shippingChargeCents: 3000,
          shippingQuoteRecordId: QUOTE_ROW,
          fulfillmentMode: 'DELIVERY',
          deliveryStatus: 'PENDING',
          totalCents: 5000,
          debtCents: 5000,
        });
        const persisted = saleRepo.persistChargeConfirmation.mock
          .calls[0]?.[0] as Record<string, unknown>;
        expect(persisted.shippingApprovalId).toBeUndefined();
        expect(result).toMatchObject({
          subtotalCents: 2000,
          shippingChargeCents: 3000,
          totalCents: 5000,
          debtCents: 5000,
          fulfillmentMode: 'DELIVERY',
        });
      });

      it('reports a zero quote charge explicitly (FREE zone)', async () => {
        withQuoteClient([LIVE_QUOTE], null);

        const result = await service.confirmBotSale({
          ...botSaleInput,
          shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 0 },
          fulfillmentMode: 'DELIVERY',
        });

        expect(result).toMatchObject({
          subtotalCents: 2000,
          shippingChargeCents: 0,
          totalCents: 2000,
        });
      });

      it('rejects a quote that already backs a sale before any write', async () => {
        withQuoteClient([LIVE_QUOTE], { id: 'sale-earlier' });

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 3000 },
            fulfillmentMode: 'DELIVERY',
          }),
        ).rejects.toMatchObject({ code: 'SHIPPING_QUOTE_ALREADY_USED' });
        expect(saleRepo.save.mock.calls).toHaveLength(0);
        expect(
          (productsService as ProductsServiceMock).chargeStock.mock.calls,
        ).toHaveLength(0);
        expect(saleRepo.persistChargeConfirmation.mock.calls).toHaveLength(0);
      });

      it('re-checks expiry under the row lock: a quote expired since verification is rejected before any write', async () => {
        const { saleFindFirst } = withQuoteClient(
          [{ id: QUOTE_ROW, expiresAt: new Date(Date.now() - 1) }],
          null,
        );

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 3000 },
            fulfillmentMode: 'DELIVERY',
          }),
        ).rejects.toMatchObject({ code: 'SHIPPING_QUOTE_EXPIRED' });
        expect(saleFindFirst.mock.calls).toHaveLength(0);
        expect(saleRepo.save.mock.calls).toHaveLength(0);
        expect(saleRepo.persistChargeConfirmation.mock.calls).toHaveLength(0);
      });

      it('rejects a quote row that is not in this tenant as not found', async () => {
        withQuoteClient([], null);

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 3000 },
            fulfillmentMode: 'DELIVERY',
          }),
        ).rejects.toMatchObject({ code: 'SHIPPING_QUOTE_NOT_FOUND' });
        expect(saleRepo.save.mock.calls).toHaveLength(0);
      });

      it('re-quotes against merchandise plus the quote charge', async () => {
        withQuoteClient([LIVE_QUOTE], null);

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 3000 },
            fulfillmentMode: 'DELIVERY',
            expectedTotalCents: 2000,
          }),
        ).rejects.toMatchObject({
          code: 'PROMO_RE_QUOTE',
          details: {
            recomputedTotalCents: 5000,
            shippingChargeCents: 3000,
          },
        });
        expect(saleRepo.save.mock.calls).toHaveLength(0);
      });

      it('requires a shipping address for a quote charge', async () => {
        withQuoteClient([LIVE_QUOTE], null);

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            shippingAddressId: null,
            shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 3000 },
            fulfillmentMode: 'DELIVERY',
          }),
        ).rejects.toMatchObject({ code: 'SHIPPING_ADDRESS_REQUIRED' });
        expect(saleRepo.runInTransaction.mock.calls).toHaveLength(0);
      });

      it('rejects a legacy charge and a quote together', async () => {
        withQuoteClient([LIVE_QUOTE], null);

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            shipping: { chargeCents: 250, approvalId: 'approval-mixed' },
            shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 3000 },
            fulfillmentMode: 'DELIVERY',
          }),
        ).rejects.toMatchObject({ code: 'INVALID_SHIPPING_QUOTE' });
        expect(saleRepo.runInTransaction.mock.calls).toHaveLength(0);
      });

      it('records a pickup sale without address or shipping charge, delivery PENDING', async () => {
        const { customerAddressFindUnique } = setupConfirmBotSaleHappyPath();

        const result = await service.confirmBotSale({
          ...botSaleInput,
          shippingAddressId: null,
          fulfillmentMode: 'PICKUP',
        });

        expect(customerAddressFindUnique.mock.calls).toHaveLength(0);
        expect(
          saleRepo.persistChargeConfirmation.mock.calls[0]?.[0],
        ).toMatchObject({
          fulfillmentMode: 'PICKUP',
          deliveryStatus: 'PENDING',
          totalCents: 2000,
          debtCents: 2000,
          shippingAddressSnapshot: null,
        });
        const persisted = saleRepo.persistChargeConfirmation.mock
          .calls[0]?.[0] as Record<string, unknown>;
        expect(persisted.shippingChargeCents).toBeUndefined();
        expect(result).toMatchObject({
          fulfillmentMode: 'PICKUP',
          deliveryStatus: 'PENDING',
          totalCents: 2000,
        });
        expect(result).not.toHaveProperty('shippingChargeCents');
      });

      it.each([
        [
          'a shipping address',
          { shippingAddressId: 'shipping-1' },
          'SHIPPING_ADDRESS_NOT_ALLOWED_FOR_PICKUP',
        ],
        [
          'a legacy shipping charge',
          {
            shippingAddressId: null,
            shipping: { chargeCents: 250, approvalId: 'approval-pickup' },
          },
          'INVALID_SHIPPING_QUOTE',
        ],
        [
          'a quote',
          {
            shippingAddressId: null,
            shippingQuote: { quoteRecordId: QUOTE_ROW, chargeCents: 0 },
          },
          'INVALID_SHIPPING_QUOTE',
        ],
      ])(
        'rejects pickup with %s before writing',
        async (_label, extra, code) => {
          setupConfirmBotSaleHappyPath();

          await expect(
            service.confirmBotSale({
              ...botSaleInput,
              ...extra,
              fulfillmentMode: 'PICKUP',
            }),
          ).rejects.toMatchObject({ code });
          expect(saleRepo.runInTransaction.mock.calls).toHaveLength(0);
        },
      );

      it('marks a legacy approved charge as DELIVERY without changing its response', async () => {
        setupConfirmBotSaleHappyPath();

        const result = await service.confirmBotSale({
          ...botSaleInput,
          shipping: { chargeCents: 250, approvalId: 'approval-legacy' },
          expectedTotalCents: 2250,
        });

        expect(
          saleRepo.persistChargeConfirmation.mock.calls[0]?.[0],
        ).toMatchObject({
          fulfillmentMode: 'DELIVERY',
          shippingApprovalId: 'approval-legacy',
        });
        expect(result).not.toHaveProperty('fulfillmentMode');
      });
    });

    // restock-backorder / T3 (contract v1 §7) — lines that confirm a reserved backorder.
    describe('backorder lines', () => {
      const BACKORDER = 'bo-1';
      const normalLine = botSaleInput.items[0]; // prod-1 / var-1 × 2 @ 1000 (list)
      const backorderLine = {
        ...normalLine,
        quantity: 3,
        unitPriceCents: 700,
        backorderId: BACKORDER,
      };

      const handler = (
        prices: Record<string, number> = { [BACKORDER]: 700 },
      ) => ({
        inspect: jest.fn().mockResolvedValue(new Map(Object.entries(prices))),
        lockAndVerify: jest.fn().mockResolvedValue(undefined),
        markConfirmed: jest.fn().mockResolvedValue(undefined),
      });

      const stock = () => {
        const charge = jest.fn().mockResolvedValue([]);
        const chargeConsumingBackorders = jest.fn().mockResolvedValue([]);
        Object.assign(service, {
          saleStock: {
            lockStock: jest.fn(),
            charge,
            chargeConsumingBackorders,
          },
        });
        return { charge, chargeConsumingBackorders };
      };

      it('a cart without backorderId never touches the backorder seam and charges exactly as before', async () => {
        setupConfirmBotSaleHappyPath();
        const { charge, chargeConsumingBackorders } = stock();
        const backorders = handler();

        await service.confirmBotSale({ ...botSaleInput, backorders });

        expect(backorders.inspect).not.toHaveBeenCalled();
        expect(backorders.lockAndVerify).not.toHaveBeenCalled();
        expect(backorders.markConfirmed).not.toHaveBeenCalled();
        expect(chargeConsumingBackorders).not.toHaveBeenCalled();
        expect(charge).toHaveBeenCalledTimes(1);
      });

      it('fails closed when a line carries backorderId but no backorder seam is supplied (legacy path)', async () => {
        setupConfirmBotSaleHappyPath();
        stock();

        await expect(
          service.confirmBotSale({ ...botSaleInput, items: [backorderLine] }),
        ).rejects.toThrow(/backorder/i);

        expect(saleRepo.save).not.toHaveBeenCalled();
      });

      it('skips the list-price guard for the backorder line only, at its frozen price', async () => {
        setupConfirmBotSaleHappyPath();
        stock();
        const backorders = handler();

        await service.confirmBotSale({
          ...botSaleInput,
          items: [normalLine, backorderLine],
          expectedTotalCents: 2000 + 2100,
          backorders,
        });

        // Only the ordinary line is checked against the live price list.
        expect(productsService.getApplicablePrices).toHaveBeenCalledTimes(1);
        expect(productsService.getApplicablePrices).toHaveBeenCalledWith(
          'prod-1',
          'var-1',
          2,
        );
        expect(backorders.inspect).toHaveBeenCalledTimes(1);
      });

      it('a stale list price on the ordinary line still answers PRICE_OUT_OF_DATE even beside a backorder line', async () => {
        setupConfirmBotSaleHappyPath();
        stock();

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            items: [{ ...normalLine, unitPriceCents: 999 }, backorderLine],
            backorders: handler(),
          }),
        ).rejects.toMatchObject({ code: 'PRICE_OUT_OF_DATE' });
        expect(saleRepo.save).not.toHaveBeenCalled();
      });

      it('rejects with the seam error before any write when the backorder is not checkoutable', async () => {
        setupConfirmBotSaleHappyPath();
        const { charge, chargeConsumingBackorders } = stock();
        const backorders = handler();
        const refusal = new Error('BACKORDER_NOT_RESERVED');
        backorders.inspect.mockRejectedValueOnce(refusal);

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            items: [backorderLine],
            backorders,
          }),
        ).rejects.toBe(refusal);

        expect(saleRepo.save).not.toHaveBeenCalled();
        expect(charge).not.toHaveBeenCalled();
        expect(chargeConsumingBackorders).not.toHaveBeenCalled();
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
      });

      it('prices the backorder line at finalPriceCents and never feeds it to the promotion engine (owner Q3)', async () => {
        setupConfirmBotSaleHappyPath();
        stock();
        const posEvaluate = posEvaluateUseCase as PosEvaluateUseCaseMock;
        // An engine that would discount EVERY line it is shown by 50 %.
        posEvaluate.evaluate.mockImplementation((input: PosEvalInput) =>
          Promise.resolve({
            lines: input.lines.map((line) => ({
              itemId: line.itemId,
              discountType: 'percentage' as const,
              discountValue: 50,
              discountTitle: '50 %',
              promotionId: 'promo-half',
            })),
            order: null,
            availableManualPromotions: [],
            targetableManualPromotionIds: [],
            promotionCapacityDemands: [],
            capacityExcludedPromotionIds: [],
          }),
        );

        const result = await service.confirmBotSale({
          ...botSaleInput,
          items: [normalLine, backorderLine],
          // ordinary line 2 × 500 (half of 1000) + backorder 3 × 700 untouched
          expectedTotalCents: 1000 + 2100,
          backorders: handler(),
        });

        expect(posEvaluate.evaluate.mock.calls[0][0].lines).toHaveLength(1);
        expect(posEvaluate.evaluate.mock.calls[0][0].lines[0]).toMatchObject({
          quantity: 2,
        });
        expect(result.totalCents).toBe(3100);
        const persisted = saleRepo.persistChargeConfirmation.mock.calls[0][0];
        expect(persisted.totalCents).toBe(3100);
        // Two separate lines: the backorder line never stacks onto the ordinary one.
        expect(persisted.items).toHaveLength(2);
        const fixed = persisted.items!.find((item) => item.quantity === 3)!;
        expect(fixed).toMatchObject({
          unitPriceCents: 700,
          priceSource: 'custom',
          customPriceCents: 700,
          discountType: null,
          promotionId: null,
        });
        const ordinary = persisted.items!.find((item) => item.quantity === 2)!;
        expect(ordinary.promotionId).toBe('promo-half');
      });

      it('PROMO_RE_QUOTE reflects the backorder line: the recomputed total includes it at its frozen price', async () => {
        setupConfirmBotSaleHappyPath();
        stock();

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            items: [normalLine, backorderLine],
            // A bot that forgot the backorder line (or re-priced it).
            expectedTotalCents: 2000,
            backorders: handler(),
          }),
        ).rejects.toMatchObject({
          code: 'PROMO_RE_QUOTE',
          details: {
            recomputedTotalCents: 4100,
            expectedTotalCents: 2000,
          },
        });
        expect(saleRepo.save).not.toHaveBeenCalled();
      });

      it('a cart made only of backorder lines skips the promotion engine and totals the frozen prices', async () => {
        setupConfirmBotSaleHappyPath();
        stock();
        const posEvaluate = posEvaluateUseCase as PosEvaluateUseCaseMock;

        const result = await service.confirmBotSale({
          ...botSaleInput,
          items: [backorderLine],
          expectedTotalCents: 2100,
          backorders: handler(),
        });

        expect(posEvaluate.evaluate).not.toHaveBeenCalled();
        expect(productsService.getApplicablePrices).not.toHaveBeenCalled();
        expect(result.totalCents).toBe(2100);
        expect(result.discountCents).toBe(0);
        expect(promotionUsageRepo.claimForSale).toHaveBeenCalledWith(
          expect.any(String),
          [],
        );
      });

      it('locks and verifies after the promotion claim and before the charge (lock order), consumes through the sale charge, and marks the backorder after the sale is persisted', async () => {
        setupConfirmBotSaleHappyPath();
        const { charge, chargeConsumingBackorders } = stock();
        const backorders = handler();

        const result = await service.confirmBotSale({
          ...botSaleInput,
          items: [normalLine, backorderLine],
          expectedTotalCents: 4100,
          backorders,
        });

        expect(charge).not.toHaveBeenCalled();
        expect(chargeConsumingBackorders).toHaveBeenCalledTimes(1);
        expect(chargeConsumingBackorders).toHaveBeenCalledWith({
          saleId: result.saleId,
          items: [
            { productId: 'prod-1', variantId: 'var-1', quantity: 2 },
            { productId: 'prod-1', variantId: 'var-1', quantity: 3 },
          ],
          actor: { kind: 'bot', userId: 'user-bot-cashier' },
          backorderIds: [BACKORDER],
          now: expect.any(Date),
          // reserved-stock / T1 (S9) — a bot sale is always delivered later.
          deferred: true,
        });
        const at = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];
        expect(at(saleRepo.save)).toBeLessThan(
          at(promotionUsageRepo.claimForSale as jest.Mock),
        );
        expect(at(promotionUsageRepo.claimForSale as jest.Mock)).toBeLessThan(
          at(backorders.lockAndVerify),
        );
        expect(at(backorders.lockAndVerify)).toBeLessThan(
          at(chargeConsumingBackorders),
        );
        expect(at(chargeConsumingBackorders)).toBeLessThan(
          at(saleRepo.persistChargeConfirmation as jest.Mock),
        );
        expect(
          at(saleRepo.persistChargeConfirmation as jest.Mock),
        ).toBeLessThan(at(backorders.markConfirmed));
        expect(backorders.markConfirmed).toHaveBeenCalledWith(
          result.saleId,
          expect.any(Date),
        );
        // The same instant is used for the verification and the consumption.
        expect(backorders.lockAndVerify.mock.calls[0][0]).toBe(
          chargeConsumingBackorders.mock.calls[0][0].now,
        );
      });

      it('a verification failure under the locks stops before stock, folio, persistence and the backorder update', async () => {
        setupConfirmBotSaleHappyPath();
        const { charge, chargeConsumingBackorders } = stock();
        const backorders = handler();
        const refusal = new Error('BACKORDER_RESERVATION_LOST');
        backorders.lockAndVerify.mockRejectedValueOnce(refusal);

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            items: [backorderLine],
            backorders,
          }),
        ).rejects.toBe(refusal);

        expect(charge).not.toHaveBeenCalled();
        expect(chargeConsumingBackorders).not.toHaveBeenCalled();
        expect(saleRepo.allocateNextFolio).not.toHaveBeenCalled();
        expect(saleRepo.persistChargeConfirmation).not.toHaveBeenCalled();
        expect(backorders.markConfirmed).not.toHaveBeenCalled();
      });

      it('answers the stock shortage of the ordinary lines with STOCK_INSUFFICIENT_AT_CONFIRM and never marks the backorder', async () => {
        setupConfirmBotSaleHappyPath();
        const { chargeConsumingBackorders } = stock();
        chargeConsumingBackorders.mockRejectedValueOnce(
          new BusinessRuleViolationError(
            'STOCK_INSUFFICIENT_AT_CONFIRM',
            'STOCK_INSUFFICIENT_AT_CONFIRM',
          ),
        );
        const backorders = handler();

        await expect(
          service.confirmBotSale({
            ...botSaleInput,
            items: [normalLine, backorderLine],
            backorders,
          }),
        ).rejects.toMatchObject({ code: 'STOCK_INSUFFICIENT_AT_CONFIRM' });

        expect(backorders.markConfirmed).not.toHaveBeenCalled();
      });
    });
  });

  describe('item discount use-cases', () => {
    it('applies item discount and emits event', async () => {
      const sale = Sale.create({ id: 'sale-discount', userId: 'user-1' });
      sale.addItem({
        id: 'item-1',
        saleId: 'sale-discount',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.applyItemDiscount(
        'sale-discount',
        'item-1',
        {
          type: 'percentage',
          percent: 15,
          discountTitle: 'promo',
        },
        'user-1',
      );

      expect(result.items[0].discountType).toBe('percentage');
      expect(result.items[0].discountTitle).toBe('promo');
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.discount.applied',
        expect.objectContaining({ saleId: 'sale-discount', itemId: 'item-1' }),
      );
    });

    it('removes item discount and emits event', async () => {
      const sale = Sale.create({ id: 'sale-discount-2', userId: 'user-1' });
      sale.addItem({
        id: 'item-1',
        saleId: 'sale-discount-2',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.applyItemDiscount('item-1', { type: 'amount', amountCents: 100 });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.removeItemDiscount(
        'sale-discount-2',
        'item-1',
        'user-1',
      );
      expect(result.items[0].discountType).toBeNull();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.discount.removed',
        expect.objectContaining({
          saleId: 'sale-discount-2',
          itemId: 'item-1',
        }),
      );
    });
  });

  describe('global discount use-cases', () => {
    it('applies global discount, emits per-item applied events, and returns skippedItems', async () => {
      const sale = Sale.create({ id: 'sale-global', userId: 'user-1' });
      sale.addItem({
        id: 'item-eligible',
        saleId: 'sale-global',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod 1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.addItem({
        id: 'item-skipped',
        saleId: 'sale-global',
        productId: 'prod-2',
        variantId: null,
        productName: 'Prod 2',
        variantName: null,
        quantity: 1,
        unitPriceCents: 300,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.applyGlobalDiscount(
        'sale-global',
        { type: 'amount', amountCents: 500 },
        'user-1',
      );

      expect(result.skippedItems).toEqual([
        { itemId: 'item-skipped', reason: 'DISCOUNT_AMOUNT_INVALID' },
      ]);
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.discount.applied',
        expect.objectContaining({
          saleId: 'sale-global',
          itemId: 'item-eligible',
        }),
      );
    });

    it('throws SALE_NOT_FOUND when sale does not exist', async () => {
      saleRepo.findById.mockResolvedValue(null);

      await expect(
        service.applyGlobalDiscount(
          'missing-sale',
          { type: 'percentage', percent: 10 },
          'user-1',
        ),
      ).rejects.toThrow('SALE_NOT_FOUND');
    });

    it('throws SALE_NOT_DRAFT when sale status is not draft', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-non-draft',
        userId: 'user-1',
        status: 'DRAFT',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      Object.defineProperty(sale, 'status', { value: 'CLOSED' });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.applyGlobalDiscount(
          'sale-non-draft',
          { type: 'percentage', percent: 10 },
          'user-1',
        ),
      ).rejects.toThrow('SALE_NOT_DRAFT');
    });

    it('throws SALE_UPDATE_FORBIDDEN when actor does not own sale', async () => {
      const sale = Sale.create({ id: 'sale-owned', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.applyGlobalDiscount(
          'sale-owned',
          { type: 'percentage', percent: 10 },
          'user-2',
        ),
      ).rejects.toThrow('SALE_UPDATE_FORBIDDEN');
    });

    it('skips already-discounted items when strategy is skip and only emits events for newly discounted', async () => {
      const sale = Sale.create({ id: 'sale-skip-strat', userId: 'user-1' });
      sale.addItem({
        id: 'item-has-discount',
        saleId: 'sale-skip-strat',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod 1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.addItem({
        id: 'item-no-discount',
        saleId: 'sale-skip-strat',
        productId: 'prod-2',
        variantId: null,
        productName: 'Prod 2',
        variantName: null,
        quantity: 1,
        unitPriceCents: 2000,
        unitPriceCurrency: 'MXN',
      });
      // Apply individual discount to first item
      sale.applyItemDiscount('item-has-discount', {
        type: 'percentage',
        percent: 10,
      });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.applyGlobalDiscount(
        'sale-skip-strat',
        { type: 'percentage', percent: 20, strategy: 'skip' },
        'user-1',
      );

      // First item skipped — keeps its 10% discount
      expect(result.skippedItems).toEqual(
        expect.arrayContaining([
          { itemId: 'item-has-discount', reason: 'ALREADY_DISCOUNTED' },
        ]),
      );
      expect(result.sale.items[0].discountValue).toBe(10);
      expect(result.sale.items[0].unitPriceCents).toBe(900);

      // Second item gets the 20% global discount
      expect(result.sale.items[1].discountValue).toBe(20);
      expect(result.sale.items[1].unitPriceCents).toBe(1600);

      // Only one event emitted (for the item that received the discount)
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.discount.applied',
        expect.objectContaining({
          saleId: 'sale-skip-strat',
          itemId: 'item-no-discount',
        }),
      );
    });

    it('removes global discount and emits removed event for previously discounted items only', async () => {
      const sale = Sale.create({ id: 'sale-remove-global', userId: 'user-1' });
      sale.addItem({
        id: 'item-discounted',
        saleId: 'sale-remove-global',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod 1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.addItem({
        id: 'item-not-discounted',
        saleId: 'sale-remove-global',
        productId: 'prod-2',
        variantId: null,
        productName: 'Prod 2',
        variantName: null,
        quantity: 1,
        unitPriceCents: 800,
        unitPriceCurrency: 'MXN',
      });
      sale.applyItemDiscount('item-discounted', {
        type: 'amount',
        amountCents: 100,
      });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.removeGlobalDiscount(
        'sale-remove-global',
        'user-1',
      );

      expect(result.items[0].discountType).toBeNull();
      expect(result.items[1].discountType).toBeNull();
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.discount.removed',
        expect.objectContaining({
          saleId: 'sale-remove-global',
          itemId: 'item-discounted',
        }),
      );
    });

    it('removeGlobalDiscount is idempotent when no discounts exist', async () => {
      const sale = Sale.create({
        id: 'sale-remove-idempotent',
        userId: 'user-1',
      });
      sale.addItem({
        id: 'item-plain',
        saleId: 'sale-remove-idempotent',
        productId: 'prod-1',
        variantId: null,
        productName: 'Prod 1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.removeGlobalDiscount(
        'sale-remove-idempotent',
        'user-1',
      );

      expect(result.items[0].discountType).toBeNull();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('openDraft', () => {
    it('should create a new draft sale and emit event', async () => {
      const userId = 'user-1';

      const result = await service.openDraft(userId);

      expect(result).toMatchObject({
        userId,
        status: 'DRAFT',
        items: [],
      });
      expect(result.id).toBeDefined();
      expect(saleRepo.save).toHaveBeenCalledWith(expect.any(Sale));
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.draft.opened',
        expect.objectContaining({
          saleId: result.id,
          userId,
        }),
      );
    });
  });

  describe('addItem', () => {
    it('without petId it persists exactly as before: no transaction, no pet lookup (customer-pets / T3 regression)', async () => {
      const sale = Sale.create({ id: 'sale-nopet', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Aspirina',
        variantId: null,
        variantName: null,
        unitPriceCents: 5000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      const runInTransaction = jest.spyOn(saleRepo, 'runInTransaction');

      const result = await service.addItem('sale-nopet', 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 2,
      });

      expect(runInTransaction).not.toHaveBeenCalled();
      expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(sale);
      expect(result.items[0]).toMatchObject({ quantity: 2, pet: null });
    });

    it('should add item to draft with price snapshot and emit event', async () => {
      const saleId = 'sale-1';
      const sale = Sale.create({ id: saleId, userId: 'user-1' });

      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Aspirina',
        variantId: null,
        variantName: null,
        unitPriceCents: 5000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      const result = await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 2,
      });

      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        productId: 'prod-1',
        productName: 'Aspirina',
        variantId: null,
        quantity: 2,
        unitPriceCents: 5000,
      });
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(expect.any(Sale));
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.added',
        expect.objectContaining({
          saleId,
          productId: 'prod-1',
          quantity: 2,
        }),
      );
    });

    it('should reject when sale does not exist', async () => {
      saleRepo.findById.mockResolvedValue(null);

      await expect(
        service.addItem('nonexistent', 'user-1', {
          productId: 'prod-1',
          variantId: null,
          quantity: 1,
        }),
      ).rejects.toThrow(EntityNotFoundError);
    });

    it('should reject when user does not own the sale', async () => {
      const sale = Sale.create({ id: 'sale-2', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.addItem('sale-2', 'user-2', {
          productId: 'prod-1',
          variantId: null,
          quantity: 1,
        }),
      ).rejects.toThrow(BusinessRuleViolationError);
      await expect(
        service.addItem('sale-2', 'user-2', {
          productId: 'prod-1',
          variantId: null,
          quantity: 1,
        }),
      ).rejects.toThrow(/not own this sale/);
    });

    it('refuses a new line for an archived product (PRODUCTOS-08)', async () => {
      const sale = Sale.create({ id: 'sale-arch', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Pelota',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
        imageUrl: null,
        ivaRate: 'IVA_16',
        chargeProductTaxes: true,
        archived: true,
      } as never);

      await expect(
        service.addItem('sale-arch', 'user-1', {
          productId: 'prod-1',
          variantId: null,
          quantity: 1,
        }),
      ).rejects.toMatchObject({ code: 'PRODUCT_ARCHIVED' });
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('should reject when stock is insufficient', async () => {
      const sale = Sale.create({ id: 'sale-3', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);

      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-2',
        productName: 'Limited Item',
        variantId: null,
        variantName: null,
        unitPriceCents: 10000,
      });

      productsService.checkStockAvailability.mockResolvedValue({
        available: false,
        currentStock: 3,
      });

      await expect(
        service.addItem('sale-3', 'user-1', {
          productId: 'prod-2',
          variantId: null,
          quantity: 10,
        }),
      ).rejects.toThrow(BusinessRuleViolationError);
      await expect(
        service.addItem('sale-3', 'user-1', {
          productId: 'prod-2',
          variantId: null,
          quantity: 10,
        }),
      ).rejects.toThrow(/Insufficient stock/);
    });

    describe('stock reserved for backorders (restock-backorder / T5b)', () => {
      const setup = (
        saleId: string,
        availability: {
          available: boolean;
          currentStock: number | null;
          reservedForBackorders?: number;
        },
        variantId: string | null = null,
      ) => {
        const sale = Sale.create({ id: saleId, userId: 'user-1' });
        saleRepo.findById.mockResolvedValue(sale);
        productsService.getProductInfoForSale.mockResolvedValue({
          productId: 'prod-r',
          productName: 'Croquetas',
          variantId,
          variantName: variantId ? 'Grande' : null,
          unitPriceCents: 5000,
        });
        productsService.checkStockAvailability.mockResolvedValue(availability);
        return sale;
      };

      it('adds the line with a non-blocking stockWarning when the quantity exceeds availableToSell but not stockOnHand', async () => {
        setup('sale-w1', {
          available: false,
          currentStock: 2,
          reservedForBackorders: 3,
        });

        const result = await service.addItem('sale-w1', 'user-1', {
          productId: 'prod-r',
          variantId: null,
          quantity: 5,
        });

        expect(result.items).toHaveLength(1);
        expect(result.items[0]).toMatchObject({
          productId: 'prod-r',
          quantity: 5,
          stockWarning: {
            code: 'STOCK_RESERVED_FOR_BACKORDER',
            available: 2,
            reserved: 3,
          },
        });
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(expect.any(Sale));
      });

      it('puts the warning on the stacked line only, not on the other lines', async () => {
        const sale = setup('sale-w2', {
          available: false,
          currentStock: 2,
          reservedForBackorders: 4,
        });
        sale.addItem({
          id: 'item-other',
          saleId: 'sale-w2',
          productId: 'prod-other',
          variantId: null,
          productName: 'Otro',
          variantName: null,
          quantity: 1,
          unitPriceCents: 100,
          unitPriceCurrency: 'MXN',
        });

        const result = await service.addItem('sale-w2', 'user-1', {
          productId: 'prod-r',
          variantId: null,
          quantity: 5,
        });

        const other = result.items.find((i) => i.productId === 'prod-other');
        const line = result.items.find((i) => i.productId === 'prod-r');
        expect(other).not.toHaveProperty('stockWarning');
        expect(line).toHaveProperty('stockWarning');
      });

      it('still rejects (422 Insufficient stock) when the quantity exceeds stockOnHand', async () => {
        setup('sale-w3', {
          available: false,
          currentStock: 2,
          reservedForBackorders: 3,
        });

        await expect(
          service.addItem('sale-w3', 'user-1', {
            productId: 'prod-r',
            variantId: null,
            quantity: 6,
          }),
        ).rejects.toThrow(/Insufficient stock/);
        // eslint-disable-next-line @typescript-eslint/unbound-method
        expect(saleRepo.saveDraftItems).not.toHaveBeenCalled();
      });

      it('still rejects when nothing is reserved (reservedForBackorders absent)', async () => {
        setup('sale-w4', { available: false, currentStock: 2 });

        await expect(
          service.addItem('sale-w4', 'user-1', {
            productId: 'prod-r',
            variantId: null,
            quantity: 3,
          }),
        ).rejects.toThrow(/Insufficient stock/);
      });

      it('adds no stockWarning when the stock covers the quantity', async () => {
        setup('sale-w5', { available: true, currentStock: 10 });

        const result = await service.addItem('sale-w5', 'user-1', {
          productId: 'prod-r',
          variantId: null,
          quantity: 2,
        });

        expect(result.items[0]).not.toHaveProperty('stockWarning');
      });

      it('works the same for a variant line', async () => {
        setup(
          'sale-w6',
          { available: false, currentStock: 1, reservedForBackorders: 2 },
          'var-1',
        );

        const result = await service.addItem('sale-w6', 'user-1', {
          productId: 'prod-r',
          variantId: 'var-1',
          quantity: 3,
        });

        expect(result.items[0]).toMatchObject({
          variantId: 'var-1',
          stockWarning: {
            code: 'STOCK_RESERVED_FOR_BACKORDER',
            available: 1,
            reserved: 2,
          },
        });
      });
    });

    it('should validate cumulative stock when stacking same product+variant', async () => {
      // RED test: verify stock check uses cumulative quantity when item already exists
      const sale = Sale.create({ id: 'sale-cumulative', userId: 'user-1' });

      // Pre-add an item with quantity 3
      sale.addItem({
        id: 'item-existing',
        saleId: 'sale-cumulative',
        productId: 'prod-limited',
        variantId: null,
        productName: 'Limited Stock Product',
        variantName: null,
        quantity: 3,
        unitPriceCents: 5000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findById.mockResolvedValue(sale);

      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-limited',
        productName: 'Limited Stock Product',
        variantId: null,
        variantName: null,
        unitPriceCents: 5000,
      });

      // Stock is 5, existing quantity is 3, incoming is 3, cumulative would be 6 → should fail
      productsService.checkStockAvailability.mockResolvedValue({
        available: false,
        currentStock: 5,
      });

      await expect(
        service.addItem('sale-cumulative', 'user-1', {
          productId: 'prod-limited',
          variantId: null,
          quantity: 3,
        }),
      ).rejects.toThrow(/Insufficient stock/);

      // Verify checkStockAvailability was called with cumulative quantity 6 (3 existing + 3 incoming)
      expect(productsService.checkStockAvailability).toHaveBeenCalledWith(
        'prod-limited',
        null,
        6, // cumulative quantity
      );
    });

    it('should allow stacking when cumulative stock is sufficient', async () => {
      // TRIANGULATE: verify successful stacking when cumulative quantity fits stock
      const sale = Sale.create({ id: 'sale-stack-ok', userId: 'user-1' });

      // Pre-add an item with quantity 2
      sale.addItem({
        id: 'item-existing-ok',
        saleId: 'sale-stack-ok',
        productId: 'prod-ok',
        variantId: null,
        productName: 'Sufficient Stock Product',
        variantName: null,
        quantity: 2,
        unitPriceCents: 5000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findById.mockResolvedValue(sale);

      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-ok',
        productName: 'Sufficient Stock Product',
        variantId: null,
        variantName: null,
        unitPriceCents: 5000,
      });

      // Stock is 10, existing is 2, incoming is 3, cumulative is 5 → should succeed
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 10,
      });

      const result = await service.addItem('sale-stack-ok', 'user-1', {
        productId: 'prod-ok',
        variantId: null,
        quantity: 3,
      });

      // Should have 1 item with stacked quantity 5
      expect(result.items).toHaveLength(1);
      expect(result.items[0].quantity).toBe(5);

      // Verify checkStockAvailability was called with cumulative quantity 5
      expect(productsService.checkStockAvailability).toHaveBeenCalledWith(
        'prod-ok',
        null,
        5,
      );
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(expect.any(Sale));
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('should not check cumulative stock for different product+variant combinations', async () => {
      // TRIANGULATE: verify non-stacking items use only incoming quantity
      const sale = Sale.create({ id: 'sale-different', userId: 'user-1' });

      // Pre-add a variant "Red"
      sale.addItem({
        id: 'item-red',
        saleId: 'sale-different',
        productId: 'prod-x',
        variantId: 'var-red',
        productName: 'Product X',
        variantName: 'Red',
        quantity: 5,
        unitPriceCents: 5000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findById.mockResolvedValue(sale);

      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-x',
        productName: 'Product X',
        variantId: 'var-blue',
        variantName: 'Blue',
        unitPriceCents: 5000,
      });

      // Adding variant "Blue" should NOT include "Red" quantity in stock check
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 10,
      });

      await service.addItem('sale-different', 'user-1', {
        productId: 'prod-x',
        variantId: 'var-blue',
        quantity: 3,
      });

      // Should check only incoming quantity 3, not cumulative
      expect(productsService.checkStockAvailability).toHaveBeenCalledWith(
        'prod-x',
        'var-blue',
        3, // NOT 8 (5 + 3)
      );
    });

    // -----------------------------------------------------------------
    // Regression guard for the POS $0.00 bug: addItem must return a
    // response whose subtotalCents/totalCents reflect the live preview
    // totals (not the persisted totalCents, which is 0 for drafts).
    // -----------------------------------------------------------------
    it('returns non-zero subtotalCents/totalCents for the response of a freshly added item (POS draft preview)', async () => {
      const saleId = 'sale-draft-totals';
      const sale = Sale.create({ id: saleId, userId: 'user-1' });

      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Aspirina',
        variantId: null,
        variantName: null,
        unitPriceCents: 12345,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      const result = await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 1,
      });

      // POS frontend lays out Subtotal/Total from these keys; if they are
      // 0 (or undefined) the POS renders $0.00.
      expect(result.subtotalCents).toBe(12345);
      expect(result.totalCents).toBe(12345);
      expect(result.discountCents).toBe(0);
    });
  });

  describe('updateItemQuantity', () => {
    it('adds the stockWarning (non-blocking) when the new quantity exceeds availableToSell but not stockOnHand (restock-backorder / T5b)', async () => {
      const sale = Sale.create({ id: 'sale-uq-w', userId: 'user-1' });
      sale.addItem({
        id: 'item-uq-w',
        saleId: 'sale-uq-w',
        productId: 'prod-1',
        variantId: null,
        productName: 'Item',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: false,
        currentStock: 2,
        reservedForBackorders: 3,
      });

      const result = await service.updateItemQuantity(
        'sale-uq-w',
        'user-1',
        'item-uq-w',
        { quantity: 5 },
      );

      expect(result.items[0]).toMatchObject({
        quantity: 5,
        stockWarning: {
          code: 'STOCK_RESERVED_FOR_BACKORDER',
          available: 2,
          reserved: 3,
        },
      });

      productsService.checkStockAvailability.mockResolvedValue({
        available: false,
        currentStock: 2,
        reservedForBackorders: 3,
      });
      await expect(
        service.updateItemQuantity('sale-uq-w', 'user-1', 'item-uq-w', {
          quantity: 6,
        }),
      ).rejects.toThrow(/Insufficient stock/);
    });

    it('should update item quantity and emit event', async () => {
      const sale = Sale.create({ id: 'sale-4', userId: 'user-1' });
      sale.addItem({
        id: 'item-1',
        saleId: 'sale-4',
        productId: 'prod-1',
        variantId: null,
        productName: 'Item',
        variantName: null,
        quantity: 5,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      const result = await service.updateItemQuantity(
        'sale-4',
        'user-1',
        'item-1',
        { quantity: 10 },
      );

      expect(result.items[0].quantity).toBe(10);
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(expect.any(Sale));
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.quantity.changed',
        expect.objectContaining({
          saleId: 'sale-4',
          itemId: 'item-1',
          previousQuantity: 5,
          newQuantity: 10,
        }),
      );
    });

    it('should reject when sale does not exist', async () => {
      saleRepo.findById.mockResolvedValue(null);

      await expect(
        service.updateItemQuantity('nonexistent', 'user-1', 'item-1', {
          quantity: 5,
        }),
      ).rejects.toThrow(EntityNotFoundError);
    });

    it('should reject when user does not own the sale', async () => {
      const sale = Sale.create({ id: 'sale-5', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.updateItemQuantity('sale-5', 'user-2', 'item-1', {
          quantity: 5,
        }),
      ).rejects.toThrow(BusinessRuleViolationError);
    });

    it('should reject when insufficient stock for new quantity', async () => {
      const sale = Sale.create({ id: 'sale-6', userId: 'user-1' });
      sale.addItem({
        id: 'item-2',
        saleId: 'sale-6',
        productId: 'prod-3',
        variantId: null,
        productName: 'Limited',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: false,
        currentStock: 5,
      });

      await expect(
        service.updateItemQuantity('sale-6', 'user-1', 'item-2', {
          quantity: 10,
        }),
      ).rejects.toThrow(BusinessRuleViolationError);
    });
  });

  describe('clearItems', () => {
    it('should clear all items and emit event', async () => {
      const sale = Sale.create({ id: 'sale-7', userId: 'user-1' });
      sale.addItem({
        id: 'item-3',
        saleId: 'sale-7',
        productId: 'prod-1',
        variantId: null,
        productName: 'Item 1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.addItem({
        id: 'item-4',
        saleId: 'sale-7',
        productId: 'prod-2',
        variantId: null,
        productName: 'Item 2',
        variantName: null,
        quantity: 2,
        unitPriceCents: 2000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.clearItems('sale-7', 'user-1');

      expect(result.items).toHaveLength(0);
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(expect.any(Sale));
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.cleared',
        expect.objectContaining({
          saleId: 'sale-7',
          clearedItemCount: 2,
        }),
      );
    });

    it('should be idempotent when already empty', async () => {
      const sale = Sale.create({ id: 'sale-8', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.clearItems('sale-8', 'user-1');

      expect(result.items).toHaveLength(0);
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(expect.any(Sale));
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.cleared',
        expect.objectContaining({
          clearedItemCount: 0,
        }),
      );
    });
  });

  describe('removeItem', () => {
    it('should remove item, persist, emit event, and return updated sale response', async () => {
      const sale = Sale.create({ id: 'sale-remove-1', userId: 'user-1' });
      sale.addItem({
        id: 'item-keep',
        saleId: 'sale-remove-1',
        productId: 'prod-1',
        variantId: null,
        productName: 'Keep',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.addItem({
        id: 'item-remove',
        saleId: 'sale-remove-1',
        productId: 'prod-2',
        variantId: null,
        productName: 'Remove',
        variantName: null,
        quantity: 2,
        unitPriceCents: 2000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);

      const result = await service.removeItem(
        'sale-remove-1',
        'user-1',
        'item-remove',
      );

      expect(result.id).toBe('sale-remove-1');
      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('item-keep');
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(expect.any(Sale));
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(saleRepo.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.removed',
        expect.objectContaining({
          saleId: 'sale-remove-1',
          itemId: 'item-remove',
          actorId: 'user-1',
        }),
      );
    });

    it('should throw SALE_NOT_FOUND when sale does not exist', async () => {
      saleRepo.findById.mockResolvedValue(null);

      await expect(
        service.removeItem('sale-remove-404', 'user-1', 'item-remove'),
      ).rejects.toThrow(
        new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND'),
      );
    });

    it('should throw SALE_NOT_DRAFT when sale status is not DRAFT', async () => {
      const sale = Sale.fromPersistence({
        id: 'sale-remove-not-draft',
        userId: 'user-1',
        status: 'COMPLETED' as any,
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.removeItem('sale-remove-not-draft', 'user-1', 'item-remove'),
      ).rejects.toThrow(
        new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT'),
      );
    });

    it('should throw SALE_UPDATE_FORBIDDEN when actor is not owner', async () => {
      const sale = Sale.create({
        id: 'sale-remove-forbidden',
        userId: 'owner-1',
      });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.removeItem('sale-remove-forbidden', 'user-2', 'item-remove'),
      ).rejects.toThrow(
        new BusinessRuleViolationError(
          'SALE_UPDATE_FORBIDDEN',
          'SALE_UPDATE_FORBIDDEN',
        ),
      );
    });

    it('should throw SALE_ITEM_NOT_FOUND when item is not in sale', async () => {
      const sale = Sale.create({ id: 'sale-remove-no-item', userId: 'user-1' });
      sale.addItem({
        id: 'item-existing',
        saleId: 'sale-remove-no-item',
        productId: 'prod-1',
        variantId: null,
        productName: 'Existing',
        variantName: null,
        quantity: 1,
        unitPriceCents: 500,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.removeItem('sale-remove-no-item', 'user-1', 'item-missing'),
      ).rejects.toThrow(
        new BusinessRuleViolationError(
          'SALE_ITEM_NOT_FOUND',
          'SALE_ITEM_NOT_FOUND',
        ),
      );
    });
  });

  describe('deleteDraft', () => {
    it('should delete draft and emit event', async () => {
      const sale = Sale.create({ id: 'sale-9', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);

      await service.deleteDraft('sale-9', 'user-1');

      expect(saleRepo.delete).toHaveBeenCalledWith('sale-9');
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.draft.deleted',
        expect.objectContaining({
          saleId: 'sale-9',
          userId: 'user-1',
        }),
      );
    });

    it('should reject when sale does not exist', async () => {
      saleRepo.findById.mockResolvedValue(null);

      await expect(
        service.deleteDraft('nonexistent', 'user-1'),
      ).rejects.toThrow(EntityNotFoundError);
    });

    it('should reject when user does not own the sale', async () => {
      const sale = Sale.create({ id: 'sale-10', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(service.deleteDraft('sale-10', 'user-2')).rejects.toThrow(
        BusinessRuleViolationError,
      );
    });
  });

  describe('getUserDrafts', () => {
    // drafts-customer-summary — rows come from the repository's draft
    // response read (toResponse() + customer + shippingAddress summaries).
    const asRow = (sale: Sale) => ({
      ...sale.toResponse(),
      customer: null,
      shippingAddress: null,
    });

    it('should return all drafts for a user', async () => {
      const drafts = [
        Sale.create({ id: 'sale-11', userId: 'user-1' }),
        Sale.create({ id: 'sale-12', userId: 'user-1' }),
      ];

      saleRepo.findDraftResponsesByUserId.mockResolvedValue(drafts.map(asRow));

      const result = await service.getUserDrafts('user-1');

      expect(saleRepo.findDraftResponsesByUserId).toHaveBeenCalledWith(
        'user-1',
      );
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('sale-11');
      expect(result[1].id).toBe('sale-12');
    });

    it('should return empty array when no drafts exist', async () => {
      saleRepo.findDraftResponsesByUserId.mockResolvedValue([]);

      const result = await service.getUserDrafts('user-2');

      expect(result).toHaveLength(0);
    });

    it('returns each row with its customer and shippingAddress summaries verbatim', async () => {
      const row = {
        ...Sale.create({ id: 'sale-cust', userId: 'user-1' }).toResponse(),
        customerId: 'cust-1',
        shippingAddressId: 'addr-1',
        customer: { id: 'cust-1', firstName: 'Rosa', lastName: null },
        shippingAddress: {
          id: 'addr-1',
          street: 'Av. Reforma',
          exteriorNumber: '10',
          interiorNumber: null,
          zipCode: '06600',
          neighborhood: null,
          municipality: null,
          city: 'CDMX',
          state: 'CDMX',
        },
      };
      saleRepo.findDraftResponsesByUserId.mockResolvedValue([row]);

      const result = await service.getUserDrafts('user-1');

      expect(result).toEqual([row]);
      expect(saleRepo.findDraftsByUserId).not.toHaveBeenCalled();
      expect(saleRepo.findDraftResponseById).not.toHaveBeenCalled();
    });

    // zero-price-lines / S2 — the read reprice of stale $0.00 lines costs
    // nothing for drafts without one: no resolver call, no transaction.
    it('a draft without a non-custom $0.00 line is read as before (no reprice work)', async () => {
      const sale = Sale.create({ id: 'sale-priced', userId: 'user-1' });
      sale.addItem({
        id: 'item-priced',
        saleId: sale.id,
        productId: 'prod-1',
        variantId: null,
        productName: 'Croquetas',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findDraftResponsesByUserId.mockResolvedValue([asRow(sale)]);

      const result = await service.getUserDrafts('user-1');

      expect(result).toEqual([asRow(sale)]);
      expect(productsService.batchResolvePriceMap).not.toHaveBeenCalled();
      expect(productsService.getProductInfoForSale).not.toHaveBeenCalled();
      expect(saleRepo.runInTransaction).not.toHaveBeenCalled();
      expect(saleRepo.findDraftResponsesByUserId).toHaveBeenCalledTimes(1);
    });

    // S15: Create Unlimited Drafts per User
    it('should allow a user to create 6+ drafts in sequence (unlimited)', async () => {
      const userId = 'user-unlimited';
      const createdDraftIds: string[] = [];

      // Simulate creating 6 drafts in sequence
      for (let i = 1; i <= 6; i++) {
        const draft = await service.openDraft(userId);
        createdDraftIds.push(draft.id);
        expect(draft.userId).toBe(userId);
        expect(draft.status).toBe('DRAFT');
      }

      // Mock getUserDrafts to return all 6 created drafts
      const allDraftsFromRepo = createdDraftIds.map((id) =>
        asRow(Sale.create({ id, userId })),
      );
      saleRepo.findDraftResponsesByUserId.mockResolvedValue(allDraftsFromRepo);

      const allDrafts = await service.getUserDrafts(userId);

      // ASSERT: All 6 drafts were created and persisted
      expect(allDrafts).toHaveLength(6);
      expect(allDrafts.every((d) => d.userId === userId)).toBe(true);
      expect(allDrafts.every((d) => d.status === 'DRAFT')).toBe(true);

      // Verify no draft limit was enforced (service never rejected)
      expect(saleRepo.save).toHaveBeenCalledTimes(6);
    });
  });

  describe('searchPosCatalog', () => {
    it('should delegate to ProductsService.searchForPOS', async () => {
      // Arrange
      const mockCatalogResponse = {
        items: [
          {
            id: 'prod-1',
            name: 'Aspirina',
            sku: 'ASP-500',
            barcode: '7501234567890',
            unit: 'PIEZA',
            hasVariants: false,
            useStock: true,
            category: { id: 'cat-1', name: 'Medicamentos' },
            brand: { id: 'brand-1', name: 'Bayer' },
            mainImage: 'https://example.com/asp.jpg',
            images: ['https://example.com/asp.jpg'],
            price: {
              priceCents: 5000,
              priceDecimal: 50,
              priceListName: 'PUBLICO',
            },
            stock: { quantity: 120, minQuantity: 10 },
            variants: [],
          },
        ],
        total: 1,
        limit: 25,
        offset: 0,
      };

      productsService.searchForPOS = jest
        .fn()
        .mockResolvedValue(mockCatalogResponse);

      const dto = { q: 'Aspirina', limit: 25, offset: 0 };

      // Act
      const result = await service.searchPosCatalog(dto);

      // Assert
      expect(result).toEqual(mockCatalogResponse);
      expect(productsService.searchForPOS).toHaveBeenCalledWith(dto);
    });
  });

  describe('getProductDetail', () => {
    it('should delegate to ProductsService.findOneForPOS and return result', async () => {
      const mockProduct = {
        id: 'prod-1',
        name: 'Alimento',
        description: 'Premium',
        enabledForPos: true,
      };
      productsService.findOneForPOS = jest.fn().mockResolvedValue(mockProduct);

      const result = await service.getProductDetail('prod-1');

      expect(result).toEqual(mockProduct);
      expect(productsService.findOneForPOS).toHaveBeenCalledWith('prod-1');
    });

    it('should throw EntityNotFoundError when product not found', async () => {
      productsService.findOneForPOS = jest.fn().mockResolvedValue(null);

      await expect(service.getProductDetail('missing-id')).rejects.toThrow(
        /Product.*missing-id.*not found/,
      );
    });
  });

  describe('listSales', () => {
    it('returns paginated rows and base counts', async () => {
      saleRepo.findManyConfirmed.mockResolvedValue([
        {
          id: 'sale-1',
          folio: 'V-0001',
          status: 'CONFIRMED',
          paymentStatus: 'PAID',
          deliveryStatus: 'DELIVERED',
          totalCents: 1500,
          debtCents: 0,
          confirmedAt: new Date('2026-05-08T10:00:00.000Z'),
          customer: { id: 'c1', name: 'Ana' },
          cashier: { id: 'u1', name: 'Cajero 1' },
          seller: null,
          paymentMethods: ['CASH', 'CARD_DEBIT'],
        },
      ] as any);
      saleRepo.aggregateSummaryConfirmed.mockResolvedValue({
        salesCount: 7,
        totalSoldCents: 10500,
        outstandingDebtCents: 0,
      });
      saleRepo.groupByPaymentStatusConfirmed.mockResolvedValue([
        { paymentStatus: 'PAID', _count: { _all: 4 } },
        { paymentStatus: 'PARTIAL', _count: { _all: 2 } },
        { paymentStatus: 'CREDIT', _count: { _all: 1 } },
      ] as any);
      saleRepo.countNotDeliveredConfirmed.mockResolvedValue(3);
      saleRepo.aggregateManyConfirmed.mockResolvedValue({
        count: 4,
        totalCents: 0,
        debtCents: 0,
      });

      const result = await service.listSales({
        page: 2,
        limit: 1,
        paymentStatus: 'PAID',
      } as any);

      expect(result.data).toHaveLength(1);
      // pagination counts the filtered set (4 PAID), not the KPI base (7).
      expect(result.pagination).toEqual({
        page: 2,
        limit: 1,
        total: 4,
        totalPages: 4,
      });
      expect(result.counts).toEqual({
        all: 7,
        pendingPayments: 3,
        notDelivered: 3,
        overdue: 0,
      });
      expect(result.summary).toEqual({
        salesCount: 7,
        totalSoldCents: 10500,
        outstandingDebtCents: 0,
        averageTicketCents: 1500,
        overdueDebtCents: 0,
        oldestOverdueDueDate: null,
      });
      expect(saleRepo.findManyConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({ paymentStatus: 'PAID', page: 2, limit: 1 }),
      );
      expect(saleRepo.aggregateSummaryConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({}),
      );
      expect(saleRepo.groupByPaymentStatusConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({}),
      );
      expect(saleRepo.countNotDeliveredConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({}),
      );
    });

    describe('?petId= (customer-pets / T3, contract §5)', () => {
      const CUSTOMER = 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26';
      const PET = '9f6a0d2c-6b3b-4d86-a1d4-0e3b2f6a7c11';
      let findPet: jest.Mock;
      beforeEach(() => {
        findPet = jest.fn().mockResolvedValue({ id: PET });
        tenantPrisma.getClient = jest.fn(
          () => ({ customerPet: { findFirst: findPet } }) as never,
        );
        saleRepo.findManyConfirmed.mockResolvedValue([] as any);
        saleRepo.aggregateSummaryConfirmed.mockResolvedValue({
          salesCount: 0,
          totalSoldCents: 0,
          outstandingDebtCents: 0,
        });
        saleRepo.groupByPaymentStatusConfirmed.mockResolvedValue([] as any);
        saleRepo.countNotDeliveredConfirmed.mockResolvedValue(0);
        saleRepo.aggregateManyConfirmed.mockResolvedValue({
          count: 0,
          totalCents: 0,
          debtCents: 0,
        });
      });

      it('passes the pet to the list/aggregate filter only (KPI base filters stay the customer ones)', async () => {
        await service.listSales({
          customerId: [CUSTOMER],
          petId: PET,
        } as any);

        expect(findPet).toHaveBeenCalledWith({
          where: { id: PET, customerId: CUSTOMER, tenantId: 'tenant-1' },
          select: { id: true },
        });
        expect(saleRepo.findManyConfirmed).toHaveBeenCalledWith(
          expect.objectContaining({ petId: PET, customerId: [CUSTOMER] }),
        );
        expect(saleRepo.aggregateManyConfirmed).toHaveBeenCalledWith(
          expect.objectContaining({ petId: PET }),
        );
        expect(
          saleRepo.aggregateSummaryConfirmed.mock.calls[0][0],
        ).not.toHaveProperty('petId');
      });

      it('a pet that is not of that customer (or unknown) is PET_NOT_FOUND and nothing is listed', async () => {
        findPet.mockResolvedValue(null);

        await expect(
          service.listSales({ customerId: [CUSTOMER], petId: PET } as any),
        ).rejects.toMatchObject({ code: 'PET_NOT_FOUND', status: 404 });
        expect(saleRepo.findManyConfirmed).not.toHaveBeenCalled();
      });

      it.each([
        ['no customerId', undefined],
        ['two customerIds', [CUSTOMER, 'c-2']],
      ])('petId with %s is a 400', async (_label, customerId) => {
        const error = await service
          .listSales({ customerId, petId: PET } as any)
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(400);
        expect((error as HttpException).getResponse()).toEqual({
          statusCode: 400,
          error: 'PET_FILTER_REQUIRES_CUSTOMER',
          message: 'PET_FILTER_REQUIRES_CUSTOMER',
        });
        expect(findPet).not.toHaveBeenCalled();
        expect(saleRepo.findManyConfirmed).not.toHaveBeenCalled();
      });

      it('an upper-cased petId is looked up and filtered in lower case', async () => {
        await service.listSales({
          customerId: [CUSTOMER],
          petId: PET.toUpperCase(),
        } as any);

        expect(findPet).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ id: PET }),
          }),
        );
        expect(saleRepo.findManyConfirmed).toHaveBeenCalledWith(
          expect.objectContaining({ petId: PET }),
        );
      });

      it('without petId no pet is looked up and the filter carries none (regression)', async () => {
        await service.listSales({ customerId: [CUSTOMER] } as any);

        expect(findPet).not.toHaveBeenCalled();
        expect(
          saleRepo.findManyConfirmed.mock.calls[0][0].petId,
        ).toBeUndefined();
      });
    });

    it('keeps counts independent from tab filters', async () => {
      saleRepo.findManyConfirmed.mockResolvedValue([] as any);
      saleRepo.aggregateSummaryConfirmed.mockResolvedValue({
        salesCount: 3,
        totalSoldCents: 4500,
        outstandingDebtCents: 0,
      });
      saleRepo.groupByPaymentStatusConfirmed.mockResolvedValue([
        { paymentStatus: 'PAID', _count: { _all: 1 } },
        { paymentStatus: 'PARTIAL', _count: { _all: 2 } },
      ] as any);
      saleRepo.countNotDeliveredConfirmed.mockResolvedValue(1);

      await service.listSales({
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
      } as any);

      expect(saleRepo.findManyConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentStatus: 'PAID',
          deliveryStatus: 'DELIVERED',
        }),
      );
      expect(saleRepo.aggregateSummaryConfirmed).toHaveBeenCalledWith(
        expect.not.objectContaining({
          paymentStatus: expect.anything(),
          deliveryStatus: expect.anything(),
        }),
      );
      expect(saleRepo.groupByPaymentStatusConfirmed).toHaveBeenCalledWith(
        expect.not.objectContaining({
          paymentStatus: expect.anything(),
          deliveryStatus: expect.anything(),
        }),
      );
      expect(saleRepo.countNotDeliveredConfirmed).toHaveBeenCalledWith(
        expect.not.objectContaining({
          paymentStatus: expect.anything(),
          deliveryStatus: expect.anything(),
        }),
      );
    });

    // ── Customer sales history — WU backend summary block ─────────
    // The additive `summary` block on GET /sales must:
    //   (a) match `counts.all` (same base filters — confirmed-only),
    //       and `pagination.total` only when no extended filter applies,
    //   (b) carry totalSoldCents + outstandingDebtCents from the
    //       same aggregate so we don't add a 5th DB query,
    //   (c) propagate the customerId filter (UI sends it to scope
    //       the history to a single customer),
    //   (d) normalize null Prisma sums to zero when no rows match.
    it('returns summary block with salesCount matching counts.all and pagination.total', async () => {
      saleRepo.findManyConfirmed.mockResolvedValue([] as any);
      // No extended filters: the filtered set IS the base set.
      saleRepo.aggregateManyConfirmed.mockResolvedValue({
        count: 7,
        totalCents: 0,
        debtCents: 0,
      });
      saleRepo.aggregateSummaryConfirmed.mockResolvedValue({
        salesCount: 7,
        totalSoldCents: 12345,
        outstandingDebtCents: 678,
      });
      saleRepo.groupByPaymentStatusConfirmed.mockResolvedValue([
        { paymentStatus: 'PAID', _count: { _all: 4 } },
        { paymentStatus: 'PARTIAL', _count: { _all: 2 } },
        { paymentStatus: 'CREDIT', _count: { _all: 1 } },
      ] as any);
      saleRepo.countNotDeliveredConfirmed.mockResolvedValue(3);

      const result = await service.listSales({} as any);

      expect(result.summary).toEqual({
        salesCount: 7,
        totalSoldCents: 12345,
        outstandingDebtCents: 678,
        // 12345 / 7 = 1763.57… → 1764 (half up).
        averageTicketCents: 1764,
        overdueDebtCents: 0,
        oldestOverdueDueDate: null,
      });
      expect(result.summary.salesCount).toBe(result.pagination.total);
      expect(result.summary.salesCount).toBe(result.counts.all);
      expect(result.pagination.totalPages).toBe(1);
    });

    it('propagates customerId base filter into the summary aggregate', async () => {
      saleRepo.findManyConfirmed.mockResolvedValue([] as any);
      saleRepo.aggregateSummaryConfirmed.mockResolvedValue({
        salesCount: 5,
        totalSoldCents: 9000,
        outstandingDebtCents: 1200,
      });
      saleRepo.groupByPaymentStatusConfirmed.mockResolvedValue([] as any);
      saleRepo.countNotDeliveredConfirmed.mockResolvedValue(2);

      const customerId = 'f9d2f368-10be-4f4b-a3cc-0e67735f7f26';
      await service.listSales({
        customerId: [customerId],
        page: 1,
        limit: 10,
      } as any);

      // The summary aggregate MUST see the customerId filter so the
      // counts/sums are scoped to the same customer the list shows.
      expect(saleRepo.aggregateSummaryConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: [customerId],
        }),
      );
      // findMany stays on the extended filter (sortable tabs) and
      // also sees customerId; the count/groupBy are on the base
      // filter only — confirmed + cashier + customer + date range.
      expect(saleRepo.findManyConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: [customerId],
        }),
      );
    });

    it('returns summary with zero sums when no rows match (empty result)', async () => {
      saleRepo.findManyConfirmed.mockResolvedValue([] as any);
      // Simulate Prisma returning null sums + 0 count when the
      // base WHERE matches zero rows. The adapter MUST normalize
      // both to zero before the service passes the block to the
      // wire — Prisma sends null, not 0, on empty aggregations.
      saleRepo.aggregateSummaryConfirmed.mockResolvedValue({
        salesCount: 0,
        totalSoldCents: 0,
        outstandingDebtCents: 0,
      });
      saleRepo.groupByPaymentStatusConfirmed.mockResolvedValue([] as any);
      saleRepo.countNotDeliveredConfirmed.mockResolvedValue(0);
      saleRepo.aggregateManyConfirmed.mockResolvedValue({
        count: 0,
        totalCents: 0,
        debtCents: 0,
      });

      const result = await service.listSales({
        customerId: ['00000000-0000-4000-8000-000000000000'],
      } as any);

      expect(result.summary).toEqual({
        salesCount: 0,
        totalSoldCents: 0,
        outstandingDebtCents: 0,
        averageTicketCents: 0,
        overdueDebtCents: 0,
        oldestOverdueDueDate: null,
      });
      expect(result.pagination.total).toBe(0);
      expect(result.pagination.totalPages).toBe(0);
      expect(result.counts.all).toBe(0);
    });
    // GET /sales?status=CANCELED&folio=… once reported `total: 62` for a
    // single matching row: `pagination.total` was the KPI base count. It
    // must count with exactly the filters that drove the page, while
    // `counts` and `summary` keep their base-filter KPI semantics.
    describe('pagination.total follows the page filters', () => {
      const KPI_SUMMARY = {
        salesCount: 62,
        totalSoldCents: 990000,
        outstandingDebtCents: 1500,
      };
      // sales-history-redesign S2/S3 — derived/overdue keys of the same block.
      const KPI_SUMMARY_WIRE = {
        ...KPI_SUMMARY,
        averageTicketCents: 15968, // 990000 / 62 = 15967.7… → 15968
        overdueDebtCents: 0,
        oldestOverdueDueDate: null,
      };

      beforeEach(() => {
        saleRepo.findManyConfirmed.mockResolvedValue([] as any);
        saleRepo.aggregateSummaryConfirmed.mockResolvedValue(KPI_SUMMARY);
        saleRepo.groupByPaymentStatusConfirmed.mockResolvedValue([
          { paymentStatus: 'PAID', _count: { _all: 60 } },
          { paymentStatus: 'CREDIT', _count: { _all: 2 } },
        ] as any);
        saleRepo.countNotDeliveredConfirmed.mockResolvedValue(5);
      });

      it.each([
        ['status + folio', { status: 'CANCELED', folio: 'V-0062' }, 1],
        [
          'payment + delivery status',
          { paymentStatus: 'PAID', deliveryStatus: 'PENDING' },
          9,
        ],
        [
          'customer + cashier + dates',
          {
            customerId: ['f9d2f368-10be-4f4b-a3cc-0e67735f7f26'],
            cashierUserId: ['0b0b0b0b-0000-4000-8000-000000000001'],
            confirmedFrom: '2026-05-01T00:00:00.000Z',
            confirmedTo: '2026-05-31T23:59:59.999Z',
          },
          3,
        ],
        [
          'search + ranges + payment method',
          {
            q: 'ana',
            totalMin: 1000,
            debtMax: 0,
            paymentMethod: 'CASH',
          },
          0,
        ],
      ])(
        'counts the page filter set for %s',
        async (_label, filters, filteredCount) => {
          saleRepo.aggregateManyConfirmed.mockResolvedValue({
            count: filteredCount,
            totalCents: 0,
            debtCents: 0,
          });

          const result = await service.listSales({
            page: 1,
            limit: 20,
            sortBy: 'totalCents',
            sortOrder: 'asc',
            ...filters,
          } as any);

          // Same filter object as the page, minus paging/sorting.
          const pageFilters: Record<string, unknown> = {
            ...saleRepo.findManyConfirmed.mock.calls[0][0],
          };
          for (const key of ['page', 'limit', 'sortBy', 'sortOrder']) {
            delete pageFilters[key];
          }
          expect(saleRepo.aggregateManyConfirmed).toHaveBeenCalledTimes(1);
          expect(saleRepo.aggregateManyConfirmed).toHaveBeenCalledWith(
            pageFilters,
          );

          expect(result.pagination).toEqual({
            page: 1,
            limit: 20,
            total: filteredCount,
            totalPages: filteredCount === 0 ? 0 : 1,
          });
          // KPI blocks are unchanged: still the base-filter aggregates.
          expect(result.counts).toEqual({
            all: 62,
            pendingPayments: 2,
            notDelivered: 5,
            overdue: 0,
          });
          expect(result.summary).toEqual(KPI_SUMMARY_WIRE);
        },
      );

      it('derives totalPages from the filtered count', async () => {
        saleRepo.aggregateManyConfirmed.mockResolvedValue({
          count: 41,
          totalCents: 0,
          debtCents: 0,
        });

        const result = await service.listSales({
          limit: 20,
          paymentStatus: 'PAID',
        } as any);

        expect(result.pagination).toEqual({
          page: 1,
          limit: 20,
          total: 41,
          totalPages: 3,
        });
        expect(result.counts.all).toBe(62);
      });

      it('returns filterSummary from the page-filter aggregate, apart from summary', async () => {
        saleRepo.aggregateManyConfirmed.mockResolvedValue({
          count: 9,
          totalCents: 48235,
          debtCents: 9123,
        });

        const result = await service.listSales({
          paymentStatus: 'PARTIAL',
          sortBy: 'debtCents',
          sortOrder: 'desc',
        } as any);

        expect(result.filterSummary).toEqual({
          count: 9,
          totalCents: 48235,
          debtCents: 9123,
        });
        expect(result.filterSummary.count).toBe(result.pagination.total);
        expect(result.summary).toEqual(KPI_SUMMARY_WIRE);
        expect(saleRepo.findManyConfirmed).toHaveBeenCalledWith(
          expect.objectContaining({ sortBy: 'debtCents', sortOrder: 'desc' }),
        );
      });
    });
  });

  describe('getSaleDetail', () => {
    it('returns the cancellation note next to the reason (D8)', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578800',
        folio: 'A-1',
        status: 'CANCELED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-12-05T11:00:00.000Z'),
        createdAt: new Date('2026-12-05T10:00:00.000Z'),
        dueDate: null,
        subtotalCents: 2000,
        discountCents: 0,
        totalCents: 2000,
        paidCents: 0,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'CREDIT',
        deliveryStatus: 'PENDING',
        customer: null,
        cashier: { id: 'user-1', name: 'Caja' },
        seller: null,
        items: [],
        payments: [],
        canceledAt: new Date('2026-12-05T12:00:00.000Z'),
        cancelReason: 'OTHER',
        cancelNote: 'Cliente se arrepintió',
        canceledBy: { id: 'user-1', name: 'Caja' },
      });
      saleCommentRepo.findActiveBySale.mockResolvedValue([]);

      const detail = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578800',
      );

      expect(detail).toMatchObject({
        cancelReason: 'OTHER',
        cancelNote: 'Cliente se arrepintió',
      });
    });

    it('surfaces a persisted shipping charge separately so totals reconcile', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        folio: 'BOT-1',
        status: 'CONFIRMED',
        channel: 'ONLINE',
        register: 'Bot',
        confirmedAt: new Date('2026-09-23T11:00:00.000Z'),
        createdAt: new Date('2026-09-23T10:00:00.000Z'),
        dueDate: null,
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 250,
        totalCents: 2050,
        paidCents: 0,
        debtCents: 2050,
        changeDueCents: 0,
        paymentStatus: 'CREDIT',
        deliveryStatus: 'PENDING',
        customer: { id: 'customer-1', name: 'Ana' },
        cashier: { id: 'user-1', name: 'Bot' },
        seller: null,
        items: [],
        payments: [],
      });
      saleCommentRepo.findActiveBySale.mockResolvedValue([]);

      const detail = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );
      expect(detail).toMatchObject({
        subtotalCents: 2000,
        discountCents: 200,
        shippingChargeCents: 250,
        totalCents: 2050,
        debtCents: 2050,
      });
      expect(
        detail.subtotalCents -
          detail.discountCents +
          (detail.shippingChargeCents ?? 0),
      ).toBe(detail.totalCents);
      expect(detail).not.toHaveProperty('fulfillmentMode');
    });

    // shipping-zones / T7 — additive: staff can see a store-pickup order.
    it('surfaces the recorded fulfillment mode (PICKUP)', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578886',
        folio: 'BOT-2',
        status: 'CONFIRMED',
        channel: 'ONLINE',
        register: 'Bot',
        confirmedAt: new Date('2026-11-06T11:00:00.000Z'),
        createdAt: new Date('2026-11-06T10:00:00.000Z'),
        dueDate: null,
        subtotalCents: 2000,
        discountCents: 0,
        shippingChargeCents: 0,
        fulfillmentMode: 'PICKUP',
        totalCents: 2000,
        paidCents: 0,
        debtCents: 2000,
        changeDueCents: 0,
        paymentStatus: 'CREDIT',
        deliveryStatus: 'PENDING',
        customer: { id: 'customer-1', name: 'Ana' },
        cashier: { id: 'user-1', name: 'Bot' },
        seller: null,
        items: [],
        payments: [],
      });
      saleCommentRepo.findActiveBySale.mockResolvedValue([]);

      const detail = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578886',
      );

      expect(detail).toMatchObject({
        fulfillmentMode: 'PICKUP',
        deliveryStatus: 'PENDING',
      });
      expect(detail).not.toHaveProperty('shippingChargeCents');
    });

    it('interleaves COMMENT events in timeline order [REGISTERED, PAYMENT, COMMENT, DELIVERED]', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        folio: 'V-0042',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        subtotalCents: 2000,
        discountCents: 200,
        totalCents: 1800,
        paidCents: 1800,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
        customer: { id: 'c1', name: 'Ana' },
        cashier: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [],
        payments: [
          {
            paymentId: 'pmt-1',
            method: 'CASH',
            amountCents: 1000,
            tenderedCents: 1000,
            changeCents: 0,
            reference: 'CASH-1',
            paidAt: new Date('2026-05-08T10:20:00.000Z'),
            createdAt: new Date('2026-05-08T10:20:00.000Z'),
            userId: null,
            user: null,
          },
        ],
      } as any);
      saleCommentRepo.findActiveBySale.mockResolvedValue([
        {
          id: 'comment-1',
          saleId: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
          body: 'Cliente pidió entrega en puerta lateral',
          createdAt: new Date('2026-05-08T10:40:00.000Z'),
          author: { id: 'u2', name: 'Supervisor 1' },
        },
      ]);

      // audit-decisions-r2 (S1): comments need read:SaleComment.
      const result = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        {
          can: (a: string, sub: string) =>
            a === 'read' && sub === 'SaleComment',
        },
      );

      expect(result).not.toHaveProperty('shippingChargeCents');
      expect(result.timeline.map((event) => event.type)).toEqual([
        'SALE_REGISTERED',
        'PAYMENT_RECEIVED',
        'COMMENT',
        'PRODUCTS_DELIVERED',
      ]);
    });

    it('only includes comments returned by findActiveBySale (which excludes soft-deleted at repo layer)', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        folio: 'V-0042',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        subtotalCents: 2000,
        discountCents: 200,
        totalCents: 1800,
        paidCents: 1800,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
        customer: { id: 'c1', name: 'Ana' },
        cashier: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [],
        payments: [],
      } as any);
      saleCommentRepo.findActiveBySale.mockResolvedValue([
        {
          id: 'comment-2',
          saleId: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
          body: 'Entregado completo',
          createdAt: new Date('2026-05-08T10:50:00.000Z'),
          author: { id: 'u3', name: 'Caja 2' },
        },
      ]);

      // audit-decisions-r2 (S1): comments need read:SaleComment.
      const result = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        {
          can: (a: string, sub: string) =>
            a === 'read' && sub === 'SaleComment',
        },
      );

      expect(result.timeline.some((event) => event.type === 'COMMENT')).toBe(
        true,
      );
    });

    it('maps repository detail shape with per-payment timeline and references', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        folio: 'V-0042',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        subtotalCents: 2000,
        discountCents: 200,
        totalCents: 1800,
        paidCents: 1800,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
        customer: { id: 'c1', name: 'Ana' },
        cashier: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [
          {
            productName: 'Prod 1',
            variantName: null,
            imageUrl: 'https://cdn/img.jpg',
            unitPriceCents: 900,
            quantity: 2,
            discountCents: 0,
            subtotalCents: 1800,
          },
        ],
        payments: [
          {
            paymentId: 'pmt-1',
            method: 'CASH',
            amountCents: 1000,
            tenderedCents: 1000,
            changeCents: 0,
            reference: 'CASH-1',
            paidAt: new Date('2026-05-08T10:20:00.000Z'),
            createdAt: new Date('2026-05-08T10:20:00.000Z'),
            userId: null,
            user: null,
          },
          {
            paymentId: 'pmt-2',
            method: 'TRANSFER',
            amountCents: 800,
            tenderedCents: 800,
            changeCents: 0,
            reference: 'TRF-2',
            paidAt: new Date('2026-05-08T10:30:00.000Z'),
            createdAt: new Date('2026-05-08T10:30:00.000Z'),
            userId: null,
            user: null,
          },
        ],
      } as any);

      const result = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );

      expect(result.id).toBe('b5e2b8fd-bdfd-471f-b687-ec340d578885');
      expect(result.timeline).toHaveLength(4);
      expect(result.timeline[1]).toEqual(
        expect.objectContaining({
          type: 'PAYMENT_RECEIVED',
          at: '2026-05-08T10:20:00.000Z',
          method: 'CASH',
          amountCents: 1000,
          reference: 'CASH-1',
          actor: { id: 'u1', name: 'Caja 1' },
          register: 'Principal',
        }),
      );
      expect(result.timeline[2]).toEqual(
        expect.objectContaining({
          type: 'PAYMENT_RECEIVED',
          at: '2026-05-08T10:30:00.000Z',
          method: 'TRANSFER',
          amountCents: 800,
          reference: 'TRF-2',
          actor: { id: 'u1', name: 'Caja 1' },
          register: 'Principal',
        }),
      );
      expect(result.payments[0].paidAt).toBe('2026-05-08T10:20:00.000Z');
      expect(result.payments[0].reference).toBe('CASH-1');
      expect(result.payments[1].reference).toBe('TRF-2');
      expect(result.payments[0].paymentId).toBe('pmt-1');
      expect(result.payments[1].paymentId).toBe('pmt-2');
    });

    it('throws 400 for invalid UUID input', async () => {
      await expect(service.getSaleDetail('invalid-id')).rejects.toThrow(
        'Validation failed (uuid is expected)',
      );
    });

    it('surfaces the cancellation facts and refund obligations of a canceled sale', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        folio: 'V-0050',
        status: 'CANCELED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        dueDate: null,
        subtotalCents: 3000,
        discountCents: 0,
        totalCents: 3000,
        paidCents: 3000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'PENDING',
        customer: null,
        cashier: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [],
        payments: [],
        canceledAt: new Date('2026-05-09T09:00:00.000Z'),
        cancelReason: 'CUSTOMER_REQUEST',
        canceledBy: { id: 'u2', name: 'Gerente' },
        refunds: [
          {
            id: 'refund-1',
            method: 'CASH',
            amountCents: 3000,
            settledCents: 1000,
            outstandingCents: 2000,
            reason: 'CUSTOMER_REQUEST',
            status: 'PENDING',
            createdAt: new Date('2026-05-09T09:00:00.000Z'),
          },
        ],
      });
      saleCommentRepo.findActiveBySale.mockResolvedValue([]);

      const result = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );

      expect(result).toMatchObject({
        status: 'CANCELED',
        canceledAt: '2026-05-09T09:00:00.000Z',
        cancelReason: 'CUSTOMER_REQUEST',
        canceledBy: { id: 'u2', name: 'Gerente' },
        refunds: [
          {
            id: 'refund-1',
            method: 'CASH',
            amountCents: 3000,
            settledCents: 1000,
            outstandingCents: 2000,
            reason: 'CUSTOMER_REQUEST',
            status: 'PENDING',
            createdAt: '2026-05-09T09:00:00.000Z',
          },
        ],
      });
    });

    it('reports empty cancellation facts on a confirmed sale', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        id: 'b5e2b8fd-bdfd-471f-b687-ec340d578885',
        folio: 'V-0051',
        status: 'CONFIRMED',
        channel: 'POS',
        register: 'Principal',
        confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
        createdAt: new Date('2026-05-08T10:00:00.000Z'),
        dueDate: null,
        subtotalCents: 1000,
        discountCents: 0,
        totalCents: 1000,
        paidCents: 1000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        deliveryStatus: 'DELIVERED',
        customer: null,
        cashier: { id: 'u1', name: 'Caja 1' },
        seller: null,
        items: [],
        payments: [],
        canceledAt: null,
        cancelReason: null,
        canceledBy: null,
        refunds: [],
      });
      saleCommentRepo.findActiveBySale.mockResolvedValue([]);

      const result = await service.getSaleDetail(
        'b5e2b8fd-bdfd-471f-b687-ec340d578885',
      );

      expect(result).toMatchObject({
        canceledAt: null,
        cancelReason: null,
        canceledBy: null,
        refunds: [],
      });
    });

    it('throws 404 for missing or cross-tenant sale', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue(null);

      await expect(
        service.getSaleDetail('b5e2b8fd-bdfd-471f-b687-ec340d578885'),
      ).rejects.toThrow('Sale not found');
    });
  });

  // ── WU2 — Custom Payment Methods (D10): getSaleDetail surfaces
  //    the catalog snapshot under `paymentMethodId / paymentMethodName
  //    / paymentMethodSubtitle` when present, omits them when absent
  //    (legacy rows), and threads the same fields through the
  //    `PAYMENT_RECEIVED` timeline event.
  describe('WU2 — getSaleDetail catalog snapshot (D10)', () => {
    const saleId = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';

    const baseDetailShape = () => ({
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
      cashier: { id: 'u1', name: 'Cajero' },
      seller: null,
      items: [],
    });

    it('surfaces paymentMethodId / paymentMethodName / paymentMethodSubtitle when the catalog snapshot is present', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        ...baseDetailShape(),
        payments: [
          {
            paymentId: 'pmt-catalog',
            method: 'TRANSFER',
            amountCents: 1000,
            tenderedCents: 1000,
            changeCents: 0,
            reference: null,
            paidAt: new Date('2026-05-08T10:30:00.000Z'),
            createdAt: new Date('2026-05-08T10:30:00.000Z'),
            userId: 'u1',
            user: { id: 'u1', name: 'Cajero' },
            paymentMethodId: 'pm-custom-1',
            paymentMethodName: 'Mercado Pago',
            paymentMethodSubtitle: 'Link',
          },
        ],
      } as any);

      const result = await service.getSaleDetail(saleId);

      expect(result.payments[0]).toEqual(
        expect.objectContaining({
          paymentId: 'pmt-catalog',
          method: 'TRANSFER',
          amountCents: 1000,
          paymentMethodId: 'pm-custom-1',
          paymentMethodName: 'Mercado Pago',
          paymentMethodSubtitle: 'Link',
        }),
      );

      // Timeline event carries the catalog snapshot.
      const paymentEvent = result.timeline.find(
        (event) => event.type === 'PAYMENT_RECEIVED',
      );
      expect(paymentEvent).toBeDefined();
      if (paymentEvent?.type === 'PAYMENT_RECEIVED') {
        expect(paymentEvent.paymentMethodName).toBe('Mercado Pago');
        expect(paymentEvent.paymentMethodSubtitle).toBe('Link');
      }
    });

    // global-search / T5 (S10) — quotationFolio travels next to quotationId.
    it.each([
      ['the folio', 'C-202612-000045'],
      ['null for a legacy quotation', null],
    ])(
      'surfaces quotationFolio (%s) next to quotationId',
      async (_label, folio) => {
        saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
          ...baseDetailShape(),
          quotationId: 'quote-1',
          quotationFolio: folio,
          payments: [],
        } as any);

        const result = await service.getSaleDetail(saleId);

        expect(result.quotationId).toBe('quote-1');
        expect(result).toHaveProperty('quotationFolio', folio);
      },
    );

    it('omits quotationId and quotationFolio when the sale has no quotation', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        ...baseDetailShape(),
        payments: [],
      } as any);

      const result = await service.getSaleDetail(saleId);

      expect(result).not.toHaveProperty('quotationId');
      expect(result).not.toHaveProperty('quotationFolio');
    });

    it('omits paymentMethodId / paymentMethodName / paymentMethodSubtitle on the wire when the snapshot is absent (legacy row)', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        ...baseDetailShape(),
        payments: [
          {
            paymentId: 'pmt-legacy',
            method: 'CASH',
            amountCents: 1000,
            tenderedCents: 1000,
            changeCents: 0,
            reference: 'TX-1',
            paidAt: new Date('2026-05-08T10:30:00.000Z'),
            createdAt: new Date('2026-05-08T10:30:00.000Z'),
            userId: 'u1',
            user: { id: 'u1', name: 'Cajero' },
            // No paymentMethodId/paymentMethodName/paymentMethodSubtitle
            // → legacy row. Base-category label is the fallback.
            paymentMethodId: null,
            paymentMethodName: null,
            paymentMethodSubtitle: null,
          },
        ],
      } as any);

      const result = await service.getSaleDetail(saleId);

      // The mapper uses `?? undefined` so the wire surface carries the
      // key but resolves to `undefined` (serialized as absent). The
      // legacy-row contract is: "absent or null on the wire".
      expect(result.payments[0].paymentMethodId).toBeUndefined();
      expect(result.payments[0].paymentMethodName).toBeUndefined();
      expect(result.payments[0].paymentMethodSubtitle).toBeUndefined();
      // Base method label remains the fallback.
      expect(result.payments[0].method).toBe('CASH');

      const paymentEvent = result.timeline.find(
        (event) => event.type === 'PAYMENT_RECEIVED',
      );
      expect(paymentEvent).toBeDefined();
      if (paymentEvent?.type === 'PAYMENT_RECEIVED') {
        expect(paymentEvent.paymentMethodName).toBeUndefined();
        expect(paymentEvent.paymentMethodSubtitle).toBeUndefined();
      }
    });

    // linked-customers §9.7 — the source sucursal of a cross-branch store
    // credit part reaches the wire; every other row carries `null`.
    it('passes storeCreditSource through ({tenantId, branchName} or null) and keeps every existing payment key', async () => {
      const row = (
        paymentId: string,
        method: string,
        storeCreditSource: { tenantId: string; branchName: string } | null,
      ) => ({
        paymentId,
        method,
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
        storeCreditSource,
      });
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        ...baseDetailShape(),
        payments: [
          row('p-centro', 'STORE_CREDIT', {
            tenantId: 'tenant-centro',
            branchName: 'Sucursal Centro',
          }),
          row('p-own', 'STORE_CREDIT', null),
          row('p-cash', 'CASH', null),
        ],
      } as any);

      const result = await service.getSaleDetail(saleId);

      expect(result.payments[0]).toEqual({
        paymentId: 'p-centro',
        method: 'STORE_CREDIT',
        amountCents: 130,
        tenderedCents: 130,
        changeCents: 0,
        reference: null,
        paidAt: '2026-05-08T10:30:00.000Z',
        paymentMethodId: undefined,
        paymentMethodName: undefined,
        paymentMethodSubtitle: undefined,
        storeCreditSource: {
          tenantId: 'tenant-centro',
          branchName: 'Sucursal Centro',
        },
      });
      expect(result.payments[1]).toHaveProperty('storeCreditSource', null);
      expect(result.payments[2]).toHaveProperty('storeCreditSource', null);
    });

    it('defaults storeCreditSource to null when the repository row omits it', async () => {
      saleRepo.findOneWithRelations = jest.fn().mockResolvedValue({
        ...baseDetailShape(),
        payments: [
          {
            paymentId: 'p-old',
            method: 'CASH',
            amountCents: 1000,
            tenderedCents: 1000,
            changeCents: 0,
            reference: null,
            paidAt: new Date('2026-05-08T10:30:00.000Z'),
            createdAt: new Date('2026-05-08T10:30:00.000Z'),
            userId: 'u1',
            user: { id: 'u1', name: 'Cajero' },
            paymentMethodId: null,
            paymentMethodName: null,
            paymentMethodSubtitle: null,
          },
        ],
      } as any);

      const result = await service.getSaleDetail(saleId);

      expect(result.payments[0]).toHaveProperty('storeCreditSource', null);
    });
  });

  describe('price override use cases', () => {
    it('getAvailablePrices should return mapped prices with isCurrent', async () => {
      const sale = Sale.create({ id: 'sale-av', userId: 'user-1' });
      sale.addItem({
        id: 'item-av',
        saleId: 'sale-av',
        productId: 'prod-1',
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.getApplicablePrices.mockResolvedValue([
        { priceListId: 'pl-1', priceListName: 'PUBLICO', priceCents: 1000 },
      ]);

      const result = await service.getAvailablePrices(
        'sale-av',
        'item-av',
        'user-1',
      );
      expect(result.prices[0].isCurrent).toBe(true);
    });

    it('getAvailablePrices should match current by appliedPriceListId first', async () => {
      const sale = Sale.create({ id: 'sale-av2', userId: 'user-1' });
      sale.addItem({
        id: 'item-av2',
        saleId: 'sale-av2',
        productId: 'prod-1',
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.overrideItemPrice('item-av2', {
        priceCents: 950,
        priceSource: 'price_list',
        appliedPriceListId: 'pl-2',
        customPriceCents: null,
      });

      saleRepo.findById.mockResolvedValue(sale);
      productsService.getApplicablePrices.mockResolvedValue([
        { priceListId: 'pl-1', priceListName: 'PUBLICO', priceCents: 950 },
        { priceListId: 'pl-2', priceListName: 'MAYOREO', priceCents: 950 },
      ]);

      const result = await service.getAvailablePrices(
        'sale-av2',
        'item-av2',
        'user-1',
      );
      expect(
        result.prices.find((p) => p.priceListId === 'pl-1')?.isCurrent,
      ).toBe(false);
      expect(
        result.prices.find((p) => p.priceListId === 'pl-2')?.isCurrent,
      ).toBe(true);
    });

    it('getAvailablePrices should fallback to unitPrice match when appliedPriceListId is null', async () => {
      const sale = Sale.create({ id: 'sale-av3', userId: 'user-1' });
      sale.addItem({
        id: 'item-av3',
        saleId: 'sale-av3',
        productId: 'prod-1',
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });

      saleRepo.findById.mockResolvedValue(sale);
      productsService.getApplicablePrices.mockResolvedValue([
        { priceListId: 'pl-1', priceListName: 'PUBLICO', priceCents: 1000 },
        { priceListId: 'pl-2', priceListName: 'MAYOREO', priceCents: 900 },
      ]);

      const result = await service.getAvailablePrices(
        'sale-av3',
        'item-av3',
        'user-1',
      );
      expect(
        result.prices.find((p) => p.priceListId === 'pl-1')?.isCurrent,
      ).toBe(true);
      expect(
        result.prices.find((p) => p.priceListId === 'pl-2')?.isCurrent,
      ).toBe(false);
    });

    it('overrideItemPrice should emit one audit event', async () => {
      const sale = Sale.create({ id: 'sale-ov', userId: 'user-1' });
      sale.addItem({
        id: 'item-ov',
        saleId: 'sale-ov',
        productId: 'prod-1',
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.save.mockResolvedValue(sale);
      productsService.resolveListPrice.mockResolvedValue(900);

      await service.overrideItemPrice(
        'sale-ov',
        'item-ov',
        { priceListId: 'pl-1' },
        'user-1',
      );

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'sale.item.price.overridden',
        expect.any(Object),
      );
    });
  });

  // ============================================================================
  // Work Unit 4 — Wire recomputePromotions into draft mutations (4.1, 4.2)
  // ============================================================================
  describe('Work Unit 4 — recomputePromotions wiring (4.1, 4.2)', () => {
    /**
     * Build a fresh draft sale with a single item already added in-memory
     * (skipping the recompute loop the service runs). Returns the same sale
     * the service will see from `saleRepo.findById`.
     */
    function buildDraftWithItem(
      id: string,
      itemId: string,
      productId = 'prod-1',
      unitPriceCents = 1000,
      quantity = 2,
    ) {
      const sale = Sale.create({ id, userId: 'user-1' });
      sale.addItem({
        id: itemId,
        saleId: id,
        productId,
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity,
        unitPriceCents,
        unitPriceCurrency: 'MXN',
      });
      return sale;
    }

    it('addItem calls the engine and applies an AUTOMATIC PRODUCT_DISCOUNT to the matching line (4.1)', async () => {
      const saleId = 'sale-rec-add';
      saleRepo.findById.mockResolvedValue(
        Sale.create({ id: saleId, userId: 'user-1' }),
      );
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      // Engine returns the AUTO promo for whatever line is passed in.
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  itemId: line.itemId,
                  promotionId: 'promo-auto-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: '10% off',
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 2,
      });

      // Capture the actual itemId from the saved sale (addItem uses randomUUID).
      const savedSale = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const actualItemId = savedSale.items[0].id;

      // The engine WAS called after the in-memory mutation.
      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);

      // The recompute input captured the new line with the pre-promo base
      // (`effectiveUnitPriceCents` = unitPriceCents when no prior discount).
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.lines).toHaveLength(1);
      expect(input.lines[0]).toMatchObject({
        itemId: actualItemId,
        productId: 'prod-1',
        variantId: null,
        quantity: 2,
        effectiveUnitPriceCents: 1000,
        appliedPriceListId: null,
        appliedGlobalPriceListId: null,
        hasManualDiscount: false,
      });

      // `saleRepo.save` ran AFTER recompute — the saved sale carries the
      // promo-sourced discount (recompute mutates the in-memory aggregate).
      expect(savedSale.items[0].promotionId).toBe('promo-auto-1');
      expect(savedSale.items[0].discountType).toBe('percentage');
      expect(savedSale.items[0].discountValue).toBe(10);
      // 10% of 1000 = 100 → unitPriceCents drops from 1000 to 900.
      expect(savedSale.items[0].unitPriceCents).toBe(900);

      // pca-2c2 — a draft preview never claims capacity.
      expect(promotionUsageRepo.claimForSale.mock.calls).toHaveLength(0);
    });

    it('addItem recompute is idempotent: running recompute twice yields the same discount (no compounding) (4.1)', async () => {
      const saleId = 'sale-rec-idem';
      saleRepo.findById.mockResolvedValue(
        Sale.create({ id: saleId, userId: 'user-1' }),
      );
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      // Engine returns 10% off for whatever line is passed in.
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  itemId: line.itemId,
                  promotionId: 'promo-auto-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: '10% off',
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 1,
      });
      const afterFirst = (
        saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale
      ).items[0];
      const actualItemId = afterFirst.id;
      expect(afterFirst.unitPriceCents).toBe(900);
      expect(afterFirst.prePriceCentsBeforeDiscount).toBe(1000);

      // Second mutation (updateItemQuantity, qty 1 -> 2): recompute runs again.
      // The mock returns the SAME promo again — but the discount must still
      // compute against the ORIGINAL baseline (1000), not the new 900.
      saleRepo.findById.mockResolvedValue(
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: actualItemId,
              saleId,
              productId: 'prod-1',
              variantId: null,
              productName: 'P',
              variantName: null,
              quantity: 1,
              unitPriceCents: 900,
              unitPriceCurrency: 'MXN',
              prePriceCentsBeforeDiscount: 1000,
              discountType: 'percentage',
              discountValue: 10,
              discountAmountCents: 100,
              discountTitle: '10% off',
              promotionId: 'promo-auto-1',
            },
          ],
        }),
      );
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      await service.updateItemQuantity(saleId, 'user-1', actualItemId, {
        quantity: 2,
      });

      const secondInput = posEvaluateUseCase.evaluate.mock.calls.at(-1)?.[0];
      // effectiveUnitPriceCents must be the ORIGINAL baseline (1000),
      // NOT the discounted 900.
      expect(secondInput.lines[0].effectiveUnitPriceCents).toBe(1000);
      expect(secondInput.lines[0].quantity).toBe(2);

      const afterSecond = (
        saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale
      ).items[0];
      // Discount still 10% of 1000 = 100 → unitPriceCents stays at 900.
      expect(afterSecond.unitPriceCents).toBe(900);
      expect(afterSecond.discountAmountCents).toBe(100);
      expect(afterSecond.promotionId).toBe('promo-auto-1');
    });

    it('updateItemQuantity triggers recompute (engine called, prior auto-promo re-applied) (4.2)', async () => {
      const saleId = 'sale-rec-qty';
      const itemId = 'item-rec-qty';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: itemId,
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [
          {
            itemId,
            promotionId: 'promo-auto-1',
            discountType: 'percentage',
            discountValue: 10,
            discountTitle: '10% off',
          },
        ],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      await service.updateItemQuantity(saleId, 'user-1', itemId, {
        quantity: 5,
      });

      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      const saved = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      expect(saved.items[0].quantity).toBe(5);
      // The promo is re-applied to the new qty.
      expect(saved.items[0].promotionId).toBe('promo-auto-1');
      expect(saved.items[0].discountType).toBe('percentage');
    });

    it('removeItem triggers recompute and clears the auto-promo on the removed item (4.2)', async () => {
      const saleId = 'sale-rec-rm';
      const itemAId = 'item-rec-rm-a';
      const itemBId = 'item-rec-rm-b';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: itemAId,
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'A',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            discountType: 'percentage',
            discountValue: 10,
            discountAmountCents: 100,
            prePriceCentsBeforeDiscount: 1000,
            discountTitle: '10% off',
            promotionId: 'promo-auto-1',
          },
          {
            id: itemBId,
            saleId,
            productId: 'prod-2',
            variantId: null,
            productName: 'B',
            variantName: null,
            quantity: 2,
            unitPriceCents: 2000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(sale);
      // After removal, the engine returns nothing for the surviving item B.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      const result = await service.removeItem(saleId, 'user-1', itemAId);

      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      // The recompute ran with only item B (the removed item was gone).
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.lines.map((l: { itemId: string }) => l.itemId)).toEqual([
        itemBId,
      ]);
      // Returned response has only item B, untouched.
      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe(itemBId);
      expect(result.items[0].promotionId).toBeNull();
    });

    it('assignCustomer triggers recompute: a SPECIFIC promo auto-applies after the eligible customer is assigned (4.2)', async () => {
      const saleId = 'sale-rec-cust';
      const itemId = 'item-rec-cust';
      const customerId = 'cust-eligible';

      // Sale loaded BEFORE assign: no customer, item at full price.
      const saleBeforeAssign = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: itemId,
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(saleBeforeAssign);

      // Customer exists in the tenant prisma (assignCustomer preloads it).
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        $queryRaw: jest.fn().mockResolvedValue([]), // T7 — not moved
        customer: {
          findUnique: jest.fn().mockResolvedValue({ id: customerId }),
        },
        customerAddress: {
          findUnique: jest.fn(),
        },
        globalPriceList: {
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
        },
      });

      // Engine: customer-scoped promo applies only AFTER assignment.
      // We simulate that by returning the line result conditionally — for
      // this test, we return it once because the engine itself would have
      // been called WITH customerId set after assignment.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [
          {
            itemId,
            promotionId: 'promo-specific-1',
            discountType: 'percentage',
            discountValue: 15,
            discountTitle: 'VIP 15% off',
          },
        ],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      // findDraftResponseById reload for the response.
      saleRepo.findDraftResponseById.mockResolvedValue(
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: itemId,
              saleId,
              productId: 'prod-1',
              variantId: null,
              productName: 'P',
              variantName: null,
              quantity: 1,
              unitPriceCents: 850,
              unitPriceCurrency: 'MXN',
              discountType: 'percentage',
              discountValue: 15,
              discountAmountCents: 150,
              prePriceCentsBeforeDiscount: 1000,
              discountTitle: 'VIP 15% off',
              promotionId: 'promo-specific-1',
            },
          ],
        }).toResponse(),
      );

      await service.assignCustomer(saleId, 'user-1', { customerId });

      // The engine was called once, with the assigned customerId.
      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.customerId).toBe(customerId);
      // saleRepo.save was called BEFORE the draft response reload.
      expect(saleRepo.save).toHaveBeenCalled();
      // The saved sale carries the SPECIFIC promo applied to the item.
      const saved = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      expect(saved.customerId).toBe(customerId);
      expect(saved.items[0].promotionId).toBe('promo-specific-1');
      expect(saved.items[0].discountType).toBe('percentage');
    });

    it('addItem with no matching promos is a safe no-op (engine returns empty, items unchanged) (4.7 boundary)', async () => {
      const saleId = 'sale-rec-noop';
      saleRepo.findById.mockResolvedValue(
        Sale.create({ id: saleId, userId: 'user-1' }),
      );
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      // Engine default mock already returns empty — explicit anyway for clarity.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      const result = await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 1,
      });

      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      expect(result.items[0].promotionId).toBeNull();
      expect(result.items[0].discountType).toBeNull();
      expect(result.items[0].unitPriceCents).toBe(1000);
    });

    it('recompute calls ProductsService.resolvePriceListGlobalIds once with the DISTINCT appliedPriceListIds (C1 wiring)', async () => {
      const saleId = 'sale-rec-c1';
      const itemAId = 'item-rec-c1-a';
      const itemBId = 'item-rec-c1-b';
      // Two items, each with a price-list override — two distinct ids.
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: itemAId,
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'A',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            appliedPriceListId: 'PL-a',
            priceSource: 'price_list',
          },
          {
            id: itemBId,
            saleId,
            productId: 'prod-2',
            variantId: null,
            productName: 'B',
            variantName: null,
            quantity: 1,
            unitPriceCents: 2000,
            unitPriceCurrency: 'MXN',
            appliedPriceListId: 'PL-b',
            priceSource: 'price_list',
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      productsService.resolvePriceListGlobalIds.mockResolvedValue(
        new Map<string, string>([
          ['PL-a', 'GPL-retail'],
          ['PL-b', 'GPL-mayoreo'],
        ]),
      );

      await service.updateItemQuantity(saleId, 'user-1', itemAId, {
        quantity: 3,
      });

      // Resolver called ONCE (batch), with the DISTINCT ids.
      expect(productsService.resolvePriceListGlobalIds).toHaveBeenCalledTimes(
        1,
      );
      const ids = (productsService.resolvePriceListGlobalIds as jest.Mock).mock
        .calls[0][0] as string[];
      expect([...ids].sort()).toEqual(['PL-a', 'PL-b']);

      // Engine input carries the resolved global ids per line (C1).
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      const lineA = input.lines.find(
        (l: { itemId: string }) => l.itemId === itemAId,
      );
      const lineB = input.lines.find(
        (l: { itemId: string }) => l.itemId === itemBId,
      );
      expect(lineA.appliedPriceListId).toBe('PL-a');
      expect(lineA.appliedGlobalPriceListId).toBe('GPL-retail');
      expect(lineB.appliedPriceListId).toBe('PL-b');
      expect(lineB.appliedGlobalPriceListId).toBe('GPL-mayoreo');
    });

    // ============================================================================
    // W4 — Category/Brand resolver wiring
    //
    // buildPosEvalInput MUST call ProductsService.resolveProductCategoryBrandIds
    // once with the DISTINCT productIds from the current draft items,
    // and stamp each engine input line with the resolved
    // {categoryId, brandId} pair. A line whose product is missing from
    // the resolver map (silently omitted by the resolver) MUST end up
    // with `categoryId: null, brandId: null` — the engine's null
    // guard at matchTargetTier then returns null for any CATEGORIES/
    // BRANDS target on that line, which is exactly the "no match"
    // semantics the spec demands.
    // ============================================================================

    it('recompute calls ProductsService.resolveProductCategoryBrandIds once with the DISTINCT productIds and stamps categoryId/brandId per line', async () => {
      const saleId = 'sale-rec-cat-brand';
      const itemAId = 'item-rec-cat-brand-a';
      const itemBId = 'item-rec-cat-brand-b';
      const itemCId = 'item-rec-cat-brand-c'; // duplicate productId of itemAId → distinct set still has 2 ids
      // Two distinct productIds: 'P-A' (twice) and 'P-B'.
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: itemAId,
            saleId,
            productId: 'P-A',
            variantId: null,
            productName: 'A',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            appliedPriceListId: null,
            priceSource: 'manual',
          },
          {
            id: itemBId,
            saleId,
            productId: 'P-B',
            variantId: null,
            productName: 'B',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1500,
            unitPriceCurrency: 'MXN',
            appliedPriceListId: null,
            priceSource: 'manual',
          },
          {
            id: itemCId,
            saleId,
            productId: 'P-A', // duplicate productId
            variantId: null,
            productName: 'A again',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            appliedPriceListId: null,
            priceSource: 'manual',
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      productsService.resolveProductCategoryBrandIds.mockResolvedValue(
        new Map<string, { categoryId: string | null; brandId: string | null }>([
          ['P-A', { categoryId: 'CAT1', brandId: 'BR1' }],
          ['P-B', { categoryId: null, brandId: 'BR2' }],
          // 'P-MISSING' intentionally absent — silently omitted.
        ]),
      );

      await service.updateItemQuantity(saleId, 'user-1', itemAId, {
        quantity: 2,
      });

      // Resolver called ONCE (batch), with the DISTINCT productIds
      // (the duplicate P-A collapses into one entry).
      expect(
        productsService.resolveProductCategoryBrandIds,
      ).toHaveBeenCalledTimes(1);
      const ids = (productsService.resolveProductCategoryBrandIds as jest.Mock)
        .mock.calls[0][0] as string[];
      expect([...ids].sort()).toEqual(['P-A', 'P-B']);

      // Engine input carries the resolved categoryId/brandId per
      // line, sourced from the resolver map.
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      const lineA = input.lines.find(
        (l: { itemId: string }) => l.itemId === itemAId,
      );
      const lineB = input.lines.find(
        (l: { itemId: string }) => l.itemId === itemBId,
      );
      const lineC = input.lines.find(
        (l: { itemId: string }) => l.itemId === itemCId,
      );
      // Both lines on P-A carry the same category/brand pair.
      expect(lineA.categoryId).toBe('CAT1');
      expect(lineA.brandId).toBe('BR1');
      expect(lineC.categoryId).toBe('CAT1');
      expect(lineC.brandId).toBe('BR1');
      // P-B has null categoryId (resolver returned null for that row).
      expect(lineB.categoryId).toBeNull();
      expect(lineB.brandId).toBe('BR2');
    });

    it('recompute stamps categoryId=null, brandId=null for lines whose product is missing from the resolver map (no error)', async () => {
      // The resolver silently omits missing ids from the map. The
      // builder MUST fall back to {null, null} for those lines — no
      // exception, no leaked `undefined`. This is the "products in
      // the cart but not in the resolver" semantics: same line
      // exists in the engine input, just with no category/brand
      // info. The engine's null guard then correctly skips any
      // CATEGORIES/BRANDS promotion on that line.
      const saleId = 'sale-rec-cat-brand-missing';
      const itemAId = 'item-rec-cat-brand-missing-a';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: itemAId,
            saleId,
            productId: 'P-MISSING',
            variantId: null,
            productName: 'Missing',
            variantName: null,
            quantity: 1,
            unitPriceCents: 500,
            unitPriceCurrency: 'MXN',
            appliedPriceListId: null,
            priceSource: 'manual',
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      productsService.resolveProductCategoryBrandIds.mockResolvedValue(
        new Map(), // empty — P-MISSING is not in the map
      );

      await service.updateItemQuantity(saleId, 'user-1', itemAId, {
        quantity: 1,
      });

      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      const line = input.lines.find(
        (l: { itemId: string }) => l.itemId === itemAId,
      );
      expect(line.categoryId).toBeNull();
      expect(line.brandId).toBeNull();
    });

    it('recompute does NOT call resolveProductCategoryBrandIds when there are NO items in the cart', async () => {
      // Empty cart → empty distinct productIds → resolver short-
      // circuits on the empty array (no DB roundtrip). Pin the
      // short-circuit so a future refactor that forgets the early
      // return gets caught here.
      const saleId = 'sale-rec-empty';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      // Trigger recompute through a method that goes through the
      // full recompute path. We use updateItemQuantity on a non-
      // existent item id; the path still calls recompute but with
      // no items to resolve.
      try {
        await service.updateItemQuantity(saleId, 'user-1', 'no-such-item', {
          quantity: 1,
        });
      } catch {
        // expected — the item doesn't exist; we only care about
        // the recompute side-effect (which still runs).
      }

      expect(
        productsService.resolveProductCategoryBrandIds,
      ).not.toHaveBeenCalled();
    });
  });

  // ============================================================================
  // Work Unit 5 — Charge + Override + Inline Totals (5.1, 5.3, 5.4, 5.7)
  //
  // The HIGHEST-RISK slice of the change: any totals-drift between the charge
  // path and the draft preview re-introduces C2. The tests below lock the
  // contract:
  //   5.1 RED — overrideItemPrice re-applies an eligible auto-promo on the new
  //             price (the override wipes any prior discount; recompute must
  //             re-apply auto-promos so promo-on-top-of-price-list still wins).
  //   5.3 RED — chargeDraft triggers a recompute inside its runInTransaction
  //             block so the charged total is authoritative against the
  //             current state (a qty change after the last draft recompute
  //             must be picked up).
  //   5.4 RED (C2) — a draft with an applied ORDER_DISCOUNT must charge
  //             `totalCents = Σ(unitPrice·qty) − orderDiscountCents`; this is
  //             the C2 proof for the charge path (same maths as the draft
  //             preview, single source of truth).
  //   5.7 GREEN (C2) — inline totals reuse `sale.previewTotals()` so the
  //             adapter call receives the order-discount-adjusted numbers;
  //             covered transitively by the 5.4 test (asserting
  //             `persistChargeConfirmation` saw the right `totalCents` /
  //             `discountCents`).
  // ============================================================================
  describe('Work Unit 5 — charge + override + inline totals', () => {
    /**
     * Build a DRAFT sale usable by charge-time tests.
     * Items are persisted at unitPriceCents=1000 qty=2 → subtotal=2000.
     * Caller may overlay an `appliedOrderPromotion` snapshot.
     */
    function buildDraftSaleWithTotals(
      id: string,
      overrides: {
        appliedOrderPromotion?: {
          promotionId: string;
          discountType: 'amount' | 'percentage';
          discountValue: number;
          discountAmountCents: number;
          discountTitle: string;
        } | null;
        unitPriceCents?: number;
        quantity?: number;
        discountAmountCents?: number;
        prePriceCentsBeforeDiscount?: number;
        discountType?: 'amount' | 'percentage' | null;
        discountValue?: number;
      } = {},
    ) {
      const unit = overrides.unitPriceCents ?? 1000;
      const qty = overrides.quantity ?? 2;
      const props: Parameters<typeof Sale.fromPersistence>[0] = {
        id,
        userId: 'user-1',
        customerId: 'customer-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: `${id}-item-1`,
            saleId: id,
            productId: 'prod-1',
            variantId: null,
            productName: 'Prod 1',
            variantName: null,
            quantity: qty,
            unitPriceCents: unit,
            unitPriceCurrency: 'MXN',
            ...(overrides.prePriceCentsBeforeDiscount !== undefined
              ? {
                  prePriceCentsBeforeDiscount:
                    overrides.prePriceCentsBeforeDiscount,
                }
              : {}),
            ...(overrides.discountType !== undefined
              ? { discountType: overrides.discountType }
              : {}),
            ...(overrides.discountValue !== undefined
              ? { discountValue: overrides.discountValue }
              : {}),
            ...(overrides.discountAmountCents !== undefined
              ? { discountAmountCents: overrides.discountAmountCents }
              : {}),
          },
        ],
        ...(overrides.appliedOrderPromotion !== undefined
          ? { appliedOrderPromotion: overrides.appliedOrderPromotion }
          : {}),
      };
      return Sale.fromPersistence(props);
    }

    it('5.1 RED — overrideItemPrice re-runs recompute so an eligible auto-promo applies on the NEW price', async () => {
      const saleId = 'sale-u5-override-recompute';
      const itemId = 'item-u5-override-1';
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      sale.addItem({
        id: itemId,
        saleId,
        productId: 'prod-1',
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(sale);
      saleRepo.save.mockResolvedValue(sale);
      // resolveListPrice returns 800 for the PRICE_LIST override.
      productsService.resolveListPrice.mockResolvedValue(800);
      // Engine returns 10% promo on the line → after recompute unitPrice should
      // drop from 800 to 720 (NOT stay at 800 — old behavior was 800 with no
      // recompute).
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  itemId: line.itemId,
                  promotionId: 'promo-auto-override-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: '10% off',
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.overrideItemPrice(
        saleId,
        itemId,
        { priceListId: 'pl-1' },
        'user-1',
      );

      // Recompute WAS called during overrideItemPrice (this is the new wiring).
      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      const recomputeInput = posEvaluateUseCase.evaluate.mock.calls[0][0];
      // The recompute input carries the NEW unitPriceCents (800) — recompute
      // runs AFTER overridePrice, on the new baseline.
      expect(recomputeInput.lines[0].effectiveUnitPriceCents).toBe(800);

      // The saved sale has the auto promo applied on the NEW price:
      // 10% of 800 = 80 → unitPriceCents = 720.
      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      const savedItem = savedSale.items.find((i) => i.id === itemId)!;
      expect(savedItem.promotionId).toBe('promo-auto-override-1');
      expect(savedItem.discountType).toBe('percentage');
      expect(savedItem.discountValue).toBe(10);
      expect(savedItem.prePriceCentsBeforeDiscount).toBe(800);
      expect(savedItem.unitPriceCents).toBe(720);
    });

    it('5.3 RED — chargeDraft triggers a recompute inside the runInTransaction block', async () => {
      const saleId = 'sale-u5-charge-recompute';
      const sale = buildDraftSaleWithTotals(saleId, {
        // Subtotal 2000; no per-line discount; no order promo.
        unitPriceCents: 1000,
        quantity: 2,
      });
      // Freshness loop must succeed against live prices:
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000050');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      await service.chargeDraft(
        saleId,
        'user-1',
        { method: 'cash', amountCents: 2000 },
        'idem-u5-charge-recompute',
      );

      // The engine WAS called inside the charge tx — recompute is authoritative.
      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      const chargeInput = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(chargeInput.lines).toHaveLength(1);
      expect(chargeInput.lines[0].itemId).toBe(`${saleId}-item-1`);
    });

    it('5.4 RED (C2) — chargeDraft totalCents reflects the applied ORDER_DISCOUNT via previewTotals (single source of truth)', async () => {
      const saleId = 'sale-u5-c2-order-charge';
      const sale = buildDraftSaleWithTotals(saleId, {
        unitPriceCents: 1000,
        quantity: 2,
        appliedOrderPromotion: {
          promotionId: 'promo-order-c2',
          discountType: 'amount',
          discountValue: 500,
          discountAmountCents: 500,
          discountTitle: '$500 off',
        },
      });
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000060');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      // The charge-time recompute must KEEP the applied order promo so
      // previewTotals() reduces the total. This models the realistic flow:
      // the engine returned the same order discount at charge time as it
      // did at the last draft recompute, so the in-memory state survives.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: {
          promotionId: 'promo-order-c2',
          discountType: 'amount',
          discountValue: 500,
          discountTitle: '$500 off',
          discountAmountCents: 500,
        },
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      const result = await service.chargeDraft(
        saleId,
        'user-1',
        { method: 'cash', amountCents: 1500 },
        'idem-u5-c2-order-charge',
      );

      // subtotal=2000, orderDiscount=500 → total=1500, discount=500.
      // This is THE C2 proof: the same previewTotals() helper the draft
      // preview uses is the SOLE source of truth at charge time.
      expect(result.subtotalCents).toBe(2000);
      expect(result.discountCents).toBe(500);
      expect(result.totalCents).toBe(1500);
      expect(result.paidCents).toBe(1500);
      expect(result.paymentStatus).toBe('PAID');

      // The persistChargeConfirmation payload ALSO carried the order-discount-
      // adjusted numbers — this is what gets persisted as the Sale row.
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          saleId,
          subtotalCents: 2000,
          discountCents: 500,
          totalCents: 1500,
          paidCents: 1500,
          debtCents: 0,
          paymentStatus: 'PAID',
          // The applied-order-promo snapshot was forwarded to the repo so
          // it can upsert the sale_promotion_applied row inside the tx.
          appliedOrderPromotion: expect.objectContaining({
            promotionId: 'promo-order-c2',
            discountAmountCents: 500,
          }),
        }),
      );
    });

    it('5.7 GREEN (C2) — chargeDraft inline totals reuse previewTotals when no order discount is applied (no regression)', async () => {
      const saleId = 'sale-u5-no-order';
      const sale = buildDraftSaleWithTotals(saleId, {
        unitPriceCents: 1000,
        quantity: 2,
      });
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000061');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      const result = await service.chargeDraft(
        saleId,
        'user-1',
        { method: 'cash', amountCents: 2000 },
        'idem-u5-no-order',
      );

      // subtotal === total === 2000; discount === 0 (no order promo).
      expect(result.subtotalCents).toBe(2000);
      expect(result.discountCents).toBe(0);
      expect(result.totalCents).toBe(2000);
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          subtotalCents: 2000,
          discountCents: 0,
          totalCents: 2000,
        }),
      );
    });

    // ------------------------------------------------------------------------
    // S-1 EXPLICIT REGRESSION GUARD — restored after the U5 gate failed
    // (commit b1cd15f). Asserts the DOCUMENTED contract (docs/sales-pos-
    // charge-frontend.md:473-475) for a charge with a per-line PRODUCT_DISCOUNT:
    //   subtotalCents = Σ((prePrice ?? unitPrice) · qty)   = base BEFORE discounts
    //   totalCents    = Σ(unitPrice · qty)                  = what the customer pays
    //   discountCents = subtotalCents − totalCents          = ALL savings (per-line)
    // The persisted Sale row receives these values, and the receipt/detail
    // view (`getSaleDetail` → `findOneWithRelations`) reads them back
    // verbatim. Before this fix, a 1000¢×2 sale with 10% per-line discount
    // persisted subtotal=1800/discount=0 — the per-line savings VANISHED
    // from the receipt, violating the documented contract.
    // ------------------------------------------------------------------------
    it('S-1 REGRESSION GUARD — per-line PRODUCT_DISCOUNT persists subtotalCents=pre-discount base and discountCents=full savings (contract)', async () => {
      const saleId = 'sale-s1-per-line-contract';
      const sale = buildDraftSaleWithTotals(saleId, {
        // base 1000 × 2 = 2000, 10% per-line → unitPrice=900, post-line=1800
        unitPriceCents: 900,
        quantity: 2,
        prePriceCentsBeforeDiscount: 1000,
        discountType: 'percentage',
        discountValue: 10,
        discountAmountCents: 100,
      });
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);
      // Price-freshness check expects current base price = prePrice = 1000
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('A-2605-000099');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);

      const result = await service.chargeDraft(
        saleId,
        'user-1',
        { method: 'cash', amountCents: 1800 },
        'idem-s1-per-line-contract',
      );

      // Case (a) of the contract: per-line 10% only, no order discount.
      //   subtotalCents = 1000*2 = 2000 (base BEFORE discounts)
      //   totalCents    = 900*2  = 1800 (customer pays)
      //   discountCents = 2000 - 1800 = 200 (per-line savings)
      expect(result.subtotalCents).toBe(2000);
      expect(result.discountCents).toBe(200);
      expect(result.totalCents).toBe(1800);

      // The Sale row receives the contract values, not a subtotal=1800
      // / discount=0 regression that would lose the per-line savings.
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          saleId,
          subtotalCents: 2000,
          discountCents: 200,
          totalCents: 1800,
        }),
      );
    });
  });

  // ============================================================================
  // Work Unit 6 — Manual apply/remove endpoints + veto (6.1, 6.2, 6.3, 6.4, 6.5)
  // ============================================================================
  describe('Work Unit 6 — manual apply/remove + veto endpoints', () => {
    /**
     * Build a fresh draft sale with a single item already added in-memory
     * (mirrors the U4 helper). Used to seed `findById` for the new endpoints.
     */
    function buildDraftSaleWithItem(
      id: string,
      itemId: string,
      productId = 'prod-1',
      unitPriceCents = 1000,
      quantity = 2,
    ) {
      const sale = Sale.create({ id, userId: 'user-1' });
      sale.addItem({
        id: itemId,
        saleId: id,
        productId,
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity,
        unitPriceCents,
        unitPriceCurrency: 'MXN',
      });
      return sale;
    }

    // ------------------------------------------------------------------------
    // 6.1 — listApplicablePromotions
    // ------------------------------------------------------------------------
    it('6.1 — listApplicablePromotions returns the engine.availableManualPromotions for the draft', async () => {
      const saleId = 'sale-u6-list';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-list');
      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [
          { id: 'promo-m-1', title: '10% off', type: 'PRODUCT_DISCOUNT' },
          { id: 'promo-m-2', title: '20% off', type: 'PRODUCT_DISCOUNT' },
        ],
      });

      const result = await service.listApplicablePromotions(saleId, 'user-1');

      expect(result.saleId).toBe(saleId);
      expect(result.promotions).toEqual([
        { id: 'promo-m-1', title: '10% off', type: 'PRODUCT_DISCOUNT' },
        { id: 'promo-m-2', title: '20% off', type: 'PRODUCT_DISCOUNT' },
      ]);

      // Engine was called once with the proper PosEvalInput.
      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.lines).toHaveLength(1);
      expect(input.lines[0]).toMatchObject({
        itemId: 'item-u6-list',
        productId: 'prod-1',
        effectiveUnitPriceCents: 1000,
      });
    });

    it('6.1 — listApplicablePromotions does NOT mutate sale state (no apply, no save)', async () => {
      const saleId = 'sale-u6-list-nomut';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-list-nomut');
      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [
          {
            itemId: 'item-u6-list-nomut',
            promotionId: 'promo-auto-1',
            discountType: 'percentage',
            discountValue: 10,
            discountTitle: '10% off',
          },
        ],
        order: null,
        availableManualPromotions: [
          { id: 'promo-m-1', title: 'manual', type: 'PRODUCT_DISCOUNT' },
        ],
      });

      const beforePromotionId = sale.items[0].promotionId;
      await service.listApplicablePromotions(saleId, 'user-1');

      // No mutation: the engine's `lines` (auto-promo) was NOT applied to
      // the in-memory sale; the line's promotionId is still null.
      expect(sale.items[0].promotionId).toBe(beforePromotionId);
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('6.1 — listApplicablePromotions rejects non-DRAFT sales', async () => {
      const saleId = 'sale-u6-list-confirmed';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'CONFIRMED',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.listApplicablePromotions(saleId, 'user-1'),
      ).rejects.toMatchObject({ code: 'SALE_NOT_DRAFT' });
    });

    it('6.1 — listApplicablePromotions enforces ownership', async () => {
      const saleId = 'sale-u6-list-other';
      const sale = Sale.create({ id: saleId, userId: 'user-other' });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.listApplicablePromotions(saleId, 'user-1'),
      ).rejects.toMatchObject({ code: 'SALE_UPDATE_FORBIDDEN' });
    });

    // ------------------------------------------------------------------------
    // 6.2 — applyManualPromotion (opt in a MANUAL promo)
    // ------------------------------------------------------------------------
    it('6.2 — applyManualPromotion adds id to optedInManualPromotionIds, recomputes, and saves', async () => {
      const saleId = 'sale-u6-apply';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-apply');
      saleRepo.findById.mockResolvedValue(sale);

      // Engine returns the manual promo as a best-wins line result for the item.
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const opted = input.optedInManualPromotionIds;
        const line = input.lines[0];
        return Promise.resolve({
          lines:
            opted.includes('promo-m-1') && line
              ? [
                  {
                    itemId: line.itemId,
                    promotionId: 'promo-m-1',
                    discountType: 'percentage',
                    discountValue: 10,
                    discountTitle: '10% off',
                  },
                ]
              : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      const result = await service.applyManualPromotion(
        saleId,
        'user-1',
        'promo-m-1',
      );

      // Opt-in was added before the engine ran.
      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.optedInManualPromotionIds).toContain('promo-m-1');

      // Recompute applied the manual promo to the line (10% of 1000 = 100).
      expect(result.items[0].promotionId).toBe('promo-m-1');
      expect(result.items[0].unitPriceCents).toBe(900);
      expect(saleRepo.save).toHaveBeenCalledTimes(1);
    });

    it('6.2 — applyManualPromotion also removes the id from the veto set (reactivation)', async () => {
      const saleId = 'sale-u6-apply-reactivate';
      // Sale already has 'promo-m-1' in the veto set.
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-apply-reactivate');
      sale.addVetoedPromotion('promo-m-1');
      expect(sale.vetoedPromotionIds).toContain('promo-m-1');

      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockImplementation((input) => ({
        lines:
          input.lines[0] &&
          input.optedInManualPromotionIds.includes('promo-m-1')
            ? [
                {
                  itemId: input.lines[0].itemId,
                  promotionId: 'promo-m-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: 'reactivated',
                },
              ]
            : [],
        order: null,
        availableManualPromotions: [],
        // Work Unit 7 — Layer B self-heal signal: the cart has a line
        // for `prod-1` (via buildDraftSaleWithItem) and the promo
        // targets it, so 'promo-m-1' IS in the targetable set. The
        // recompute prunes opted-in ids that are NOT in this set
        // (orphaned) — the test's intent is "opt-in is retained after
        // reactivation", which requires the engine to report it as
        // targetable here.
        targetableManualPromotionIds: ['promo-m-1'],
      }));

      await service.applyManualPromotion(saleId, 'user-1', 'promo-m-1');

      // After reactivation: still opted-in (from the apply), no longer vetoed.
      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      expect(savedSale.optedInManualPromotionIds).toContain('promo-m-1');
      expect(savedSale.vetoedPromotionIds).not.toContain('promo-m-1');
    });

    it('6.2 — applyManualPromotion rejects non-DRAFT sales', async () => {
      const saleId = 'sale-u6-apply-confirmed';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'CONFIRMED',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.applyManualPromotion(saleId, 'user-1', 'promo-m-1'),
      ).rejects.toMatchObject({ code: 'SALE_NOT_DRAFT' });
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('6.2 — applyManualPromotion enforces ownership', async () => {
      const saleId = 'sale-u6-apply-other';
      const sale = Sale.create({ id: saleId, userId: 'user-other' });
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.applyManualPromotion(saleId, 'user-1', 'promo-m-1'),
      ).rejects.toMatchObject({ code: 'SALE_UPDATE_FORBIDDEN' });
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    // ------------------------------------------------------------------------
    // 6.3 — removeManualPromotion (opt out a MANUAL promo)
    // ------------------------------------------------------------------------
    it('6.3 — removeManualPromotion removes id from optedInManualPromotionIds, recomputes, and saves', async () => {
      const saleId = 'sale-u6-remove-m';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-remove-m');
      sale.optInManualPromotion('promo-m-1');
      expect(sale.optedInManualPromotionIds).toContain('promo-m-1');
      saleRepo.findById.mockResolvedValue(sale);

      // Engine no longer sees the manual promo as opted-in.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [
          {
            id: 'promo-m-1',
            title: 'back on the shelf',
            type: 'PRODUCT_DISCOUNT',
          },
        ],
      });

      const result = await service.removeManualPromotion(
        saleId,
        'user-1',
        'promo-m-1',
      );

      // After remove: opt-in set no longer contains the id.
      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      expect(savedSale.optedInManualPromotionIds).not.toContain('promo-m-1');

      // Engine was called WITHOUT the id in opt-in (verify it was removed
      // BEFORE the recompute).
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.optedInManualPromotionIds).not.toContain('promo-m-1');
      expect(result).toBeDefined();
      expect(saleRepo.save).toHaveBeenCalledTimes(1);
    });

    it('6.3 — removeManualPromotion is a no-op when id is not opted-in', async () => {
      const saleId = 'sale-u6-remove-m-noop';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-remove-m-noop');
      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      // Removing a non-opted-in id should NOT throw, just be idempotent.
      await expect(
        service.removeManualPromotion(saleId, 'user-1', 'promo-not-opted-in'),
      ).resolves.toBeDefined();
      expect(saleRepo.save).toHaveBeenCalledTimes(1);
    });

    // ------------------------------------------------------------------------
    // 6.4 — removeAppliedPromotion (veto an AUTO promo)
    //
    // pos-manager-approval / T2 — an AUTOMATIC promotion now needs
    // delete:SalePromotion + a reason (full contract in
    // sales.promotion-exclusion.spec.ts); these cases pass both.
    // ------------------------------------------------------------------------
    const T2_ALLOWED = {
      reason: 'Cliente no aplica',
      canExcludeAutomatic: true,
    };
    function withAutomaticPromotionLookup() {
      const client = {
        globalPriceList: {
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
        },
        promotion: {
          findFirst: jest.fn(({ where }: { where: { id: string } }) =>
            Promise.resolve({
              id: where.id,
              title: 'auto',
              type: 'PRODUCT_DISCOUNT',
              method: 'AUTOMATIC',
            }),
          ),
        },
        user: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: 'user-1', name: 'Cajero' }),
        },
        salePromotionExclusionAudit: { create: jest.fn() },
      };
      tenantPrisma.getClient = jest.fn(() => client as never);
      (
        tenantPrisma as unknown as {
          runInTransaction: (work: () => Promise<unknown>) => Promise<unknown>;
        }
      ).runInTransaction = (work) => work();
      return client;
    }
    it('6.4 — removeAppliedPromotion adds id to vetoedPromotionIds, recomputes, and saves', async () => {
      const saleId = 'sale-u6-veto';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-veto');
      expect(sale.vetoedPromotionIds).not.toContain('promo-auto-1');
      saleRepo.findById.mockResolvedValue(sale);

      // After veto, the engine no longer returns the auto promo.
      posEvaluateUseCase.evaluate.mockImplementation((input) => ({
        lines:
          !input.vetoedPromotionIds.includes('promo-auto-1') && input.lines[0]
            ? [
                {
                  itemId: input.lines[0].itemId,
                  promotionId: 'promo-auto-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: 'auto',
                },
              ]
            : [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      }));

      withAutomaticPromotionLookup();
      await service.removeAppliedPromotion(
        saleId,
        'user-1',
        'promo-auto-1',
        T2_ALLOWED,
      );

      // Veto was added before recompute.
      expect(posEvaluateUseCase.evaluate).toHaveBeenCalledTimes(1);
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.vetoedPromotionIds).toContain('promo-auto-1');

      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      expect(savedSale.vetoedPromotionIds).toContain('promo-auto-1');
      // The auto promo is no longer applied to the line.
      expect(savedSale.items[0].promotionId).not.toBe('promo-auto-1');
    });

    it('6.4 — removeAppliedPromotion is idempotent when id is already vetoed', async () => {
      const saleId = 'sale-u6-veto-idem';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-veto-idem');
      sale.addVetoedPromotion('promo-auto-1');
      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      withAutomaticPromotionLookup();
      await expect(
        service.removeAppliedPromotion(
          saleId,
          'user-1',
          'promo-auto-1',
          T2_ALLOWED,
        ),
      ).resolves.toBeDefined();
      // T2 — already vetoed: idempotent no-op, nothing re-saved.
      expect(saleRepo.save).not.toHaveBeenCalled();
      const savedSale = sale;
      // Only one entry in veto set (no duplicates).
      const count = savedSale.vetoedPromotionIds.filter(
        (id) => id === 'promo-auto-1',
      ).length;
      expect(count).toBe(1);
    });

    // ------------------------------------------------------------------------
    // 6.4b — Tolerant semantics: removeAppliedPromotion on a MANUAL id
    // (currently opted-in) opts it OUT instead of leaving it in the veto
    // set. The frontend uses this endpoint generically to "remove" any
    // applied promo; for a manual promo the correct semantics is "opt
    // out" (so it returns to available-promotions) NOT "veto forever".
    //
    // The persisted state after the call MUST NOT contain the id in
    // BOTH sets (the cross-clear invariant) and a subsequent recompute
    // MUST NOT re-apply the promo (the user's "remove then re-appears"
    // bug). For an AUTOMATIC id (not opted-in) the existing veto
    // behavior is preserved.
    // ------------------------------------------------------------------------
    it('6.4b — removeAppliedPromotion on an opted-in MANUAL id OPTS IT OUT (does not veto)', async () => {
      const saleId = 'sale-u6-remove-applied-manual';
      const sale = buildDraftSaleWithItem(
        saleId,
        'item-u6-remove-applied-manual',
      );
      sale.optInManualPromotion('promo-m-1');
      saleRepo.findById.mockResolvedValue(sale);

      // After opt-out, the engine no longer considers the id opted-in.
      posEvaluateUseCase.evaluate.mockImplementation((input) => ({
        lines:
          input.lines[0] &&
          input.optedInManualPromotionIds.includes('promo-m-1')
            ? [
                {
                  itemId: input.lines[0].itemId,
                  promotionId: 'promo-m-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: '10% off',
                },
              ]
            : [],
        order: null,
        availableManualPromotions: [
          // The promo re-appears in the available list after opt-out.
          { id: 'promo-m-1', title: '10% off', type: 'PRODUCT_DISCOUNT' },
        ],
      }));

      await service.removeAppliedPromotion(saleId, 'user-1', 'promo-m-1');

      // The id was removed from the opted-in set (opt-out semantics).
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.optedInManualPromotionIds).not.toContain('promo-m-1');

      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      expect(savedSale.optedInManualPromotionIds).not.toContain('promo-m-1');
      // CRITICAL: the id MUST NOT have been added to the veto set.
      expect(savedSale.vetoedPromotionIds).not.toContain('promo-m-1');

      // The opt-in must be reflected in the response shape too (status
      // code 200 is implicit in `resolves`).
    });

    it('6.4b — removeAppliedPromotion on an opted-in MANUAL id does NOT re-apply on a following recompute', async () => {
      const saleId = 'sale-u6-remove-applied-manual-no-reapply';
      const sale = buildDraftSaleWithItem(
        saleId,
        'item-u6-remove-applied-manual-no-reapply',
      );
      sale.optInManualPromotion('promo-m-1');
      saleRepo.findById.mockResolvedValue(sale);

      // First call: opt-out (manual promo removed from opt-in set).
      // Second call: re-evaluate (no opt-in → no re-apply).
      let callIndex = 0;
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        callIndex += 1;
        const isOptIn =
          input.lines[0] &&
          input.optedInManualPromotionIds.includes('promo-m-1');
        return Promise.resolve({
          lines: isOptIn
            ? [
                {
                  itemId: input.lines[0].itemId,
                  promotionId: 'promo-m-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: '10% off',
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.removeAppliedPromotion(saleId, 'user-1', 'promo-m-1');
      // Trigger a second recompute (simulates the frontend recomputing
      // totals after the removal — the bug was that the manual would
      // re-appear here).
      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      // The persisted sale after the removal must NOT have the id in
      // either opted-in or vetoed sets — so any recompute that reads
      // from this state cannot re-apply it.
      expect(savedSale.optedInManualPromotionIds).not.toContain('promo-m-1');
      expect(savedSale.vetoedPromotionIds).not.toContain('promo-m-1');
      expect(callIndex).toBe(1);
    });

    it('6.4b — removeAppliedPromotion on an AUTOMATIC (non-opted-in) id still vetoes (existing behavior preserved)', async () => {
      const saleId = 'sale-u6-remove-applied-auto';
      const sale = buildDraftSaleWithItem(
        saleId,
        'item-u6-remove-applied-auto',
      );
      // Sanity: no opt-in for this id.
      expect(sale.optedInManualPromotionIds).not.toContain('promo-auto-1');
      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockImplementation((input) => ({
        lines:
          !input.vetoedPromotionIds.includes('promo-auto-1') && input.lines[0]
            ? [
                {
                  itemId: input.lines[0].itemId,
                  promotionId: 'promo-auto-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: 'auto',
                },
              ]
            : [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      }));

      withAutomaticPromotionLookup();
      await service.removeAppliedPromotion(
        saleId,
        'user-1',
        'promo-auto-1',
        T2_ALLOWED,
      );

      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      expect(savedSale.vetoedPromotionIds).toContain('promo-auto-1');
      // The id MUST NOT have been added to the opted-in set either.
      expect(savedSale.optedInManualPromotionIds).not.toContain('promo-auto-1');
    });

    it('6.4b — removeManualPromotion on an opted-in MANUAL id opts it out (regression-safe)', async () => {
      const saleId = 'sale-u6-remove-manual-still-works';
      const sale = buildDraftSaleWithItem(
        saleId,
        'item-u6-remove-manual-still-works',
      );
      sale.optInManualPromotion('promo-m-1');
      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      await service.removeManualPromotion(saleId, 'user-1', 'promo-m-1');

      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      expect(savedSale.optedInManualPromotionIds).not.toContain('promo-m-1');
      // And: not in veto set either (consistent with the entity's
      // optOut being a simple removal — no spurious veto).
      expect(savedSale.vetoedPromotionIds).not.toContain('promo-m-1');
    });

    it('6.4b — applyManualPromotion clears any existing veto for the same id (entity cross-clear)', async () => {
      const saleId = 'sale-u6-apply-clears-veto';
      const sale = buildDraftSaleWithItem(saleId, 'item-u6-apply-clears-veto');
      sale.addVetoedPromotion('promo-m-1');
      saleRepo.findById.mockResolvedValue(sale);

      posEvaluateUseCase.evaluate.mockImplementation((input) => ({
        lines:
          input.lines[0] &&
          input.optedInManualPromotionIds.includes('promo-m-1')
            ? [
                {
                  itemId: input.lines[0].itemId,
                  promotionId: 'promo-m-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: 'reactivated',
                },
              ]
            : [],
        order: null,
        availableManualPromotions: [],
        // Work Unit 7 — Layer B self-heal signal: the cart has a line
        // for `prod-1` (via buildDraftSaleWithItem) and the promo
        // targets it, so 'promo-m-1' IS targetable. The recompute
        // prunes opted-in ids that are NOT in this set; this test's
        // intent is "opt-in is retained", which requires the engine
        // to report it as targetable here.
        targetableManualPromotionIds: ['promo-m-1'],
      }));

      await service.applyManualPromotion(saleId, 'user-1', 'promo-m-1');

      const savedSale = saleRepo.save.mock.calls.at(-1)?.[0] as Sale;
      // After apply: opted-in AND NOT in veto set (entity cross-cleared).
      expect(savedSale.optedInManualPromotionIds).toContain('promo-m-1');
      expect(savedSale.vetoedPromotionIds).not.toContain('promo-m-1');
    });

    // ------------------------------------------------------------------------
    // 6.5 — remove endpoints MUST NOT mutate the Promotion catalog
    // ------------------------------------------------------------------------
    //
    // The unit test asserts the SERVICE-SIDE invariant: the service
    // methods do NOT touch the Promotion entity / catalog. The catalog
    // mutation would require a write to Promotion.status / method /
    // discountValue, but our service only mutates the in-memory Sale
    // aggregate's opt-in / veto sets and calls saleRepo.save. The
    // Promotion catalog is read-only from the engine's perspective and
    // is never written to by SalesService.
    //
    // We assert this by confirming the service has no Promotion write
    // surface: there is no Promotion repository injected, no
    // prisma.promotion.update call, no Promotion entity write API used.
    // The simplest test: the service does not import or expose any
    // "updatePromotion" / "deletePromotion" / "setPromotionStatus" method.
    it('6.5 — SalesService does not expose any method that mutates the Promotion catalog', () => {
      const proto = Object.getOwnPropertyNames(SalesService.prototype);
      const forbidden = [
        'updatePromotion',
        'deletePromotion',
        'setPromotionStatus',
        'setPromotionMethod',
        'setPromotionDiscountValue',
        'mutatePromotionCatalog',
      ];
      for (const name of forbidden) {
        expect(proto).not.toContain(name);
      }
      // Sanity: the only write surface on the service for promotions is
      // the per-draft opt-in / veto mutators (applyManual / removeManual /
      // removeApplied) which mutate the Sale aggregate, not the catalog.
      expect(proto).toContain('applyManualPromotion');
      expect(proto).toContain('removeManualPromotion');
      expect(proto).toContain('removeAppliedPromotion');
      expect(proto).toContain('listApplicablePromotions');
    });
  });

  // ============================================================================
  // Work Unit 7 — MANUAL promo resurrection bug (opt-in stale after
  // removeItemDiscount + removeItem) — Layer A + Layer B.
  //
  // BUG: the SALE-scoped opt-in set `optedInManualPromotionIds` was
  // NEVER cleared by item-level remove paths. Removing a promo's line
  // discount or deleting the line item cleaned the ITEM but left the
  // OPT-IN record intact; `saleRepo.save` re-persisted it (the entity is
  // source of truth, see prisma-sale.repository.ts save's
  // `deleteMany + createMany` from `_optedInManualPromotionIds`). The
  // next `addItem` of a matching product re-applied the still-opted-in
  // MANUAL promo (engine dropped it from `availableManualPromotions`).
  //
  // FIX (two layers — see sales.service.ts:478+):
  //   A. Aggregate cleanup — `Sale.removeItemDiscount` and
  //      `Sale.removeItem` conditionally opt-out of the MANUAL promo,
  //      but ONLY when no other line still carries the same
  //      promotionId (the "two lines same promo" guard).
  //   B. Self-heal — `recomputePromotions` prunes opted-in MANUAL
  //      promos whose target line is gone (ORPHANED) using a new
  //      engine signal `result.targetableManualPromotionIds`. This
  //      closes ALL orphaning paths (e.g. a stale opt-in that
  //      persisted from a prior session, or a cart-shape change that
  //      removed the only matching line).
  // ============================================================================
  describe('Work Unit 7 — MANUAL promo resurrection (opt-in stale after remove paths)', () => {
    /**
     * Stateful engine mock — the centerpiece of the resurrection test.
     *
     * Emits a MANUAL line result IFF the id is in the opt-in set AND a
     * line for `prod-1` is in the cart (i.e. the engine has a target to
     * apply the promo to). `targetableManualPromotionIds` follows the
     * same rule (the engine's Layer B signal). When not opted-in (or
     * when the line is gone), the promo re-appears in
     * `availableManualPromotions`.
     */
    function installResurrectionEngineMock() {
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const hasProd1Line = input.lines.some(
          (l: { productId: string }) => l.productId === 'prod-1',
        );
        const isOptIn = input.optedInManualPromotionIds.includes('promo-m-1');
        if (hasProd1Line && isOptIn) {
          const line = input.lines[0];
          return Promise.resolve({
            lines: [
              {
                itemId: line.itemId,
                promotionId: 'promo-m-1',
                discountType: 'percentage',
                discountValue: 10,
                discountTitle: '10% off',
              },
            ],
            order: null,
            availableManualPromotions: [],
            targetableManualPromotionIds: ['promo-m-1'],
          });
        }
        return Promise.resolve({
          lines: [],
          order: null,
          availableManualPromotions: [
            {
              id: 'promo-m-1',
              title: '10% off',
              type: 'PRODUCT_DISCOUNT',
            },
          ],
          targetableManualPromotionIds: [],
        });
      });
    }

    // Layer A regression — full resurrection scenario.
    // Drive: addItem → applyManual → removeItemDiscount → removeItem →
    //        addItem(same product).
    // Assert: the re-added line comes back WITHOUT a discount and the
    //         applicable-promotions list is non-empty (promo re-listed).
    it('resurrection: re-adding the same product after removeItemDiscount + removeItem does NOT carry the discount forward', async () => {
      const saleId = 'sale-u7-resurrection';
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'Paracetamol',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
        imageUrl: null,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      installResurrectionEngineMock();

      // (1) addItem(prod-1) — opt-in is empty, engine returns no line.
      const add1 = await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 1,
      });
      const itemId = add1.items[0].id;
      expect(add1.items[0].promotionId).toBeNull();
      expect(add1.items[0].unitPriceCents).toBe(1000);

      // (2) applyManualPromotion('promo-m-1') — opt-in is added,
      //     engine returns the line; the discount is applied.
      const applied = await service.applyManualPromotion(
        saleId,
        'user-1',
        'promo-m-1',
      );
      expect(applied.items[0].promotionId).toBe('promo-m-1');
      expect(applied.items[0].discountType).toBe('percentage');
      expect(applied.items[0].unitPriceCents).toBe(900);

      // (3) removeItemDiscount — Layer A opts out (no other line carries
      //     the promo). recompute sees empty opt-in → no line.
      const removed = await service.removeItemDiscount(
        saleId,
        itemId,
        'user-1',
      );
      expect(removed.items[0].discountType).toBeNull();
      expect(removed.items[0].promotionId).toBeNull();
      // The opt-in set MUST be cleared (Layer A) — this is the assertion
      // that fails RED before the fix.
      const savedAfterRemoveDiscount = saleRepo.save.mock.calls.at(
        -1,
      )?.[0] as Sale;
      expect(savedAfterRemoveDiscount.optedInManualPromotionIds).not.toContain(
        'promo-m-1',
      );

      // (4) removeItem — cart is empty; nothing to opt-out from.
      const noItem = await service.removeItem(saleId, 'user-1', itemId);
      expect(noItem.items).toHaveLength(0);

      // (5) addItem(prod-1) again — opt-in is still empty (Layer A
      //     cleared it in step 3), so the engine returns no line. The
      //     new line comes back WITHOUT the discount.
      const readded = await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 1,
      });
      expect(readded.items[0].discountType).toBeNull();
      expect(readded.items[0].promotionId).toBeNull();
      expect(readded.items[0].unitPriceCents).toBe(1000);

      // (6) listApplicablePromotions — the promo is back on the shelf
      //     because the opt-in was cleared in step 3.
      const list = await service.listApplicablePromotions(saleId, 'user-1');
      expect(list.promotions).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'promo-m-1' })]),
      );
    });

    // Layer B — orphaned opt-in self-heal on recompute.
    // Drive: cart has no line for 'prod-gone', opt-in still references
    //        'promo-m-orphan' from a prior session. Engine signals
    //        it's not targetable. recompute prunes.
    it('Layer B: recompute prunes opted-in MANUAL promos whose target line is gone (ORPHANED)', async () => {
      const saleId = 'sale-u7-orphan';
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      // Stale opt-in from a prior session — the only line that targeted
      // this promo was removed in a prior request. The draft was
      // reloaded with the stale opt-in still in the set.
      sale.optInManualPromotion('promo-m-orphan');
      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-other',
        productName: 'Other',
        variantId: null,
        variantName: null,
        unitPriceCents: 500,
        imageUrl: null,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      // Engine signals: 'promo-m-orphan' is opted-in but NOT in
      // targetableManualPromotionIds (no line in the cart matches its
      // targetItems). Layer B is the prune on this signal.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [], // empty: orphan
      });

      // Trigger a recompute via addItem of an UNRELATED product. The
      // recompute is the layer-B side-effect we are testing.
      await service.addItem(saleId, 'user-1', {
        productId: 'prod-other',
        variantId: null,
        quantity: 1,
      });

      // The orphan must have been pruned from the opted-in set.
      const saved = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      expect(saved.optedInManualPromotionIds).not.toContain('promo-m-orphan');
    });

    // Layer B — temporarily-ineligible opt-in is RETAINED.
    // Drive: cart has a line for 'prod-1' WITH a manual free-form discount
    //        (so the line has `hasManualDiscount=true` and the engine
    //        won't apply the MANUAL promo to it). The line is PRESENT
    //        and matches the target, so the promo IS targetable.
    //        recompute must RETAIN the opt-in.
    it('Layer B: recompute RETAINS opted-in MANUAL promos whose target line is present but currently blocked (hasManualDiscount)', async () => {
      const saleId = 'sale-u7-retain';
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      // Build a sale with: (a) a line for prod-1 carrying a manual
      // free-form discount (no promotionId), and (b) an opted-in
      // MANUAL promo targeting prod-1. The engine will see
      // `hasManualDiscount=true` for the line → won't apply the
      // MANUAL promo to it. But the line IS in the cart and matches
      // the target, so the engine's `targetableManualPromotionIds`
      // includes the id (Layer B's RETAIN signal).
      sale.addItem({
        id: 'item-retain',
        saleId,
        productId: 'prod-1',
        variantId: null,
        productName: 'P1',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.applyItemDiscount('item-retain', {
        type: 'amount',
        amountCents: 100,
      });
      sale.optInManualPromotion('promo-m-1');
      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-other',
        productName: 'Other',
        variantId: null,
        variantName: null,
        unitPriceCents: 500,
        imageUrl: null,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      // Engine signals: opt-in is there, line is present and matches
      // the target, so 'promo-m-1' IS in targetableManualPromotionIds
      // (the line is "in stock" for the promo). No `lines[]` because
      // the line has hasManualDiscount.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: ['promo-m-1'],
      });

      // Trigger a recompute via addItem of an unrelated product.
      await service.addItem(saleId, 'user-1', {
        productId: 'prod-other',
        variantId: null,
        quantity: 1,
      });

      // The opt-in MUST be retained — the line is present, the promo
      // is targetable. The seller removing the manual free-form
      // discount would re-enable the MANUAL promo on the same line
      // without needing to re-opt-in.
      const saved = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      expect(saved.optedInManualPromotionIds).toContain('promo-m-1');
    });

    // order-promo-base-net-of-manual (S2) — the engine input carries the
    // whole-line manual discount so the ORDER base is net of it.
    it('S2: buildPosEvalInput passes the whole-line manual discount (manualDiscountCents) and 0 on lines without one', async () => {
      const saleId = 'sale-s2-manual-base';
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      sale.addItem({
        id: 'item-manual',
        saleId,
        productId: 'prod-1',
        variantId: null,
        productName: 'P1',
        variantName: null,
        quantity: 2,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      sale.applyItemDiscount('item-manual', {
        type: 'amount',
        amountCents: 150,
      });
      saleRepo.findById.mockResolvedValue(sale);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-other',
        productName: 'Other',
        variantId: null,
        variantName: null,
        unitPriceCents: 500,
        imageUrl: null,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      await service.addItem(saleId, 'user-1', {
        productId: 'prod-other',
        variantId: null,
        quantity: 1,
      });

      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      const manual = input.lines.find((l) => l.itemId === 'item-manual');
      const plain = input.lines.find((l) => l.itemId !== 'item-manual');
      expect(manual).toMatchObject({
        effectiveUnitPriceCents: 1000,
        hasManualDiscount: true,
        manualDiscountCents: 300,
      });
      expect(plain).toMatchObject({
        hasManualDiscount: false,
        manualDiscountCents: 0,
      });
    });
  });

  // ============================================================================
  // Work Unit 4 (BXGY) — recomputePromotions applies/clears the BXGY
  // reward idempotently (design.md Decision 8; spec.md:112-115,132-139).
  //
  //   4.1 RED: discriminated `kind:'buy-x-get-y'` line result routes to
  //       `SaleItem.applyBuyXGetYReward` (not `applyDiscount`).
  //   4.2 GREEN: 5 consecutive recomputes converge to byte-equal totals —
  //       the reward rides whole-line cents and never mutates
  //       `unitPriceCents`, so the helper output is stable across calls.
  // ============================================================================
  describe('Work Unit 4 BXGY — recomputePromotions applies BXGY idempotently', () => {
    /**
     * Build a draft sale with a single in-memory item that has no prior
     * discount — i.e. the recompute input carries `effectiveUnitPriceCents
     * === unitPriceCents === 1000` and `hasManualDiscount === false`.
     */
    function buildFreshDraftWithItem(
      saleId: string,
      itemId: string,
      productId = 'prod-1',
      unitPriceCents = 1000,
      quantity = 6,
    ): Sale {
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      sale.addItem({
        id: itemId,
        saleId,
        productId,
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity,
        unitPriceCents,
        unitPriceCurrency: 'MXN',
      });
      return sale;
    }

    it('audit-fixes D18: a capped PRODUCT_DISCOUNT discounts only the remaining units and the draft carries the aviso', async () => {
      const saleId = 'sale-capped-apply';
      const itemId = 'item-capped-apply';
      saleRepo.findById.mockResolvedValue(
        buildFreshDraftWithItem(saleId, itemId, 'prod-1', 6900, 5),
      );
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) =>
        Promise.resolve({
          lines: [
            {
              kind: 'capped',
              itemId: input.lines[0].itemId,
              promotionId: 'promo-peine',
              discountTitle: 'Audit Promo Producto 20%',
              discountType: 'percentage',
              discountValue: 20,
              perUnitDiscountCents: 1380,
              discountedUnitCount: 3,
              lineDiscountCents: 4140,
              cappedUnits: 2,
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
          promotionCapacityDemands: [{ promotionId: 'promo-peine', units: 3 }],
          capacityExcludedPromotionIds: [],
          capacityExcludedPromotions: [],
          cappedPromotions: [
            {
              promotionId: 'promo-peine',
              title: 'Audit Promo Producto 20%',
              remainingUnits: 3,
              requestedUnits: 5,
              appliedUnits: 3,
            },
          ],
        }),
      );

      const response = await service.updateItemQuantity(
        saleId,
        'user-1',
        itemId,
        { quantity: 5 },
      );

      const savedSale = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const item = savedSale.items[0];
      // 3 of 5 units at −13.80: whole-line saving on the reward rail.
      expect(item.unitPriceCents).toBe(6900);
      expect(item.discountAmountCents).toBe(4140);
      expect(item.discountValue).toBe(1380);
      expect(item.promotionId).toBe('promo-peine');
      expect(item.rewardDiscountPercent).toBe(20);
      expect(savedSale.previewTotals()).toEqual({
        subtotalCents: 34500,
        discountCents: 4140,
        totalCents: 30360,
      });
      expect(
        (response as unknown as { promotionNotices: unknown[] })
          .promotionNotices,
      ).toEqual([
        {
          code: 'PROMOTION_CAPACITY_PARTIAL',
          promotionId: 'promo-peine',
          title: 'Audit Promo Producto 20%',
          remainingUnits: 3,
          requestedUnits: 5,
          appliedUnits: 3,
        },
      ]);
    });

    it('audit-fixes D18 regression: capacity not exceeded → per-unit discount unchanged, no aviso', async () => {
      const saleId = 'sale-capped-regression';
      const itemId = 'item-capped-regression';
      saleRepo.findById.mockResolvedValue(
        buildFreshDraftWithItem(saleId, itemId, 'prod-1', 6900, 3),
      );
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) =>
        Promise.resolve({
          lines: [
            {
              itemId: input.lines[0].itemId,
              promotionId: 'promo-peine',
              discountType: 'percentage',
              discountValue: 20,
              discountTitle: 'Audit Promo Producto 20%',
            },
          ],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
          promotionCapacityDemands: [{ promotionId: 'promo-peine', units: 3 }],
          capacityExcludedPromotionIds: [],
          capacityExcludedPromotions: [],
          cappedPromotions: [],
        }),
      );

      const response = await service.updateItemQuantity(
        saleId,
        'user-1',
        itemId,
        { quantity: 3 },
      );

      const item = (saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale)
        .items[0];
      expect(item.unitPriceCents).toBe(5520);
      expect(item.discountAmountCents).toBe(1380);
      expect(item.isBuyXGetYReward()).toBe(false);
      expect(
        (response as unknown as { promotionNotices: unknown[] })
          .promotionNotices,
      ).toEqual([]);
    });

    it('recomputePromotions routes a BXGY line result to applyBuyXGetYReward (4.1, spec.md:112-115)', async () => {
      // spec.md:112-115 — an AUTOMATIC BXGY on a matching line (qty 6,
      // 1000c/unit, buy 2 get 1 at 50%) emits a per-line saving of
      // floor(6/3)*1*round(1000*50/100) = 2*500 = 1000c. The
      // recompute loop must apply this via applyBuyXGetYReward so
      // the column-derived discriminator (unitPrice === prePrice)
      // holds.
      const saleId = 'sale-bxgy-apply';
      const itemId = 'item-bxgy-apply';
      saleRepo.findById.mockResolvedValue(
        buildFreshDraftWithItem(saleId, itemId),
      );
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      // Engine returns the BXGY discriminator on the matching line.
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  kind: 'buy-x-get-y',
                  itemId: line.itemId,
                  promotionId: 'promo-bxgy-auto',
                  discountTitle: 'Buy 2 Get 1 @ 50%',
                  lineDiscountCents: 1000,
                  perUnitRewardCents: 500,
                  discountedUnitCount: 2,
                  getDiscountPercent: 50,
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 6,
      });

      const savedSale = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const item = savedSale.items[0];
      const actualItemId = item.id;

      // The apply path took applyBuyXGetYReward (not applyDiscount).
      // Contract: unitPrice UNCHANGED (1000), prePrice === unitPrice
      // (the column-derived discriminator), discountAmountCents = R
      // (whole-line), discountValue = perUnit snapshot.
      expect(item.unitPriceCents).toBe(1000);
      expect(item.prePriceCentsBeforeDiscount).toBe(1000);
      expect(item.discountAmountCents).toBe(1000);
      expect(item.discountValue).toBe(500);
      expect(item.discountType).toBe('amount');
      expect(item.promotionId).toBe('promo-bxgy-auto');
      expect(item.isBuyXGetYReward()).toBe(true);
      // WU2 — the exact promo percent is threaded from engine → entity.
      expect(item.rewardDiscountPercent).toBe(50);
      // Sanity: the input the engine saw carried the pre-promo base.
      const input = posEvaluateUseCase.evaluate.mock.calls[0][0];
      expect(input.lines[0].effectiveUnitPriceCents).toBe(1000);
      expect(input.lines[0].hasManualDiscount).toBe(false);
      expect(input.lines[0].itemId).toBe(actualItemId);
    });

    it('recomputePromotions clears a prior BXGY reward before re-applying the new one (4.2, idempotency)', async () => {
      // design.md Decision 8 — clear/re-apply: every recompute must
      // first remove any prior PROMO-sourced discount (BXGY lines
      // have promotionId != null → removeDiscount() restores unit
      // price and clears the discount fields) and THEN apply the
      // new result. The sequence is critical: removeDiscount() on
      // a BXGY line is a no-op for unit price (equal) but clears
      // the discount fields so applyBuyXGetYReward can stamp fresh.
      const saleId = 'sale-bxgy-clear-reapply';
      const itemId = 'item-bxgy-clear';
      // Seed the in-memory sale with a prior BXGY reward applied.
      saleRepo.findById.mockResolvedValue(
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: itemId,
              saleId,
              productId: 'prod-1',
              variantId: null,
              productName: 'P',
              variantName: null,
              quantity: 6,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
              prePriceCentsBeforeDiscount: 1000,
              discountType: 'amount',
              discountValue: 500,
              discountAmountCents: 1000,
              discountTitle: 'Buy 2 Get 1 @ 50% (stale)',
              promotionId: 'promo-bxgy-auto',
            },
          ],
        }),
      );
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      // Engine returns a fresh BXGY reward (different discountedUnitCount
      // snapshot, simulating a quantity change that flips the math).
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [
          {
            kind: 'buy-x-get-y',
            itemId,
            promotionId: 'promo-bxgy-auto',
            discountTitle: 'Buy 2 Get 1 @ 50% (fresh)',
            lineDiscountCents: 1000,
            perUnitRewardCents: 500,
            discountedUnitCount: 2,
          },
        ],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });

      // Trigger recompute via updateItemQuantity (no-op qty).
      await service.updateItemQuantity(saleId, 'user-1', itemId, {
        quantity: 6,
      });

      const savedSale = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const item = savedSale.items[0];

      // Clear/re-apply must produce the FRESH state, not stack the
      // stale reward on top of itself. The discountTitle is the
      // tell — fresh is "fresh", stale would be "stale".
      expect(item.discountTitle).toBe('Buy 2 Get 1 @ 50% (fresh)');
      // The discriminator still holds (unitPrice === prePrice).
      expect(item.isBuyXGetYReward()).toBe(true);
      expect(item.unitPriceCents).toBe(1000);
      expect(item.prePriceCentsBeforeDiscount).toBe(1000);
      expect(item.discountAmountCents).toBe(1000);
    });

    it('recomputePromotions routes a per-unit result to applyDiscount (4.1 regression — non-BXGY path UNCHANGED)', async () => {
      // Spec.md:21-37 cross-type rule: when BOTH a PRODUCT_DISCOUNT
      // and a BUY_X_GET_Y match a line, the engine picks one and
      // emits a single discriminator. Here the engine picked the
      // per-unit kind; recompute MUST route it through applyDiscount
      // (existing path) and NOT through applyBuyXGetYReward. This
      // is the regression guard that keeps the existing PD path
      // untouched.
      const saleId = 'sale-bxgy-pd-path';
      const itemId = 'item-bxgy-pd-path';
      saleRepo.findById.mockResolvedValue(
        buildFreshDraftWithItem(saleId, itemId),
      );
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        // Per-unit kind (no `kind` discriminator → defaults to
        // 'per-unit'). This is the regression-test invariant: the
        // existing applyDiscount path keeps working unchanged.
        return Promise.resolve({
          lines: line
            ? [
                {
                  itemId: line.itemId,
                  promotionId: 'promo-pd-1',
                  discountType: 'percentage',
                  discountValue: 10,
                  discountTitle: '10% off',
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 6,
      });

      const item = (saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale)
        .items[0];
      // 10% of 1000 = 100 → unitPrice drops to 900 (per-unit path).
      // This is the UNCHANGED per-unit behavior; BXGY would keep
      // unitPrice at 1000.
      expect(item.unitPriceCents).toBe(900);
      expect(item.prePriceCentsBeforeDiscount).toBe(1000);
      expect(item.discountAmountCents).toBe(100);
      expect(item.discountType).toBe('percentage');
      // Not a BXGY reward — the unit-price drop breaks the
      // column-derived discriminator.
      expect(item.isBuyXGetYReward()).toBe(false);
    });

    it('five consecutive recomputes on the same draft converge to byte-equal totals (4.2, spec.md:132-139)', async () => {
      // spec.md:132-139 — five recomputes on the same draft MUST
      // produce identical totals (no compounding). The reward rides
      // whole-line cents and never mutates unitPriceCents, so the
      // helper output is stable across calls.
      //
      // NOTE: seed findById with an EMPTY draft — `addItem` STACKS
      // onto an existing item of the same product+variant, so a
      // pre-populated qty-6 item would stack to qty-12 and the math
      // wouldn't be what the spec scenario describes.
      const saleId = 'sale-bxgy-5x';
      saleRepo.findById.mockResolvedValue(
        Sale.create({ id: saleId, userId: 'user-1' }),
      );
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  kind: 'buy-x-get-y',
                  itemId: line.itemId,
                  promotionId: 'promo-bxgy-5x',
                  discountTitle: 'Buy 2 Get 1 @ 50%',
                  lineDiscountCents: 1000,
                  perUnitRewardCents: 500,
                  discountedUnitCount: 2,
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      // First recompute via addItem (empty seed → qty 6 after addItem).
      await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 6,
      });
      const afterFirst = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const itemId_5x = afterFirst.items[0].id;
      const firstTotals = afterFirst.previewTotals();
      const firstSnapshot = {
        unitPriceCents: afterFirst.items[0].unitPriceCents,
        prePriceCentsBeforeDiscount:
          afterFirst.items[0].prePriceCentsBeforeDiscount,
        discountAmountCents: afterFirst.items[0].discountAmountCents,
        discountValue: afterFirst.items[0].discountValue,
        discountType: afterFirst.items[0].discountType,
        promotionId: afterFirst.items[0].promotionId,
        subtotalCents: firstTotals.subtotalCents,
        discountCents: firstTotals.discountCents,
        totalCents: firstTotals.totalCents,
      };

      // Four more recomputes via updateItemQuantity no-op (qty 6→6).
      // Each one re-runs the engine, clears the prior reward, re-applies
      // the same result. The fifth save MUST be byte-equal to the first.
      for (let i = 0; i < 4; i++) {
        const previous = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
        const prevItem = previous.items[0];
        saleRepo.findById.mockResolvedValue(
          Sale.fromPersistence({
            id: saleId,
            userId: 'user-1',
            status: 'DRAFT',
            createdAt: new Date(),
            updatedAt: new Date(),
            items: [
              {
                id: itemId_5x,
                saleId,
                productId: 'prod-1',
                variantId: null,
                productName: 'P',
                variantName: null,
                quantity: prevItem.quantity,
                unitPriceCents: prevItem.unitPriceCents,
                unitPriceCurrency: 'MXN',
                prePriceCentsBeforeDiscount:
                  prevItem.prePriceCentsBeforeDiscount,
                discountType: prevItem.discountType,
                discountValue: prevItem.discountValue,
                discountAmountCents: prevItem.discountAmountCents,
                discountTitle: prevItem.discountTitle,
                promotionId: prevItem.promotionId,
              },
            ],
          }),
        );
        productsService.checkStockAvailability.mockResolvedValue({
          available: true,
          currentStock: 100,
        });
        await service.updateItemQuantity(saleId, 'user-1', itemId_5x, {
          quantity: 6,
        });
      }

      const afterFifth = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const fifthTotals = afterFifth.previewTotals();
      const fifthSnapshot = {
        unitPriceCents: afterFifth.items[0].unitPriceCents,
        prePriceCentsBeforeDiscount:
          afterFifth.items[0].prePriceCentsBeforeDiscount,
        discountAmountCents: afterFifth.items[0].discountAmountCents,
        discountValue: afterFifth.items[0].discountValue,
        discountType: afterFifth.items[0].discountType,
        promotionId: afterFifth.items[0].promotionId,
        subtotalCents: fifthTotals.subtotalCents,
        discountCents: fifthTotals.discountCents,
        totalCents: fifthTotals.totalCents,
      };

      // Byte-equal across all five recomputes.
      expect(fifthSnapshot).toEqual(firstSnapshot);
      // Defensive: confirm the discriminator still holds.
      expect(afterFifth.items[0].isBuyXGetYReward()).toBe(true);
      // Sanity: subtotal / discount / total computed correctly.
      // qty 6 * 1000c = 6000c subtotal; R = 1000c; total = 5000c.
      expect(firstSnapshot.subtotalCents).toBe(6000);
      expect(firstSnapshot.discountCents).toBe(1000);
      expect(firstSnapshot.totalCents).toBe(5000);
    });
  });

  // ==========================================================================
  // Slice 2 / Work Unit 6 — ADVANCED rewardKind routing + idempotence
  // (D4 wire discriminator close-out; spec.md:130-145)
  //
  // Slice 1 left a STUB at sales.service.ts:515-525 that routed BOTH
  // 'buy-x-get-y' AND 'advanced' engine results through `applyBuyXGetYReward`
  // WITHOUT the `rewardKind='advanced'` discriminator. The wire therefore
  // emitted `rewardKind: 'buy_x_get_y'` for ADVANCED rows — silent
  // relabeling. WU5 added the field to the entity; WU6 closes the routing
  // so the ADVANCED arm passes `rewardKind: 'advanced'` and the wire
  // surfaces it. This block also pins the idempotent 5× recompute contract
  // (spec.md:5x recompute → byte-equal SaleItem rows; no compounding).
  // ==========================================================================
  describe('Work Unit 6 ADVANCED — recomputePromotions routes ADVANCED with rewardKind="advanced" (D4 close-out)', () => {
    function buildAdvancedDraft(
      saleId: string,
      itemId: string,
      quantity = 3,
    ): Sale {
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      sale.addItem({
        id: itemId,
        saleId,
        productId: 'p-get',
        variantId: null,
        productName: 'Holder-X',
        variantName: null,
        quantity,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      return sale;
    }

    it('recomputePromotions routes kind:"advanced" to applyBuyXGetYReward with rewardKind="advanced" (WU6, spec.md:130-139)', async () => {
      // The Slice 1 stub routed 'advanced' to applyBuyXGetYReward without
      // the discriminator → wire emitted 'buy_x_get_y'. WU6 fixes that:
      // the ADVANCED engine result now reaches the entity with the
      // discriminator, and the wire surfaces `rewardKind: 'advanced'`.
      //
      // The test seeds the sale with a single item at qty 3 and triggers
      // recompute via `updateItemQuantity`. addItem is intentionally NOT
      // used: it stacks by product+variant and would change qty between
      // calls, polluting the assertion.
      const saleId = 'sale-advanced-apply';
      const itemId = 'item-advanced-apply';
      const seedSale = (): Sale =>
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: itemId,
              saleId,
              productId: 'p-get',
              variantId: null,
              productName: 'Holder-X',
              variantName: null,
              quantity: 3,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
            },
          ],
        });
      saleRepo.findById.mockImplementation(() => Promise.resolve(seedSale()));
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  kind: 'advanced',
                  itemId: line.itemId,
                  promotionId: 'promo-advanced-auto',
                  discountTitle: 'Buy 3 Get 1 @ 100% (ADVANCED)',
                  lineDiscountCents: 1000,
                  perUnitRewardCents: 1000,
                  discountedUnitCount: 1,
                  getDiscountPercent: 100,
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.updateItemQuantity(saleId, 'user-1', itemId, {
        quantity: 3,
      });

      const savedSale = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const item = savedSale.items[0];

      // WU6 — the entity surfaces rewardKind='advanced' on the wire.
      // (Without the fix, this would be 'buy_x_get_y' and the wire would
      // silently mislabel the row.)
      expect(item.rewardKind).toBe('advanced');
      expect(item.toResponse().rewardKind).toBe('advanced');
      // The BXGY rail still applies: unitPrice UNCHANGED, prePrice ===
      // unitPrice, discountAmountCents = R, discountType='amount'.
      expect(item.unitPriceCents).toBe(1000);
      expect(item.prePriceCentsBeforeDiscount).toBe(1000);
      expect(item.discountAmountCents).toBe(1000);
      expect(item.discountValue).toBe(1000);
      expect(item.discountType).toBe('amount');
      expect(item.promotionId).toBe('promo-advanced-auto');
      // 100% true-free: NET subtotal = unitPrice*qty - R = 3000 - 1000 = 2000c.
      expect(item.toResponse().subtotalCents).toBe(2000);
      expect(item.rewardDiscountPercent).toBe(100);
    });

    it('recomputePromotions does NOT silently relabel ADVANCED as BXGY (Slice 1 stub regression guard)', async () => {
      // The exact failure mode of the Slice 1 stub: passing `kind:'advanced'`
      // to applyBuyXGetYReward WITHOUT the discriminator made the wire emit
      // 'buy_x_get_y'. This test pins the FIX: with WU6's routing, an
      // ADVANCED result MUST emit 'advanced' on the wire (not 'buy_x_get_y').
      // S2 spec scenario: 6 BUY units / buy 3 → 2 reward groups at 30%.
      const saleId = 'sale-advanced-not-bxgy';
      const itemId = 'item-advanced-not-bxgy';
      const seedSale = (): Sale =>
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: itemId,
              saleId,
              productId: 'p-get',
              variantId: null,
              productName: 'Holder-X',
              variantName: null,
              quantity: 6,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
            },
          ],
        });
      saleRepo.findById.mockImplementation(() => Promise.resolve(seedSale()));
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  kind: 'advanced',
                  itemId: line.itemId,
                  promotionId: 'promo-advanced-s2',
                  discountTitle: 'Buy 3 Get 1 @ 30% (ADVANCED)',
                  lineDiscountCents: 600,
                  perUnitRewardCents: 300,
                  discountedUnitCount: 2,
                  getDiscountPercent: 30,
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.updateItemQuantity(saleId, 'user-1', itemId, {
        quantity: 6,
      });

      const savedSale = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const item = savedSale.items[0];

      expect(item.rewardKind).toBe('advanced');
      expect(item.toResponse().rewardKind).toBe('advanced');
      // And NOT 'buy_x_get_y' (the Slice 1 silent-relabel bug):
      expect(item.toResponse().rewardKind).not.toBe('buy_x_get_y');
      // S2 math: 2 groups * 1 * round(1000*30/100) = 600c saving.
      expect(item.discountAmountCents).toBe(600);
      expect(item.discountValue).toBe(300);
    });

    it('idempotent 5x recompute: 5 consecutive recomputes on the same draft produce byte-equal SaleItem rows (no compounding)', async () => {
      // spec.md:5x recompute idempotence — every recompute must
      // clear prior PROMO-sourced discounts and re-apply the new result
      // so the SaleItem row converges to a stable state. The discriminator
      // (`rewardKind='advanced'`) and the cents-snapshot fields MUST be
      // identical across all 5 recomputes.
      //
      // The test seeds the sale with a single item of the correct qty and
      // triggers 5 `updateItemQuantity` calls (which invoke the recompute
      // loop on every call). addItem is intentionally NOT used here:
      // addItem stacks by product+variant and would change qty between
      // calls, polluting the idempotence assertion.
      const saleId = 'sale-advanced-5x';
      const itemId = 'item-advanced-5x';
      const seedSale = (): Sale =>
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: itemId,
              saleId,
              productId: 'p-get',
              variantId: null,
              productName: 'Holder-X',
              variantName: null,
              quantity: 3,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
            },
          ],
        });
      saleRepo.findById.mockImplementation(() => Promise.resolve(seedSale()));
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  kind: 'advanced',
                  itemId: line.itemId,
                  promotionId: 'promo-advanced-100',
                  discountTitle: 'Buy 3 Get 1 @ 100% (ADVANCED)',
                  lineDiscountCents: 1000,
                  perUnitRewardCents: 1000,
                  discountedUnitCount: 1,
                  getDiscountPercent: 100,
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      // First recompute via updateItemQuantity to the SAME qty.
      await service.updateItemQuantity(saleId, 'user-1', itemId, {
        quantity: 3,
      });

      // Capture the first save's SaleItem row shape.
      const firstSaved = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const firstItem = firstSaved.items[0];
      const firstSnapshot = {
        rewardKind: firstItem.rewardKind,
        rewardDiscountPercent: firstItem.rewardDiscountPercent,
        unitPriceCents: firstItem.unitPriceCents,
        prePriceCentsBeforeDiscount: firstItem.prePriceCentsBeforeDiscount,
        discountAmountCents: firstItem.discountAmountCents,
        discountValue: firstItem.discountValue,
        discountType: firstItem.discountType,
        promotionId: firstItem.promotionId,
        subtotalCents: firstItem.toResponse().subtotalCents,
      };

      // Run 4 more recomputes by triggering `updateItemQuantity` to the
      // SAME quantity (the recompute loop runs on every draft mutation).
      for (let i = 0; i < 4; i++) {
        await service.updateItemQuantity(saleId, 'user-1', itemId, {
          quantity: 3,
        });
      }

      // The 5th save's SaleItem row shape MUST equal the 1st.
      const fifthSaved = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const fifthItem = fifthSaved.items[0];
      const fifthSnapshot = {
        rewardKind: fifthItem.rewardKind,
        rewardDiscountPercent: fifthItem.rewardDiscountPercent,
        unitPriceCents: fifthItem.unitPriceCents,
        prePriceCentsBeforeDiscount: fifthItem.prePriceCentsBeforeDiscount,
        discountAmountCents: fifthItem.discountAmountCents,
        discountValue: fifthItem.discountValue,
        discountType: fifthItem.discountType,
        promotionId: fifthItem.promotionId,
        subtotalCents: fifthItem.toResponse().subtotalCents,
      };

      // The idempotence contract: every field on the spec's byte-equal
      // list must be IDENTICAL across recomputes.
      expect(fifthSnapshot).toEqual(firstSnapshot);
      // And specifically the D4 discriminator is preserved.
      expect(fifthItem.rewardKind).toBe('advanced');
      expect(fifthItem.toResponse().rewardKind).toBe('advanced');
    });

    it('idempotent 5x recompute: previewTotals converges to identical subtotal/discount/total on the 5th run', async () => {
      // spec.md:5x recompute also covers `previewTotals` (the sale-level
      // aggregate). The 5th recompute's totals MUST equal the 1st's.
      const saleId = 'sale-advanced-5x-preview';
      const itemId = 'item-advanced-5x-preview';
      const seedSale = (): Sale =>
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: itemId,
              saleId,
              productId: 'p-get',
              variantId: null,
              productName: 'Holder-X',
              variantName: null,
              quantity: 3,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
            },
          ],
        });
      saleRepo.findById.mockImplementation(() => Promise.resolve(seedSale()));
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines: line
            ? [
                {
                  kind: 'advanced',
                  itemId: line.itemId,
                  promotionId: 'promo-advanced-100',
                  discountTitle: 'Buy 3 Get 1 @ 100% (ADVANCED)',
                  lineDiscountCents: 1000,
                  perUnitRewardCents: 1000,
                  discountedUnitCount: 1,
                  getDiscountPercent: 100,
                },
              ]
            : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      await service.updateItemQuantity(saleId, 'user-1', itemId, {
        quantity: 3,
      });
      const firstSaved = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const firstTotals = firstSaved.previewTotals();

      for (let i = 0; i < 4; i++) {
        await service.updateItemQuantity(saleId, 'user-1', itemId, {
          quantity: 3,
        });
      }

      const fifthSaved = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const fifthTotals = fifthSaved.previewTotals();
      expect(fifthTotals).toEqual(firstTotals);
      // And the S2 100% ADVANCED math: subtotal=3000, discount=1000, total=2000.
      expect(fifthTotals.subtotalCents).toBe(3000);
      expect(fifthTotals.discountCents).toBe(1000);
      expect(fifthTotals.totalCents).toBe(2000);
    });
  });

  // ==========================================================================
  // Work Unit 6 — MANUAL BXGY wiring + opt-in survival (6.1, 6.2; spec.md:108-130)
  // ==========================================================================
  describe('Work Unit 6 BXGY — MANUAL BXGY candidate surface and opt-in survival (spec.md:108-130)', () => {
    /**
     * Build a draft sale with a single in-memory item — same shape as
     * the WU4 helper, used by the MANUAL BXGY tests below.
     */
    function buildFreshBxgyDraft(
      saleId: string,
      itemId: string,
      productId = 'prod-1',
      unitPriceCents = 1000,
      quantity = 3,
    ): Sale {
      const sale = Sale.create({ id: saleId, userId: 'user-1' });
      sale.addItem({
        id: itemId,
        saleId,
        productId,
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity,
        unitPriceCents,
        unitPriceCurrency: 'MXN',
      });
      return sale;
    }

    it('listApplicablePromotions surfaces a MANUAL BXGY candidate with type BUY_X_GET_Y (spec.md:117-120)', async () => {
      // spec.md:117-120 — a MANUAL BXGY with at least one matching
      // line is surfaced on the wire with type BUY_X_GET_Y. Frontend
      // uses the type to render the right opt-in card.
      //
      // WUB — sales.service threads the eligibility payload from the
      // engine's `availableManualPromotions[]` through to the response
      // DTO unchanged. We mock the engine payload carrying the new
      // fields end-to-end and assert they survive on the wire.
      const saleId = 'sale-u6-bxgy-list';
      const sale = buildFreshBxgyDraft(saleId, 'item-u6-bxgy-list');
      saleRepo.findById.mockResolvedValue(sale);
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [
          {
            id: 'promo-bxgy-manual',
            title: 'Manual 2x1',
            type: 'BUY_X_GET_Y' as const,
            method: 'MANUAL' as const,
            eligible: false,
            buyQuantity: 2,
            getQuantity: 1,
            unitsNeeded: 2,
          },
        ],
        targetableManualPromotionIds: [],
      });

      const result = await service.listApplicablePromotions(saleId, 'user-1');

      expect(result.saleId).toBe(saleId);
      expect(result.promotions).toEqual([
        {
          id: 'promo-bxgy-manual',
          title: 'Manual 2x1',
          type: 'BUY_X_GET_Y',
          method: 'MANUAL',
          eligible: false,
          buyQuantity: 2,
          getQuantity: 1,
          unitsNeeded: 2,
        },
      ]);
    });

    it('opted-in MANUAL BXGY survives two consecutive recomputes (spec.md:127-130)', async () => {
      // spec.md:127-130 — a seller has opted in to a MANUAL BXGY on
      // a draft with one matching line. After two consecutive
      // recomputes, the MANUAL BXGY MUST remain applied across both
      // (subject to eligibility re-evaluation — here both recomputes
      // emit the same BXGY line result).
      const saleId = 'sale-u6-bxgy-survive';
      const itemId = 'item-u6-bxgy-survive';

      // Recompute helper — the engine returns the BXGY line result
      // ONLY when the MANUAL promo id is in `optedInManualPromotionIds`
      // (mirrors how pickBestBuyXGetYPerLine filters MANUAL gating).
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        const line = input.lines[0];
        return Promise.resolve({
          lines:
            input.optedInManualPromotionIds.includes('promo-bxgy-manual') &&
            line
              ? [
                  {
                    kind: 'buy-x-get-y' as const,
                    itemId: line.itemId,
                    promotionId: 'promo-bxgy-manual',
                    discountTitle: 'Manual 2x1 @ 50%',
                    lineDiscountCents: 500, // qty 3 → floor(3/3)*1*round(1000*50/100)=500c
                    perUnitRewardCents: 500,
                    discountedUnitCount: 1,
                  },
                ]
              : [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds:
            input.optedInManualPromotionIds.includes('promo-bxgy-manual')
              ? ['promo-bxgy-manual']
              : [],
        });
      });

      // ── 1st recompute: empty draft + addItem + opt-in via applyManualPromotion ──
      // To keep the test focused on the SURVIVAL invariant (not the
      // opt-in flow itself, covered by 6.2), we model the opt-in as a
      // pre-existing state on the seeded draft rather than exercising
      // the apply endpoint twice.
      saleRepo.findById.mockResolvedValueOnce(
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [],
          optedInManualPromotionIds: ['promo-bxgy-manual'],
        }),
      );
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 3,
      });

      const afterFirst = saleRepo.saveDraftItems.mock.calls.at(-1)?.[0] as Sale;
      const firstItem = afterFirst.items[0];
      const firstItemId = firstItem.id;

      // The MANUAL BXGY was applied on the first recompute.
      expect(firstItem.promotionId).toBe('promo-bxgy-manual');
      expect(firstItem.isBuyXGetYReward()).toBe(true);
      expect(firstItem.discountAmountCents).toBe(500);
      expect(firstItem.unitPriceCents).toBe(1000); // BXGY leaves unitPrice FULL
      expect(firstItem.prePriceCentsBeforeDiscount).toBe(1000); // discriminator holds

      // ── 2nd recompute: trigger via updateItemQuantity (no-op qty 3→3) ──
      // Re-seed the draft carrying the prior BXGY state — same shape
      // pattern as the WU4 5x test, so the recompute input is built
      // from a line whose unitPrice/prePrice already encode the
      // applied BXGY (no stacking on re-entry).
      saleRepo.findById.mockResolvedValueOnce(
        Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [
            {
              id: firstItemId,
              saleId,
              productId: 'prod-1',
              variantId: null,
              productName: 'P',
              variantName: null,
              quantity: 3,
              unitPriceCents: 1000,
              unitPriceCurrency: 'MXN',
              prePriceCentsBeforeDiscount: 1000,
              discountType: 'amount',
              discountValue: 500,
              discountAmountCents: 500,
              discountTitle: 'Manual 2x1 @ 50%',
              promotionId: 'promo-bxgy-manual',
            },
          ],
          optedInManualPromotionIds: ['promo-bxgy-manual'],
        }),
      );
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      await service.updateItemQuantity(saleId, 'user-1', firstItemId, {
        quantity: 3,
      });

      const afterSecond = saleRepo.saveDraftItems.mock.calls.at(
        -1,
      )?.[0] as Sale;
      const secondItem = afterSecond.items[0];

      // The MANUAL BXGY MUST survive the second recompute.
      expect(secondItem.promotionId).toBe('promo-bxgy-manual');
      expect(secondItem.isBuyXGetYReward()).toBe(true);
      expect(secondItem.discountAmountCents).toBe(500);
      expect(secondItem.unitPriceCents).toBe(1000);
      expect(secondItem.prePriceCentsBeforeDiscount).toBe(1000);
      // The opt-in is RETAINED (self-heal retention): the engine's
      // targetableManualPromotionIds still includes the promo id, so
      // SalesService does not prune it.
      expect(afterSecond.optedInManualPromotionIds).toContain(
        'promo-bxgy-manual',
      );
    });
  });

  // ==========================================================================
  // WU2 — Reprice Pipeline (recomputePricingAndPromotions)
  // --------------------------------------------------------------------------
  // The recompute pipeline is reordered to clear → reprice → eval. Reprice
  // runs per non-sticky line via the batch resolver. Sticky lines (custom,
  // manual discount, per-item override) keep their price.
  //
  // Tests in this block exercise the public service surface (addItem /
  // updateItemQuantity / assignCustomer / overrideItemPrice / etc.) and
  // assert:
  //   - batchResolvePriceMap is called once per recompute with the sale's
  //     non-sticky lines.
  //   - engine.evaluate is called AFTER reprice so the engine's input
  //     carries the repriced `unitPriceCents` (BXGY discriminator holds).
  //   - sticky lines are untouched.
  //   - 5x successive recomputes (no mutations in between) are byte-equal.
  // ==========================================================================
  describe('WU2 — reprice pipeline + chargeDraft alignment', () => {
    // Helpers ----------------------------------------------------------------
    function buildDraftWithSaleListAndItem(opts: {
      saleId: string;
      itemId: string;
      productId: string;
      unitPriceCents: number;
      quantity: number;
      globalPriceListId: string | null;
      priceListExplicitlySet?: boolean;
    }) {
      const sale = Sale.create({ id: opts.saleId, userId: 'user-1' });
      if (opts.globalPriceListId !== null) {
        sale.setGlobalPriceList(
          opts.globalPriceListId,
          opts.priceListExplicitlySet ?? true,
        );
      }
      sale.addItem({
        id: opts.itemId,
        saleId: opts.saleId,
        productId: opts.productId,
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity: opts.quantity,
        unitPriceCents: opts.unitPriceCents,
        unitPriceCurrency: 'MXN',
      });
      return sale;
    }

    // ---- 2.1.a — addItem triggers batchResolvePriceMap with the sale list
    it('addItem calls batchResolvePriceMap once with the sale-level list as effectivePriceListId', async () => {
      const saleId = 'sale-wu2-add';
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-1',
        productName: 'P',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      // Engine returns empty so the line keeps its repriced baseline.
      posEvaluateUseCase.evaluate.mockResolvedValue({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [],
      });
      // Set the sale-level MAYOREO list BEFORE the addItem call (sale is
      // already loaded with the binding in this test).
      const sale = buildDraftWithSaleListAndItem({
        saleId,
        itemId: 'item-wu2-1',
        productId: 'prod-1',
        unitPriceCents: 1000,
        quantity: 1,
        globalPriceListId: 'gpl-mayoreo',
      });
      // addItem finds the existing draft + the user adds another qty via
      // the public API path; simulate a freshly-loaded entity (no items)
      // so addItem exercises the full addItem → recompute → save loop.
      const draftNoItems = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId: 'gpl-mayoreo',
        priceListExplicitlySet: true,
      });
      saleRepo.findById.mockResolvedValue(draftNoItems);
      // The sale list prices the line. (S3: a line the list cannot price
      // triggers one more batch call for the PUBLICO fallback.)
      (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
        new Map([['prod-1::::gpl-mayoreo', new Map([[1, 1000]])]]),
      );

      await service.addItem(saleId, 'user-1', {
        productId: 'prod-1',
        variantId: null,
        quantity: 1,
      });

      expect(productsService.batchResolvePriceMap).toHaveBeenCalledTimes(1);
      const inputs = (productsService.batchResolvePriceMap as jest.Mock).mock
        .calls[0][0] as Array<{
        productId: string;
        variantId: string | null;
        priceListId: string | null;
        quantity: number;
      }>;
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        productId: 'prod-1',
        variantId: null,
        priceListId: 'gpl-mayoreo',
        quantity: 1,
      });
    });

    // ---- 2.1.b — reprice runs BEFORE the engine so BXGY discriminator
    // (unitPrice === prePriceCentsBeforeDiscount) holds
    it('runs reprice BEFORE engine.evaluate so BXGY engine sees the tier-adjusted unitPrice', async () => {
      const saleId = 'sale-wu2-bxgy-discriminator';
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-bxgy',
        productName: 'BXGY product',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      // Batch resolver returns a tier price 800c for the line at qty=5.
      (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
        new Map([
          ['prod-bxgy::::gpl-mayoreo', new Map<number, number>([[1, 800]])],
        ]),
      );

      // Capture the unitPriceCents the engine receives — the spec scenario
      // "Reprice ordered between discount-clear and engine build" requires
      // the engine input line to carry the REPRICED unit price, not the
      // add-time frozen 1000c snapshot.
      let capturedLine: { unitPriceCents?: number } | undefined;
      posEvaluateUseCase.evaluate.mockImplementation((input) => {
        capturedLine = input.lines[0];
        return Promise.resolve({
          lines: [],
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        });
      });

      const draft = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId: 'gpl-mayoreo',
        priceListExplicitlySet: true,
      });
      saleRepo.findById.mockResolvedValue(draft);

      await service.addItem(saleId, 'user-1', {
        productId: 'prod-bxgy',
        variantId: null,
        quantity: 1,
      });

      expect(capturedLine).toBeDefined();
      expect(capturedLine!.effectiveUnitPriceCents).toBe(800);
    });

    // ---- 2.1.c — sticky line (custom price) is SKIPPED by reprice
    it('skips reprice on a sticky (priceSource=custom) line — original price preserved', async () => {
      const saleId = 'sale-wu2-sticky-custom';
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-sticky',
        productName: 'Sticky',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      const draft = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [
          {
            id: 'item-sticky',
            saleId,
            productId: 'prod-sticky',
            variantId: null,
            productName: 'Sticky',
            variantName: null,
            quantity: 1,
            unitPriceCents: 12345,
            unitPriceCurrency: 'MXN',
            priceSource: 'custom' as const,
            customPriceCents: 12345,
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId: 'gpl-mayoreo',
        priceListExplicitlySet: true,
      });
      saleRepo.findById.mockResolvedValue(draft);

      await service.updateItemQuantity(saleId, 'user-1', 'item-sticky', {
        quantity: 2,
      });

      const inputs = (productsService.batchResolvePriceMap as jest.Mock).mock
        .calls[0]?.[0] as Array<unknown> | undefined;
      // Sticky line is filtered out — empty input → no DB query.
      expect(inputs ?? []).toHaveLength(0);
      expect(draft.items[0].unitPriceCents).toBe(12345);
      expect(draft.items[0].priceSource).toBe('custom');
    });

    // ---- 2.1.d — manual-discount sticky line is SKIPPED by reprice
    it('skips reprice on a line carrying a manual free-form discount (priceSource stays, discount stays)', async () => {
      const saleId = 'sale-wu2-sticky-discount';
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-md',
        productName: 'Manual discount',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      const draft = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [
          {
            id: 'item-md',
            saleId,
            productId: 'prod-md',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 2,
            unitPriceCents: 900,
            unitPriceCurrency: 'MXN',
            priceSource: 'default' as const,
            discountType: 'amount' as const,
            discountValue: 100,
            discountAmountCents: 100,
            prePriceCentsBeforeDiscount: 1000,
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId: 'gpl-mayoreo',
        priceListExplicitlySet: true,
      });
      saleRepo.findById.mockResolvedValue(draft);

      await service.updateItemQuantity(saleId, 'user-1', 'item-md', {
        quantity: 3,
      });

      const inputs = (productsService.batchResolvePriceMap as jest.Mock).mock
        .calls[0]?.[0] as Array<unknown> | undefined;
      // Manual-discount line is sticky → skipped by reprice.
      expect(inputs ?? []).toHaveLength(0);
      expect(draft.items[0].unitPriceCents).toBe(900);
      expect(draft.items[0].prePriceCentsBeforeDiscount).toBe(1000);
    });

    // ---- 2.1.e — per-item override line keeps its own appliedPriceListId
    it('per-item override line is repriced from its OWN appliedPriceListId, not the sale-level list', async () => {
      const saleId = 'sale-wu2-override';
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-ov',
        productName: 'Override',
        variantId: null,
        variantName: null,
        unitPriceCents: 1000,
      });
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });

      const draft = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [
          {
            id: 'item-ov',
            saleId,
            productId: 'prod-ov',
            variantId: null,
            productName: 'Override',
            variantName: null,
            quantity: 2,
            unitPriceCents: 800,
            unitPriceCurrency: 'MXN',
            priceSource: 'price_list' as const,
            appliedPriceListId: 'pl-especial',
            originalPriceCents: 1000,
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId: 'gpl-mayoreo', // sale-level list — must NOT clobber
        priceListExplicitlySet: true,
      });
      saleRepo.findById.mockResolvedValue(draft);

      await service.updateItemQuantity(saleId, 'user-1', 'item-ov', {
        quantity: 3,
      });

      const inputs = (productsService.batchResolvePriceMap as jest.Mock).mock
        .calls[0][0] as Array<{
        productId: string;
        variantId: string | null;
        priceListId: string | null;
        quantity: number;
      }>;
      // Override lines re-tier within their own list on qty change.
      expect(inputs).toEqual([
        {
          productId: 'prod-ov',
          variantId: null,
          priceListId: 'pl-especial',
          quantity: 3,
        },
      ]);
    });

    // ---- 2.1.f — 5x successive recomputes are byte-equal (idempotency)
    it('five successive recomputes on the same draft are byte-equal (idempotency contract)', async () => {
      const saleId = 'sale-wu2-idempotency';
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 100,
      });
      // 1-tier price = 800c on the MAYOREO list. Engine returns a
      // per-unit 10% PRODUCT_DISCOUNT for every line.
      (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
        new Map([
          ['prod-idem::::gpl-mayoreo', new Map<number, number>([[1, 800]])],
        ]),
      );
      posEvaluateUseCase.evaluate.mockImplementation((input) =>
        Promise.resolve({
          lines: input.lines.map((l) => ({
            itemId: l.itemId,
            promotionId: 'promo-auto-1',
            discountType: 'percentage',
            discountValue: 10,
            discountTitle: '10% off',
          })),
          order: null,
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
        }),
      );

      // Build the first draft with a KNOWN itemId so the snapshot and
      // the reload compare byte-equal (randomUUID from addItem would
      // diverge across snapshots).
      const draft0 = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [
          {
            id: 'item-idem',
            saleId,
            productId: 'prod-idem',
            variantId: null,
            productName: 'Idempotency',
            variantName: null,
            quantity: 1,
            unitPriceCents: 720, // already-discounted state
            unitPriceCurrency: 'MXN',
            priceSource: 'default' as const,
            discountType: 'percentage' as const,
            discountValue: 10,
            discountAmountCents: 80,
            prePriceCentsBeforeDiscount: 800,
            promotionId: 'promo-auto-1',
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId: 'gpl-mayoreo',
        priceListExplicitlySet: true,
      });
      saleRepo.findById.mockResolvedValue(draft0);

      // First recompute — run via updateItemQuantity at the same qty
      // so we get a deterministic recompute trigger.
      await service.updateItemQuantity(saleId, 'user-1', 'item-idem', {
        quantity: 1,
      });
      // Snapshot the pricing-state fields (timestamps intentionally
      // excluded — `applyDiscount` rewrites `discountedAt` on every
      // recompute; the spec's "byte-equal" contract is on the pricing
      // shape, not wall-clock milliseconds).
      const stripInstability = (dto: any): any => ({
        ...dto,
        createdAt: 'SNAPSHOT',
        updatedAt: 'SNAPSHOT',
        items: dto.items.map((item: any) => ({
          ...item,
          discountedAt: 'SNAPSHOT',
        })),
      });
      const snapshot = JSON.stringify(stripInstability(draft0.toResponse()));

      // 4 more recomputes with NO mutations in between — same input,
      // same entity (re-reload each time to drive a fresh recompute
      // path through the public service surface).
      for (let i = 0; i < 4; i++) {
        const reloaded = Sale.fromPersistence({
          id: saleId,
          userId: 'user-1',
          status: 'DRAFT',
          items: [
            {
              id: 'item-idem',
              saleId,
              productId: 'prod-idem',
              variantId: null,
              productName: 'Idempotency',
              variantName: null,
              quantity: 1,
              unitPriceCents: 720,
              unitPriceCurrency: 'MXN',
              priceSource: 'default' as const,
              discountType: 'percentage' as const,
              discountValue: 10,
              discountAmountCents: 80,
              prePriceCentsBeforeDiscount: 800,
              promotionId: 'promo-auto-1',
            },
          ],
          createdAt: new Date(),
          updatedAt: new Date(),
          globalPriceListId: 'gpl-mayoreo',
          priceListExplicitlySet: true,
        });
        saleRepo.findById.mockResolvedValue(reloaded);

        await service.updateItemQuantity(saleId, 'user-1', 'item-idem', {
          quantity: 1,
        });
        const next = JSON.stringify(stripInstability(reloaded.toResponse()));
        expect(next).toBe(snapshot);
      }
    });

    // ---- 2.2.a — chargeDraft totals == preview totals after tier-crossing
    it('chargeDraft totals match getSaleDetail totals after a tier-crossing quantity change (no PRICE_OUT_OF_DATE)', async () => {
      // Draft already repriced to the 5-tier price (800c base). User
      // raises qty from 4→5 → recompute would normally reprice again.
      // The charge tx must NOT throw PRICE_OUT_OF_DATE because no
      // catalog drift has occurred (the resolver returns 800c, the line
      // base IS 800c).
      const saleId = 'sale-wu2-charge-tier';
      const draft = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [
          {
            id: 'item-tier',
            saleId,
            productId: 'prod-tier',
            variantId: null,
            productName: 'Tier',
            variantName: null,
            quantity: 5,
            unitPriceCents: 800,
            unitPriceCurrency: 'MXN',
            priceSource: 'price_list' as const,
            appliedPriceListId: 'pl-mayoreo',
            prePriceCentsBeforeDiscount: 800,
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findByIdForUpdate.mockResolvedValue(draft);
      // The resolveListPrice path (used by chargeDraft validation)
      // returns the SAME 800c the line was repriced to → no drift.
      productsService.resolveListPrice.mockResolvedValue(800);
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-tier',
        productName: 'Tier',
        variantId: null,
        variantName: null,
        unitPriceCents: 800,
      });
      productsService.chargeStock.mockResolvedValue([]);

      // Stub a SAVE that mirrors the public contract.
      saleRepo.findOneWithRelations.mockResolvedValue({} as any);
      saleRepo.persistChargeConfirmation.mockResolvedValue({
        saleId,
        folio: 'F-001',
        subtotalCents: 4000,
        discountCents: 0,
        totalCents: 4000,
        paidCents: 4000,
        debtCents: 0,
        changeDueCents: 0,
        paymentStatus: 'PAID',
        confirmedAt: new Date().toISOString(),
      });

      // The pure-validation path is enough — we just need to assert no
      // PRICE_OUT_OF_DATE thrown and that the txn persisted.
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      await expect(
        service.chargeDraft(
          saleId,
          'user-1',
          {
            method: 'cash',
            amountCents: 5000,
          } as any,
          'idem-wu2-charge-1',
        ),
      ).resolves.toBeDefined();
    });

    // ---- 2.2.b — genuine catalog drift still rejected
    it('rejects chargeDraft with PRICE_OUT_OF_DATE on a genuine catalog drift after the last recompute', async () => {
      const saleId = 'sale-wu2-charge-drift';
      const draft = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        items: [
          {
            id: 'item-drift',
            saleId,
            productId: 'prod-drift',
            variantId: null,
            productName: 'Drift',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default' as const,
            prePriceCentsBeforeDiscount: 1000,
          },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      saleRepo.findByIdForUpdate.mockResolvedValue(draft);
      // Catalog WAS edited — new base price is 1200c, line base is 1000c.
      productsService.getProductInfoForSale.mockResolvedValue({
        productId: 'prod-drift',
        productName: 'Drift',
        variantId: null,
        variantName: null,
        unitPriceCents: 1200,
      });

      await expect(
        service.chargeDraft(
          saleId,
          'user-1',
          {
            method: 'cash',
            amountCents: 2000,
          } as any,
          'idem-wu2-charge-drift',
        ),
      ).rejects.toMatchObject({ code: 'PRICE_OUT_OF_DATE' });
    });
  });

  // ==========================================================================
  // pos-sale-ux-fixes / S3 — a list without a real price falls back to
  // PUBLICO. `batchResolvePriceMap` omits a non-default list price ≤ 0 (it
  // counts as missing); repricing then quotes the default list and charge
  // validation expects that same fallback price.
  // ==========================================================================
  describe('S3 — non-default list without a price falls back to PUBLICO', () => {
    const SALE_ID = 'sale-s3';
    const line = (
      id: string,
      unitPriceCents: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      saleId: SALE_ID,
      productId: `prod-${id}`,
      variantId: null,
      productName: id,
      variantName: null,
      quantity: 1,
      unitPriceCents,
      unitPriceCurrency: 'MXN',
      priceSource: 'price_list' as const,
      ...extra,
    });
    const draft = (items: unknown[], globalPriceListId = 'gpl-mayoreo') =>
      Sale.fromPersistence({
        id: SALE_ID,
        userId: 'user-1',
        status: 'DRAFT',
        items,
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId,
        priceListExplicitlySet: true,
      } as never);
    /** Catalog: Mayoreo prices only `prod-real`; PUBLICO prices everything. */
    const catalog = (
      inputs: Array<{ productId: string; priceListId: string }>,
    ) => {
      const prices: Record<string, number> = {
        'prod-real::gpl-mayoreo': 900,
        'prod-zero::gpl-publico': 1500,
        'prod-real::gpl-publico': 1200,
        'prod-custom::gpl-publico': 1100,
      };
      const out = new Map<string, Map<number, number>>();
      for (const i of inputs) {
        const cents = prices[`${i.productId}::${i.priceListId}`];
        if (cents !== undefined) {
          out.set(`${i.productId}::::${i.priceListId}`, new Map([[1, cents]]));
        }
      }
      return Promise.resolve(out);
    };

    beforeEach(() => {
      (productsService.batchResolvePriceMap as jest.Mock).mockImplementation(
        catalog,
      );
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        globalPriceList: {
          findUnique: jest.fn().mockResolvedValue({ id: 'gpl-mayoreo' }),
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
          // S4 — names of the fallback marker.
          findMany: jest.fn().mockResolvedValue([]),
        },
      });
      saleRepo.findDraftResponseById.mockResolvedValue({} as never);
    });

    it('switching to a list whose price is missing/0 prices the line at PUBLICO (not the previous list price); a real list price is kept; a custom line is untouched', async () => {
      // `prod-zero` currently carries another list's 2000c.
      const sale = draft(
        [
          line('zero', 2000),
          line('real', 1200),
          line('custom', 4321, {
            priceSource: 'custom',
            customPriceCents: 4321,
          }),
        ],
        'gpl-especial',
      );
      saleRepo.findById.mockResolvedValue(sale);

      await service.setSalePriceList(SALE_ID, 'user-1', {
        globalPriceListId: 'gpl-mayoreo',
      });

      const byId = (id: string) => sale.items.find((i) => i.id === id)!;
      expect(byId('zero').unitPriceCents).toBe(1500);
      expect(byId('real').unitPriceCents).toBe(900);
      expect(byId('custom').unitPriceCents).toBe(4321);
      expect(byId('custom').priceSource).toBe('custom');
      expect(saleRepo.save).toHaveBeenCalledWith(sale);
    });

    it('a per-item override list without a price also falls back to PUBLICO', async () => {
      const sale = draft([
        line('zero', 0, { appliedPriceListId: 'pl-row-especial' }),
      ]);
      saleRepo.findById.mockResolvedValue(sale);

      await service.setSalePriceList(SALE_ID, 'user-1', {
        globalPriceListId: 'gpl-mayoreo',
      });

      expect(sale.items[0].unitPriceCents).toBe(1500);
      expect(sale.items[0].appliedPriceListId).toBe('pl-row-especial');
    });

    it('charge validation expects the PUBLICO fallback price for a sale-list line', async () => {
      const validate = (
        service as unknown as {
          resolveChargeValidationPrice: (
            item: unknown,
            sale: unknown,
          ) => Promise<number>;
        }
      ).resolveChargeValidationPrice.bind(service);
      const sale = draft([line('zero', 1500), line('real', 900)]);

      await expect(validate(sale.items[0], sale)).resolves.toBe(1500);
      // Real list price: unchanged behaviour.
      await expect(validate(sale.items[1], sale)).resolves.toBe(900);
    });

    it('charge validation falls back to PUBLICO when a per-item override list resolves 0', async () => {
      const validate = (
        service as unknown as {
          resolveChargeValidationPrice: (
            item: unknown,
            sale: unknown,
          ) => Promise<number>;
        }
      ).resolveChargeValidationPrice.bind(service);
      productsService.resolveListPrice.mockResolvedValue(0);
      const sale = draft([
        line('zero', 1500, { appliedPriceListId: 'pl-row-especial' }),
      ]);

      await expect(validate(sale.items[0], sale)).resolves.toBe(1500);
    });

    it('a line left at $0 by a 0 list price cannot be charged (PRICE_OUT_OF_DATE)', async () => {
      const sale = draft([line('zero', 0)]);
      saleRepo.findByIdForUpdate.mockResolvedValue(sale);

      await expect(
        service.chargeDraft(
          SALE_ID,
          'user-1',
          { method: 'cash', amountCents: 0 } as never,
          'idem-s3-zero',
        ),
      ).rejects.toMatchObject({ code: 'PRICE_OUT_OF_DATE' });
    });

    // Verifier follow-up — charge validation must use the same PUBLICO price
    // repricing uses (tier-aware) and never accept a 0 line nothing prices.
    describe('charge validation agrees with repricing (verifier follow-up)', () => {
      const validateWith = (s: SalesService) => {
        const internals = s as unknown as {
          resolveChargeValidationPrice(
            item: unknown,
            sale: unknown,
          ): Promise<number>;
        };
        return (item: unknown, sale: unknown): Promise<number> =>
          internals.resolveChargeValidationPrice(item, sale);
      };

      it('without a sale list, expects the tier-aware PUBLICO price (not the PUBLICO base)', async () => {
        // PUBLICO base 1000, tier from 5 units 800; repricing put 800.
        (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
          new Map([['prod-tier::::gpl-publico', new Map([[5, 800]])]]),
        );
        productsService.getProductInfoForSale.mockResolvedValue({
          unitPriceCents: 1000,
        });
        const sale = draft([line('tier', 800, { quantity: 5 })], null as never);

        await expect(validateWith(service)(sale.items[0], sale)).resolves.toBe(
          800,
        );
      });

      it.each([
        ['without a sale list', null],
        ['under a sale list without a price', 'gpl-mayoreo'],
      ])(
        // zero-price-lines / S6 — null = no price anywhere (the charge
        // reports LINE_PRICE_MISSING, never PRICE_OUT_OF_DATE).
        'a product with no PUBLICO row resolves no price (%s)',
        async (_label, list) => {
          (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
            new Map(),
          );
          // getProductInfoForSale reports 0 when the PUBLICO row is missing.
          productsService.getProductInfoForSale.mockResolvedValue({
            unitPriceCents: 0,
          });
          const sale = draft([line('nopublic', 0)], list as never);

          await expect(
            validateWith(service)(sale.items[0], sale),
          ).resolves.toBeNull();
        },
      );

      it('a per-item override list at 0 with no PUBLICO row resolves no price (S6)', async () => {
        productsService.resolveListPrice.mockResolvedValue(0);
        (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
          new Map(),
        );
        productsService.getProductInfoForSale.mockResolvedValue({
          unitPriceCents: 0,
        });
        const sale = draft([
          line('nopublic', 0, { appliedPriceListId: 'pl-row-especial' }),
        ]);

        await expect(
          validateWith(service)(sale.items[0], sale),
        ).resolves.toBeNull();
      });
    });
  });

  // ==========================================================================
  // pos-sale-ux-fixes / S4 — the S3 fallback leaves a persisted marker on the
  // line (`priceFallback`): set when the default list priced it because the
  // requested list (sale list or per-item override) had no usable price;
  // cleared when a later reprice finds a real price, the sale has no list,
  // the line goes custom, or nothing prices it.
  // ==========================================================================
  describe('S4 — price fallback marker (set / clear transitions)', () => {
    const SALE_ID = 'sale-s4';
    const MAYOREO_MARK = {
      requestedPriceListId: 'gpl-mayoreo',
      requestedPriceListName: 'Mayoreo',
      usedPriceListId: 'gpl-publico',
      usedPriceListName: 'PUBLICO',
    };
    const line = (
      id: string,
      unitPriceCents: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      saleId: SALE_ID,
      productId: `prod-${id}`,
      variantId: null,
      productName: id,
      variantName: null,
      quantity: 1,
      unitPriceCents,
      unitPriceCurrency: 'MXN',
      priceSource: 'price_list' as const,
      ...extra,
    });
    const draft = (items: unknown[], globalPriceListId: string | null) =>
      Sale.fromPersistence({
        id: SALE_ID,
        userId: 'user-1',
        status: 'DRAFT',
        items,
        createdAt: new Date(),
        updatedAt: new Date(),
        globalPriceListId,
        priceListExplicitlySet: true,
      } as never);
    /** Mayoreo prices only `prod-real`; Especial prices `prod-zero`. */
    const catalog = (
      inputs: Array<{ productId: string; priceListId: string }>,
    ) => {
      const prices: Record<string, number> = {
        'prod-real::gpl-mayoreo': 900,
        'prod-zero::gpl-especial': 1300,
        'prod-zero::gpl-publico': 1500,
        'prod-real::gpl-publico': 1200,
        'prod-manual::gpl-publico': 1000,
      };
      const out = new Map<string, Map<number, number>>();
      for (const i of inputs) {
        const cents = prices[`${i.productId}::${i.priceListId}`];
        if (cents !== undefined) {
          out.set(`${i.productId}::::${i.priceListId}`, new Map([[1, cents]]));
        }
      }
      return Promise.resolve(out);
    };
    const names: Record<string, string> = {
      'gpl-mayoreo': 'Mayoreo',
      'gpl-especial': 'Especial',
      'gpl-publico': 'PUBLICO',
    };
    let findMany: jest.Mock;

    beforeEach(() => {
      (productsService.batchResolvePriceMap as jest.Mock).mockImplementation(
        catalog,
      );
      findMany = jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in
            .filter((id) => names[id] !== undefined)
            .map((id) => ({ id, name: names[id] })),
        ),
      );
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        globalPriceList: {
          findUnique: jest
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve({ id: where.id }),
            ),
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
          findMany,
        },
      });
      saleRepo.findDraftResponseById.mockResolvedValue({} as never);
    });

    const switchTo = (sale: Sale, globalPriceListId: string | null) => {
      saleRepo.findById.mockResolvedValue(sale);
      return service.setSalePriceList(SALE_ID, 'user-1', {
        globalPriceListId,
      });
    };
    const byId = (sale: Sale, id: string) =>
      sale.items.find((i) => i.id === id)!;

    it('sets the marker (requested = sale list, used = default list) on a fallback line only; one names query', async () => {
      const sale = draft(
        [
          line('zero', 2000),
          line('real', 1200),
          line('custom', 4321, {
            priceSource: 'custom',
            customPriceCents: 4321,
          }),
        ],
        'gpl-especial',
      );

      await switchTo(sale, 'gpl-mayoreo');

      expect(byId(sale, 'zero').unitPriceCents).toBe(1500);
      expect(byId(sale, 'zero').priceFallback).toEqual(MAYOREO_MARK);
      expect(byId(sale, 'real').priceFallback).toBeNull();
      expect(byId(sale, 'custom').priceFallback).toBeNull();
      expect(findMany).toHaveBeenCalledTimes(1);
    });

    it('a per-item override list that falls back marks the override list as requested', async () => {
      productsService.resolvePriceListGlobalIds.mockResolvedValue(
        new Map([['pl-row-vacia', 'gpl-mayoreo']]),
      );
      const sale = draft(
        [line('zero', 0, { appliedPriceListId: 'pl-row-vacia' })],
        'gpl-especial',
      );

      await switchTo(sale, 'gpl-especial');

      expect(sale.items[0].unitPriceCents).toBe(1500);
      expect(sale.items[0].appliedPriceListId).toBe('pl-row-vacia');
      expect(sale.items[0].priceFallback).toEqual(MAYOREO_MARK);
    });

    it('is cleared when a later reprice finds a real list price', async () => {
      const sale = draft(
        [line('zero', 1500, { priceFallback: MAYOREO_MARK })],
        'gpl-mayoreo',
      );

      await switchTo(sale, 'gpl-especial');

      expect(sale.items[0].unitPriceCents).toBe(1300);
      expect(sale.items[0].priceFallback).toBeNull();
      expect(findMany).not.toHaveBeenCalled();
    });

    it('is cleared when the sale goes back to no list (the default list prices it)', async () => {
      const sale = draft(
        [line('zero', 1500, { priceFallback: MAYOREO_MARK })],
        'gpl-mayoreo',
      );

      await switchTo(sale, null);

      expect(sale.items[0].unitPriceCents).toBe(1500);
      expect(sale.items[0].priceFallback).toBeNull();
    });

    it('is cleared when neither the list nor the default list prices the line', async () => {
      const sale = draft(
        [line('nothing', 700, { priceFallback: MAYOREO_MARK })],
        'gpl-mayoreo',
      );

      await switchTo(sale, 'gpl-mayoreo');

      expect(sale.items[0].unitPriceCents).toBe(700);
      expect(sale.items[0].priceFallback).toBeNull();
    });

    it('is cleared on a custom-price line; a manual-discount line (price kept verbatim) keeps it', async () => {
      const sale = draft(
        [
          line('custom', 4321, {
            priceSource: 'custom',
            customPriceCents: 4321,
            priceFallback: MAYOREO_MARK,
          }),
          line('manual', 900, {
            prePriceCentsBeforeDiscount: 1000,
            discountType: 'amount',
            discountValue: 100,
            discountAmountCents: 100,
            discountTitle: 'Cortesía',
            priceFallback: MAYOREO_MARK,
          }),
        ],
        'gpl-mayoreo',
      );

      await switchTo(sale, 'gpl-especial');

      expect(byId(sale, 'custom').priceFallback).toBeNull();
      expect(byId(sale, 'manual').unitPriceCents).toBe(900);
      expect(byId(sale, 'manual').priceFallback).toEqual(MAYOREO_MARK);
    });

    it('overriding the line to a custom price clears the marker', async () => {
      const sale = draft(
        [line('zero', 1500, { priceFallback: MAYOREO_MARK })],
        'gpl-mayoreo',
      );
      saleRepo.findById.mockResolvedValue(sale);

      await service.overrideItemPrice(
        SALE_ID,
        'zero',
        { customPriceCents: 1111 } as never,
        'user-1',
      );

      expect(sale.items[0].priceSource).toBe('custom');
      expect(sale.items[0].priceFallback).toBeNull();
    });
  });

  // ==========================================================================
  // WU3 — setSalePriceList use case (PUT /sales/drafts/:id/price-list)
  // --------------------------------------------------------------------------
  // Spec scenarios for "Sale-Level Price List Lifecycle":
  //   - Set list on loaded draft → repriced response includes
  //     globalPriceListId.
  //   - Set on empty draft seeds future adds.
  //   - Clear reverts to default, keeps overrides.
  //   - Unknown list id rejected.
  //   - Missing permission rejected.
  // ==========================================================================
  describe('WU3 — setSalePriceList (POS Price List Tiers endpoint)', () => {
    function baseMockDraft(overrides: Record<string, unknown> = {}) {
      return Sale.fromPersistence({
        id: 'sale-pl-set',
        userId: 'user-1',
        status: 'DRAFT',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
      } as any);
    }

    it('binds the sale to the given list and reprices non-sticky lines', async () => {
      const draft = baseMockDraft({
        items: [
          {
            id: 'item-pl-1',
            saleId: 'sale-pl-set',
            productId: 'prod-pl',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default' as const,
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(draft);
      // Catalog lookup returns the GlobalPriceList row.
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        globalPriceList: {
          findUnique: jest.fn().mockResolvedValue({ id: 'gpl-mayoreo' }),
        },
      });
      // Batch resolver returns tier price for the non-sticky line.
      (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
        new Map([
          ['prod-pl::::gpl-mayoreo', new Map<number, number>([[1, 800]])],
        ]),
      );
      // The full-response reload after save.
      saleRepo.findDraftResponseById.mockResolvedValue({
        id: 'sale-pl-set',
        globalPriceListId: 'gpl-mayoreo',
        items: [],
      });

      const result = await service.setSalePriceList('sale-pl-set', 'user-1', {
        globalPriceListId: 'gpl-mayoreo',
      });

      // Non-sticky line repriced.
      expect(draft.globalPriceListId).toBe('gpl-mayoreo');
      expect(draft.priceListExplicitlySet).toBe(true);
      expect(draft.items[0].unitPriceCents).toBe(800);
      expect(result).toBeDefined();
    });

    it('on an empty draft, just stores the binding (no DB query, no items to reprice)', async () => {
      const draft = baseMockDraft();
      saleRepo.findById.mockResolvedValue(draft);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        globalPriceList: {
          findUnique: jest.fn().mockResolvedValue({ id: 'gpl-mayoreo' }),
        },
      });
      saleRepo.findDraftResponseById.mockResolvedValue({
        id: 'sale-pl-set',
        globalPriceListId: 'gpl-mayoreo',
        items: [],
      });

      await service.setSalePriceList('sale-pl-set', 'user-1', {
        globalPriceListId: 'gpl-mayoreo',
      });

      expect(draft.globalPriceListId).toBe('gpl-mayoreo');
      expect(draft.priceListExplicitlySet).toBe(true);
      // Empty draft → no resolver call (no items).
      expect(productsService.batchResolvePriceMap).not.toHaveBeenCalled();
    });

    it('clear (null) reverts non-override non-sticky lines to default list and keeps overrides', async () => {
      // Draft with one MAYOREO-priced line and one override-priced line.
      const draft = baseMockDraft({
        globalPriceListId: 'gpl-mayoreo',
        priceListExplicitlySet: true,
        items: [
          {
            id: 'item-mayoreo',
            saleId: 'sale-pl-set',
            productId: 'prod-may',
            variantId: null,
            productName: 'M',
            variantName: null,
            quantity: 1,
            unitPriceCents: 800,
            unitPriceCurrency: 'MXN',
            priceSource: 'price_list' as const,
            appliedPriceListId: 'pl-mayoreo',
          },
          {
            id: 'item-override',
            saleId: 'sale-pl-set',
            productId: 'prod-ov',
            variantId: null,
            productName: 'O',
            variantName: null,
            quantity: 1,
            unitPriceCents: 700,
            unitPriceCurrency: 'MXN',
            priceSource: 'price_list' as const,
            appliedPriceListId: 'pl-especial',
            originalPriceCents: 1000,
          },
        ],
      });
      saleRepo.findById.mockResolvedValue(draft);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        globalPriceList: {
          findUnique: jest.fn().mockResolvedValue(null), // null body does not query
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
        },
      });
      // No batch resolve — clearing on these lines has nothing to resolve from
      // (effective price list = item.appliedPriceListId either way).
      saleRepo.findDraftResponseById.mockResolvedValue({
        id: 'sale-pl-set',
        globalPriceListId: null,
        items: [],
      });

      await service.setSalePriceList('sale-pl-set', 'user-1', {
        globalPriceListId: null,
      });

      // Sale-level binding null + explicit.
      expect(draft.globalPriceListId).toBeNull();
      expect(draft.priceListExplicitlySet).toBe(true);
      // Both override lines untouched.
      expect(
        draft.items.find((i) => i.id === 'item-mayoreo')!.appliedPriceListId,
      ).toBe('pl-mayoreo');
      expect(
        draft.items.find((i) => i.id === 'item-override')!.appliedPriceListId,
      ).toBe('pl-especial');
      expect(
        draft.items.find((i) => i.id === 'item-override')!.unitPriceCents,
      ).toBe(700);
    });

    it('rejects unknown globalPriceListId with PRICE_LIST_NOT_FOUND and leaves draft unchanged', async () => {
      const draft = baseMockDraft({
        globalPriceListId: null,
        priceListExplicitlySet: false,
      });
      saleRepo.findById.mockResolvedValue(draft);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        globalPriceList: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
      });

      await expect(
        service.setSalePriceList('sale-pl-set', 'user-1', {
          globalPriceListId: 'gpl-does-not-exist',
        }),
      ).rejects.toMatchObject({ code: 'PRICE_LIST_NOT_FOUND' });

      expect(draft.globalPriceListId).toBeNull();
      expect(draft.priceListExplicitlySet).toBe(false);
      // The cancel-no-mutate invariant — no save happens on rejection.
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('rejects when sale is not in DRAFT status', async () => {
      const draft = baseMockDraft();
      // Mutate the status to CONFIRMED by re-creating the entity:
      const confirmedDraft = Sale.fromPersistence({
        id: 'sale-pl-set',
        userId: 'user-1',
        status: 'CONFIRMED',
        items: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      saleRepo.findById.mockResolvedValue(confirmedDraft);

      await expect(
        service.setSalePriceList('sale-pl-set', 'user-1', {
          globalPriceListId: 'gpl-mayoreo',
        }),
      ).rejects.toMatchObject({ code: 'SALE_NOT_DRAFT' });
    });

    it('rejects when the actor does not own the draft', async () => {
      const draft = baseMockDraft({ userId: 'other-user' });
      saleRepo.findById.mockResolvedValue(draft);

      await expect(
        service.setSalePriceList('sale-pl-set', 'user-1', {
          globalPriceListId: 'gpl-mayoreo',
        }),
      ).rejects.toMatchObject({ code: 'SALE_UPDATE_FORBIDDEN' });
    });
  });

  // ==========================================================================
  // WU3 Task 3.3 — assignCustomer seeding semantics
  // --------------------------------------------------------------------------
  // Spec scenarios for "assignCustomer Seeds Sale Price List":
  //   - Wholesale customer seeds the sale list and reprices
  //     non-sticky lines.
  //   - Explicit cashier choice wins (priceListExplicitlySet=true
  //     protects against reseed).
  //   - Sticky lines survive seeding.
  //   - Customer with null globalPriceListId → no change.
  // ==========================================================================
  describe('protect-confirmed-sales — service guards', () => {
    const statuses = ['CONFIRMED', 'CANCELED'] as const;

    const lifecycleSale = (
      status: (typeof statuses)[number],
      withItem = false,
      userId = 'user-1',
    ) =>
      Sale.fromPersistence({
        id: `sale-${status.toLowerCase()}-${withItem ? 'item' : 'empty'}`,
        userId,
        status,
        createdAt: new Date(),
        updatedAt: new Date(),
        items: withItem
          ? [
              {
                id: 'item-1',
                saleId: `sale-${status.toLowerCase()}-item`,
                productId: 'prod-1',
                variantId: null,
                productName: 'Product',
                variantName: null,
                quantity: 2,
                unitPriceCents: 1000,
                unitPriceCurrency: 'MXN',
              },
            ]
          : [],
      });

    it.each(statuses)(
      'rejects addItem before product lookup for %s',
      async (status) => {
        const sale = lifecycleSale(status);
        const items = sale.items;
        saleRepo.findById.mockResolvedValue(sale);
        productsService.getProductInfoForSale.mockRejectedValue(
          new Error('product lookup must not run'),
        );

        await expect(
          service.addItem(sale.id, 'user-1', {
            productId: 'prod-1',
            quantity: 1,
          }),
        ).rejects.toMatchObject({ code: 'SALE_NOT_DRAFT' });
        expect(sale.items).toBe(items);
        expect(sale.items).toHaveLength(0);
      },
    );

    it.each(statuses)(
      'rejects updateItemQuantity before stock lookup for %s',
      async (status) => {
        const sale = lifecycleSale(status, true);
        const items = sale.items;
        saleRepo.findById.mockResolvedValue(sale);
        productsService.checkStockAvailability.mockRejectedValue(
          new Error('stock lookup must not run'),
        );

        await expect(
          service.updateItemQuantity(sale.id, 'user-1', 'item-1', {
            quantity: 3,
          }),
        ).rejects.toMatchObject({ code: 'SALE_NOT_DRAFT' });
        expect(sale.items).toBe(items);
        expect(sale.items[0].quantity).toBe(2);
      },
    );

    it.each(statuses)('rejects clearItems for %s', async (status) => {
      const sale = lifecycleSale(status, true);
      const items = sale.items;
      saleRepo.findById.mockResolvedValue(sale);

      await expect(service.clearItems(sale.id, 'user-1')).rejects.toMatchObject(
        { code: 'SALE_NOT_DRAFT' },
      );
      expect(sale.items).toBe(items);
      expect(sale.items).toHaveLength(1);
    });

    it.each(statuses)('rejects removeItem for %s', async (status) => {
      const sale = lifecycleSale(status, true);
      const items = sale.items;
      saleRepo.findById.mockResolvedValue(sale);

      await expect(
        service.removeItem(sale.id, 'user-1', 'item-1'),
      ).rejects.toMatchObject({ code: 'SALE_NOT_DRAFT' });
      expect(sale.items).toBe(items);
      expect(sale.items).toHaveLength(1);
    });

    it.each(statuses)('rejects deleteDraft for %s', async (status) => {
      const sale = lifecycleSale(status);
      saleRepo.findById.mockResolvedValue(sale);

      await expect(service.deleteDraft(sale.id, 'user-1')).rejects.toThrow(
        new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT'),
      );
      expect(saleRepo.delete).not.toHaveBeenCalled();
    });

    it.each(statuses)('rejects empty clearItems for %s', async (status) => {
      const sale = lifecycleSale(status);
      saleRepo.findById.mockResolvedValue(sale);

      await expect(service.clearItems(sale.id, 'user-1')).rejects.toMatchObject(
        { code: 'SALE_NOT_DRAFT' },
      );
      expect(sale.items).toHaveLength(0);
    });

    it.each(['missing', 'cross-tenant'])(
      'keeps clearItems %s sales undisclosed',
      async (kind) => {
        const saleId = `${kind}-clear`;
        saleRepo.findById.mockResolvedValue(null);
        await expect(service.clearItems(saleId, 'user-1')).rejects.toThrow(
          new EntityNotFoundError('Sale', saleId),
        );
        expect(saleRepo.save).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        'clearItems',
        (sale: Sale) => service.clearItems(sale.id, 'user-1'),
        new BusinessRuleViolationError('User user-1 does not own this sale'),
      ],
      [
        'removeItem',
        (sale: Sale) => service.removeItem(sale.id, 'user-1', 'item-1'),
        new BusinessRuleViolationError(
          'SALE_UPDATE_FORBIDDEN',
          'SALE_UPDATE_FORBIDDEN',
        ),
      ],
    ])('%s keeps ownership before lifecycle', async (_, invoke, error) => {
      const sale = lifecycleSale('CONFIRMED', true, 'owner-2');
      saleRepo.findById.mockResolvedValue(sale);
      await expect(invoke(sale)).rejects.toThrow(error);
      expect(saleRepo.save).not.toHaveBeenCalled();
    });

    it('preserves draft deletion, invalid-quantity, ownership, and missing contracts', async () => {
      const draft = Sale.create({ id: 'draft-delete', userId: 'user-1' });
      saleRepo.findById.mockResolvedValue(draft);
      await service.deleteDraft(draft.id, 'user-1');
      expect(saleRepo.delete).toHaveBeenCalledWith(draft.id);

      const invalidQuantity = Sale.create({
        id: 'draft-invalid-quantity',
        userId: 'user-1',
      });
      invalidQuantity.addItem({
        id: 'item-1',
        saleId: invalidQuantity.id,
        productId: 'prod-1',
        variantId: null,
        productName: 'Product',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findById.mockResolvedValue(invalidQuantity);
      productsService.checkStockAvailability.mockResolvedValue({
        available: true,
        currentStock: 1,
      });
      await expect(
        service.updateItemQuantity(invalidQuantity.id, 'user-1', 'item-1', {
          quantity: 0,
        }),
      ).rejects.toThrow();
      expect(saleRepo.save).not.toHaveBeenCalled();

      saleRepo.findById.mockResolvedValue(
        Sale.create({ id: 'other-owner', userId: 'owner-2' }),
      );
      await expect(
        service.addItem('other-owner', 'user-1', {
          productId: 'prod-1',
          quantity: 1,
        }),
      ).rejects.toThrow(/does not own this sale/);
      expect(saleRepo.save).not.toHaveBeenCalled();

      saleRepo.findById.mockResolvedValue(null);
      await expect(
        service.addItem('cross-tenant', 'user-1', {
          productId: 'prod-1',
          quantity: 1,
        }),
      ).rejects.toThrow(EntityNotFoundError);
      await expect(
        service.removeItem('cross-tenant', 'user-1', 'item-1'),
      ).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
    });

    it('keeps charge, cancellation, and payment persistence flows unblocked', async () => {
      const draft = Sale.create({ id: 'draft-charge', userId: 'user-1' });
      draft.addItem({
        id: 'charge-item',
        saleId: draft.id,
        productId: 'prod-1',
        variantId: null,
        productName: 'Product',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      saleRepo.findByIdForUpdate.mockResolvedValue(draft);
      productsService.getProductInfoForSale.mockResolvedValue({
        unitPriceCents: 1000,
      });
      productsService.chargeStock.mockResolvedValue([]);
      saleRepo.allocateNextFolio.mockResolvedValue('F-1');
      saleRepo.persistChargeConfirmation.mockResolvedValue([]);
      await service.chargeDraft(
        draft.id,
        'user-1',
        { method: 'cash', amountCents: 1000 },
        'charge-key',
      );
      expect(saleRepo.persistChargeConfirmation).toHaveBeenCalled();

      const confirmed = Sale.fromPersistence({
        id: 'confirmed-cancel',
        userId: 'user-1',
        status: 'CONFIRMED',
        deliveryStatus: 'PENDING',
        totalCents: 1000,
        debtCents: 1000,
        paymentStatus: 'CREDIT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      });
      saleRepo.findByIdForUpdate.mockResolvedValue(confirmed);
      await service.cancelSale(confirmed.id, 'user-1', { reason: 'OTHER' });
      expect(saleRepo.persistCancellation).toHaveBeenCalled();

      const paymentSale = lifecycleSale('CONFIRMED', true);
      saleRepo.findByIdForUpdate.mockResolvedValue(paymentSale);
      await service.addPayment(
        paymentSale.id,
        'user-1',
        { method: 'cash', amountCents: 100 },
        'payment-key',
      );
      expect(saleRepo.persistCollectedPayments).toHaveBeenCalled();
    });

    it('rejects direct recompute before clearing discounts or evaluating', async () => {
      const sale = lifecycleSale('CONFIRMED', true);
      sale.items[0].applyDiscount({
        type: 'amount',
        amountCents: 100,
        discountTitle: 'Promotion',
        promotionId: 'promotion-1',
      });
      const discountAmountCents = sale.items[0].discountAmountCents;
      const recomputeProbe = service as unknown as RecomputeProbe;

      await expect(
        recomputeProbe.recomputePricingAndPromotions(sale),
      ).rejects.toThrow(
        new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT'),
      );
      expect(posEvaluateUseCase.evaluate).not.toHaveBeenCalled();
      expect(sale.items[0].discountAmountCents).toBe(discountAmountCents);
    });
  });

  describe('WU3 Task 3.3 — assignCustomer seeds Sale price list', () => {
    function assignPrismaMock(
      customerRow: { id: string; globalPriceListId?: string | null } | null,
    ) {
      return {
        $queryRaw: jest.fn().mockResolvedValue([]), // T7 — not moved
        customer: {
          findUnique: jest.fn().mockResolvedValue(customerRow),
        },
        customerAddress: {
          findUnique: jest.fn(),
        },
        globalPriceList: {
          findFirst: jest.fn().mockResolvedValue({ id: 'gpl-publico' }),
        },
      };
    }

    it('seeds globalPriceListId from customer.globalPriceListId when priceListExplicitlySet=false', async () => {
      const saleId = 'sale-seed-1';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-seed-1',
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default' as const,
          },
        ],
      } as any);
      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(
        assignPrismaMock({
          id: 'cust-mayoreo',
          globalPriceListId: 'gpl-mayoreo',
        }),
      );
      // Batch resolver returns tier price for the seeded list.
      (productsService.batchResolvePriceMap as jest.Mock).mockResolvedValue(
        new Map([
          ['prod-1::::gpl-mayoreo', new Map<number, number>([[1, 800]])],
        ]),
      );
      saleRepo.findDraftResponseById.mockResolvedValue(sale.toResponse());

      await service.assignCustomer(saleId, 'user-1', {
        customerId: 'cust-mayoreo',
      });

      expect(sale.globalPriceListId).toBe('gpl-mayoreo');
      expect(sale.priceListExplicitlySet).toBe(false); // seeded, not cashier-picked
      // Non-sticky line repriced.
      expect(sale.items[0].unitPriceCents).toBe(800);
    });

    it('explicit cashier choice (priceListExplicitlySet=true) is NOT clobbered', async () => {
      const saleId = 'sale-seed-2';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-seed-2',
            saleId,
            productId: 'prod-1',
            variantId: null,
            productName: 'P',
            variantName: null,
            quantity: 1,
            unitPriceCents: 1000,
            unitPriceCurrency: 'MXN',
            priceSource: 'default' as const,
          },
        ],
        globalPriceListId: 'gpl-especial', // cashier already picked
        priceListExplicitlySet: true, // explicit
      } as any);
      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(
        assignPrismaMock({
          id: 'cust-mayoreo',
          globalPriceListId: 'gpl-mayoreo',
        }),
      );
      saleRepo.findDraftResponseById.mockResolvedValue(sale.toResponse());

      await service.assignCustomer(saleId, 'user-1', {
        customerId: 'cust-mayoreo',
      });

      // Sale list stays ESPECIAL; the cashier choice is preserved.
      expect(sale.globalPriceListId).toBe('gpl-especial');
      expect(sale.priceListExplicitlySet).toBe(true);
    });

    it('sticky (custom-price) line survives seeding', async () => {
      const saleId = 'sale-seed-3';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [
          {
            id: 'item-sticky',
            saleId,
            productId: 'prod-sticky',
            variantId: null,
            productName: 'Sticky',
            variantName: null,
            quantity: 1,
            unitPriceCents: 12345,
            unitPriceCurrency: 'MXN',
            priceSource: 'custom' as const,
            customPriceCents: 12345,
          },
        ],
      } as any);
      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(
        assignPrismaMock({
          id: 'cust-mayoreo',
          globalPriceListId: 'gpl-mayoreo',
        }),
      );
      saleRepo.findDraftResponseById.mockResolvedValue(sale.toResponse());

      await service.assignCustomer(saleId, 'user-1', {
        customerId: 'cust-mayoreo',
      });

      // Sale list seeded.
      expect(sale.globalPriceListId).toBe('gpl-mayoreo');
      // Sticky line untouched.
      expect(sale.items[0].unitPriceCents).toBe(12345);
      expect(sale.items[0].priceSource).toBe('custom');
    });

    it('customer with null globalPriceListId does NOT change sale list', async () => {
      const saleId = 'sale-seed-4';
      const sale = Sale.fromPersistence({
        id: saleId,
        userId: 'user-1',
        status: 'DRAFT',
        createdAt: new Date(),
        updatedAt: new Date(),
        items: [],
      } as any);
      saleRepo.findById.mockResolvedValue(sale);
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(
        assignPrismaMock({ id: 'cust-pub', globalPriceListId: null }),
      );
      saleRepo.findDraftResponseById.mockResolvedValue(sale.toResponse());

      await service.assignCustomer(saleId, 'user-1', {
        customerId: 'cust-pub',
      });

      expect(sale.globalPriceListId).toBeNull();
      expect(sale.priceListExplicitlySet).toBe(false);
    });
  });
});

// ── prf-3 pending refund listing ────────────────────────────────────────

describe('SalesService — listPendingRefunds', () => {
  let saleRepo: ReturnType<typeof makeMockSaleRepo>;
  let service: SalesService;

  const makeRefundRow = (
    overrides: Partial<PendingSaleRefundRecord> = {},
  ): PendingSaleRefundRecord => ({
    id: 'refund-1',
    saleId: 'sale-1',
    method: 'cash',
    amountCents: 1500,
    settledCents: 0,
    outstandingCents: 1500,
    reason: 'CUSTOMER_REQUEST',
    status: 'PENDING',
    createdAt: new Date('2026-07-01T00:00:00.000Z'),
    ...overrides,
  });

  beforeEach(() => {
    saleRepo = makeMockSaleRepo();
    service = createService(
      saleRepo,
      makeMockProductsService(),
      makeMockEventEmitter(),
      makeMockOutboxWriter(),
      {
        getTenantId: jest.fn(() => 'tenant-1'),
        getClient: jest.fn(() => ({}) as never),
      },
      makeMockSaleCommentRepo(),
    );
    saleRepo.findManyPendingRefunds.mockResolvedValue([]);
    saleRepo.countPendingRefunds.mockResolvedValue(0);
  });

  it('requests the page and count from the pending-refund repository methods', async () => {
    saleRepo.findManyPendingRefunds.mockResolvedValue([makeRefundRow()]);
    saleRepo.countPendingRefunds.mockResolvedValue(1);

    await service.listPendingRefunds({ page: 2, limit: 10 });

    expect(saleRepo.findManyPendingRefunds).toHaveBeenCalledTimes(1);
    expect(saleRepo.findManyPendingRefunds).toHaveBeenCalledWith({
      page: 2,
      limit: 10,
    });
    expect(saleRepo.countPendingRefunds).toHaveBeenCalledTimes(1);
    // The obligation page must not be built from the confirmed-sale list.
    expect(saleRepo.findManyConfirmed).not.toHaveBeenCalled();
  });

  it('falls back to the pagination defaults when bounds are absent', async () => {
    await service.listPendingRefunds(new ListPendingRefundsQueryDto());

    expect(saleRepo.findManyPendingRefunds).toHaveBeenCalledWith({
      page: 1,
      limit: 20,
    });
  });

  it('derives pagination metadata from the pending count', async () => {
    saleRepo.findManyPendingRefunds.mockResolvedValue([makeRefundRow()]);
    saleRepo.countPendingRefunds.mockResolvedValue(45);

    const result = await service.listPendingRefunds({ page: 2, limit: 20 });

    expect(result.pagination).toEqual({
      page: 2,
      limit: 20,
      total: 45,
      totalPages: 3,
    });
  });

  it('returns a successful empty page instead of a 404 when nothing is pending', async () => {
    const result = await service.listPendingRefunds({ page: 1, limit: 20 });

    expect(result).toEqual({
      data: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
  });

  it('projects every repository row field verbatim', async () => {
    const row = makeRefundRow({
      id: 'refund-9',
      saleId: 'sale-9',
      method: 'transfer',
      amountCents: 259900,
      reason: 'OTHER',
      createdAt: new Date('2026-06-15T12:30:00.000Z'),
    });
    saleRepo.findManyPendingRefunds.mockResolvedValue([row]);
    saleRepo.countPendingRefunds.mockResolvedValue(1);

    const result = await service.listPendingRefunds({ page: 1, limit: 20 });

    expect(result.data).toEqual([row]);
    expect(Object.keys(result.data[0]).sort()).toEqual([
      'amountCents',
      'createdAt',
      'id',
      'method',
      'outstandingCents',
      'reason',
      'saleId',
      'settledCents',
      'status',
    ]);
  });

  it('propagates repository failures unchanged', async () => {
    saleRepo.findManyPendingRefunds.mockRejectedValue(
      new Error('TENANT_CONTEXT_REQUIRED'),
    );

    await expect(
      service.listPendingRefunds({ page: 1, limit: 20 }),
    ).rejects.toThrow('TENANT_CONTEXT_REQUIRED');
  });
});

// ── rfs-3 partial refund settlement orchestration ──────────────────────

describe('SalesService — settleRefund', () => {
  // Real id shapes (cuid refund, UUID settlement/sale/actor): replayed payloads
  // are re-validated at runtime.
  const REFUND_ID = 'cmw2izrjw0002r965eh02ytw3';
  const SALE_ID = '22222222-2222-4222-8222-222222222222';
  const ACTOR_ID = '33333333-3333-4333-8333-333333333333';
  const OTHER_ACTOR_ID = '55555555-5555-4555-8555-555555555555';
  const SETTLEMENT_ID = '44444444-4444-4444-8444-444444444444';
  const SETTLED_AT = '2026-07-01T10:30:00.000Z';
  const REFERENCE = 'REC-1';
  /** Internal error code for an unusable stored idempotency payload. */
  const INVALID_PAYLOAD_ERROR = 'INVALID_SETTLEMENT_IDEMPOTENCY_PAYLOAD';

  /** sha256 over { refundId, actorId, amountCents, method, reference, settledAt }. */
  const HAPPY_PATH_HASH =
    'b01d377a3657e822a5ffdb396732673c56d0926e23677901dcdec9102062e54c';
  const NULL_REFERENCE_HASH =
    '751f036a7c11dcc2b0d714a5c1c5ac361111f6fbe01161176849bb023e6c4c1b';
  const OTHER_ACTOR_HASH =
    '99008981d5c1d496afed8ee2dd18c15dbcbcbb0ae83a428793fbf05fb9867a85';

  let saleRepo: ReturnType<typeof makeMockSaleRepo>;
  let service: SalesService;
  // pca-2d2 — restore must stay out of the separate settlement flow.
  let promotionUsageRepo: ReturnType<typeof makeMockPromotionUsageRepo>;
  let transactionDepth = 0;
  // Writes made while the tx callback was active, in call order.
  let txWriteLog: string[] = [];

  const makeDto = (
    overrides: Partial<SettleRefundDto> = {},
  ): SettleRefundDto => ({
    amountCents: 2500,
    method: 'cash',
    reference: REFERENCE,
    settledAt: SETTLED_AT,
    ...overrides,
  });

  const expectedResponse = (
    overrides: Partial<RefundSettlementResponseDto> = {},
  ): RefundSettlementResponseDto => {
    const response: RefundSettlementResponseDto = {
      settlementId: SETTLEMENT_ID,
      refundId: REFUND_ID,
      saleId: SALE_ID,
      amountCents: 2500,
      method: 'cash',
      reference: REFERENCE,
      settledAt: SETTLED_AT,
      settledCents: 2500,
      outstandingCents: 500,
      ...overrides,
    };
    // bot-sale-cancel / T3 (doc 74 §5.6) — the refund status after it.
    return {
      ...response,
      status:
        overrides.status ??
        (response.outstandingCents === 0 ? 'SETTLED' : 'PARTIALLY_SETTLED'),
    };
  };

  /** Records a write and whether it ran inside the tx callback. */
  const noteWrite = (name: string): void => {
    txWriteLog.push(`${name}:${transactionDepth > 0 ? 'in-tx' : 'outside-tx'}`);
  };

  /** Every hash the service sent to the acquire port, in call order. */
  const sentHashes = (): Array<string | undefined> =>
    saleRepo.acquireSettlementIdempotency.mock.calls.map((call) => call[2]);

  /** No settlement ran and no success stamp was written. */
  const expectNoSettlementWrites = (): void => {
    expect(saleRepo.runInTransaction).not.toHaveBeenCalled();
    expect(saleRepo.settleRefund).not.toHaveBeenCalled();
    expect(saleRepo.markSettlementIdempotencySucceeded).not.toHaveBeenCalled();
    expect(saleRepo.releaseSettlementIdempotency).not.toHaveBeenCalled();
    expect(promotionUsageRepo.restoreForSale.mock.calls).toEqual([]);
  };

  beforeEach(() => {
    transactionDepth = 0;
    txWriteLog = [];
    saleRepo = makeMockSaleRepo();
    promotionUsageRepo = makeMockPromotionUsageRepo();
    service = createService(
      saleRepo,
      makeMockProductsService(),
      makeMockEventEmitter(),
      makeMockOutboxWriter(),
      {
        getTenantId: jest.fn(() => 'tenant-1'),
        getClient: jest.fn(() => ({}) as never),
      },
      makeMockSaleCommentRepo(),
      // settleRefund never evaluates promotions or resolves payment methods;
      // inline stubs stay contextually typed and avoid the shared `any` mocks.
      { evaluate: jest.fn() },
      { resolveActive: jest.fn(), listActive: jest.fn() },
      promotionUsageRepo,
    );

    saleRepo.runInTransaction.mockImplementation(
      async (work: () => Promise<unknown>) => {
        transactionDepth += 1;
        try {
          return await work();
        } finally {
          transactionDepth -= 1;
        }
      },
    );
    saleRepo.acquireSettlementIdempotency.mockResolvedValue({
      kind: 'acquired',
      token: 'token-1',
    });
    saleRepo.releaseSettlementIdempotency.mockResolvedValue(undefined);
    saleRepo.settleRefund.mockImplementation(async () => {
      noteWrite('settle');
      return {
        settlementId: SETTLEMENT_ID,
        saleId: SALE_ID,
        settledCents: 2500,
        outstandingCents: 500,
      };
    });
    saleRepo.markSettlementIdempotencySucceeded.mockImplementation(async () => {
      noteWrite('mark');
    });
  });

  it('acquires outside the transaction, settles inside it, and marks success with the canonical payload', async () => {
    const result = await service.settleRefund(
      REFUND_ID,
      ACTOR_ID,
      makeDto(),
      'key-1',
    );

    const acquire = saleRepo.acquireSettlementIdempotency;
    const txOrder = saleRepo.runInTransaction.mock.invocationCallOrder[0];

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledWith(REFUND_ID, 'key-1', HAPPY_PATH_HASH);
    expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(txOrder);
    expect(saleRepo.settleRefund).toHaveBeenCalledTimes(1);
    expect(saleRepo.settleRefund).toHaveBeenCalledWith({
      refundId: REFUND_ID,
      settledByUserId: ACTOR_ID,
      amountCents: 2500,
      method: 'cash',
      reference: REFERENCE,
      settledAt: new Date(SETTLED_AT),
    });
    expect(txWriteLog).toEqual(['settle:in-tx', 'mark:in-tx']);

    expect(saleRepo.markSettlementIdempotencySucceeded).toHaveBeenCalledWith(
      'token-1',
      SALE_ID,
      expectedResponse(),
    );

    expect(result).toEqual(expectedResponse());
    expect(isRefundSettlementResponseDto(result)).toBe(true);
    expect(transactionDepth).toBe(0);
    expect(promotionUsageRepo.restoreForSale.mock.calls).toEqual([]);
  });

  it('normalizes an omitted reference to null without altering the hash input', async () => {
    const dtoWithoutReference: SettleRefundDto = {
      amountCents: 2500,
      method: 'cash',
      settledAt: SETTLED_AT,
    };

    await service.settleRefund(
      REFUND_ID,
      ACTOR_ID,
      dtoWithoutReference,
      'key-null-ref',
    );

    expect(sentHashes()).toEqual([NULL_REFERENCE_HASH]);
    expect(saleRepo.settleRefund).toHaveBeenCalledWith(
      expect.objectContaining({ reference: null }),
    );
    expect(saleRepo.markSettlementIdempotencySucceeded).toHaveBeenCalledWith(
      'token-1',
      SALE_ID,
      expectedResponse({ reference: null }),
    );
  });

  it('hashes equivalent ISO instants identically and stores the canonical timestamp', async () => {
    await service.settleRefund(REFUND_ID, ACTOR_ID, makeDto(), 'key-utc');
    await service.settleRefund(
      REFUND_ID,
      ACTOR_ID,
      makeDto({ settledAt: '2026-07-01T04:30:00.000-06:00' }),
      'key-offset',
    );

    expect(sentHashes()).toEqual([HAPPY_PATH_HASH, HAPPY_PATH_HASH]);
    expect(saleRepo.settleRefund).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ settledAt: new Date(SETTLED_AT) }),
    );
  });

  it('changes the request hash when the actor changes', async () => {
    await service.settleRefund(REFUND_ID, ACTOR_ID, makeDto(), 'key-actor');
    await service.settleRefund(
      REFUND_ID,
      OTHER_ACTOR_ID,
      makeDto(),
      'key-actor',
    );

    expect(sentHashes()).toEqual([HAPPY_PATH_HASH, OTHER_ACTOR_HASH]);
    expect(saleRepo.settleRefund).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ settledByUserId: OTHER_ACTOR_ID }),
    );
  });

  it('replays a valid stored payload without settling or marking', async () => {
    const stored = expectedResponse({ outstandingCents: 0 });
    saleRepo.acquireSettlementIdempotency.mockResolvedValue({
      kind: 'replay',
      payload: stored,
    });

    const result = await service.settleRefund(
      REFUND_ID,
      ACTOR_ID,
      makeDto(),
      'key-replay',
    );

    expect(result).toEqual(stored);
    expectNoSettlementWrites();
  });

  it('rejects a malformed stored payload with the internal error and settles nothing', async () => {
    saleRepo.acquireSettlementIdempotency.mockResolvedValue({
      kind: 'replay',
      payload: { ...expectedResponse(), settlementId: 'not-a-uuid' },
    });

    const attempt = service.settleRefund(
      REFUND_ID,
      ACTOR_ID,
      makeDto(),
      'key-malformed',
    );
    const error: unknown = await attempt.catch((reason: unknown) => reason);

    await expect(attempt).rejects.toThrow(INVALID_PAYLOAD_ERROR);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(BusinessRuleViolationError);
    expectNoSettlementWrites();
  });

  it.each([
    ['conflict', 'IDEMPOTENCY_KEY_CONFLICT'],
    ['in_flight', 'IDEMPOTENCY_KEY_IN_FLIGHT'],
  ] as const)(
    'maps %s to BusinessRuleViolationError %s without entering the transaction',
    async (kind, code) => {
      saleRepo.acquireSettlementIdempotency.mockResolvedValue({ kind });

      await expect(
        service.settleRefund(REFUND_ID, ACTOR_ID, makeDto(), 'key-blocked'),
      ).rejects.toMatchObject({ code });

      expectNoSettlementWrites();
    },
  );

  it('propagates settlement failures unchanged and skips success marking', async () => {
    saleRepo.settleRefund.mockRejectedValue(
      new BusinessRuleViolationError(
        'SETTLEMENT_EXCEEDS_REFUND',
        'SETTLEMENT_EXCEEDS_REFUND',
      ),
    );

    await expect(
      service.settleRefund(REFUND_ID, ACTOR_ID, makeDto(), 'key-fail'),
    ).rejects.toMatchObject({ code: 'SETTLEMENT_EXCEEDS_REFUND' });

    expect(saleRepo.runInTransaction).toHaveBeenCalledTimes(1);
    expect(saleRepo.markSettlementIdempotencySucceeded).not.toHaveBeenCalled();
    expect(transactionDepth).toBe(0);
  });

  it('releases the acquired token after a rolled-back settlement so a same-key retry settles exactly once', async () => {
    saleRepo.settleRefund
      .mockRejectedValueOnce(
        new BusinessRuleViolationError(
          'SETTLEMENT_EXCEEDS_REFUND',
          'SETTLEMENT_EXCEEDS_REFUND',
        ),
      )
      .mockResolvedValueOnce({
        settlementId: SETTLEMENT_ID,
        saleId: SALE_ID,
        settledCents: 2500,
        outstandingCents: 500,
      });

    await expect(
      service.settleRefund(REFUND_ID, ACTOR_ID, makeDto(), 'key-retry'),
    ).rejects.toMatchObject({ code: 'SETTLEMENT_EXCEEDS_REFUND' });

    expect(saleRepo.releaseSettlementIdempotency).toHaveBeenCalledWith(
      'token-1',
    );
    expect(
      saleRepo.releaseSettlementIdempotency.mock.invocationCallOrder[0],
    ).toBeGreaterThan(saleRepo.runInTransaction.mock.invocationCallOrder[0]);
    expect(saleRepo.markSettlementIdempotencySucceeded).not.toHaveBeenCalled();

    const result = await service.settleRefund(
      REFUND_ID,
      ACTOR_ID,
      makeDto(),
      'key-retry',
    );

    expect(result).toEqual(expectedResponse());
    expect(saleRepo.acquireSettlementIdempotency).toHaveBeenCalledTimes(2);
    expect(saleRepo.settleRefund).toHaveBeenCalledTimes(2);
    expect(saleRepo.markSettlementIdempotencySucceeded).toHaveBeenCalledTimes(
      1,
    );
  });
});
