import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import type { CustomerPet, Prisma } from '@prisma/client';
import { CustomerPetError } from '../../customer-pets/domain/customer-pet-error';
import { toPetView } from '../../customer-pets/domain/customer-pet-rules';
import type {
  PetRecord,
  PetView,
} from '../../customer-pets/domain/customer-pet.types';
import { Customer } from '../../customers/domain/customer.entity';
import {
  CUSTOMER_REPOSITORY,
  type ICustomerRepository,
} from '../../customers/domain/customer.repository';
import {
  PUBLIC_CATALOG_REPOSITORY,
  type IPublicCatalogRepository,
} from '../../public-catalog/application/ports/public-catalog.repository';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  EVALUATE_CART_PROMOTIONS_USE_CASE,
  type CartEvaluationResult,
  type CartItemForEvaluation,
  type IEvaluateCartPromotionsUseCase,
} from '../../promotions/application/ports/evaluate-cart-promotions.port';
import {
  BusinessRuleViolationError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import {
  businessToday,
  sumExpiredLotQuantity,
} from '../../inventory/domain/fefo-allocator';
import {
  toVariantOptions,
  type ProductDetailWithIncludes,
  type ProductWithIncludes,
} from '../../public-catalog/application/mappers/public-product.mapper';
import type {
  CatalogItemResponse,
  ChatbotStockState,
} from '../presentation/dto/catalog-item.response';
import type {
  CustomerLookupProfile,
  CustomerLookupResponse,
  CustomerProfileResponse,
  CustomerUpsertResponse,
} from '../presentation/dto/customer-lookup.response';
import type { CustomerUpsertRequestDto } from '../presentation/dto/customer-upsert.request';
import type { StockCheckResponse } from '../presentation/dto/stock-check.response';
import type { CheckoutContextQueryDto } from '../presentation/dto/checkout-context.query';
import type { CheckoutContextResponse } from '../presentation/dto/checkout-context.response';
import type { BotSaleResponse } from '../presentation/dto/bot-sale.response';
import type { PaymentDetailResponse } from '../presentation/dto/payment-detail.response';
import type {
  OrderHistoryItem,
  OrderHistoryPayment,
  OrderHistoryPet,
  OrderHistoryResponse,
} from '../presentation/dto/order-history.response';
import { SalesService } from '../../sales/sales.service';
import { SALE_REPOSITORY } from '../../sales/domain/sale.repository';
import type { ISaleRepository } from '../../sales/domain/sale.repository';
import { ShippingQuoteVerifier } from '../../shipping/quotes/application/shipping-quote-verifier.service';
import {
  PickupLocationService,
  type PickupLocation,
} from '../../shipping/pickup/application/pickup-location.service';
import {
  canonicalShipping,
  classifyBotShipping,
  quoteRejection,
  shippingQuoteHttpError,
  type BotShipping,
} from './bot-shipping';
import {
  isPublicBulk,
  publicBulkProductFields,
  type PublicBulkSource,
} from '../../public-catalog/application/mappers/public-bulk';
import {
  BULK_SCALE,
  displayUnitFor,
  quantityDisplay,
} from '../../products/domain/bulk-quantity';
import {
  bulkLineView,
  isBulkLine,
  scaledLineCents,
} from '../../products/domain/bulk-line';
import { salePaymentState } from '../../sales/domain/sale-payment-state';
import { normalizeRefundDestination } from '../../sales/domain/refund-destination';
import { formatFolio } from '../../chatbot-requests/application/chatbot-request-commands.service';
import {
  INACTIVE_SHIPMENT_STATUSES,
  botCancelBlockReason,
} from '../../sales/domain/sale-cancel-eligibility';

// ── Bot Sale Input Types ────────────────────────────────────────────────────

export type RegisterBotSaleInput = {
  cashierUserId: string;
  customerId: string;
  shippingAddressId?: string | null;
  items: Array<{
    productId: string;
    variantId?: string | null;
    productName: string;
    variantName?: string | null;
    quantity: number;
    unitPriceCents: number;
  }>;
  idempotencyKey: string;
  // Q2 / WU3 — optional re-quote guard. When set, the server compares
  // this expected total against the engine-recomputed `totalCents`
  // (D7). Mismatch → `PROMO_RE_QUOTE` 409 with the three relevant
  // fields in the body so the bot can re-quote and re-issue. When
  // omitted on a legacy sale, the server still runs the engine and
  // persists totals. Required whenever `shipping` is provided.
  expectedTotalCents?: number;
  // shipping-zones / T7 — `{ quoteId }` | `{ mode: "pickup" }`, or the
  // DEPRECATED `{ chargeCents, approvalId, quoteId? }`.
  shipping?: {
    mode?: string;
    quoteId?: string;
    chargeCents?: number;
    approvalId?: string;
  };
};

export type SetDeliveryMetadataInput = {
  saleId: string;
  carrierName: string | null;
  trackingRef: string | null;
  estimatedDeliveryAt: Date | null;
};

export type CancelBotSaleInput = {
  saleId: string;
  /** S1 — the customer the sale must belong to (exact, like the checkout). */
  phoneCountryCode: string;
  phone: string;
  reason: import('../../sales/domain/sale.entity').SaleCancelReason;
  /** S1 — optional; omitted = the sale's cashier. */
  cashierUserId?: string;
  /** Validated from T1 (§4.3), stored and required from T3 (S10). */
  refundDestination?: {
    type: 'BANK_TRANSFER' | 'STORE_CREDIT';
    clabe?: string;
    holderName?: string;
  };
  /** S2 — the credential-scoped optional `X-Idempotency-Key`. */
  idempotency?: { credentialId: string; key: string };
};

export type GetOrderHistoryInput = {
  phoneCountryCode: string;
  phone: string;
  limit?: number;
  /**
   * Only orders with at least one line of this pet (contract §4.1). The orders
   * keep ALL their lines. A pet that is not one of the resolved customer's
   * (or unknown) is `PET_NOT_FOUND`, never an empty list.
   */
  petId?: string;
};

type CatalogSearchInput = {
  q: string;
  limit?: number;
};

/** Lines carry the pet's CURRENT status (join); the snapshot is on the line itself. */
const ORDER_HISTORY_INCLUDE = {
  items: { include: { pet: { select: { status: true } } } },
  payments: true,
  // payment-reminders / T1 (S5): the PENDING receipt probe of `paymentState`.
  receiptEvidences: {
    where: { status: 'PENDING' },
    select: { id: true },
    take: 1,
  },
  // bot-sale-cancel / T1 (S3): a live carrier label (SHIPMENT_ACTIVE).
  shipments: {
    where: { status: { notIn: [...INACTIVE_SHIPMENT_STATUSES] } },
    select: { id: true },
    take: 1,
  },
  // bot-sale-cancel / T2 (S9): the open CANCELLATION request, if any.
  cancellationRequests: {
    where: { chatbotRequest: { status: { in: ['NEW', 'IN_PROGRESS'] } } },
    select: {
      chatbotRequest: { select: { id: true, folio: true, createdAt: true } },
    },
    orderBy: { createdAt: 'asc' },
    take: 1,
  },
} satisfies Prisma.SaleInclude;

type OrderHistorySaleRecord = Prisma.SaleGetPayload<{
  include: typeof ORDER_HISTORY_INCLUDE;
}>;

type OrderHistorySaleItemRecord = OrderHistorySaleRecord['items'][number];
type OrderHistorySalePaymentRecord = OrderHistorySaleRecord['payments'][number];

@Injectable()
export class ChatbotApiService {
  constructor(
    @Inject(PUBLIC_CATALOG_REPOSITORY)
    private readonly publicCatalogRepository: IPublicCatalogRepository,
    @Inject(CUSTOMER_REPOSITORY)
    private readonly customerRepository: ICustomerRepository,
    @Inject(EVALUATE_CART_PROMOTIONS_USE_CASE)
    private readonly evaluateCartPromotionsUseCase: IEvaluateCartPromotionsUseCase,
    private readonly salesService: SalesService,
    // Q3 / WU2 — bot registration uses the SALE_REPOSITORY port's atomic
    // idempotency acquire (mirrors the POS charge / payment / cancel
    // pattern). The token returned on `acquired` is stamped SUCCEEDED via
    // `markSaleRegistrationIdempotencySucceeded` after `confirmBotSale`.
    @Inject(SALE_REPOSITORY)
    private readonly saleRepository: ISaleRepository,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly configService: ConfigService,
    private readonly quoteVerifier: ShippingQuoteVerifier,
    private readonly pickupLocations: PickupLocationService,
  ) {}

  async searchCatalog(
    input: CatalogSearchInput,
  ): Promise<CatalogItemResponse[]> {
    const { items, matches } = await this.publicCatalogRepository.findProducts({
      q: input.q.trim(),
      chatbotMgSpacing: true,
      chatbotTokenSearch: true,
      sort: 'relevance',
      page: 1,
      limit: input.limit ?? 10,
    });

    const expired = await this.expiredLotQuantities(items);
    return items.map((product) => {
      const item = toCatalogItemResponse(product, expired.get(product.id) ?? 0);
      const match = matches?.get(product.id);
      return match ? { ...item, match } : item;
    });
  }

  async checkStock(productId: string): Promise<StockCheckResponse> {
    const product =
      await this.publicCatalogRepository.findProductById(productId);

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const expired = await this.expiredLotQuantities([product]);
    return toStockCheckResponse(product, expired.get(product.id) ?? 0);
  }

  /**
   * Units in expired lots per product, so the bot reports sellable stock (S6),
   * the same rule as the sale charge guard. Lots exist only on non-variant
   * products (O1) and untracked products report no quantity, so only stocked
   * non-variant products are read.
   */
  private async expiredLotQuantities(
    products: ReadonlyArray<{
      id: string;
      useStock: boolean;
      hasVariants: boolean;
    }>,
  ): Promise<Map<string, number>> {
    const productIds = products
      .filter((product) => product.useStock && !product.hasVariants)
      .map((product) => product.id);
    if (productIds.length === 0) return new Map();

    const lots = await this.tenantPrisma.getClient().lot.findMany({
      where: {
        tenantId: this.tenantPrisma.getTenantId(),
        productId: { in: productIds },
        quantity: { gt: 0 },
      },
      select: { productId: true, quantity: true, expirationDate: true },
    });
    const today = businessToday(
      new Date(),
      this.configService.get<string>('PROMOTIONS_BUSINESS_TIMEZONE') ??
        'America/Mexico_City',
    );
    return new Map(
      productIds.map((productId) => [
        productId,
        sumExpiredLotQuantity(
          lots.filter((lot) => lot.productId === productId),
          today,
        ),
      ]),
    );
  }

  async evaluateCart(input: {
    items: CartItemForEvaluation[];
    phoneCountryCode?: string;
    phone?: string;
  }): Promise<CartEvaluationResult> {
    // The sale validates each submitted line's quantity tier before stacking
    // repeated lines, while a quote prices the stacked quantity. Require one
    // line per product/variant so a quote can never promise a tier the sale
    // would reject.
    const lineKeys = new Set(
      input.items.map((item) => `${item.productId}::${item.variantId ?? ''}`),
    );
    if (lineKeys.size !== input.items.length) {
      throw new InvalidArgumentError(
        'Each product/variant must appear in only one cart line',
        'DUPLICATE_CART_LINE',
      );
    }
    let customerId: string | null = null;
    let customerResolution: CartEvaluationResult['customerResolution'] =
      'not_provided';
    if (input.phoneCountryCode !== undefined && input.phone !== undefined) {
      const customers = await this.tenantPrisma.getClient().customer.findMany({
        where: {
          tenantId: this.tenantPrisma.getTenantId(),
          phoneCountryCode: input.phoneCountryCode,
          phone: input.phone,
        },
        take: 2,
        select: { id: true },
      });
      customerResolution =
        customers.length === 1
          ? 'unique'
          : customers.length === 0
            ? 'not_found'
            : 'ambiguous';
      if (customers.length === 1) customerId = customers[0].id;
    }
    const pricing = await this.salesService.previewBotPricing({
      items: input.items,
      customerId,
    });
    const result = await this.evaluateCartPromotionsUseCase.execute(pricing);
    // bulk-selling / T3 (S8) — the promotions adapter prices a reviewed cart
    // as unit × quantity; a bulk line's quantity is kg / l, so its amounts
    // are recomputed per kg from the grams (round half-up, never qty × price).
    const items =
      result.promotionEvaluationStatus === 'needs_human_review'
        ? result.items.map((item) => {
            const bulk = item as typeof item & { baseQuantity?: number };
            if (bulk.baseQuantity === undefined) return item;
            const cents = scaledLineCents(
              item.unitPriceCents,
              bulk.baseQuantity,
              BULK_SCALE,
            );
            return {
              ...item,
              originalPriceCents: cents,
              finalPriceCents: cents,
              discountAmountCents: 0,
            };
          })
        : result.items;
    return { ...result, items, customerResolution };
  }

  /**
   * branch-location — the credential tenant's sucursal card for the bot:
   * name, address, hours and map pin, from the same source as the checkout
   * `pickupLocation` (one place for the POS to edit).
   */
  getBranch(): Promise<PickupLocation> {
    return this.pickupLocations.resolve(this.tenantPrisma.getTenantId());
  }

  /** Read-only checkout discovery; deliberately does not reuse newest-phone lookup. */
  async getCheckoutContext(
    input: Pick<
      CheckoutContextQueryDto,
      'phoneCountryCode' | 'phone' | 'afterAddressId'
    > & { limit?: number },
  ): Promise<CheckoutContextResponse> {
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    const customers = await prisma.customer.findMany({
      where: {
        tenantId,
        phoneCountryCode: input.phoneCountryCode,
        phone: input.phone,
      },
      take: 2,
      select: { id: true, firstName: true, lastName: true },
    });
    if (customers.length !== 1) {
      return {
        status: customers.length === 0 ? 'not_found' : 'ambiguous',
        customer: null,
        addresses: [],
        nextAfterAddressId: null,
      };
    }

    const customer = customers[0];
    const where: Prisma.CustomerAddressWhereInput = {
      tenantId,
      customerId: customer.id,
    };
    if (input.afterAddressId !== undefined) {
      const cursor = await prisma.customerAddress.findFirst({
        where: { ...where, id: input.afterAddressId },
        select: { id: true, createdAt: true },
      });
      if (!cursor) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'INVALID_ADDRESS_CURSOR',
          message: 'INVALID_ADDRESS_CURSOR',
        });
      }
      where.OR = [
        { createdAt: { gt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { gt: cursor.id } },
      ];
    }

    const limit = input.limit ?? 10;
    const rows = await prisma.customerAddress.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      select: {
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
      },
    });
    const addresses = rows.slice(0, limit).map((address) => ({
      id: address.id,
      version: address.updatedAt.toISOString(),
      label: address.label,
      street: address.street,
      exteriorNumber: address.exteriorNumber,
      interiorNumber: address.interiorNumber,
      zipCode: address.zipCode,
      neighborhood: address.neighborhood,
      municipality: address.municipality,
      city: address.city,
      state: address.state,
      visualReferences: address.visualReferences,
      carrierPhone: address.carrierPhone,
    }));
    return {
      status: 'unique',
      customer: {
        customerId: customer.id,
        firstName: customer.firstName,
        lastName: customer.lastName,
      },
      addresses,
      nextAfterAddressId:
        rows.length > limit ? addresses[addresses.length - 1].id : null,
    };
  }

  /**
   * `options.includePets` adds `customer.pets` (ACTIVE pets, full view). The
   * controller sets it only for a credential with `pets:read` (contract §7);
   * without it the response is exactly the pre-pets shape.
   */
  async findCustomerByPhone(
    input: {
      phoneCountryCode: string;
      phone: string;
    },
    options: { includePets?: boolean } = {},
  ): Promise<CustomerLookupResponse> {
    const tenantId = this.tenantPrisma.getTenantId();
    const phoneCountryCode = normalizePhonePart(input.phoneCountryCode);
    const phone = normalizePhonePart(input.phone);
    const customer = await this.customerRepository.findByPhone(
      tenantId,
      phoneCountryCode,
      phone,
    );

    if (!customer) {
      return { found: false, customer: null };
    }

    const profile: CustomerLookupProfile =
      await this.buildCustomerProfile(customer);
    // bot-sale-cancel / T4 (S11; bot contract §8.1) — the store credit.
    const balance = await this.tenantPrisma.getClient().customer.findFirst({
      where: { id: customer.id, tenantId },
      select: { storeCreditBalanceCents: true },
    });
    profile.storeCreditBalanceCents = balance?.storeCreditBalanceCents ?? 0;
    if (options.includePets) {
      profile.pets = await this.listActivePets(customer.id);
    }
    return { found: true, customer: profile };
  }

  /** ACTIVE pets of the customer, same order and view as `GET .../pets`. */
  private async listActivePets(customerId: string): Promise<PetView[]> {
    const rows = await this.tenantPrisma.getClient().customerPet.findMany({
      where: {
        tenantId: this.tenantPrisma.getTenantId(),
        customerId,
        status: 'ACTIVE',
      },
      orderBy: [{ nameKey: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    const today = businessToday(
      new Date(),
      this.configService.get<string>('PROMOTIONS_BUSINESS_TIMEZONE') ??
        'America/Mexico_City',
    );
    return rows.map((row) => toPetView(toPetRecord(row), today));
  }

  async upsertCustomerProfile(
    input: CustomerUpsertRequestDto,
  ): Promise<CustomerUpsertResponse> {
    const tenantId = this.tenantPrisma.getTenantId();
    const phoneCountryCode = normalizePhonePart(input.phoneCountryCode);
    const phone = normalizePhonePart(input.phone);
    const existingCustomer = await this.customerRepository.findByPhone(
      tenantId,
      phoneCountryCode,
      phone,
    );

    const customer = existingCustomer
      ? updateCustomer(existingCustomer, input, phoneCountryCode, phone)
      : Customer.create({
          id: crypto.randomUUID(),
          firstName: input.firstName,
          lastName: input.lastName,
          phoneCountryCode,
          phone,
          preferredPaymentMethod: input.preferredPaymentMethod,
        });

    await this.customerRepository.save(customer);
    await this.upsertCustomerAddress(customer.id, input);

    return {
      status: existingCustomer ? 'updated' : 'created',
      customer: await this.buildCustomerProfile(customer),
    };
  }

  private async buildCustomerProfile(
    customer: Customer,
  ): Promise<CustomerProfileResponse> {
    const prisma = this.tenantPrisma.getClient();
    const address = await prisma.customerAddress.findFirst({
      where: { customerId: customer.id },
      orderBy: { createdAt: 'asc' },
    });

    return {
      customerId: customer.id,
      firstName: customer.firstName,
      lastName: customer.lastName,
      phoneCountryCode: customer.phoneCountryCode,
      phone: customer.phone,
      preferredPaymentMethod: customer.preferredPaymentMethod,
      address: address
        ? {
            id: address.id,
            label: address.label,
            street: address.street,
            exteriorNumber: address.exteriorNumber,
            interiorNumber: address.interiorNumber,
            zipCode: address.zipCode,
            neighborhood: address.neighborhood,
            municipality: address.municipality,
            city: address.city,
            state: address.state,
            visualReferences: address.visualReferences,
            carrierPhone: address.carrierPhone,
          }
        : null,
    };
  }

  // ── Bot Sale Operations ─────────────────────────────────────────────────────

  /**
   * Register a bot-created ONLINE sale.
   *
   * Q3 / WU2 — atomic idempotency: mirrors the POS charge pattern
   * (`acquireChargeIdempotency`) exactly. The four outcomes are:
   *
   * - `replay`    → return the cached `BotSaleResponse` (preserves the
   *                 original saleId / folio / totals).
   * - `conflict`  → same key, different payload hash →
   *                 `BusinessRuleViolationError('IDEMPOTENCY_KEY_CONFLICT', ...)`
   *                 (DomainExceptionFilter maps to 409).
   * - `in_flight` → same key, same payload, still running →
   *                 `BusinessRuleViolationError('IDEMPOTENCY_KEY_IN_FLIGHT', ...)`
   *                 (also 409).
   * - `acquired`  → proceed to `confirmBotSale`, then stamp SUCCEEDED.
   *
   * The `requestHash` is `SHA-256(JSON.stringify(canonicalPayload))` (D9)
   * over `{ cashierUserId, customerId, shippingAddressId, shipping?, items }`
   * with items sorted by `(productId, variantId)` and optional shipping
   * charge/approval/quote normalized. Display names are
   * intentionally excluded so re-labels never break replay.
   *
   * The idempotency key itself is validated upstream by
   * `ParseIdempotencyKeyPipe` (WU2-03) — by the time control reaches this
   * method, `input.idempotencyKey` is a non-empty trimmed string
   * (≤ 200 chars).
   *
   * D10: `FAILED` is never written. If `confirmBotSale` throws after
   * `acquired`, the slot stays `IN_FLIGHT`; the next acquire for the same
   * key returns `in_flight` (matching hash) or `conflict` (mismatched
   * hash). Manual cleanup is the accepted mitigation.
   */
  async registerBotSale(input: RegisterBotSaleInput): Promise<BotSaleResponse> {
    const botShipping = classifyBotShipping(input.shipping);
    // shipping-zones / T7 — a quote needs the address it was quoted for and
    // the total the customer saw; a pickup carries no address at all.
    if (botShipping.kind === 'quote') {
      if (!input.shippingAddressId) {
        throw new BusinessRuleViolationError(
          'SHIPPING_ADDRESS_REQUIRED',
          'SHIPPING_ADDRESS_REQUIRED',
        );
      }
      if (input.expectedTotalCents === undefined) {
        throw new BusinessRuleViolationError(
          'Approved total is required when shipping is charged',
          'SHIPPING_EXPECTED_TOTAL_REQUIRED',
        );
      }
    }
    if (botShipping.kind === 'pickup' && input.shippingAddressId) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_NOT_ALLOWED_FOR_PICKUP',
        'SHIPPING_ADDRESS_NOT_ALLOWED_FOR_PICKUP',
      );
    }
    // DEPRECATED legacy path: the bot asserts human approval; we check charge
    // policy and address, not the human decision or its quote freshness.
    let shipping:
      | { chargeCents: number; approvalId: string; quoteId?: string }
      | undefined;
    if (botShipping.kind === 'legacy') {
      shipping = botShipping;
      const maximum = this.configService.get<number>(
        'BOT_SHIPPING_CHARGE_MAX_CENTS',
      );
      if (!Number.isSafeInteger(maximum) || !maximum || maximum <= 0) {
        throw new BusinessRuleViolationError(
          'Shipping charge is not available',
          'SHIPPING_CHARGE_UNAVAILABLE',
        );
      }
      if (
        !shipping ||
        !Number.isSafeInteger(shipping.chargeCents) ||
        shipping.chargeCents <= 0
      ) {
        throw new BusinessRuleViolationError(
          'INVALID_SHIPPING_CHARGE',
          'INVALID_SHIPPING_CHARGE',
        );
      }
      if (shipping.chargeCents > maximum) {
        throw new BusinessRuleViolationError(
          'Shipping charge exceeds configured maximum',
          'SHIPPING_CHARGE_EXCEEDS_MAX',
        );
      }
      if (!input.shippingAddressId) {
        throw new BusinessRuleViolationError(
          'SHIPPING_ADDRESS_REQUIRED',
          'SHIPPING_ADDRESS_REQUIRED',
        );
      }
      if (
        typeof shipping.approvalId !== 'string' ||
        !shipping.approvalId.trim()
      ) {
        throw new BusinessRuleViolationError(
          'SHIPPING_APPROVAL_REQUIRED',
          'SHIPPING_APPROVAL_REQUIRED',
        );
      }
      if (
        shipping.quoteId !== undefined &&
        (typeof shipping.quoteId !== 'string' || !shipping.quoteId.trim())
      ) {
        throw new BusinessRuleViolationError(
          'INVALID_SHIPPING_QUOTE',
          'INVALID_SHIPPING_QUOTE',
        );
      }
      if (
        input.expectedTotalCents === undefined ||
        !Number.isSafeInteger(input.expectedTotalCents) ||
        input.expectedTotalCents <= 0
      ) {
        // Without the approved final amount the re-quote guard cannot
        // protect a bot sale whose merchandise price changed after approval.
        throw new BusinessRuleViolationError(
          'Approved total is required when shipping is charged',
          'SHIPPING_EXPECTED_TOTAL_REQUIRED',
        );
      }
      shipping = {
        chargeCents: shipping.chargeCents,
        approvalId: shipping.approvalId.trim(),
        ...(shipping.quoteId ? { quoteId: shipping.quoteId.trim() } : {}),
      };
    }
    const requestHash = computeRegisterBotSaleRequestHash(input);

    const idempotency =
      await this.saleRepository.acquireSaleRegistrationIdempotency(
        input.idempotencyKey,
        requestHash,
      );

    if (idempotency.kind === 'replay') {
      // The cached payload is whatever the previous successful call
      // stamped into `responseJson`. Cast through `unknown` so legacy
      // cached rows survive the wire-evolution. WU3-06 — normalize
      // additively: pre-WU3 cached rows lack `discountCents`, so we
      // backfill it with 0 to keep the response shape consistent for
      // the bot (design risk mitigation in tasks.md).
      const cached = idempotency.payload as Partial<BotSaleResponse>;
      if (
        cached.shippingChargeCents &&
        (typeof cached.subtotalCents !== 'number' ||
          cached.subtotalCents -
            (cached.discountCents ?? 0) +
            cached.shippingChargeCents !==
            cached.totalCents)
      ) {
        throw new BusinessRuleViolationError(
          'Shipping replay totals are incomplete',
          'SHIPPING_REPLAY_INCOMPLETE',
        );
      }
      return {
        saleId: cached.saleId ?? '',
        folio: cached.folio ?? null,
        paymentStatus:
          (cached.paymentStatus as BotSaleResponse['paymentStatus']) ??
          'CREDIT',
        channel: cached.channel ?? 'ONLINE',
        deliveryStatus: cached.deliveryStatus ?? 'PENDING',
        totalCents: cached.totalCents ?? 0,
        discountCents: cached.discountCents ?? 0,
        ...(cached.shippingChargeCents !== undefined &&
        (cached.shippingChargeCents || cached.fulfillmentMode)
          ? {
              subtotalCents: cached.subtotalCents,
              shippingChargeCents: cached.shippingChargeCents,
            }
          : {}),
        ...(cached.fulfillmentMode
          ? { fulfillmentMode: cached.fulfillmentMode }
          : {}),
        paidCents: cached.paidCents ?? 0,
        debtCents: cached.debtCents ?? 0,
        confirmedAt: cached.confirmedAt ?? null,
        ...(cached.pickupLocation
          ? { pickupLocation: cached.pickupLocation }
          : {}),
      };
    }

    if (idempotency.kind === 'conflict') {
      throw new BusinessRuleViolationError(
        'Idempotency key was already used with a different payload',
        'IDEMPOTENCY_KEY_CONFLICT',
      );
    }

    if (idempotency.kind === 'in_flight') {
      throw new BusinessRuleViolationError(
        'Idempotency key is still being processed for a matching payload',
        'IDEMPOTENCY_KEY_IN_FLIGHT',
      );
    }

    // idempotency.kind === 'acquired'
    const token = idempotency.token;
    let confirmedSale: Awaited<ReturnType<SalesService['confirmBotSale']>>;
    try {
      const shippingQuote = await this.verifyBotSaleQuote(input, botShipping);
      confirmedSale = await this.salesService.confirmBotSale({
        cashierUserId: input.cashierUserId,
        customerId: input.customerId,
        shippingAddressId: input.shippingAddressId ?? null,
        items: input.items,
        // Q2 / WU3 — pass the optional re-quote guard through to the
        // sales service. When omitted, the sales service skips the
        // comparison but still runs the engine + persists totals.
        expectedTotalCents: input.expectedTotalCents,
        ...(shipping ? { shipping } : {}),
        ...(shippingQuote
          ? { shippingQuote, fulfillmentMode: 'DELIVERY' as const }
          : {}),
        ...(botShipping.kind === 'pickup'
          ? { fulfillmentMode: 'PICKUP' as const }
          : {}),
      });
    } catch (error) {
      // shipping-zones / T7 — a rejected quote wrote nothing, so the key is
      // freed: the bot requotes and may retry with the same Idempotency-Key.
      const quoteError =
        error instanceof HttpException &&
        /^SHIPPING_QUOTE_/.test(this.errorCode(error) ?? '')
          ? error
          : shippingQuoteHttpError(error);
      if (quoteError) {
        await this.saleRepository.releaseSaleRegistrationIdempotency(token);
        throw quoteError;
      }
      throw error;
    }

    const response: BotSaleResponse = {
      saleId: confirmedSale.saleId,
      folio: confirmedSale.folio,
      paymentStatus: confirmedSale.paymentStatus,
      channel: confirmedSale.channel,
      deliveryStatus: confirmedSale.deliveryStatus,
      totalCents: confirmedSale.totalCents,
      // Q2 / WU3 — engine-recomputed discount from
      // `sale.previewTotals()`. 0 when no promotion applied.
      discountCents: confirmedSale.discountCents,
      ...(confirmedSale.shippingChargeCents !== undefined
        ? {
            subtotalCents: confirmedSale.subtotalCents,
            shippingChargeCents: confirmedSale.shippingChargeCents,
          }
        : {}),
      ...(confirmedSale.fulfillmentMode
        ? { fulfillmentMode: confirmedSale.fulfillmentMode }
        : {}),
      paidCents: confirmedSale.paidCents,
      debtCents: confirmedSale.debtCents,
      confirmedAt: confirmedSale.confirmedAt,
      ...(botShipping.kind === 'pickup'
        ? {
            pickupLocation: await this.pickupLocations.resolve(
              this.tenantPrisma.getTenantId(),
            ),
          }
        : {}),
    };

    await this.saleRepository.markSaleRegistrationIdempotencySucceeded(
      token,
      confirmedSale.saleId,
      response,
    );

    return response;
  }

  /**
   * shipping-zones / T7 (S8) — verify `{ quoteId }` against this tenant, the
   * customer's phone, the cart lines and the saved address being sold to.
   * Returns the charge to fix on the sale, or undefined for other shapes.
   */
  private async verifyBotSaleQuote(
    input: RegisterBotSaleInput,
    shipping: BotShipping,
  ): Promise<{ quoteRecordId: string; chargeCents: number } | undefined> {
    if (shipping.kind !== 'quote') return undefined;
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    const customer = await prisma.customer.findFirst({
      where: { id: input.customerId, tenantId },
      select: { phoneCountryCode: true, phone: true },
    });
    if (!customer) {
      throw new BusinessRuleViolationError(
        'CUSTOMER_NOT_FOUND',
        'CUSTOMER_NOT_FOUND',
      );
    }
    const address = await prisma.customerAddress.findFirst({
      where: {
        id: input.shippingAddressId ?? '',
        tenantId,
        customerId: input.customerId,
      },
      select: {
        zipCode: true,
        state: true,
        municipality: true,
        neighborhood: true,
      },
    });
    if (!address) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_NOT_FOUND',
        'SHIPPING_ADDRESS_NOT_FOUND',
      );
    }
    const verified = await this.quoteVerifier.verify(shipping.quoteId, {
      tenantId,
      customer: {
        phoneCountryCode: customer.phoneCountryCode ?? '',
        phone: customer.phone ?? '',
      },
      lines: input.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: item.quantity,
      })),
      destination: { ...address, zipCode: address.zipCode ?? '' },
    });
    const rejection = quoteRejection(verified);
    if (rejection) throw rejection;
    return verified.status === 'OK'
      ? {
          quoteRecordId: verified.quote.id,
          chargeCents: verified.quote.customerChargeCents,
        }
      : undefined;
  }

  private errorCode(error: HttpException): string | null {
    const body = error.getResponse();
    return typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof body.error === 'string'
      ? body.error
      : null;
  }

  /**
   * Record delivery carrier metadata on a sale.
   * Also marks the delivery status as SHIPPED.
   *
   * ODD O1 — the write is a single tenant-qualified CONDITIONAL update whose
   * predicate re-checks the sale lifecycle AT WRITE TIME:
   * `{ id, tenantId, status: 'CONFIRMED', paymentStatus: 'PAID',
   * channel: 'ONLINE', deliveryStatus: { not: 'DELIVERED' } }`.
   *
   * The previous stale readiness read (`findUnique`) followed by an
   * unconditional `update` is gone: a cancellation or a route delivery that
   * commits between the two statements can no longer be overwritten (no
   * CANCELED→SHIPPED and no DELIVERED→SHIPPED). Because the metadata lives
   * in the same conditional write, a `count === 0` result means NO metadata
   * was written, and the existing `SALE_DELIVERY_NOT_READY` contract is
   * preserved unchanged.
   */
  async setDeliveryMetadata(input: SetDeliveryMetadataInput): Promise<void> {
    // reserved-stock / T1 (S4) — one transaction: the SHIPPED write (it locks
    // the sale row) and the conversion of an AT_DELIVERY reservation into a
    // SALE (then the stock rows: journal lock order). No-op for AT_SALE.
    await this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();

      const written = await prisma.sale.updateMany({
        where: {
          id: input.saleId,
          tenantId,
          status: 'CONFIRMED',
          paymentStatus: 'PAID',
          channel: 'ONLINE',
          deliveryStatus: { not: 'DELIVERED' },
        },
        data: {
          carrierName: input.carrierName,
          trackingRef: input.trackingRef,
          estimatedDeliveryAt: input.estimatedDeliveryAt,
          deliveryStatus: 'SHIPPED',
        },
      });

      if (written.count === 0) {
        throw new BusinessRuleViolationError(
          'Delivery metadata can only be set on paid confirmed ONLINE sales before delivery',
          'SALE_DELIVERY_NOT_READY',
        );
      }

      const sale = await prisma.sale.findFirst({
        where: { id: input.saleId, tenantId },
        select: { userId: true, stockMode: true },
      });
      if (sale?.stockMode === 'AT_DELIVERY') {
        // The bot moves the stock on behalf of the sale's cashier, like its
        // charge did.
        await this.salesService.convertStockReservation(input.saleId, {
          kind: 'bot',
          userId: sale.userId,
        });
      }
    });
  }

  /**
   * bot-sale-cancel / T1 — the customer cancels one of THEIR sales through
   * the bot (contract §4). Delegates to `SalesService.cancelSaleForBot`,
   * which checks ownership (the sale's customer has exactly this phone; else
   * 404 SALE_NOT_FOUND), resolves the actor (`cashierUserId`, else the sale's
   * cashier), applies the optional idempotency key and the S3 rules.
   *
   * `refundDestination` is validated first (a bad CLABE → 422
   * CLABE_INVALID, before ownership: it reveals nothing of the sale). T3
   * (S10): it is stored on the refund (or on the CANCELLATION request) and
   * required when money is owed beyond what returns to store credit (422
   * REFUND_DESTINATION_REQUIRED, checked by the sale). T4 (S11):
   * `STORE_CREDIT` settles the refund into the customer's store credit at
   * once.
   */
  async cancelBotSale(input: CancelBotSaleInput) {
    const destination = input.refundDestination
      ? normalizeRefundDestination(input.refundDestination)
      : undefined;
    return this.salesService.cancelSaleForBot({
      saleId: input.saleId,
      phoneCountryCode: input.phoneCountryCode,
      phone: input.phone,
      reason: input.reason,
      ...(input.cashierUserId !== undefined
        ? { cashierUserId: input.cashierUserId }
        : {}),
      ...(input.idempotency ? { idempotency: input.idempotency } : {}),
      ...(destination ? { refundDestination: destination } : {}),
    });
  }

  /**
   * Q1 / WU1 — Return the active tenant `PaymentDetail` (bank account the
   * bot tells the customer to transfer to). Tenant-scoped via CLS, ordered
   * by `updatedAt DESC` per D2 so multi-active rows return the newest.
   * Throws `BusinessRuleViolationError('NO_ACTIVE_PAYMENT_DETAIL', ...)`
   * when the tenant has no active account — the `DomainExceptionFilter`
   * translates that to 404.
   */
  async getActivePaymentDetail(): Promise<PaymentDetailResponse> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();

    const active = await prisma.paymentDetail.findFirst({
      where: { tenantId, isActive: true },
      orderBy: { updatedAt: 'desc' },
    });

    if (!active) {
      throw new BusinessRuleViolationError(
        'No active payment detail for tenant',
        'NO_ACTIVE_PAYMENT_DETAIL',
      );
    }

    return {
      id: active.id,
      bankName: active.bankName,
      beneficiary: active.beneficiary,
      clabe: active.clabe,
      accountNumber: active.accountNumber,
      isActive: active.isActive,
      updatedAt: active.updatedAt.toISOString(),
    };
  }

  /**
   * Return recent confirmed sales for a customer looked up by WhatsApp phone.
   * Used by the bot for "same as last time" reorder flows.
   */
  async getOrderHistoryByPhone(
    input: GetOrderHistoryInput,
  ): Promise<OrderHistoryResponse[]> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const phoneCountryCode = normalizePhonePart(input.phoneCountryCode);
    const phone = normalizePhonePart(input.phone);

    const customer = await this.customerRepository.findByPhone(
      tenantId,
      phoneCountryCode,
      phone,
    );
    if (input.petId !== undefined) {
      const pet = customer
        ? await prisma.customerPet.findFirst({
            where: { id: input.petId, customerId: customer.id, tenantId },
            select: { id: true },
          })
        : null;
      if (!pet) throw new CustomerPetError('PET_NOT_FOUND');
    }
    if (!customer) {
      return [];
    }

    const sales = await prisma.sale.findMany({
      where: {
        tenantId,
        customerId: customer.id,
        status: 'CONFIRMED',
        ...(input.petId !== undefined
          ? { items: { some: { petId: input.petId } } }
          : {}),
      },
      include: ORDER_HISTORY_INCLUDE,
      orderBy: { confirmedAt: 'desc' },
      take: input.limit ?? 5,
    });

    return sales.map(toOrderHistoryResponse);
  }

  private async upsertCustomerAddress(
    customerId: string,
    input: CustomerUpsertRequestDto,
  ): Promise<void> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const existingAddress = await prisma.customerAddress.findFirst({
      where: { customerId },
      orderBy: { createdAt: 'asc' },
    });
    const addressData = {
      label: input.address.label?.trim() || null,
      street: input.address.street.trim(),
      exteriorNumber: input.address.exteriorNumber?.trim() || null,
      interiorNumber: input.address.interiorNumber?.trim() || null,
      zipCode: input.address.zipCode?.trim() || null,
      neighborhood: input.address.neighborhood?.trim() || null,
      municipality: input.address.municipality?.trim() || null,
      city: input.address.city?.trim() || null,
      state: input.address.state ?? null,
      visualReferences: input.address.visualReferences?.trim() || null,
      carrierPhone: input.address.carrierPhone
        ? normalizePhonePart(input.address.carrierPhone)
        : null,
    };

    if (existingAddress) {
      await prisma.customerAddress.update({
        where: { id: existingAddress.id },
        data: addressData,
      });
      return;
    }

    await prisma.customerAddress.create({
      data: {
        customerId,
        tenantId,
        ...addressData,
      },
    });
  }
}

function updateCustomer(
  customer: Customer,
  input: CustomerUpsertRequestDto,
  phoneCountryCode: string,
  phone: string,
): Customer {
  customer.firstName = input.firstName.trim();
  customer.lastName = input.lastName?.trim() || null;
  customer.phoneCountryCode = phoneCountryCode;
  customer.phone = phone;
  customer.preferredPaymentMethod =
    input.preferredPaymentMethod?.trim() || null;
  customer.updatedAt = new Date();
  return customer;
}

function normalizePhonePart(value: string): string {
  return value.replace(/\D/g, '');
}

/**
 * Build the canonical request hash for `registerBotSale` (D9).
 *
 * The hash is `SHA-256(JSON.stringify(canonicalPayload))` over a fixed
 * subset of the bot's input — display-name fields like `productName` /
 * `variantName` are intentionally excluded so that catalog re-labels do
 * not break idempotent replay. Items are sorted ascending by
 * `(productId, variantId)` so the same cart in a different order produces
 * the same hash (mirrors `sortPaymentsForHash` for the POS charge path).
 *
 * `shippingAddressId` is included as-is (null when omitted) so two
 * requests that differ only by shipping address are flagged as a
 * `conflict`, not a silent replay.
 */
export function computeRegisterBotSaleRequestHash(
  input: RegisterBotSaleInput,
): string {
  const canonicalPayload = {
    cashierUserId: input.cashierUserId,
    customerId: input.customerId,
    shippingAddressId: input.shippingAddressId ?? null,
    // Legacy members hash exactly as before T7, so stored receipts replay.
    ...(input.shipping
      ? { shipping: canonicalShipping(classifyBotShipping(input.shipping)) }
      : {}),
    items: [...input.items]
      .map((item) => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
      }))
      .sort((a, b) =>
        `${a.productId}|${a.variantId ?? ''}`.localeCompare(
          `${b.productId}|${b.variantId ?? ''}`,
        ),
      ),
  };

  return createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex');
}

function deriveStockState(
  useStock: boolean,
  quantity: number,
  minQuantity: number,
): ChatbotStockState {
  if (!useStock) return 'not_managed';
  if (quantity <= 0) return 'out_of_stock';
  if (quantity <= minQuantity) return 'low_stock';
  return 'available';
}

/** Units the product can sell: expired lots never are (S6), never below 0. */
export function sellableQuantity(quantity: number, expiredLotQuantity: number) {
  return Math.max(quantity - expiredLotQuantity, 0);
}

/** Best-first ranking of the stock states of a product's visible variants. */
const STOCK_STATE_RANK: Record<ChatbotStockState, number> = {
  available: 2,
  low_stock: 1,
  out_of_stock: 0,
  not_managed: -1,
};

/**
 * Product-level stock, shared by `GET /catalog/search` and
 * `GET /catalog/:productId/stock` so the two cannot drift (T3 / S6).
 *
 * - Untracked product: `not_managed`, no quantity.
 * - Stock-tracked product WITH visible variants: the status is the best one
 *   among those variants (available > low_stock > out_of_stock) and the
 *   quantity is the sum of their quantities, each clamped to >= 0. The raw
 *   `product.quantity` is never reported for such a product.
 * - Otherwise (no variants): the product's own quantity minus expired lots.
 *   A `hasVariants` product with no visible variant would also land here, but
 *   the repository's publication rule never returns one (all-OFF products are
 *   dropped), so that case is unreachable from the chatbot endpoints.
 */
function deriveProductStock(
  product: {
    useStock: boolean;
    hasVariants: boolean;
    quantity: number;
    minQuantity: number;
    variants: ReadonlyArray<{ quantity: number; minQuantity: number }>;
  },
  expiredLotQuantity: number,
): {
  status: ChatbotStockState;
  quantity: number | null;
} {
  if (!product.useStock) {
    return { status: 'not_managed', quantity: null };
  }

  if (!product.hasVariants || product.variants.length === 0) {
    const quantity = sellableQuantity(product.quantity, expiredLotQuantity);
    return {
      status: deriveStockState(product.useStock, quantity, product.minQuantity),
      quantity,
    };
  }

  const status = product.variants
    .map((variant) =>
      deriveStockState(product.useStock, variant.quantity, variant.minQuantity),
    )
    .reduce((best, state) =>
      STOCK_STATE_RANK[state] > STOCK_STATE_RANK[best] ? state : best,
    );
  const quantity = product.variants.reduce(
    (sum, variant) => sum + Math.max(0, variant.quantity),
    0,
  );
  return { status, quantity };
}

function toCategory(
  category: { id: string; name: string } | null | undefined,
): { id: string; name: string } | null {
  return category ? { id: category.id, name: category.name } : null;
}

/**
 * bulk-selling / T3 (S8) — a bulk product's stock is grams / millilitres;
 * the bot also gets it in kg / l. Ordinary products keep their exact shape.
 */
function bulkStock<T extends { quantity: number | null }>(
  stock: T,
  product: PublicBulkSource,
): T & {
  quantityScale?: number;
  displayUnit?: 'kg' | 'l' | null;
  quantityDisplay?: string | null;
} {
  if (!isPublicBulk(product)) return stock;
  return {
    ...stock,
    quantityScale: BULK_SCALE,
    displayUnit: displayUnitFor(product.unit ?? '', true),
    quantityDisplay:
      stock.quantity === null
        ? null
        : quantityDisplay(stock.quantity, BULK_SCALE),
  };
}

function toCatalogItemResponse(
  product: ProductWithIncludes,
  expiredLotQuantity: number,
): CatalogItemResponse {
  const bulkSource = product as PublicBulkSource;
  return {
    productId: product.id,
    name: product.name,
    ...publicBulkProductFields(bulkSource),
    brand: product.brand?.name ?? null,
    category: toCategory(product.category),
    imageUrl: product.images[0]?.url ?? null,
    description: product.description,
    price: {
      priceCents: product.priceLists[0]?.priceCents ?? null,
      fromPriceCents: resolveFromPriceCents(product),
      promoPriceCents: null,
      promotionEvaluationStatus: 'needs_human_review',
    },
    stock: bulkStock(
      deriveProductStock(product, expiredLotQuantity),
      bulkSource,
    ),
    packageInfo: {
      weightGrams: null,
      dimensions: null,
    },
    variants: product.variants.map((variant) => ({
      variantId: variant.id,
      name: variant.name,
      option: variant.option,
      value: variant.value,
      // multi-axis-variants T3 (S8) — every axis value, in axis order.
      options: toVariantOptions(variant.optionValues),
      priceCents: variant.variantPrices[0]?.priceCents ?? null,
      stock: bulkStock(
        {
          status: deriveStockState(
            product.useStock,
            variant.quantity,
            variant.minQuantity,
          ),
          quantity: product.useStock ? variant.quantity : null,
        },
        bulkSource,
      ),
    })),
  };
}

function toStockCheckResponse(
  product: ProductDetailWithIncludes,
  expiredLotQuantity: number,
): StockCheckResponse {
  const bulkSource = product as PublicBulkSource;
  return {
    productId: product.id,
    name: product.name,
    ...publicBulkProductFields(bulkSource),
    category: toCategory(product.category),
    stock: bulkStock(
      deriveProductStock(product, expiredLotQuantity),
      bulkSource,
    ),
    variants: product.variants.map((variant) => ({
      variantId: variant.id,
      name: variant.name,
      option: variant.option,
      value: variant.value,
      // multi-axis-variants T3 (S8) — every axis value, in axis order.
      options: toVariantOptions(variant.optionValues),
      stock: product.useStock
        ? bulkStock(
            {
              status: deriveStockState(
                product.useStock,
                variant.quantity,
                variant.minQuantity,
              ),
              quantity: variant.quantity,
            },
            bulkSource,
          )
        : { status: 'not_managed' as const, quantity: null },
    })),
  };
}

/**
 * `id`, `name` and `species` come from the line's snapshot (never updated by
 * later pet edits); `status` is the pet's current status, `null` when the pet
 * row is gone but the snapshot remains. No snapshot → `null`.
 */
function toOrderLinePet(
  item: OrderHistorySaleItemRecord,
): OrderHistoryPet | null {
  if (!item.petNameSnapshot || !item.petSpeciesSnapshot) return null;
  return {
    id: item.petId ?? null,
    name: item.petNameSnapshot,
    species: item.petSpeciesSnapshot,
    status: item.pet?.status ?? null,
  };
}

function toPetRecord(row: CustomerPet): PetRecord {
  return {
    ...row,
    birthDate: row.birthDate?.toISOString().slice(0, 10) ?? null,
  };
}

/** bulk-selling / T3 (S8) — kg / presentation fields of a bulk line only. */
function bulkOrderLine(
  item: OrderHistorySaleItemRecord,
): Partial<OrderHistoryItem> {
  if (!isBulkLine(item)) return {};
  const view = bulkLineView(item.quantity, item);
  return {
    quantityScale: view.quantityScale,
    displayUnit: view.displayUnit,
    quantityDisplay: view.quantityDisplay,
    presentation: view.presentation
      ? {
          name: view.presentation.name,
          baseQuantityDisplay: view.presentation.baseQuantityDisplay,
        }
      : null,
  };
}

/**
 * Pickup vs delivery of an order for the bot: the bot's own
 * `Sale.fulfillmentMode` when set, else derived from the POS
 * `Sale.deliveryMethod` (STORE_PICKUP → PICKUP; CARRIER / OWN_ROUTE →
 * DELIVERY), else `null` (old sales that recorded neither).
 */
function resolveOrderFulfillmentMode(
  sale: Pick<OrderHistorySaleRecord, 'fulfillmentMode' | 'deliveryMethod'>,
): OrderHistoryResponse['fulfillmentMode'] {
  if (sale.fulfillmentMode != null) return sale.fulfillmentMode;
  switch (sale.deliveryMethod) {
    case 'STORE_PICKUP':
      return 'PICKUP';
    case 'CARRIER':
    case 'OWN_ROUTE':
      return 'DELIVERY';
    default:
      return null;
  }
}

function toOrderHistoryResponse(
  sale: OrderHistorySaleRecord,
): OrderHistoryResponse {
  return {
    saleId: sale.id,
    folio: sale.folio ?? null,
    confirmedAt: sale.confirmedAt?.toISOString() ?? null,
    channel: sale.channel,
    deliveryStatus: sale.deliveryStatus,
    fulfillmentMode: resolveOrderFulfillmentMode(sale),
    paymentStatus: sale.paymentStatus ?? null,
    totalCents: sale.totalCents,
    paidCents: sale.paidCents,
    debtCents: sale.debtCents,
    items: (sale.items ?? []).map(
      (item: OrderHistorySaleItemRecord): OrderHistoryItem => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        productName: item.productName,
        variantName: item.variantName ?? null,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        ...bulkOrderLine(item),
        pet: toOrderLinePet(item),
      }),
    ),
    payments: (sale.payments ?? []).map(
      (payment: OrderHistorySalePaymentRecord): OrderHistoryPayment => ({
        method: payment.method,
        amountCents: payment.amountCents,
        reference: payment.reference ?? null,
      }),
    ),
    shippingAddress:
      sale.shippingStreet != null
        ? {
            street: sale.shippingStreet,
            zipCode: sale.shippingZipCode,
          }
        : null,
    // payment-reminders / T1 (S5): live payment fields of each order.
    paymentDueAt: sale.paymentDueAt?.toISOString() ?? null,
    paymentState: salePaymentState({
      status: sale.status,
      paymentStatus: sale.paymentStatus ?? null,
      paidCents: sale.paidCents,
      pendingReceipt: (sale.receiptEvidences ?? []).length > 0,
    }),
    ...cancelFlags(sale),
  };
}

/**
 * bot-sale-cancel / T1 (S3; contract §2) — whether `POST …/cancel` would pass
 * the state and delivery rules now (the same `botCancelBlockReason` the
 * cancel uses). `pendingCancellation` is T2: always null until then.
 */
function cancelFlags(
  sale: OrderHistorySaleRecord,
): Pick<
  OrderHistoryResponse,
  'cancellable' | 'cancelBlockReason' | 'pendingCancellation'
> {
  const open = (sale.cancellationRequests ?? [])[0]?.chatbotRequest ?? null;
  const cancelBlockReason = botCancelBlockReason({
    status: sale.status,
    deliveryStatus: sale.deliveryStatus,
    hasActiveShipment: (sale.shipments ?? []).length > 0,
    // T2 (S9) — an open CANCELLATION request (after every other reason).
    hasPendingCancellation: open !== null,
  });
  return {
    cancellable: cancelBlockReason === null,
    cancelBlockReason,
    pendingCancellation: open
      ? {
          requestId: open.id,
          folio: formatFolio(open.folio),
          requestedAt: open.createdAt.toISOString(),
        }
      : null,
  };
}

function resolveFromPriceCents(product: ProductWithIncludes): number | null {
  const productPrice = product.priceLists[0]?.priceCents ?? null;

  if (!product.hasVariants || product.variants.length === 0) {
    return productPrice;
  }

  const variantPrices = product.variants
    .map((variant) => variant.variantPrices[0]?.priceCents)
    .filter((price): price is number => price != null);

  if (variantPrices.length === 0) {
    return productPrice;
  }

  return Math.min(...variantPrices);
}
