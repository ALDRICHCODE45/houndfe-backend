/**
 * SalesService - Application layer (Use Cases) for POS Sales.
 *
 * Orchestrates domain logic and infrastructure for the Sale aggregate.
 * Handles: draft creation, item management, validation, and ownership enforcement.
 */
import { Prisma } from '@prisma/client';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ClsService, CLS_REQ } from 'nestjs-cls';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createHash, randomUUID } from 'crypto';
import { isUUID } from 'class-validator';
import {
  Sale,
  type PromotionExclusionScope,
  type SaleCancelReason,
  type SaleDeliveryMethod,
} from './domain/sale.entity';
import {
  orderActions,
  toOrderDetailView,
  type OrderCaller,
} from './orders/pos-order-read';
import {
  POS_ORDER_CHARGE_GUARD,
  type OrderChargeGuard,
  type PreparedOrderCharge,
} from './orders/pos-order-charge.guard';
import {
  isShipmentActiveError,
  SALE_CANCEL_SHIPMENT_GUARD,
  type SaleCancelShipmentGuard,
} from './orders/sale-cancel-shipment.guard';
import type { SaleItem, SaleItemProps } from './domain/sale-item.entity';
import { botCancelBlockReason } from './domain/sale-cancel-eligibility';
import {
  SaleDeliveredCannotCancelError,
  SaleNotCancellableError,
} from './domain/sale.errors';
import {
  closePendingReceiptsOfCanceledSale,
  lockReceiptRequestsOfSale,
} from '../chatbot-requests/infrastructure/sale-cancel-receipts';
import { enqueueSaleCanceledByStaff } from '../chatbot-requests/infrastructure/sale-feed-writes';
import {
  destinationColumns,
  maskDestination,
  normalizeRefundDestination,
  storedDestinationOf,
  type MaskedRefundDestination,
  type RefundDestinationInput,
  type StoredRefundDestination,
} from './domain/refund-destination';
import {
  creditRefundToStoreCredit,
  planCancellationStoreCredit,
  restoreRefundToSourceStoreCredit,
} from './refunds/refund-store-credit';
import {
  SharedStoreCredit,
  sharedStoreCreditDisabled,
  type LockedStoreCreditSource,
} from '../customer-links/shared-money/shared-store-credit';
import { SaleMoveTrailReader } from './infrastructure/sale-move-trail.reader';
import {
  crossSourceTenantIds,
  isCrossStoreCredit,
  normalizeStoreCreditSources,
  crossSourcesOf,
  planCancellationRestore,
  sourceKeyOf,
} from './shared-store-credit/store-credit-sources';
import { mapLockRaceToConflict } from '../customer-links/shared-money/shared-credit';
import {
  assertSourcesCover,
  readCrossSources,
  readStoreCreditParts,
  sourceOf,
  useCrossStoreCredit,
} from './shared-store-credit/cross-store-credit';
import { enqueueRefundSettledIfBotSale } from './refunds/refund-settled-feed';
import type { SaleCancelRefundBlock } from '../chatbot-requests/domain/chatbot-feed';
import { enqueueRefundBotCancelPendingNotice } from '../notifications/infrastructure/refund-notice.writer';
import {
  closeCancellationRequestsOfCanceledSale,
  createCancellationRequest,
  lockOpenCancellationRequests,
  lockSaleCancellation,
  stopReminders,
} from '../chatbot-requests/infrastructure/sale-cancellation-requests';
import { refreshCustomerGroups } from '../chatbot-requests/infrastructure/chatbot-request-writes';
import { enqueueSaleCancelRequestItem } from '../chatbot-requests/infrastructure/sale-feed-writes';
import {
  formatFolio,
  type ChatbotRequestRow,
} from '../chatbot-requests/application/chatbot-request-commands.service';
import { botCancelNeedsApproval } from '../pos-settings/domain/pos-settings';
import {
  RefundDeductionError,
  publicDeductions,
  readAppliedDeductions,
  resolveDeductions,
  sumDeductions,
  type AppliedDeduction,
  type ExpectedDeduction,
  type RemovedDeduction,
  type RequestedDeduction,
} from './domain/refund-deductions';
import {
  computeRefundPreview,
  deductionHttpError,
  readBotCancelSettings,
  readShippingChargeCents,
  type RefundPreview,
} from './refunds/cancel-refund-policy';
import { INACTIVE_SHIPMENT_STATUSES } from './domain/sale-cancel-eligibility';
import { CustomerPetError } from '../customer-pets/domain/customer-pet-error';
import { businessToday } from '../inventory/domain/fefo-allocator';
import { shippingHttpError } from '../shipping/shipping-http-error';
import {
  ConcurrentLockConflictError,
  mapDeadlockToConflict,
} from '../customers/domain/concurrent-lock-conflict.error';
import {
  resolveSaleLinePet,
  type SaleLinePetFacts,
  type SaleLinePetSnapshot,
} from '../customer-pets/domain/customer-pet-sale-line';
import type { BotBackorderCheckout } from './domain/backorder-checkout.port';
import type { ShippingAddressSnapshot } from './domain/shipping-address-snapshot';
import type { ISaleRepository } from './domain/sale.repository';
import { SALE_REPOSITORY } from './domain/sale.repository';
import { ProductsService } from '../products/products.service';
import {
  EntityNotFoundError,
  EntityAlreadyExistsError,
  BusinessRuleViolationError,
  InsufficientPermissionsError,
} from '../shared/domain/domain-error';
import type {
  IPosEvaluatePromotionsUseCase,
  PosEvalInput,
} from '../promotions/application/ports/pos-evaluate-promotions.port';
import { POS_EVALUATE_PROMOTIONS_USE_CASE } from '../promotions/application/ports/pos-evaluate-promotions.port';
import type {
  BotPricingPreview,
  CartItemForEvaluation,
} from '../promotions/application/ports/evaluate-cart-promotions.port';
import {
  type IPromotionUsageRepository,
  PROMOTION_USAGE_REPOSITORY,
  type PromotionCapacityClaim,
} from '../promotions/domain/promotion-usage.repository';
import {
  SaleDraftOpenedEvent,
  SaleItemAddedEvent,
  SaleItemQuantityChangedEvent,
  SaleClearedEvent,
  SaleDraftDeletedEvent,
  SaleItemPriceOverriddenEvent,
  SaleItemDiscountAppliedEvent,
  SaleItemDiscountRemovedEvent,
  SaleItemRemovedEvent,
  SaleCustomerAssignedEvent,
  SaleCustomerClearedEvent,
  SaleShippingAddressSetEvent,
  SaleShippingAddressClearedEvent,
} from './domain/events/sale.events';
import type { AddItemDto } from './dto/add-item.dto';
import {
  gramsForRequestedAmount,
  resolveLineQuantity,
} from '../products/bulk/bulk-line-input';
import { unprocessable } from '../products/bulk/bulk-http-errors';
import { scaledLineCents } from '../products/domain/bulk-line';
import { quantityDisplay } from '../products/domain/bulk-quantity';
import { promotionLineSavings } from './domain/promotion-line-savings';
import {
  toBotBaseItems,
  type BotBaseItem,
  type BotBaseItemsOptions,
  type BotBulkColumns,
  type BotBulkProduct,
  type BotQuantityUnit,
} from './bot-bulk-quantity';
import type { UpdateItemQuantityDto } from './dto/update-item-quantity.dto';
import type { OverrideItemPriceDto } from './dto/override-item-price.dto';
import type { AvailablePricesResponseDto } from './dto/available-prices-response.dto';
import type { ApplyItemDiscountDto } from './dto/apply-item-discount.dto';
import type { ChargeSaleDto } from './dto/charge-sale.dto';
import type { GiftItemDto } from './dto/gift-item.dto';
import type { SetPriceListDto } from './dto/set-price-list.dto';
import type { ListSalesQueryDto } from './dto/list-sales-query.dto';
import type { ListApplicablePromotionsResponseDto } from './dto/list-applicable-promotions-response.dto';
import type {
  SalesListBaseFilter,
  SalesListExtendedFilter,
} from './dto/sales-list-filter.types';
import type { SaleListResponseDto } from './dto/sale-list-response.dto';
import type { CustomerSalesMonthlyResponseDto } from './dto/customer-sales-monthly.dto';
import type { ListPendingRefundsQueryDto } from './dto/list-pending-refunds-query.dto';
import type { PendingRefundListResponseDto } from './dto/pending-refund-response.dto';
import type { SettleRefundDto } from './dto/settle-refund.dto';
import {
  isRefundSettlementResponseDto,
  type RefundSettlementResponseDto,
} from './dto/refund-settlement-response.dto';
import type { SaleDetailResponseDto } from './dto/sale-detail-response.dto';
import type { AssignCustomerDto } from './dto/assign-customer.dto';
import type { SetItemPetDto } from './dto/set-item-pet.dto';
import type { AssignSellerDto } from './dto/assign-seller.dto';
import type { SetShippingAddressDto } from './dto/set-shipping-address.dto';
import type { UpdateSaleDueDateDto } from './dto/update-sale-due-date.dto';
import type { UpdateSalePaymentReferenceDto } from './dto/update-sale-payment-reference.dto';
import { buildSaleTimeline } from './domain/build-sale-timeline';
import type {
  PersistedChargePayment,
  PersistedSaleRefundRecord,
  PersistedSalePaymentRecord,
} from './domain/sale.repository';
import type { AppliedStockMovement } from '../inventory/domain/stock-journal.types';
import {
  SaleStockService,
  stockModeOf,
  type ReservedStockOverride,
  type SaleStockActor,
} from './sale-stock.service';
import { reservedStockWarning, withStockWarning } from './stock-warning';
import {
  publishSaleFullyPaidEvent,
  publishSalePaymentReceivedEvents,
} from './sale-payment-events';
import { SYSTEM_ACTOR_ID } from '../shared/tenant/tenant-runner.service';
import { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import {
  InvalidDueDateError,
  SaleCanceledError,
  SaleMovedError,
  SaleFullyPaidError,
  SellerNotFoundError,
} from './domain/sale.errors';
import {
  ISaleCommentRepository,
  SALE_COMMENT_REPOSITORY,
} from './comments/domain/sale-comment.repository';
import {
  IPaymentMethodResolver,
  PAYMENT_METHOD_RESOLVER,
} from '../admin/payment-methods/domain/payment-method.resolver';
import {
  CASH_LEDGER,
  type CashPaymentMethod,
  type ICashLedger,
} from '../cash-register/cash-ledger.port';
import {
  keptQuotedPromotionMismatches,
  promotionsToVetoForExactOpening,
  withoutQuotedDiscount,
  type KeptQuotedPromotionLine,
} from './domain/quotation-opening-promotions';
import {
  MANAGER_APPROVAL,
  type ManagerApprovalPort,
} from '../pos-settings/application/manager-approval.port';
import {
  ApprovalReasonRequiredError,
  ApprovalRequiredError,
  withApprovalTarget,
} from '../pos-settings/domain/manager-approval.errors';
import {
  exceedsApprovalThreshold,
  reductionPercent,
  type ManualPriceAuditRow,
  type ManualPriceChange,
} from './approval/manual-price-approval';
import {
  isChargeMethod,
  isTenderMethod,
  type TenderMethod,
} from './domain/tender-method';
import {
  DEFAULT_CREDIT_DAYS,
  creditDueDate,
} from '../customers/credit/customer-credit';
import {
  applyStoreCreditMovement,
  lockStoreCreditBalance,
  storeCreditCustomerRequired,
  storeCreditInsufficient,
} from '../customers/store-credit/store-credit-ledger';
import { overdueCutoff } from '../customers/listing/customer-sales-metrics.sql';
import { SaleCreditService } from './credit/sale-credit.service';
import {
  assertCustomerNotMoved,
  lockCustomerNotMoved,
  type CustomerMovedLockClient,
} from '../customers/domain/customer-moved.error';
import {
  creditPinRequired,
  dueDateWarning,
  evaluateCreditCharge,
  type CreditWarning,
  type DueDateWarning,
} from './credit/sale-credit-check';

/**
 * linked-customers / T13a — the cross-branch store credit locks taken before
 * the sale row (see `SalesService.lockCrossStoreCredit`).
 */
interface CrossStoreCreditLock {
  customerId: string | null;
  sources: LockedStoreCreditSource[];
  refusal: BusinessRuleViolationError | null;
}

/**
 * customer-credit / T1 (S4) — the outcome of the charge credit check: the
 * effective term (S5), the WARN warning and the approved override to audit.
 */
interface ChargeCreditOutcome {
  creditDays: number;
  warning: CreditWarning | null;
  override: {
    customerId: string;
    overLimit: boolean;
    overdue: boolean;
    limitCents: number | null;
    openDebtCents: number;
    requestedCents: number;
    overdueDebtCents: number;
    approverUserId: string;
  } | null;
}

/**
 * sales-history-redesign — business timezone of the overdue cut-off and the
 * customer monthly buckets (`PROMOTIONS_BUSINESS_TIMEZONE`, the one stock,
 * promotions and customer pets use).
 */
const DEFAULT_BUSINESS_TIMEZONE = 'America/Mexico_City';

/**
 * sales-history-redesign — clock seam of the overdue cut-off and the current
 * month (`() => Date`). Bound to the system clock in `SalesModule`; tests
 * inject a fixed one. Absent → system clock.
 */
/** pos-orders-shipping / T3 — `POST /sales/:id/handover` response. */
export interface HandoverOrderResult {
  saleId: string;
  deliveryStatus: 'DELIVERED';
  totalCents: number;
  paidCents: number;
  debtCents: number;
  paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT' | null;
  paymentIds: string[];
}

export const SALES_CLOCK = Symbol('SALES_CLOCK');

/**
 * S8 — upper bound on veto rounds when opening a sale from a quotation.
 * Each round vetoes ≥1 new promotion; the bound only guards against a
 * misbehaving engine.
 */
const MAX_EXACT_OPENING_ROUNDS = 20;

export type SupportedChargeMethod =
  | 'cash'
  | 'card_credit'
  | 'card_debit'
  | 'transfer'
  | 'voucher'
  | 'other'
  | 'credit'
  // bot-sale-cancel / T4 (S11, doc 74 §8.4) — the fixed store credit tender.
  | 'store_credit';

type SupportedPaymentCollectionMethod =
  | 'cash'
  | 'card_credit'
  | 'card_debit'
  | 'transfer'
  | 'voucher'
  | 'other'
  // bot-sale-cancel / S11 follow-up (owner 2026-12-10, doc 74 §13-12) —
  // «Saldo a favor» on `POST /sales/:id/payments` (owner mode only).
  | 'store_credit';

type CollectionPaymentEntry = {
  method: SupportedPaymentCollectionMethod;
  amountCents: number;
  reference?: string;
  metadataJson?: unknown;
  // Custom Payment Methods (custom-payment-methods / WU2 — D5)
  paymentMethodId?: string;
  // linked-customers / T13a — `store_credit` of another sucursal (only
  // present for another sucursal, see `normalizeStoreCreditSources`).
  sourceTenantId?: string;
};

/**
 * Who authorizes an `addPayment` collection:
 *   - `owner` (default, the only mode of `POST /sales/:id/payments`): the
 *     POS cashier-ownership rule applies;
 *   - `reviewer`: the receipt-review bot path;
 *   - `route-stop` (audit-decisions-r2 / T8, S13 «El repartidor cobra todo lo
 *     de su ruta»): ONLY `DeliveryStopPaymentsService`, after it proved route
 *     ownership (assigned driver or route manager), an ACTIVE/COMPLETED route
 *     and a non-skipped stop of THAT route, passing the stop row's sale id.
 *     It skips ONLY the cashier-ownership check; tenant, sale status, tender,
 *     debt, idempotency and cash-session rules all still apply.
 * The mode is a server-side positional argument, never read from a DTO.
 */
export type AddPaymentAuthMode = 'owner' | 'reviewer' | 'route-stop';

export type ChargePaymentEntry = {
  method: SupportedChargeMethod;
  amountCents: number;
  reference?: string;
  // Custom Payment Methods (custom-payment-methods / WU2 — D5)
  paymentMethodId?: string;
  // linked-customers / T13a (doc 76 §9.7) — `store_credit` of another
  // sucursal. Present ONLY for another sucursal (normalized away when it is
  // the session's own), so legacy tenders hash and persist unchanged.
  sourceTenantId?: string;
};

export type CanonicalChargePayment = PersistedChargePayment;

type ConfirmBotSaleInput = {
  cashierUserId: string;
  customerId: string;
  shippingAddressId?: string | null;
  // Atomic checkout only: preserve the not_found quote on customer creation.
  excludeRegisteredOnlyPromotions?: boolean;
  items: Array<{
    productId: string;
    variantId?: string | null;
    productName: string;
    variantName?: string | null;
    quantity: number;
    unitPriceCents: number;
    // restock-backorder / T3 (contract v1 §7) — the line confirms this RESERVED
    // backorder: priced at its `finalPriceCents`, outside the list-price guard
    // and the promotion engine. Needs `backorders`; only the atomic checkout
    // supplies both.
    backorderId?: string | null;
    // customer-pets / T3 (contract §4.2) — the pet this line is for: ACTIVE,
    // of `customerId`. Lines that stack (same product + variant) must agree.
    petId?: string | null;
    // bulk-selling / T3 (S8) — set by `toBotBaseItems` only: the line is a
    // by-weight line and `quantity` is already in grams / millilitres.
    bulk?: BotBulkColumns;
  }>;
  // restock-backorder / T3 — the checkout's handle on the backorders its lines
  // confirm (validation, locks, CONFIRMED). Required iff a line has `backorderId`.
  backorders?: BotBackorderCheckout;
  // Q2 / WU3 — optional re-quote guard. When set, the server compares
  // this expected total against the engine-recomputed `totalCents`
  // (D7). Mismatch → `PROMO_RE_QUOTE` 409 with `{ recomputedTotalCents,
  // expectedTotalCents, discountCents }` so the bot can re-quote and
  // re-issue. When omitted, the comparison is skipped but the engine
  // still runs and `discountCents` is still surfaced on the response.
  expectedTotalCents?: number;
  // Internal-only until the public bot request and receipts are reconciled.
  // The authenticated bot asserts human approval; this service does not verify it.
  shipping?: { chargeCents: number; approvalId: string; quoteId?: string };
  // shipping-zones / T7 (S8) — a backend quote the caller already verified
  // (tenant, customer, lines, destination, expiry). This service locks the
  // quote row, refuses a quote that already backs a sale and charges
  // `chargeCents` (the quote's customerChargeCents, may be 0).
  shippingQuote?: { quoteRecordId: string; chargeCents: number };
  // shipping-zones / T7 (S10) — PICKUP: no address, no shipping charge.
  fulfillmentMode?: 'DELIVERY' | 'PICKUP';
  // bot-sale-cancel / T4 (S11; bot contract §8.2) — store credit applied as
  // a STORE_CREDIT payment (atomic checkout only; the customer is locked).
  storeCreditCents?: number;
};

type ConfirmBotSaleResult = {
  saleId: string;
  folio: string;
  paymentStatus: 'CREDIT' | 'PARTIAL' | 'PAID';
  channel: 'ONLINE';
  deliveryStatus: 'PENDING';
  totalCents: number;
  subtotalCents?: number;
  shippingChargeCents?: number;
  // shipping-zones / T7 — present only for quote-backed and pickup sales.
  fulfillmentMode?: 'DELIVERY' | 'PICKUP';
  // Q2 / WU3 — engine-recomputed discount from
  // `sale.previewTotals()` (subtotalCents − totalCents). 0 when no
  // promotion applied. Additive field for the bot wire shape.
  discountCents: number;
  paidCents: number;
  debtCents: number;
  confirmedAt: string;
  // bot-sale-cancel / T4 — only when `storeCreditCents` was sent.
  storeCreditAppliedCents?: number;
  storeCreditBalanceCents?: number;
};

type CancelSaleDto = {
  reason: SaleCancelReason;
  /** audit-fixes D8 — optional free text beside `reason` (already trimmed). */
  cancelNote?: string;
  /** bot-sale-cancel / T2 (S12, doc 74 §3.2) — omitted = the expected ones. */
  deductions?: RequestedDeduction[];
  removedDeductions?: RemovedDeduction[];
  /** bot-sale-cancel / T3 (S10, doc 74 §3) — optional destination. */
  refundDestination?: RefundDestinationInput;
};

/**
 * bot-sale-cancel / T2 (S12) — how a cancellation decides its deductions:
 * the branch policy's expected list, unless the caller sends another one
 * (needs `canEdit` = `update:RefundDeduction`, and reasons).
 */
type CancelDeductionsInput = {
  requested?: RequestedDeduction[];
  removed?: RemovedDeduction[];
  canEdit: boolean;
  actor: { id: string; name: string } | null;
};

/**
 * bot-sale-cancel / T2 (doc 74 §3.2) — `GET /sales/:id/cancel-preview`: what
 * the POS cancel dialog shows pre-filled.
 */
export type CancelPreviewResult = {
  cancellable: boolean;
  cancelBlockReason:
    | 'CANCELED'
    | 'NOT_CONFIRMED'
    | 'SHIPPED'
    | 'DELIVERED'
    | 'SHIPMENT_ACTIVE'
    | null;
  paidCents: number;
  expectedDeductions: ExpectedDeduction[];
  expectedNetCents: number;
  policy: RefundPreview['policy'];
};

type SaleCancelChannel = 'BOT' | 'POS' | 'SYSTEM';

/**
 * The POS cancel response (`POST /sales/:id/cancel`, doc 74 §3). bot-sale-
 * cancel / T1 adds `canceledVia` and `refund` (one refund per sale:
 * `refundedCents` = `refund.grossCents`; `null` when nothing was paid).
 */
type CancelSaleResult = {
  saleId: string;
  status: 'CANCELED';
  refundedCents: number;
  restockedItems: Array<{
    productId: string;
    variantId: string | null;
    quantity: number;
  }>;
  canceledAt: string;
  canceledVia: SaleCancelChannel | null;
  refund: {
    refundId: string;
    grossCents: number;
    /** bot-sale-cancel / T2 — the applied deductions (doc 74 §5.1 items). */
    deductions: AppliedDeduction[];
    netCents: number;
    remainingCents: number;
    /** bot-sale-cancel / T3 (S10) — masked; null without destination. */
    destination: MaskedRefundDestination | null;
  } | null;
};

/**
 * bot-sale-cancel / T1 (S4; bot contract §4.6) — the bot cancel response
 * (200). T2: `BotCancelPendingResult` (202) when the branch requires approval.
 */
export type BotCancelCanceledResult = {
  outcome: 'CANCELED';
  saleId: string;
  folio: string | null;
  status: 'CANCELED';
  canceledAt: string;
  canceledVia: SaleCancelChannel | null;
  cancelReason: SaleCancelReason | null;
  refundedCents: number;
  restockedItems: CancelSaleResult['restockedItems'];
  refund: SaleCancelRefundBlock | null;
};

/**
 * bot-sale-cancel / T2 (S9; bot contract §4.7) — `202 PENDING_APPROVAL`: the
 * branch requires approval, a CANCELLATION request holds it; the sale stays
 * CONFIRMED. `refundPreview` is the policy's suggestion (`expected*`).
 */
export type BotCancelPendingResult = {
  outcome: 'PENDING_APPROVAL';
  saleId: string;
  folio: string | null;
  status: 'CONFIRMED';
  requestId: string;
  requestFolio: string;
  requestedAt: string;
  refundPreview: {
    paidCents: number;
    expectedDeductions: ExpectedDeduction[];
    expectedNetCents: number;
    /** bot-sale-cancel / T3 (S10) — the destination of the request, masked. */
    destination: MaskedRefundDestination | null;
    /**
     * bot-sale-cancel / T4.1 (bot contract Adiciones T4.1-2) — the expected
     * split of `expectedNetCents`, named after the 200's
     * `refund.storeCreditedCents` / `refund.refundPendingCents`: what goes
     * back to the store credit (the part paid with it and, with destination
     * STORE_CREDIT, the rest of the net) and what staff must send to the
     * destination. `expectedNetCents = expectedStoreCreditedCents +
     * expectedRefundPendingCents`.
     */
    expectedStoreCreditedCents: number;
    expectedRefundPendingCents: number;
  };
};

export type BotCancelSaleResult =
  | BotCancelCanceledResult
  | BotCancelPendingResult;

/**
 * bot-sale-cancel / T2 (S9; doc 74 §4.2) — the inbox resolve of a
 * CANCELLATION request (called by the wrapped resolver inside the command's
 * transaction, after the request row was locked and closed).
 */
export type ResolveBotCancellationInput =
  | {
      action: 'APPROVE';
      requestId: string;
      requestFolio: number;
      saleCancellationRequestId: string;
      actorUserId: string;
      canEditDeductions: boolean;
      deductions?: RequestedDeduction[];
      removedDeductions?: RemovedDeduction[];
    }
  | {
      action: 'REJECT';
      requestId: string;
      requestFolio: number;
      saleCancellationRequestId: string;
      customerReason: string;
    };

/** bot-sale-cancel / T1 — input of `cancelSaleForBot` (bot contract §4.2). */
export type BotCancelSaleInput = {
  saleId: string;
  phoneCountryCode: string;
  phone: string;
  reason: SaleCancelReason;
  cashierUserId?: string;
  /** The credential-scoped `X-Idempotency-Key`, when the bot sent one. */
  idempotency?: { credentialId: string; key: string };
  /**
   * bot-sale-cancel / T3 (S10) — the validated destination (the caller
   * already refused STORE_CREDIT / a bad CLABE). Required when the sale has
   * payments and the expected net is above zero.
   */
  refundDestination?: StoredRefundDestination;
};

/**
 * A cancelled sale as every cancel response reads it (fresh or replayed):
 * the sale's cancellation facts and its refund obligation(s). Legacy sales
 * (before T1) may have one refund per payment: they read as one refund (the
 * oldest row's id, the summed amounts).
 */
type CanceledSaleFacts = {
  saleId: string;
  folio: string | null;
  canceledAt: Date;
  canceledVia: SaleCancelChannel | null;
  cancelReason: SaleCancelReason | null;
  /** What was recorded as owed (`refundedCents` of every response). */
  refundedCents: number;
  restockedItems: CancelSaleResult['restockedItems'];
  refund: {
    refundId: string;
    /** What is owed: the NET (gross − deductions, T2). */
    amountCents: number;
    /** What was paid (T2; legacy rows: = amountCents). */
    grossCents: number;
    settledCents: number;
    deductions: AppliedDeduction[];
    /** bot-sale-cancel / T3 (S10) — masked (never the CLABE). */
    destination: MaskedRefundDestination | null;
    /** bot-sale-cancel / T4 (S11) — what went to store credit at creation. */
    storeCreditedCents: number;
  } | null;
};

/**
 * The sale's refund obligation row(s) read as one (oldest id, summed). A
 * legacy sale with one refund per payment has no deductions.
 */
function summarizeRefunds(
  rows: ReadonlyArray<{
    id: string;
    amountCents: number;
    settledCents: number;
    grossCents?: number | null;
    deductions?: unknown;
    destinationType?: 'BANK_TRANSFER' | 'STORE_CREDIT' | null;
    destinationClabe?: string | null;
    destinationHolderName?: string | null;
    storeCreditedCents?: number | null;
  }>,
): CanceledSaleFacts['refund'] {
  if (rows.length === 0) return null;
  return {
    refundId: rows[0].id,
    amountCents: rows.reduce((sum, row) => sum + row.amountCents, 0),
    grossCents: rows.reduce(
      (sum, row) => sum + (row.grossCents ?? row.amountCents),
      0,
    ),
    settledCents: rows.reduce((sum, row) => sum + row.settledCents, 0),
    storeCreditedCents: rows.reduce(
      (sum, row) => sum + (row.storeCreditedCents ?? 0),
      0,
    ),
    deductions:
      rows.length === 1 ? readAppliedDeductions(rows[0].deductions) : [],
    destination:
      rows.length === 1
        ? maskDestination({
            type: rows[0].destinationType ?? null,
            clabe: rows[0].destinationClabe ?? null,
            holderName: rows[0].destinationHolderName ?? null,
          })
        : null,
  };
}

function toPosCancelResult(facts: CanceledSaleFacts): CancelSaleResult {
  return {
    saleId: facts.saleId,
    status: 'CANCELED',
    refundedCents: facts.refundedCents,
    restockedItems: facts.restockedItems,
    canceledAt: facts.canceledAt.toISOString(),
    canceledVia: facts.canceledVia,
    refund: facts.refund
      ? {
          refundId: facts.refund.refundId,
          grossCents: facts.refund.grossCents,
          deductions: facts.refund.deductions,
          netCents: facts.refund.amountCents,
          remainingCents: Math.max(
            0,
            facts.refund.amountCents - facts.refund.settledCents,
          ),
          destination: facts.refund.destination,
        }
      : null,
  };
}

/**
 * The bot contract's `refund` block (§4.6): T2 adds the applied deductions
 * (`netCents` = gross − deductions), T3 the masked destination, T4 the part
 * that went back to store credit at the cancellation
 * (`netCents = storeCreditedCents + refundPendingCents`).
 */
function toBotRefundBlock(
  refund: CanceledSaleFacts['refund'],
): SaleCancelRefundBlock | null {
  if (!refund) return null;
  return {
    refundId: refund.refundId,
    paidCents: refund.grossCents,
    deductions: publicDeductions(refund.deductions),
    netCents: refund.amountCents,
    storeCreditedCents: refund.storeCreditedCents,
    refundPendingCents: Math.max(
      0,
      refund.amountCents - refund.storeCreditedCents,
    ),
    destination: refund.destination,
  };
}

function toBotCancelResult(facts: CanceledSaleFacts): BotCancelCanceledResult {
  return {
    outcome: 'CANCELED',
    saleId: facts.saleId,
    folio: facts.folio,
    status: 'CANCELED',
    canceledAt: facts.canceledAt.toISOString(),
    canceledVia: facts.canceledVia,
    cancelReason: facts.cancelReason,
    refundedCents: facts.refundedCents,
    restockedItems: facts.restockedItems,
    refund: toBotRefundBlock(facts.refund),
  };
}

function restockedItemsOf(sale: Sale): CancelSaleResult['restockedItems'] {
  // bulk-selling / T2 — base units drawn (packs × base on presentations).
  return sale.items.map((item) => ({
    productId: item.productId,
    variantId: item.variantId,
    quantity: item.stockQuantity,
  }));
}

type CancelSaleRefundSource = {
  paymentId: string;
  method: string;
  amountCents: number;
};

function normalizeRefundMethod(
  method: string,
): PersistedSaleRefundRecord['method'] {
  switch (method.toUpperCase()) {
    case 'CASH':
      return 'cash';
    case 'CARD_CREDIT':
      return 'card_credit';
    case 'CARD_DEBIT':
      return 'card_debit';
    case 'TRANSFER':
      return 'transfer';
    case 'VOUCHER':
      return 'voucher';
    case 'OTHER':
      return 'other';
    case 'CREDIT':
      return 'credit';
    case 'STORE_CREDIT':
      return 'store_credit';
    default:
      throw new BusinessRuleViolationError(
        'SALE_REFUND_METHOD_NOT_SUPPORTED',
        'SALE_REFUND_METHOD_NOT_SUPPORTED',
      );
  }
}

/**
 * bot-sale-cancel / T1 (S8; bot contract §5.2, doc 74 §1) — ONE refund
 * obligation per cancelled sale (before T1 there was one per payment; those
 * rows stay as they are and keep reading). It is not tied to a payment
 * (`salePaymentId` null); `method` is the first original payment's method
 * (the legacy `method` field of the refund reads, doc 06). The payments must
 * cover what is refunded, as before (`SALE_REFUND_AUDIT_MISMATCH`).
 */
function buildCancellationRefunds(
  payments: CancelSaleRefundSource[],
  refundedCents: number,
  reason: SaleCancelReason,
  deductions: AppliedDeduction[] = [],
  destination: StoredRefundDestination | null = null,
): PersistedSaleRefundRecord[] {
  const paid = payments.filter((payment) => payment.amountCents > 0);
  const coveredCents = paid.reduce(
    (sum, payment) => sum + payment.amountCents,
    0,
  );
  if (paid.length === 0 || coveredCents < refundedCents) {
    throw new BusinessRuleViolationError(
      'SALE_REFUND_AUDIT_MISMATCH',
      'SALE_REFUND_AUDIT_MISMATCH',
    );
  }

  // bot-sale-cancel / T2 (S12) — `amountCents` is the net owed; the gross
  // and the applied deductions are stored beside it.
  return [
    {
      salePaymentId: null,
      method: normalizeRefundMethod(paid[0].method),
      amountCents: refundedCents - sumDeductions(deductions),
      reason,
      grossCents: refundedCents,
      deductions,
      destination,
    },
  ];
}

function isSupportedChargeMethod(
  method: ChargeSaleDto['method'],
): method is SupportedChargeMethod {
  return isChargeMethod(method);
}

// pca-2c2 — locale-independent (code-unit) sort + dedupe.
function sortUniquePromotionIds(ids: string[]): string[] {
  return Array.from(new Set(ids)).sort((a, b) => {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  });
}

function chargeValidationError(
  code:
    | 'INVALID_CREDIT_CHARGE'
    | 'CUSTOMER_REQUIRED_FOR_CREDIT'
    | 'PAYMENT_AMOUNT_INVALID'
    | 'PAYMENT_AMOUNT_INSUFFICIENT'
    | 'CHANGE_EXCEEDS_CASH_TENDERED'
    | 'AMBIGUOUS_PAYMENT_SHAPE'
    | 'CREDIT_METHOD_NOT_VALID_IN_MULTI'
    | 'TOO_MANY_PAYMENTS',
): never {
  throw new BusinessRuleViolationError(code, code);
}

function normalizeChargeRequestPayments(
  dto: ChargeSaleDto,
): ChargePaymentEntry[] {
  const hasLegacy = dto.method !== undefined || dto.amountCents !== undefined;
  const hasArray = dto.payments !== undefined;

  if (hasLegacy && hasArray) {
    chargeValidationError('AMBIGUOUS_PAYMENT_SHAPE');
  }

  if (hasArray) {
    const entries = dto.payments ?? [];
    if (entries.length > 5) {
      chargeValidationError('TOO_MANY_PAYMENTS');
    }

    return entries.map((entry) => {
      if (!isSupportedChargeMethod(entry.method)) {
        throw new BusinessRuleViolationError(
          'PAYMENT_METHOD_NOT_SUPPORTED',
          'PAYMENT_METHOD_NOT_SUPPORTED',
        );
      }

      if (entry.method === 'credit') {
        chargeValidationError('CREDIT_METHOD_NOT_VALID_IN_MULTI');
      }
      // bot-sale-cancel / T4 — the fixed store credit tender is not in the
      // payment-method catalog: no `paymentMethodId`.
      if (entry.method === 'store_credit' && entry.paymentMethodId) {
        throw new BusinessRuleViolationError(
          'PAYMENT_METHOD_NOT_SUPPORTED',
          'PAYMENT_METHOD_NOT_SUPPORTED',
        );
      }

      // Custom Payment Methods (custom-payment-methods / WU2 — D5):
      // copy `paymentMethodId` so the downstream hash + canonicalization
      // see it. Legacy entries (no `paymentMethodId`) stay byte-identical
      // to today — JSON.stringify drops undefined keys.
      return {
        method: entry.method,
        amountCents: entry.amountCents,
        reference: entry.reference,
        paymentMethodId: entry.paymentMethodId,
        // linked-customers / T13a — only when sent (legacy entries keep
        // exactly their keys).
        ...(entry.sourceTenantId !== undefined
          ? { sourceTenantId: entry.sourceTenantId }
          : {}),
      };
    });
  }

  if (!dto.method || dto.amountCents === undefined) {
    throw new BusinessRuleViolationError(
      'PAYMENT_METHOD_NOT_SUPPORTED',
      'PAYMENT_METHOD_NOT_SUPPORTED',
    );
  }

  if (
    !isSupportedChargeMethod(dto.method) ||
    (dto.method === 'store_credit' && dto.paymentMethodId)
  ) {
    throw new BusinessRuleViolationError(
      'PAYMENT_METHOD_NOT_SUPPORTED',
      'PAYMENT_METHOD_NOT_SUPPORTED',
    );
  }

  // Custom Payment Methods (custom-payment-methods / WU2): also copy
  // the top-level `paymentMethodId` for the legacy single-payment shape.
  return [
    {
      method: dto.method,
      amountCents: dto.amountCents,
      paymentMethodId: dto.paymentMethodId,
    },
  ];
}

/**
 * Custom Payment Methods (custom-payment-methods / WU2 — D5/D8): for
 * every non-credit entry that carries a `paymentMethodId`, resolve
 * the catalog row via the resolver and attach a snapshot under
 * `metadataJson.catalog = { paymentMethodId, name, subtitle? }`.
 * `subtitle` is omitted when null. Entries without `paymentMethodId`
 * (legacy path) skip the resolver call entirely and get
 * `metadataJson: undefined`, which `persistChargeConfirmation` writes
 * as `Prisma.JsonNull` (D7) — byte-identical to pre-change behavior.
 */
export async function toCanonicalChargePayments(
  payments: ChargePaymentEntry[],
  resolver: IPaymentMethodResolver,
  tenantId: string,
): Promise<CanonicalChargePayment[]> {
  const result: CanonicalChargePayment[] = [];
  for (const payment of payments) {
    if (payment.method === 'credit') {
      continue;
    }
    if (payment.method === 'store_credit' || !payment.paymentMethodId) {
      result.push({
        method: payment.method,
        amountCents: payment.amountCents,
        reference: payment.reference,
      });
      continue;
    }
    const resolved = await resolver.resolveActive({
      paymentMethodId: payment.paymentMethodId,
      tenantId,
      expectedCategory: payment.method,
    });
    const catalogSnapshot: {
      paymentMethodId: string;
      name: string;
      subtitle?: string;
    } = {
      paymentMethodId: payment.paymentMethodId,
      name: resolved.name,
    };
    if (resolved.subtitle !== null) {
      catalogSnapshot.subtitle = resolved.subtitle;
    }
    result.push({
      method: payment.method,
      amountCents: payment.amountCents,
      reference: payment.reference,
      metadataJson: { catalog: catalogSnapshot },
    });
  }
  return result;
}

/**
 * Custom Payment Methods (custom-payment-methods / WU2 — D8): include
 * `paymentMethodId` in the sort key ONLY when present. Two custom
 * methods sharing a base category hash differently; legacy entries
 * (no `paymentMethodId`) hash byte-identically to the pre-change
 * implementation (key suffix empty; JSON.stringify drops undefined).
 */
export function sortPaymentsForHash(
  payments: ChargePaymentEntry[],
): ChargePaymentEntry[] {
  // linked-customers / T13a — the store credit source joins the key only
  // when present (legacy keys unchanged).
  const key = (p: ChargePaymentEntry) =>
    `${p.method}|${p.amountCents}|${p.reference ?? ''}${
      p.paymentMethodId ? `|${p.paymentMethodId}` : ''
    }${p.sourceTenantId ? `|src:${p.sourceTenantId}` : ''}`;
  return [...payments].sort((left, right) =>
    key(left).localeCompare(key(right)),
  );
}

/**
 * customer-credit / T1 (S5) — `creditDays` is the effective term (customer
 * `creditDays` ?? branch `defaultCreditDays`, 15 by default); it replaces the
 * former hardcoded 15. An explicit request date always wins.
 */
function resolveDueDate(
  dueDateIso: string | undefined,
  confirmedAt: Date,
  paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT',
  creditDays: number = DEFAULT_CREDIT_DAYS,
): Date | null {
  if (paymentStatus === 'PAID') {
    return null;
  }

  if (dueDateIso) {
    return new Date(dueDateIso);
  }

  return creditDueDate(confirmedAt, creditDays);
}

function isSupportedCollectionMethod(
  method: string,
  allowStoreCredit: boolean,
): method is SupportedPaymentCollectionMethod {
  return (
    isTenderMethod(method) || (allowStoreCredit && method === 'store_credit')
  );
}

/**
 * Cash-register closing / T4 — tender methods the cash ledger can carry.
 * `credit` is deliberately absent: it is not an actual tender, so a
 * session-bound credit refund is rejected rather than recorded as movement.
 */
function isLedgerPaymentMethod(method: string): method is CashPaymentMethod {
  // audit-fixes D31 — vales / otro reach the ledger as non-cash channels.
  return isTenderMethod(method);
}

/**
 * Cash-register closing / T4 — narrows a refund's tender method to the
 * ledger contract or fails closed with the session-bound credit rejection.
 */
function requireLedgerPaymentMethod(method: string): CashPaymentMethod {
  if (!isLedgerPaymentMethod(method)) {
    throw new BusinessRuleViolationError(
      'CASH_SESSION_CREDIT_NOT_ALLOWED',
      'CASH_SESSION_CREDIT_NOT_ALLOWED',
    );
  }
  return method;
}

/**
 * bot-sale-cancel / S11 follow-up — `allowStoreCredit` only on the owner
 * `POST /sales/:id/payments`: the pickup handover, the route stop and the
 * receipt review refuse `store_credit` (PAYMENT_METHOD_NOT_SUPPORTED), and
 * the fixed tender never carries a `paymentMethodId` (same answer).
 */
function normalizeCollectionRequestPayments(
  dto: {
    method?: string;
    amountCents?: number;
    reference?: string;
    // Custom Payment Methods (custom-payment-methods / WU2 — D5)
    paymentMethodId?: string;
    sourceTenantId?: string;
    payments?: Array<{
      method: string;
      amountCents: number;
      reference?: string;
      paymentMethodId?: string;
      sourceTenantId?: string;
    }>;
  },
  options: { allowStoreCredit: boolean } = { allowStoreCredit: false },
): CollectionPaymentEntry[] {
  const supported = (
    method: string,
    paymentMethodId: string | undefined,
  ): method is SupportedPaymentCollectionMethod =>
    isSupportedCollectionMethod(method, options.allowStoreCredit) &&
    !(method === 'store_credit' && paymentMethodId);
  const hasLegacy = dto.method !== undefined || dto.amountCents !== undefined;
  const hasArray = dto.payments !== undefined;

  if (hasLegacy && hasArray) {
    throw new BusinessRuleViolationError(
      'AMBIGUOUS_PAYMENT_SHAPE',
      'AMBIGUOUS_PAYMENT_SHAPE',
    );
  }

  if (hasArray) {
    const entries = dto.payments ?? [];
    if (entries.length === 0) {
      throw new BusinessRuleViolationError('EMPTY_PAYMENTS', 'EMPTY_PAYMENTS');
    }

    return entries.map((entry) => {
      if (!supported(entry.method, entry.paymentMethodId)) {
        throw new BusinessRuleViolationError(
          'PAYMENT_METHOD_NOT_SUPPORTED',
          'PAYMENT_METHOD_NOT_SUPPORTED',
        );
      }

      // Custom Payment Methods (custom-payment-methods / WU2 — D5):
      // copy `paymentMethodId` so the owner-mode resolver + hash see it.
      return {
        method: entry.method,
        amountCents: entry.amountCents,
        reference: entry.reference,
        paymentMethodId: entry.paymentMethodId,
        // linked-customers / T13a — only when sent.
        ...(entry.sourceTenantId !== undefined
          ? { sourceTenantId: entry.sourceTenantId }
          : {}),
      };
    });
  }

  if (!dto.method || dto.amountCents === undefined) {
    throw new BusinessRuleViolationError(
      'PAYMENT_METHOD_NOT_SUPPORTED',
      'PAYMENT_METHOD_NOT_SUPPORTED',
    );
  }

  if (!supported(dto.method, dto.paymentMethodId)) {
    throw new BusinessRuleViolationError(
      'PAYMENT_METHOD_NOT_SUPPORTED',
      'PAYMENT_METHOD_NOT_SUPPORTED',
    );
  }

  return [
    {
      method: dto.method,
      amountCents: dto.amountCents,
      reference: dto.reference,
      paymentMethodId: dto.paymentMethodId,
      // linked-customers / T13a — only when sent.
      ...(dto.sourceTenantId !== undefined
        ? { sourceTenantId: dto.sourceTenantId }
        : {}),
    },
  ];
}

/** `SaleItemProps` members of a validated line pet (none without pet). */
function linePetProps(
  pet: SaleLinePetSnapshot | undefined,
): Pick<
  SaleItemProps,
  'petId' | 'petNameSnapshot' | 'petSpeciesSnapshot' | 'petStatus'
> {
  return pet ? { ...pet, petStatus: 'ACTIVE' } : {};
}

/**
 * bulk-selling / T3 (S8) — `SaleItemProps` of a bot by-weight line (grams at
 * scale 1000, priced per kg / l); none for an ordinary line.
 */
function botBulkProps(
  bulk: BotBulkColumns | undefined,
): Pick<SaleItemProps, 'quantityScale' | 'quantityUnit'> {
  return bulk
    ? { quantityScale: bulk.quantityScale, quantityUnit: bulk.quantityUnit }
    : {};
}

/** pos-manager-approval / T2 (S4) — ORDER_DISCOUNT = ORDER, any other = LINE. */
function exclusionScopeOf(type: string): PromotionExclusionScope {
  return type === 'ORDER_DISCOUNT' ? 'ORDER' : 'LINE';
}

/**
 * audit-fixes D14 — `PUT /sales/:id/customer` with an archived customer.
 * Extends `EntityAlreadyExistsError` (like `CustomerHasOpenDebtError`) so the
 * shared `DomainExceptionFilter` answers 409 with its standard body
 * `{ statusCode, error: 'CUSTOMER_ARCHIVED', message, timestamp }`.
 */
export const CUSTOMER_ARCHIVED = 'CUSTOMER_ARCHIVED';

export class CustomerArchivedError extends EntityAlreadyExistsError {
  constructor() {
    super('Customer', CUSTOMER_ARCHIVED);
    Object.assign(this, {
      code: CUSTOMER_ARCHIVED,
      message:
        'El cliente está archivado; restáuralo para asignarlo a una venta.',
    });
  }
}

/**
 * zero-price-lines / S2 — a line repricing would move off $0.00: not custom,
 * no manual discount (both keep their price verbatim on every recompute) and
 * a base price of 0.
 */
function isStaleZeroLine(item: {
  priceSource: string;
  unitPriceCents: number;
  prePriceCentsBeforeDiscount: number | null;
  discountType: string | null;
  promotionId: string | null;
  presentation?: unknown;
}): boolean {
  if (item.priceSource === 'custom') return false;
  // bulk-selling / T2 — a presentation line is priced per pack, never by
  // the per-kg list resolver.
  if (item.presentation != null) return false;
  if (item.discountType !== null && item.promotionId === null) return false;
  return (item.prePriceCentsBeforeDiscount ?? item.unitPriceCents) === 0;
}

/** zero-price-lines / S2 — the draft-read shape the stale-line reprice reads. */
interface StaleZeroDraftLine {
  id: string;
  priceSource: string;
  appliedPriceListId: string | null;
  productId: string;
  variantId: string | null;
  quantity: number;
  unitPriceCents: number;
  prePriceCentsBeforeDiscount: number | null;
  discountType: string | null;
  promotionId: string | null;
  /** bulk-selling / T2 — set on presentation lines (excluded). */
  presentation?: unknown;
}

interface StaleZeroDraft {
  id: string;
  globalPriceListId?: string | null;
  items: ReadonlyArray<StaleZeroDraftLine>;
}

/** zero-price-lines / review R3-001 — approver snapshot fallbacks. */
export const APPROVER_NAME_MISSING = 'Usuario sin nombre';
export const APPROVER_USER_DELETED = 'Usuario eliminado';

/**
 * zero-price-lines / review R3-001 — the approver name snapshotted on a
 * gift / approved unpriced line is never empty: a blank user name becomes
 * «Usuario sin nombre» and a user that cannot be read «Usuario eliminado».
 * The email is never used: the name is printed on the customer's ticket
 * and the seller report carries no contact data.
 */
function approverNameSnapshot(
  names: ReadonlyMap<string, string>,
  userId: string,
): string {
  if (!names.has(userId)) return APPROVER_USER_DELETED;
  return names.get(userId)!.trim() || APPROVER_NAME_MISSING;
}

/**
 * audit-fixes D9 — Σ line price before any discount or promotion × quantity
 * (`prePriceCentsBeforeDiscount`, else the charged unit price): the
 * `beforeUnitPriceCents` of a sale-level ZERO_TOTAL audit row.
 */
function grossLinesCents(sale: Sale): number {
  return sale.items.reduce(
    (total, item) =>
      total +
      item.lineAmountCents(
        item.prePriceCentsBeforeDiscount ?? item.unitPriceCents,
      ),
    0,
  );
}

/**
 * owner decision 2026-12-09 (#1) — «NO pedir la aprobación de total cero
 * cuando el total es $0 solo porque todas las líneas en $0 ya tienen su
 * aprobación (regalo con PIN o unpricedLineApprovals)». True when the sale
 * has lines and EVERY line is a $0.00 line approved on its own: a gift
 * (approved with a PIN when it was gifted) or an unpriced line approved in
 * this charge (`gateUnpricedLines` flags it before this check). Any other
 * line — a priced line brought to $0 by a 100% discount / promotion, a
 * manual price of $0, a list price of $0 — keeps the zero-total gate. With
 * every line at $0 there is no order discount or shipping left to explain
 * the total either.
 */
function zeroTotalCoveredByLineApprovals(sale: Sale): boolean {
  return (
    sale.items.length > 0 &&
    sale.items.every(
      (item) =>
        (item.isGift() || item.isUnpricedApproved()) &&
        item.unitPriceCents === 0,
    )
  );
}

@Injectable()
export class SalesService {
  private readonly logger = new Logger(SalesService.name);

  constructor(
    @Inject(SALE_REPOSITORY)
    private readonly saleRepo: ISaleRepository,
    private readonly productsService: ProductsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly outboxWriter: OutboxWriterService,
    private readonly tenantPrisma: TenantPrismaService,
    @Inject(SALE_COMMENT_REPOSITORY)
    private readonly saleCommentsRepo: Pick<
      ISaleCommentRepository,
      'findActiveBySale'
    > = {
      findActiveBySale: () => Promise.resolve([]),
    },
    /**
     * Work Unit 4 — POS promotion engine port (Symbol-injected from
     * PromotionsModule). Drives `recomputePricingAndPromotions(sale)` after every
     * draft mutation. Hexagonal: we depend on the I/O contract only, not
     * on promotions internals.
     */
    @Inject(POS_EVALUATE_PROMOTIONS_USE_CASE)
    private readonly posEvaluatePromotions: IPosEvaluatePromotionsUseCase,
    // Custom Payment Methods (custom-payment-methods / WU2 — D3): narrow
    // read port exported by `AdminPaymentMethodModule`
    // (`PAYMENT_METHOD_RESOLVER`). Concrete implementation owns tenant
    // scoping via `IPaymentMethodRepository.findById(id, tenantId)`;
    // sales depends only on the I/O contract.
    @Inject(PAYMENT_METHOD_RESOLVER)
    private readonly paymentMethodResolver: IPaymentMethodResolver,
    // pca-2c2 — capacity claim ledger (ambient-tx port; PromotionsModule).
    @Inject(PROMOTION_USAGE_REPOSITORY)
    private readonly promotionUsageRepo: IPromotionUsageRepository,
    // Cash-register closing / T4 — optional cash-ledger seam (paren-owned
    // module wiring lands later). Bound POS money paths assert the session
    // is OPEN and record payments/refunds in the SAME ambient transaction.
    // Optional so every existing constructor and non-POS flow stays
    // unchanged; a missing ledger fails closed the moment a caller
    // supplies `cashSessionId`.
    @Optional()
    @Inject(CASH_LEDGER)
    private readonly cashLedger?: ICashLedger,
    // O1 / T4 — sale charge and cancel restock go through the stock journal.
    // Optional like the ledger so unrelated constructors stay unchanged; the
    // stock paths fail closed when it is not wired.
    @Optional()
    private readonly saleStock?: SaleStockService,
    // sales-history-redesign — business timezone source. Optional so the
    // existing constructors keep working; absent → America/Mexico_City.
    @Optional()
    private readonly config?: ConfigService,
    @Optional()
    @Inject(SALES_CLOCK)
    private readonly clock?: () => Date,
    // pos-orders-shipping / T3 — order checks of the charge (selection,
    // quote expiry/staleness). Optional like the ledger; an order draft
    // fails closed (`ORDER_CHARGE_UNAVAILABLE`) when it is not wired.
    @Optional()
    @Inject(POS_ORDER_CHARGE_GUARD)
    private readonly orderChargeGuard?: OrderChargeGuard,
    // pos-orders-shipping / T6 (§4.5) — the sale cancel refuses `409
    // SHIPMENT_ACTIVE` while a carrier label is active. Optional like the
    // charge guard: legacy constructors (no shipments) are unchanged.
    @Optional()
    @Inject(SALE_CANCEL_SHIPMENT_GUARD)
    private readonly saleCancelShipmentGuard?: SaleCancelShipmentGuard,
    // pos-manager-approval / T1 (S2 + L4) — manual price gate + audit.
    // Required in the Nest graph (fail closed: the app refuses to boot
    // without it). The TS `?` only serves direct test constructors.
    @Inject(MANAGER_APPROVAL)
    private readonly managerApproval?: ManagerApprovalPort,
    // audit-decisions-r2 / T1 (S1) — the current request, to read the
    // ability the PermissionsGuard attached when a caller does not pass it
    // explicitly (mutation responses that return the sale detail).
    @Optional()
    private readonly cls?: ClsService,
    // customer-credit / T1 (S4-S6) — customer lock + debt + branch credit
    // settings of the charge check and the effective term. Always provided by
    // SalesModule; optional so direct unit constructors keep the legacy
    // behaviour (no check, 15-day term) — the same as the default settings.
    @Optional()
    private readonly saleCredit?: SaleCreditService,
    // linked-customers / T13a (S6, doc 76 §9.7) — store credit of another
    // sucursal (switch, group, locks). Provided by the global
    // SharedMoneyModule; absent = a `sourceTenantId` of another sucursal is
    // 422 SHARED_STORE_CREDIT_DISABLED (own-sucursal store credit unchanged).
    @Optional()
    private readonly sharedStoreCredit?: SharedStoreCredit,
    // move-sale / T4 (doc 79 §7) — `movedTo` / `movedFrom` of the detail.
    // Provided by SalesModule; absent (direct unit constructors) → both null.
    @Optional()
    private readonly moveTrail?: SaleMoveTrailReader,
  ) {}

  /**
   * move-sale / T4 — who reads the detail: the explicit viewer, else the
   * request user in CLS, else nobody (the trail then hides the other
   * branch's sale id: fail closed).
   */
  private detailViewerId(viewer?: { userId: string } | null): string | null {
    if (viewer?.userId) return viewer.userId;
    const req = this.cls?.get<{ user?: { userId?: unknown } } | undefined>(
      CLS_REQ,
    );
    return typeof req?.user?.userId === 'string' ? req.user.userId : null;
  }

  /**
   * audit-decisions-r2 / T1 (S1) — `read:SaleComment` gates the COMMENT
   * events of the sale detail. The explicit caller wins; otherwise the
   * ability of the current request (set by PermissionsGuard). No ability at
   * all (no HTTP request) → no comments: fail closed.
   */
  private canReadSaleComments(caller?: OrderCaller | null): boolean {
    const ability =
      caller ??
      (this.cls?.get(CLS_REQ) as { ability?: OrderCaller } | undefined)
        ?.ability;
    return ability?.can('read', 'SaleComment') === true;
  }

  private now(): Date {
    return this.clock ? this.clock() : new Date();
  }

  /** Business timezone (`PROMOTIONS_BUSINESS_TIMEZONE`, default Mexico City). */
  private businessTimeZone(): string {
    return (
      this.config?.get<string>('PROMOTIONS_BUSINESS_TIMEZONE') ??
      DEFAULT_BUSINESS_TIMEZONE
    );
  }

  private requireOrderChargeGuard(): OrderChargeGuard {
    if (!this.orderChargeGuard) {
      throw new BusinessRuleViolationError(
        'ORDER_CHARGE_UNAVAILABLE',
        'ORDER_CHARGE_UNAVAILABLE',
      );
    }
    return this.orderChargeGuard;
  }

  private requireSaleStock(): SaleStockService {
    if (!this.saleStock) {
      throw new BusinessRuleViolationError(
        'SALE_STOCK_UNAVAILABLE',
        'SALE_STOCK_UNAVAILABLE',
      );
    }
    return this.saleStock;
  }

  /**
   * Cash-register closing / T4 — the optional ledger must never silently
   * degrade. A session-bound request with no wired ledger fails closed
   * before any lock or money write instead of skipping the session fence.
   */
  private requireCashLedger(): ICashLedger {
    if (!this.cashLedger) {
      throw new BusinessRuleViolationError(
        'CASH_LEDGER_UNAVAILABLE',
        'CASH_LEDGER_UNAVAILABLE',
      );
    }
    return this.cashLedger;
  }

  /**
   * WU2 — `recomputePricingAndPromotions` (renamed from
   * `recomputePromotions` — the new name reflects the inserted reprice
   * step). Called AFTER each draft mutation (`addItem`,
   * `updateItemQuantity`, `removeItem`, `assignCustomer`, `setSalePriceList`)
   * and BEFORE the caller's `saleRepo.save`. Same method is re-used at
   * charge time by Unit 5 inside the charge tx.
   *
   * Pipeline (clear → reprice → eval, in this order):
   *  1. Clear PROMO-sourced discounts. Manual free-form discount lines
   *     are LEFT untouched (manual wins).
   *  2. `repriceNonStickyLines` — for every non-sticky line, batch-resolve
   *     the tier-aware price via `ProductsService.batchResolvePriceMap`
   *     (constant 2 Prisma queries regardless of line count). Sticky
   *     lines (custom price, manual discount, per-item
   *     `appliedPriceListId` override) are SKIPPED — their price is
   *     preserved verbatim. Reprice uses this precedence:
   *       (a) `appliedPriceListId` per-item override — re-tiers within
   *           that list on qty change,
   *       (b) `sale.globalPriceListId` — tier-aware from the sale list,
   *       (c) `null` — caller falls back to PUBLICO default via
   *           `getProductInfoForSale`.
   *  3. Build `PosEvalInput` from the REPRICED item state:
   *       `effectiveUnitPriceCents = item.prePriceCentsBeforeDiscount
   *         ?? item.unitPriceCents`  ← tier-adjusted (post-reprice).
   *       `appliedGlobalPriceListId` from the existing
   *         `resolvePriceListGlobalIds` map.
   *       `hasManualDiscount = item.discountType !== null
   *         && item.promotionId === null`  ← auto-promo skips this line.
   *       `manualDiscountCents` = whole-line manual reduction ← the ORDER
   *         promotion base is net of it (order-promo-base-net-of-manual).
   *  4. Call the engine (`posEvaluatePromotions.evaluate(input)`).
   *  5. Apply each engine `lines[]` result via `item.applyDiscount({...,
   *     promotionId})` or `applyBuyXGetYReward({...,rewardKind})`. Engine
   *     only emits lines for items that should receive an auto promo, so
   *     manual-discount lines are not affected.
   *  6. Set or clear `sale.appliedOrderPromotion` from `result.order`.
   *  7. Self-heal: prune opted-in MANUAL promos whose target is gone.
   *
   * Idempotency: given the same `sale` state (no mutations in between),
   * N recomputes are BYTE-EQUAL. The BXGY discriminator
   * (`prePriceCentsBeforeDiscount === unitPriceCents + promotionId set +
   * discountAmountCents > 0`) holds because reprice runs BEFORE the
   * engine input is built — `effectiveUnitPriceCents` is the tier-adjusted
   * price, never an add-time frozen base.
   *
   * pca-2c2 — also returns the engine capacity demands / exclusions so
   * confirmation can claim them; draft previews discard the value.
   */
  private async recomputePricingAndPromotions(
    sale: Sale,
    botEligibleOnly = false,
    treatCustomerAsUnregistered = false,
    /**
     * zero-price-lines / T1 review R3-001 — `repriceLines: false` skips step
     * (2): the promotion pass runs on the line prices as they are (the draft
     * READ reprice moves only the stale $0.00 lines itself).
     */
    options: { repriceLines?: boolean } = {},
  ): Promise<{
    promotionCapacityDemands: PromotionCapacityClaim[];
    capacityExcludedPromotionIds: string[];
    /**
     * audit-fixes D18 — promotions applied only up to their capacity
     * (optional so stubbed recomputes in older callers stay valid).
     */
    cappedPromotionIds?: string[];
  }> {
    sale.ensureDraft();

    // (1) Clear prior PROMO-sourced discounts. Manual free-form
    //     discounts are skipped (no `promotionId`).
    for (const item of sale.items) {
      if (item.promotionId != null) {
        item.removeDiscount();
      }
    }

    // (2) Reprice non-sticky lines tier-aware (per spec: clear →
    //     reprice → eval). Mutations to `_unitPriceCents` and
    //     `_appliedPriceListId` only; `_originalPriceCents` and the
    //     discount fields are left untouched on every line, sticky or
    //     not, by design.
    //     S4 — bot pricing (ONLINE, `botEligibleOnly`) never shows the
    //     POS fallback marker, so it skips the marker's names lookup.
    if (options.repriceLines !== false) {
      await this.repriceNonStickyLines(sale, !botEligibleOnly);
    }

    // (3) Build input + (4) call engine — see `buildPosEvalInput`.
    //     `effectiveUnitPriceCents` reads the post-reprice
    //     `unitPriceCents` so the engine sees the tier-adjusted price.
    const result = await this.evaluatePromotionsForSale(
      sale,
      botEligibleOnly,
      treatCustomerAsUnregistered,
    );

    // (5) Apply each per-line result. Engine guarantees `hasManualDiscount
    //     === false` for lines it returns, so manual-discount lines are
    //     never re-applied here.
    //
    //     WU4 (BXGY) — discriminated result routing (design.md Decision 8;
    //     spec.md:112-115,132-139). The engine emits a tagged
    //     `kind:'buy-x-get-y'` result for BUY_X_GET_Y winners and the
    //     untagged (per-unit) result for PRODUCT_DISCOUNT winners. The
    //     per-unit branch routes to `SaleItem.applyDiscount` (existing
    //     path, unchanged); the BXGY branch routes to
    //     `SaleItem.applyBuyXGetYReward`, which:
    //       - never mutates `unitPriceCents` (column-derived discriminator
    //         holds: unitPrice === prePrice),
    //       - stores the whole-line `R` in `discountAmountCents`,
    //       - stamps `discountType='amount'`, `discountValue=perUnit`,
    //         `promotionId`, `discountTitle`, `discountedAt`.
    //     The clear loop above already handles BXGY (lines with
    //     `promotionId != null` get `removeDiscount()`, which is a
    //     no-op on the unit price because the BXGY invariant forces
    //     unitPrice === prePrice) — so clear/re-apply converges byte-
    //     equal across N consecutive recomputes.
    for (const lineResult of result.lines) {
      const item = sale.items.find((i) => i.id === lineResult.itemId);
      if (!item) continue;
      if (lineResult.kind === 'buy-x-get-y' || lineResult.kind === 'advanced') {
        // WU6 — close the Slice 1 stub. Slice 1 routed BOTH
        // 'buy-x-get-y' AND 'advanced' through `applyBuyXGetYReward`
        // WITHOUT the `rewardKind: 'advanced'` discriminator, so the
        // entity defaulted to `'buy_x_get_y'` and the wire SILENTLY
        // mislabeled ADVANCED rows as BXGY (design.md Decision 4; spec.md
        // MODIFIED Requirement: `rewardKind: 'advanced'` Wire
        // Discriminator). WU5 added the `rewardKind` field to the entity
        // + the new persisted `SaleItemRewardKind` enum column; this
        // branch is where the discriminator is wired through to the
        // entity on every recompute. The `'buy-x-get-y'` arm intentionally
        // omits the field (the entity defaults to `'buy_x_get_y'` for
        // back-compat with every existing BXGY call site and row).
        item.applyBuyXGetYReward({
          lineDiscountCents: lineResult.lineDiscountCents,
          perUnitRewardCents: lineResult.perUnitRewardCents,
          discountedUnitCount: lineResult.discountedUnitCount,
          discountTitle: lineResult.discountTitle,
          promotionId: lineResult.promotionId,
          getDiscountPercent: lineResult.getDiscountPercent,
          rewardKind:
            lineResult.kind === 'advanced' ? 'advanced' : 'buy_x_get_y',
        });
        continue;
      }
      if (lineResult.kind === 'capped') {
        // audit-fixes D18 / COT-13 — «Descuento parcial hasta el cupo»: the
        // promotion's remaining capacity covers only part of the line, so
        // the per-unit discount on `discountedUnitCount` units rides the
        // whole-line reward rail (unit price stays full, R on
        // `discountAmountCents`, per-unit cents on `discountValue`, the
        // percentage — null for FIXED — on `rewardDiscountPercent`).
        item.applyBuyXGetYReward({
          lineDiscountCents: lineResult.lineDiscountCents,
          perUnitRewardCents: lineResult.perUnitDiscountCents,
          discountedUnitCount: lineResult.discountedUnitCount,
          discountTitle: lineResult.discountTitle,
          promotionId: lineResult.promotionId,
          getDiscountPercent:
            lineResult.discountType === 'percentage'
              ? lineResult.discountValue
              : null,
        });
        continue;
      }
      item.applyDiscount({
        type: lineResult.discountType,
        amountCents:
          lineResult.discountType === 'amount'
            ? lineResult.discountValue
            : undefined,
        percent:
          lineResult.discountType === 'percentage'
            ? lineResult.discountValue
            : undefined,
        discountTitle: lineResult.discountTitle,
        promotionId: lineResult.promotionId,
      });
    }

    // audit-fixes D18 — the «aviso»: promotions limited by their capacity in
    // THIS recompute (partially applied, or left out).
    sale.setPromotionNotices([
      ...(result.cappedPromotions ?? []).map((capped) => ({
        code: 'PROMOTION_CAPACITY_PARTIAL' as const,
        promotionId: capped.promotionId,
        title: capped.title,
        remainingUnits: capped.remainingUnits,
        requestedUnits: capped.requestedUnits,
        appliedUnits: capped.appliedUnits,
      })),
      ...(result.capacityExcludedPromotions ?? []).map((excluded) => ({
        code: 'PROMOTION_CAPACITY_INSUFFICIENT' as const,
        promotionId: excluded.promotionId,
        title: excluded.title,
        remainingUnits: excluded.remainingUnits,
        requestedUnits: null,
        appliedUnits: null,
      })),
    ]);

    // (5) Set or clear the sale-level ORDER_DISCOUNT snapshot.
    if (result.order) {
      sale.setAppliedOrderPromotion({
        promotionId: result.order.promotionId,
        discountType: result.order.discountType,
        discountValue: result.order.discountValue,
        discountAmountCents: result.order.discountAmountCents,
        discountTitle: result.order.discountTitle,
      });
    } else {
      sale.clearAppliedOrderPromotion();
    }

    // (6) Work Unit 7 — Layer B self-heal: prune opted-in MANUAL promos
    //     that are ORPHANED (the cart no longer has a matching TARGET
    //     line for them). The engine reports the distinction via
    //     `result.targetableManualPromotionIds` (see
    //     pos-evaluate-promotions.use-case.ts:147+) — the subset of the
    //     current opt-in set whose target is still in the cart.
    //
    //     ORPHANED vs TEMPORARILY-INELIGIBLE — these are distinct, and
    //     we MUST NOT confuse them. A promo is:
    //       - ORPHANED: the cart has NO line that the promo's
    //         targetItems could match. The opt-in has no possible
    //         application ever. PRUNE.
    //       - TEMPORARILY-INELIGIBLE: a line IS in the cart that
    //         matches the target, but the promo can't apply right now
    //         (line carries hasManualDiscount, price-list mismatch,
    //         promo lost best-wins, daysOfWeek not today, customer
    //         scope doesn't match the current customerId, etc.).
    //         RETAIN — the seller's opt-in is still semantically valid
    //         and a future state change (manual discount removed,
    //         price list applied, competing winner gone) re-enables
    //         the promo without forcing the seller to re-opt-in.
    //
    //     The engine's `targetableManualPromotionIds` answers EXACTLY
    //     the orphaned-vs-ineligible question at the cart-shape level:
    //     it includes an opted-in MANUAL id IFF the cart has at least
    //     one line whose productId matches the target. Per-line
    //     price-list gates, hasManualDiscount, and best-wins ranking
    //     are NOT considered at this layer — the engine makes that
    //     distinction in the `targetable` filter (see
    //     pos-evaluate-promotions.use-case.ts:5b). ORDER_DISCOUNT
    //     opt-ins are always included (sale-level, never orphaned by
    //     removing a specific line — the sale still exists).
    //
    //     Without this prune, a stale opt-in (e.g. one that persisted
    //     from a prior session whose target line was removed before
    //     this fix was wired, or a manual delete from the DB) would
    //     re-apply the MANUAL promo on the next addItem of ANY
    //     matching product — the resurrection bug Layer A alone does
    //     not cover.
    const targetableSet = new Set(result.targetableManualPromotionIds);
    const currentOptIns = sale.optedInManualPromotionIds;
    for (const id of currentOptIns) {
      if (!targetableSet.has(id)) {
        sale.optOutManualPromotion(id);
      }
    }

    // pca-2c2 — preview metadata; draft callers discard it.
    return {
      promotionCapacityDemands: result.promotionCapacityDemands,
      capacityExcludedPromotionIds: result.capacityExcludedPromotionIds,
      cappedPromotionIds: (result.cappedPromotions ?? []).map(
        (capped) => capped.promotionId,
      ),
    };
  }

  /**
   * Work Unit 6 — Non-mutating engine call: builds the `PosEvalInput` from
   * the current draft state and runs the engine WITHOUT applying results
   * to the sale. Used by `listApplicablePromotions` to expose the
   * `availableManualPromotions[]` (what the seller could still opt-in to)
   * without changing the draft. Read-only — the spec scenario for
   * `GET /sales/drafts/:id/applicable-promotions` is non-mutating.
   */
  private async evaluatePromotionsForSale(
    sale: Sale,
    botEligibleOnly = false,
    treatCustomerAsUnregistered = false,
  ) {
    const input = await this.buildPosEvalInput(sale);
    if (botEligibleOnly) {
      input.botEligibleOnly = true;
      // Bot lines bind the customer's global list, not a per-product override.
      const boundListId =
        sale.globalPriceListId ??
        (await this.resolveDefaultGlobalPriceListId());
      for (const line of input.lines) {
        if (line.appliedPriceListId === null) {
          line.appliedGlobalPriceListId = boundListId;
        }
      }
    }
    if (treatCustomerAsUnregistered) input.treatCustomerAsUnregistered = true;
    return this.posEvaluatePromotions.evaluate(input);
  }

  /**
   * WU2 — Tier-aware repricing loop on non-sticky lines. Runs ONCE per
   * recompute between the promo-discount clear and the engine input
   * build. Constant 2 Prisma queries regardless of line count via
   * `ProductsService.batchResolvePriceMap`.
   *
   * "Sticky" lines are SKIPPED entirely — their unit price is preserved
   * verbatim across recomputes. A line is sticky iff ANY of:
   *   - `priceSource === 'custom'` (cashier set a custom price)
   *   - manual discount present (`discountType !== null` AND
   *     `promotionId === null` — the same `hasManualDiscount` rule the
   *     engine uses to skip manual-discount lines on auto-promo eval)
   *
   * For non-sticky lines, the effective price-list is resolved in this
   * precedence:
   *   1. `item.appliedPriceListId` (per-item override) — re-tiers
   *      within that list on qty change.
   *   2. `sale.globalPriceListId` (sale-level list, may be null on
   *      freshly opened drafts).
   *   3. Default PUBLICO list — caller responsibility; the resolver
   *      simply omits missing entries so the per-item default-list
   *      fallback applies.
   *
   * Lines whose effective list resolved a price get `item.reprice(...)`
   * (mutates `_unitPriceCents` + `_priceSource` + `_appliedPriceListId`
   * — does NOT snapshot `_originalPriceCents` and does NOT clear any
   * discount field).
   *
   * Empty input → no DB call (defensive — matches the
   * `batchResolvePriceMap` contract).
   */
  private async repriceNonStickyLines(
    sale: Sale,
    markFallbacks = true,
  ): Promise<void> {
    const nonStickyInputs: Array<{
      productId: string;
      variantId: string | null;
      priceListId: string;
      quantity: number;
    }> = [];

    // Resolve the effective list for lines without per-item override.
    // When `sale.globalPriceListId` is null (cleared by cashier or
    // not yet set) the fallback is the default (PUBLICO) GlobalPriceList
    // — "Sin lista" still means PUBLICO; there is no true "no price list".
    const effectiveGlobalListId =
      sale.globalPriceListId ?? (await this.resolveDefaultGlobalPriceListId());

    // Walk all items, classify sticky vs non-sticky, and build the
    // resolver input list for the non-sticky subset. Sticky is detected
    // via the same conditions the engine applies (`hasManualDiscount`)
    // — manual-free-form AND custom-price lines are NEVER repriced.
    //
    // For sale-list-bound lines (no per-item `appliedPriceListId`
    // override) the `effectiveListId` is a GlobalPriceList UUID —
    // which `batchResolvePriceMap` translates internally via the
    // `globalPriceListId` parameter (product branch: queries by
    // `globalPriceListId` instead of `id`; variant branch: nested
    // `priceList.globalPriceListId` filter).
    // bulk-selling / T2 (S5) — presentation lines are priced per pack (fixed
    // price, or PUBLICO per kg × base quantity), never by the per-kg tiers.
    await this.repricePresentationLines(sale);

    for (const item of sale.items) {
      if (item.isPresentationLine()) continue;
      const isManualDiscount =
        item.discountType !== null && item.promotionId === null;
      // S4 — a custom price never comes from the fallback. A manual-discount
      // line keeps its price verbatim, so it keeps its marker too.
      if (item.priceSource === 'custom') item.clearPriceFallback();
      // zero-price-lines / S3 (verify M1) — a line approved at $0.00 by the
      // charge stays at $0.00 through the charge recompute.
      if (
        item.priceSource === 'custom' ||
        isManualDiscount ||
        item.isUnpricedApproved()
      ) {
        continue;
      }
      // S4 — every repriced line starts unmarked; `repriceFromDefaultList`
      // marks the ones the default list prices instead of their own list.
      item.clearPriceFallback();
      const effectiveListId = item.appliedPriceListId ?? effectiveGlobalListId;
      if (effectiveListId === null) {
        continue;
      }
      nonStickyInputs.push({
        productId: item.productId,
        variantId: item.variantId,
        priceListId: effectiveListId,
        quantity: item.quantity,
      });
    }

    if (nonStickyInputs.length === 0) {
      return;
    }

    // Build inputs with the `globalPriceListId` discriminator so
    // `batchResolvePriceMap` knows which IDs are GlobalPriceList UUIDs
    // (needs translation) vs per-item `appliedPriceListId` overrides
    // (already PriceList.id).
    const resolvedInputs = nonStickyInputs.map((inp) => ({
      ...inp,
      globalPriceListId:
        inp.priceListId === effectiveGlobalListId &&
        effectiveGlobalListId !== null
          ? inp.priceListId
          : undefined,
    }));

    const tierMap =
      await this.productsService.batchResolvePriceMap(resolvedInputs);

    // Apply the resolved tier prices back onto the corresponding items.
    // The resolver drops input entries whose (productId, variantId,
    // priceListId) tuple has no row in the catalog — those lines keep
    // their current unit price (the caller applies the default-list
    // fallback at the next mutation that re-runs reprice). For lines
    // where the resolver returned a hit at the line's current quantity,
    // call `SaleItem.reprice` (does NOT snapshot _originalPriceCents
    // and does NOT clear discount fields).
    const unpriced: SaleItem[] = [];
    for (const item of sale.items) {
      if (item.isPresentationLine()) continue;
      const isManualDiscount =
        item.discountType !== null && item.promotionId === null;
      if (
        item.priceSource === 'custom' ||
        isManualDiscount ||
        item.isUnpricedApproved()
      ) {
        continue;
      }
      const effectiveListId = item.appliedPriceListId ?? effectiveGlobalListId;
      if (effectiveListId === null) {
        continue;
      }
      const key = `${item.productId}::${
        item.variantId ?? ''
      }::${effectiveListId}`;
      const resolvedCents = tierMap.get(key)?.get(item.quantity);
      if (resolvedCents === undefined) {
        unpriced.push(item);
        continue;
      }
      item.reprice({
        priceCents: resolvedCents,
        priceSource: 'price_list',
        appliedPriceListId: item.appliedPriceListId, // preserve per-item override id
      });
    }

    await this.repriceFromDefaultList(
      sale,
      unpriced,
      effectiveGlobalListId,
      markFallbacks,
    );
  }

  /**
   * bulk-selling / T2 (S5) — non-sticky presentation lines take the current
   * price per pack of their presentation (`presentationPrices`). A line whose
   * presentation row is gone keeps its price. No query without such lines.
   * L4 (owner 2026-12-09, 9b-a) — computed packs follow the sale's list
   * (`globalPriceListId`: the customer's or the cashier's), so a list or
   * customer change reprices them; fixed packs stay fixed.
   */
  private async repricePresentationLines(sale: Sale): Promise<void> {
    const lines = sale.items.filter(
      (item) =>
        item.isPresentationLine() &&
        item.presentationId !== null &&
        item.priceSource !== 'custom' &&
        !(item.discountType !== null && item.promotionId === null) &&
        !item.isUnpricedApproved(),
    );
    if (lines.length === 0) return;
    const prices = await this.productsService.presentationPrices(
      lines.map((item) => ({
        productId: item.productId,
        presentationId: item.presentationId!,
      })),
      sale.globalPriceListId,
    );
    for (const item of lines) {
      item.clearPriceFallback();
      const cents = prices.get(item.presentationId!);
      if (cents === undefined) continue;
      item.reprice({
        priceCents: cents,
        priceSource: 'default',
        appliedPriceListId: null,
      });
    }
  }

  /**
   * bulk-selling / T2 (S5) — the price per pack a presentation line is
   * validated / measured against; null when its presentation row is gone.
   */
  private async presentationLinePrice(
    item: SaleItem,
    sale: Sale,
  ): Promise<number | null> {
    if (item.presentationId === null) return null;
    const prices = await this.productsService.presentationPrices(
      [{ productId: item.productId, presentationId: item.presentationId }],
      sale.globalPriceListId,
    );
    return prices.get(item.presentationId) ?? null;
  }

  /**
   * pos-sale-ux-fixes / S3 — lines whose effective list has no usable price
   * (no row, or a price ≤ 0 in a non-default list, which
   * `batchResolvePriceMap` omits) are quoted from the default (PUBLICO) list,
   * tier-aware, instead of keeping whatever price they carried before. One
   * extra batch call, and only when such a line exists. A line the default
   * list cannot price either keeps its current price (previous behaviour).
   */
  private async repriceFromDefaultList(
    sale: Sale,
    unpriced: SaleItem[],
    effectiveGlobalListId: string | null,
    markFallbacks = true,
  ): Promise<void> {
    if (unpriced.length === 0) return;
    // With no sale list the effective sale list already IS the default one.
    const defaultListId =
      sale.globalPriceListId === null
        ? effectiveGlobalListId
        : await this.resolveDefaultGlobalPriceListId();
    if (defaultListId === null) return;
    // A line already resolved against the default list has nothing to fall
    // back to.
    const items = unpriced.filter(
      (item) =>
        (item.appliedPriceListId ?? effectiveGlobalListId) !== defaultListId,
    );
    if (items.length === 0) return;
    const prices = await this.productsService.batchResolvePriceMap(
      items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        priceListId: defaultListId,
        globalPriceListId: defaultListId,
        quantity: item.quantity,
      })),
    );
    const fellBack: SaleItem[] = [];
    for (const item of items) {
      const cents = prices
        .get(`${item.productId}::${item.variantId ?? ''}::${defaultListId}`)
        ?.get(item.quantity);
      if (cents === undefined) continue;
      item.reprice({
        priceCents: cents,
        priceSource: 'price_list',
        appliedPriceListId: item.appliedPriceListId,
      });
      fellBack.push(item);
    }
    if (markFallbacks) {
      await this.markPriceFallbacks(
        fellBack,
        effectiveGlobalListId,
        defaultListId,
      );
    }
  }

  /**
   * pos-sale-ux-fixes / S4 — stamps the fallback marker on the lines the
   * default list just priced. The requested list is the sale list, or, for a
   * per-item override, that `PriceList` row's global list. At most two extra
   * queries, only when a line fell back: the override → global-list
   * translation (when an override fell back) and one names lookup. A line
   * whose list names cannot be resolved stays unmarked.
   */
  private async markPriceFallbacks(
    items: SaleItem[],
    effectiveGlobalListId: string | null,
    defaultListId: string,
  ): Promise<void> {
    if (items.length === 0) return;
    const overrideIds = items
      .map((item) => item.appliedPriceListId)
      .filter((id): id is string => id !== null);
    const overrideGlobalIds =
      overrideIds.length > 0
        ? await this.productsService.resolvePriceListGlobalIds(overrideIds)
        : new Map<string, string>();
    const requestedOf = (item: SaleItem): string | null =>
      item.appliedPriceListId !== null
        ? (overrideGlobalIds.get(item.appliedPriceListId) ?? null)
        : effectiveGlobalListId;
    const listIds = [
      ...new Set([
        defaultListId,
        ...items.map(requestedOf).filter((id): id is string => id !== null),
      ]),
    ];
    const rows = await this.tenantPrisma.getClient().globalPriceList.findMany({
      where: { id: { in: listIds } },
      select: { id: true, name: true },
    });
    const names = new Map(rows.map((row) => [row.id, row.name] as const));
    const usedPriceListName = names.get(defaultListId);
    if (usedPriceListName === undefined) return;
    for (const item of items) {
      const requestedPriceListId = requestedOf(item);
      // An override row of the default list itself did not "fall back".
      if (
        requestedPriceListId === null ||
        requestedPriceListId === defaultListId
      ) {
        continue;
      }
      const requestedPriceListName = names.get(requestedPriceListId);
      if (requestedPriceListName === undefined) continue;
      item.markPriceFallback({
        requestedPriceListId,
        requestedPriceListName,
        usedPriceListId: defaultListId,
        usedPriceListName,
      });
    }
  }

  /**
   * pos-sale-ux-fixes / S3 — the charge-validation twin of
   * `repriceFromDefaultList`: the tier-aware default-list price. When the
   * default list has no row for the product the resolver omits it and the
   * PUBLICO base price (`getProductInfoForSale`) is consulted.
   *
   * Both steps apply the shared D15 rule of `ProductsService` (a variant
   * without its own positive price is priced like its parent product).
   *
   * zero-price-lines / S6 — `null` = nothing prices the line: the default
   * list resolves ≤ 0 (a PUBLICO row at 0 is "no price", the catalog creates
   * unpriced rows at 0) and so does the PUBLICO base price, for the variant
   * AND its parent. The charge reports it as LINE_PRICE_MISSING (never
   * PRICE_OUT_OF_DATE).
   */
  private async resolveDefaultListValidationPrice(item: {
    productId: string;
    variantId: string | null;
    quantity: number;
  }): Promise<number | null> {
    const defaultListId = await this.resolveDefaultGlobalPriceListId();
    if (defaultListId !== null) {
      const prices = await this.productsService.batchResolvePriceMap([
        {
          productId: item.productId,
          variantId: item.variantId,
          priceListId: defaultListId,
          globalPriceListId: defaultListId,
          quantity: item.quantity,
        },
      ]);
      const cents = prices
        .get(`${item.productId}::${item.variantId ?? ''}::${defaultListId}`)
        ?.get(item.quantity);
      if (cents !== undefined && cents > 0) return cents;
    }
    const publicBaseCents = (
      await this.productsService.getProductInfoForSale(
        item.productId,
        item.variantId,
      )
    ).unitPriceCents;
    return publicBaseCents > 0 ? publicBaseCents : null;
  }

  /**
   * Returns the id of the default GlobalPriceList (isDefault=true).
   *
   * There is no true "no price list" state — every draft always has a
   * pricing baseline. When the cashier clears the list (null) or a
   * freshly-opened draft has not been bound yet, the repricing pipeline
   * falls back to the default PUBLICO list via this method.
   */
  /**
   * audit-fixes CLIENTES-07 — `{ id, name }` of the default list (PUBLICO),
   * the list a sale without its own list was priced with. Same lookup as
   * `resolveDefaultGlobalPriceListId`.
   */
  private async resolveDefaultGlobalPriceList(): Promise<{
    id: string;
    name: string;
  } | null> {
    const row = await this.tenantPrisma.getClient().globalPriceList?.findFirst({
      where: { isDefault: true },
      select: { id: true, name: true },
    });
    return row && typeof row.name === 'string'
      ? { id: row.id, name: row.name }
      : null;
  }

  private async resolveDefaultGlobalPriceListId(): Promise<string | null> {
    const prisma = this.tenantPrisma.getClient();
    const row = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /**
   * pos-manager-approval / T1 (S2 + L4) — gate and audit the manual price
   * changes a draft route just applied IN MEMORY (nothing is saved yet).
   *
   *   - Reference = the CURRENT tier price of each line in the SALE's list
   *     (`resolveApprovalReferencePrices`), never `originalPriceCents`.
   *   - A gated change lowering a line MORE than the sucursal threshold needs
   *     `approval` (else APPROVAL_REQUIRED with the worst line) and `reason`
   *     (else APPROVAL_REASON_REQUIRED, checked before any PIN so a missing
   *     reason never burns an attempt); then the port verifies the approver
   *     (membership + validate:PriceOverride + PIN with lockout).
   *   - Below the threshold, threshold null or a non-gated change: unchanged
   *     behaviour; an `approval` sent anyway is ignored (no PIN check).
   *   - Every change returns one audit row (reason / approver when present).
   *
   * Returns null when the port is not wired (legacy constructors): no gate,
   * no audit, the caller keeps the previous plain save.
   */
  private async gateManualPriceChanges(
    sale: Sale,
    changes: ManualPriceChange[],
    actorId: string,
    input: {
      reason?: string;
      approval?: { approverUserId: string; pin: string };
    },
    options: {
      /** Re-checks (L8 quantity): audit only the lines that needed approval. */
      auditOnlyRequired?: boolean;
      /** Id reported in APPROVAL_REQUIRED (L8 convert: the quotation line). */
      errorItemId?: (saleItemId: string) => string;
    } = {},
  ): Promise<ManualPriceAuditRow[] | null> {
    if (!this.managerApproval) return null;
    if (changes.length === 0) return [];
    const tenantId = this.tenantPrisma.getTenantId();
    const thresholdPercent =
      await this.managerApproval.thresholdPercent(tenantId);
    const references = await this.resolveApprovalReferencePrices(
      sale,
      changes.map((change) => change.itemId),
    );
    const reason = input.reason?.trim() ? input.reason.trim() : null;

    const evaluated = changes.map((change) => {
      const reference = references.get(change.itemId) ?? null;
      const percent =
        reference !== null
          ? reductionPercent(reference, change.afterUnitPriceCents)
          : null;
      const approvalRequired =
        change.gated &&
        thresholdPercent !== null &&
        reference !== null &&
        exceedsApprovalThreshold(
          reference,
          change.afterUnitPriceCents,
          thresholdPercent,
        );
      return { change, reference, percent, approvalRequired };
    });

    const required = evaluated.filter((e) => e.approvalRequired);
    let approverUserId: string | null = null;
    if (required.length > 0) {
      const worst = required.reduce((a, b) =>
        (b.percent ?? 0) > (a.percent ?? 0) ? b : a,
      );
      if (!input.approval) {
        const errorId = options.errorItemId ?? ((id: string) => id);
        throw new ApprovalRequiredError({
          requestedReductionPercent: worst.percent!,
          thresholdPercent: thresholdPercent!,
          referencePriceCents: worst.reference!,
          kind: worst.change.kind,
          itemId: errorId(worst.change.itemId),
          itemIds: required.map((e) => errorId(e.change.itemId)),
        });
      }
      if (reason === null) throw new ApprovalReasonRequiredError();
      await this.managerApproval.verify({
        tenantId,
        approverUserId: input.approval.approverUserId,
        pin: input.approval.pin,
      });
      approverUserId = input.approval.approverUserId;
    }

    return evaluated
      .filter((e) => !options.auditOnlyRequired || e.approvalRequired)
      .map((e) => ({
        tenantId,
        saleId: sale.id,
        saleItemId: e.change.itemId,
        kind: e.change.kind,
        actorUserId: actorId,
        approverUserId: e.approvalRequired ? approverUserId : null,
        reason,
        beforeUnitPriceCents: e.change.beforeUnitPriceCents,
        afterUnitPriceCents: e.change.afterUnitPriceCents,
        referencePriceCents: e.reference,
        reductionPercent: e.percent,
        thresholdPercent,
        approvalRequired: e.approvalRequired,
      }));
  }

  /**
   * pos-manager-approval / S2 — the reference price of each line: its tier
   * price (current quantity) in the SALE's list (sale list, or the default
   * PUBLICO list when the sale has none); a line that list cannot price
   * falls back to PUBLICO exactly like the S3 charge validation
   * (`resolveDefaultListValidationPrice`). A line nothing can price has no
   * reference (null): it is audited without a percent and never gated.
   */
  private async resolveApprovalReferencePrices(
    sale: Sale,
    itemIds: string[],
  ): Promise<Map<string, number>> {
    const references = new Map<string, number>();
    // bulk-selling / T2 (S5) — a presentation line's reference is its price
    // per pack.
    for (const item of sale.items) {
      if (!item.isPresentationLine() || !itemIds.includes(item.id)) continue;
      const cents = await this.presentationLinePrice(item, sale);
      if (cents !== null && cents > 0) references.set(item.id, cents);
    }
    const items = sale.items.filter(
      (item) => itemIds.includes(item.id) && !item.isPresentationLine(),
    );
    if (items.length === 0) return references;
    const listId =
      sale.globalPriceListId ?? (await this.resolveDefaultGlobalPriceListId());
    if (listId !== null) {
      const prices = await this.productsService.batchResolvePriceMap(
        items.map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
          priceListId: listId,
          globalPriceListId: listId,
          quantity: item.quantity,
        })),
      );
      for (const item of items) {
        const cents = prices
          .get(`${item.productId}::${item.variantId ?? ''}::${listId}`)
          ?.get(item.quantity);
        if (cents !== undefined && cents > 0) references.set(item.id, cents);
      }
    }
    for (const item of items) {
      if (references.has(item.id)) continue;
      // null = nothing prices the product: no reference.
      const cents = await this.resolveDefaultListValidationPrice(item);
      if (cents !== null) references.set(item.id, cents);
    }
    return references;
  }

  /**
   * pos-manager-approval / L4 — the draft write and its manual price audit
   * rows commit together (one ambient transaction; `saleRepo.save` joins
   * it). `null` (legacy wiring) or no rows: the plain `save` (default
   * `saleRepo.save`; the quantity route passes `saveDraftItems`).
   */
  private async saveWithManualPriceAudit<T = Sale>(
    sale: Sale,
    audit: ManualPriceAuditRow[] | null,
    save: (sale: Sale) => Promise<T> = (value) =>
      this.saleRepo.save(value) as Promise<T>,
  ): Promise<T> {
    if (audit === null || audit.length === 0) return save(sale);
    return this.tenantPrisma.runInTransaction(async () => {
      const saved = await save(sale);
      await this.tenantPrisma
        .getClient()
        .saleManualPriceAudit.createMany({ data: audit });
      return saved;
    });
  }

  /**
   * pos-manager-approval / verify fix L8 — the manual unit price of a line,
   * when it has one: a manual line discount (final unit price, kind
   * DISCOUNT) or a custom price (`customPriceCents`, so an automatic
   * promotion applied on top is not counted; kind PRICE_OVERRIDE). Lines
   * priced by a list / promotion only return null.
   */
  private manualPriceOf(item: SaleItem): {
    kind: 'PRICE_OVERRIDE' | 'DISCOUNT';
    afterUnitPriceCents: number;
  } | null {
    // zero-price-lines / S4 — a gift carries its own approval and its units
    // cannot grow (GIFT_QUANTITY_LOCKED, no stacking): never re-measured.
    if (item.isGift()) return null;
    const manualDiscount =
      item.discountType !== null &&
      item.promotionId === null &&
      !item.isBuyXGetYReward();
    if (manualDiscount) {
      return { kind: 'DISCOUNT', afterUnitPriceCents: item.unitPriceCents };
    }
    if (item.priceSource === 'custom') {
      return {
        kind: 'PRICE_OVERRIDE',
        afterUnitPriceCents: item.customPriceCents ?? item.unitPriceCents,
      };
    }
    return null;
  }

  /**
   * pos-manager-approval / verify fix L8 (quantity-tier bypass) — after a
   * quantity change on a custom-price or manually discounted line, the same
   * gate re-measures its (unchanged) manual price against the reference at
   * the NEW quantity. Above the threshold: APPROVAL_REQUIRED unless the
   * request carries `reason` + `approval`; the audit keeps one row (kind of
   * the manual price, before = after) only when the re-check needed and got
   * approval. Other lines: [] (no gate, no audit). null = legacy wiring.
   */
  private async recheckManualPriceForQuantity(
    sale: Sale,
    itemId: string,
    actorId: string,
    input: {
      reason?: string;
      approval?: { approverUserId: string; pin: string };
    },
  ): Promise<ManualPriceAuditRow[] | null> {
    const item = sale.items.find((i) => i.id === itemId);
    const manual = item ? this.manualPriceOf(item) : null;
    if (!manual) return this.managerApproval ? [] : null;
    return this.gateManualPriceChanges(
      sale,
      [
        {
          itemId,
          kind: manual.kind,
          beforeUnitPriceCents: manual.afterUnitPriceCents,
          afterUnitPriceCents: manual.afterUnitPriceCents,
          gated: true,
        },
      ],
      actorId,
      input,
      { auditOnlyRequired: true },
    );
  }

  /**
   * Work Unit 6 — Build the engine input from the sale's current item
   * state. Extracted from `recomputePricingAndPromotions` so the non-mutating
   * `evaluatePromotionsForSale` can reuse it without duplicating the
   * batch-resolve + per-line construction logic.
   *
   * W4 — wires `ProductsService.resolveProductCategoryBrandIds` so
   * each engine line carries the resolved `categoryId`/`brandId`
   * for the CATEGORIES/BRANDS matcher. The resolver is invoked once
   * per recompute with the DISTINCT productIds from the current
   * items. Lines whose product is missing from the map (silently
   * omitted by the resolver) fall back to `{ null, null }` — the
   * engine's null guard at `matchTargetTier` then correctly skips
   * any CATEGORIES/BRANDS promotion on those lines.
   */
  private async buildPosEvalInput(sale: Sale): Promise<PosEvalInput> {
    // Distinct non-null appliedPriceListIds.
    const distinctPriceListIds = [
      ...new Set(
        sale.items
          .map((item) => item.appliedPriceListId)
          .filter((id): id is string => id != null && id !== ''),
      ),
    ];
    // Batch-resolve to globalPriceListId (C1 fix).
    const priceListGlobalIdMap =
      distinctPriceListIds.length > 0
        ? await this.productsService.resolvePriceListGlobalIds(
            distinctPriceListIds,
          )
        : new Map<string, string>();

    // Distinct non-null productIds for the CATEGORIES/BRANDS resolver.
    // Resolver short-circuits on the empty array, so the `length > 0`
    // guard is redundant but explicit (matches the price-list branch
    // above — keeps the wiring symmetric and easy to read).
    const distinctProductIds = [
      ...new Set(
        sale.items
          .map((item) => item.productId)
          .filter((id): id is string => id != null && id !== ''),
      ),
    ];
    const productCategoryBrandMap =
      distinctProductIds.length > 0
        ? await this.productsService.resolveProductCategoryBrandIds(
            distinctProductIds,
          )
        : new Map<
            string,
            { categoryId: string | null; brandId: string | null }
          >();

    return {
      now: new Date(),
      customerId: sale.customerId,
      lines: sale.items.map((item) => {
        const resolved = productCategoryBrandMap.get(item.productId);
        const effectiveUnitPriceCents =
          item.prePriceCentsBeforeDiscount ?? item.unitPriceCents;
        const hasManualDiscount =
          item.discountType !== null && item.promotionId === null;
        return {
          itemId: item.id,
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          // bulk-selling / T2 (S8) — by-weight lines: grams with a per-kg
          // price (the engine scales line amounts and skips BXGY / ADVANCED).
          quantityScale: item.quantityScale,
          // bulk-selling L4 — pack lines match pack (presentation) targets.
          presentationId: item.presentationId,
          effectiveUnitPriceCents,
          appliedPriceListId: item.appliedPriceListId,
          appliedGlobalPriceListId:
            item.appliedPriceListId != null
              ? (priceListGlobalIdMap.get(item.appliedPriceListId) ?? null)
              : null,
          // W4 — stamp resolved categoryId/brandId per line. A
          // missing product in the resolver map (silently omitted)
          // falls back to `{ null, null }` so the engine's null
          // guard at `matchTargetTier` returns null for any
          // CATEGORIES/BRANDS target on those lines — exactly the
          // "no match" semantics the spec demands.
          categoryId: resolved?.categoryId ?? null,
          brandId: resolved?.brandId ?? null,
          hasManualDiscount,
          // order-promo-base-net-of-manual (S2) — the ORDER promotion base
          // is net of manual line discounts (per-unit manual discounts bake
          // the reduction into `unitPriceCents`; a global manual discount is
          // stored as a manual discount on each line, so it is covered too).
          manualDiscountCents: hasManualDiscount
            ? Math.max(
                0,
                item.lineAmountCents(effectiveUnitPriceCents) -
                  item.lineAmountCents(item.unitPriceCents),
              )
            : 0,
        };
      }),
      vetoedPromotionIds: sale.vetoedPromotionIds,
      optedInManualPromotionIds: sale.optedInManualPromotionIds,
    };
  }

  private async publishSaleConfirmedEvent(input: {
    saleId: string;
    tenantId: string;
    actorId: string;
    folio: string;
    totalCents: number;
    paidCents: number;
    debtCents: number;
    paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
    confirmedAt: Date;
    // Q2 / WU3 — additive outbox payload keys. Downstream consumers
    // ignore unknown keys. Both are required for `confirmBotSale` (the
    // engine-recomputed totals are the single source of truth) and
    // optional for the POS charge path (which can also forward them
    // post-`previewTotals`).
    subtotalCents?: number;
    discountCents?: number;
    shippingChargeCents?: number;
  }): Promise<void> {
    await this.outboxWriter.publish(
      this.tenantPrisma.getClient(),
      input.tenantId,
      'Sale',
      input.saleId,
      'sale.confirmed',
      {
        saleId: input.saleId,
        folio: input.folio,
        tenantId: input.tenantId,
        actorId: input.actorId,
        totalCents: input.totalCents,
        paidCents: input.paidCents,
        debtCents: input.debtCents,
        paymentStatus: input.paymentStatus,
        confirmedAt: input.confirmedAt.toISOString(),
        // Q2 / WU3 — WU3-04: additive outbox fields. Only included
        // when provided (the bot path always sets both; the POS path
        // can opt-in later if downstream consumers need them).
        ...(input.subtotalCents !== undefined
          ? { subtotalCents: input.subtotalCents }
          : {}),
        ...(input.discountCents !== undefined
          ? { discountCents: input.discountCents }
          : {}),
        ...(input.shippingChargeCents !== undefined
          ? { shippingChargeCents: input.shippingChargeCents }
          : {}),
      },
    );
  }

  private async publishPaymentReceivedEvents(input: {
    saleId: string;
    tenantId: string;
    actorId: string | null;
    payments: PersistedSalePaymentRecord[];
    paidCents: number;
    debtCents: number;
    occurredAt: Date;
    resultingPaymentStatus?: 'PAID' | 'PARTIAL' | 'CREDIT';
  }): Promise<void> {
    await publishSalePaymentReceivedEvents(
      this.outboxWriter,
      this.tenantPrisma.getClient(),
      input,
    );
  }

  private async publishSaleFullyPaidEvent(input: {
    saleId: string;
    tenantId: string;
    folio: string;
    totalCents: number;
    paidAt: Date;
  }): Promise<void> {
    await publishSaleFullyPaidEvent(
      this.outboxWriter,
      this.tenantPrisma.getClient(),
      input,
    );
  }

  // ==================== Use Cases ====================

  /**
   * Open a new draft sale for a user.
   */
  async openDraft(userId: string) {
    const saleId = randomUUID();
    const sale = Sale.create({ id: saleId, userId });

    await this.saleRepo.save(sale);

    this.eventEmitter.emit(
      'sale.draft.opened',
      new SaleDraftOpenedEvent(saleId, userId),
    );

    return sale.toResponse();
  }

  /**
   * Add item to a draft sale.
   * Validates ownership, product/variant, and stock availability.
   * Freezes price at add-time.
   */
  async addItem(saleId: string, userId: string, dto: AddItemDto) {
    // Load sale
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new EntityNotFoundError('Sale', saleId);
    }

    // Enforce ownership
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        `User ${userId} does not own this sale`,
      );
    }
    sale.ensureDraft();

    // bulk-selling / T2 (S5) — a presentation line sells packs of a bulk
    // product; its variant is the presentation's own.
    const presentation = dto.presentationId
      ? await this.productsService.getPresentationForSale(
          dto.productId,
          dto.variantId,
          dto.presentationId,
          sale.globalPriceListId,
        )
      : null;
    const variantId = presentation
      ? presentation.variantId
      : (dto.variantId ?? null);

    // Fetch product info and freeze price
    const productInfo = await this.productsService.getProductInfoForSale(
      dto.productId,
      variantId,
    );
    // audit-fixes PRODUCTOS-08 — an archived product takes no new line.
    if (productInfo.archived === true) {
      throw new BusinessRuleViolationError(
        `Product ${dto.productId} is archived`,
        'PRODUCT_ARCHIVED',
      );
    }

    // bulk-selling / T2 (S4) — how much: units, grams (`quantity` /
    // `quantityKg`), an amount (grams settled at the line price below) or
    // packs of a presentation.
    const soldInBulk = productInfo.soldInBulk === true;
    const resolved = resolveLineQuantity(
      dto,
      presentation ? 'packs' : soldInBulk ? 'bulk' : 'units',
    );
    const requestedAmountCents =
      resolved.kind === 'amount' ? resolved.amountCents : null;
    const quantity =
      resolved.kind === 'amount'
        ? productInfo.unitPriceCents > 0
          ? gramsForRequestedAmount(
              resolved.amountCents,
              productInfo.unitPriceCents,
            )
          : 1
        : resolved.quantity;
    const quantityScale =
      soldInBulk && !presentation ? (productInfo.quantityScale ?? 1) : 1;
    const bulkColumns = soldInBulk
      ? {
          quantityScale,
          quantityUnit: productInfo.displayUnit ?? null,
          presentationId: presentation?.id ?? null,
          presentationName: presentation?.name ?? null,
          presentationBaseQuantity: presentation?.baseQuantity ?? null,
          requestedAmountCents,
        }
      : {};
    const drawnPerUnit = presentation?.baseQuantity ?? 1;

    // Calculate cumulative quantity if stacking same product+variant
    // zero-price-lines / S4 — never stacks onto a gift (see Sale.addItem).
    // bulk-selling / T2 — nor across presentations / scales, nor to or from
    // an amount line (`SaleItem.canStackWith`).
    const existingItem =
      requestedAmountCents === null
        ? sale.items.find(
            (item) =>
              !item.isGift() &&
              item.productId === dto.productId &&
              item.variantId === variantId &&
              item.presentationId === (presentation?.id ?? null) &&
              item.quantityScale === quantityScale &&
              item.requestedAmountCents === null,
          )
        : undefined;
    // bulk-selling / T2 — a bulk product's lines all draw base units from
    // the same bucket: the check covers every line of the product/variant.
    const cumulativeQuantity = soldInBulk
      ? sale.items
          .filter(
            (item) =>
              item.productId === dto.productId && item.variantId === variantId,
          )
          .reduce((sum, item) => sum + item.stockQuantity, 0) +
        quantity * drawnPerUnit
      : existingItem
        ? existingItem.quantity + quantity
        : quantity;

    // Check stock availability for cumulative quantity (no reservation)
    const stockCheck = await this.productsService.checkStockAvailability(
      dto.productId,
      variantId,
      cumulativeQuantity,
    );

    // restock-backorder / T5b — units held for RESERVED backorders are not
    // sellable, but add-item stays advisory (contract v1 §4): a quantity that
    // exceeds `availableToSell` yet fits `stockOnHand` is added with a warning
    // and the counter charge answers STOCK_RESERVED_FOR_BACKORDER.
    const stockWarning = reservedStockWarning(stockCheck, cumulativeQuantity);
    if (!stockCheck.available && !stockWarning) {
      throw new BusinessRuleViolationError(
        `Insufficient stock for product ${dto.productId}. ` +
          `Available: ${stockCheck.currentStock}, Requested: ${cumulativeQuantity}`,
      );
    }

    // Add item to sale (stacks if same product+variant)
    const itemId = randomUUID();
    const lineId = existingItem?.id ?? itemId;
    const addTo = (target: Sale) =>
      target.addItem({
        id: itemId,
        saleId,
        productId: productInfo.productId,
        variantId: productInfo.variantId,
        productName: productInfo.productName,
        variantName: productInfo.variantName,
        imageUrl: productInfo.imageUrl,
        quantity,
        unitPriceCents: presentation
          ? presentation.priceCents
          : productInfo.unitPriceCents,
        unitPriceCurrency: 'MXN',
        ...bulkColumns,
      });

    // Work Unit 4 — recompute POS promotions on the new item state BEFORE
    // persisting. Same-engine call (so charge totals will agree with the
    // draft preview once Unit 5 wires charge).
    let saved: Sale = sale;
    // pos-manager-approval / L8 — stacking units onto a custom-price or
    // manually discounted line changes its tier reference like the quantity
    // route; add-item carries no approval, so beyond the threshold it is
    // APPROVAL_REQUIRED (the POS uses PATCH …/items/:itemId with approval).
    const recheckStacked = async (target: Sale) => {
      if (!existingItem) return;
      await this.recheckManualPriceForQuantity(
        target,
        existingItem.id,
        userId,
        {},
      );
    };
    if (dto.petId === undefined && !sale.hasLinePets()) {
      // No pet involved anywhere: exactly the lock-free flow of before.
      addTo(sale);
      await recheckStacked(sale);
      await this.recomputePricingAndPromotions(sale);
      await this.settleAmountLine(sale, lineId);
      await this.saleRepo.saveDraftItems(sale);
    } else {
      // customer-pets / T3 — a pet is assigned or already on a line, so the
      // write follows the single lock order sales row → pets (FOR SHARE) →
      // sale_items rows, the one `save` and the charge use and the customer
      // DELETE honors. The draft is re-read under the row lock (a customer
      // delete may have detached it meanwhile), the line added to that copy,
      // and an explicit `petId` (uuid or null) validated under the pet lock
      // held until this transaction commits.
      await this.saleRepo.runInTransaction(async () => {
        await this.saleRepo.lockSaleForUpdate(saleId);
        const fresh = await this.saleRepo.findById(saleId);
        if (!fresh) throw new EntityNotFoundError('Sale', saleId);
        fresh.ensureDraft();
        addTo(fresh);
        await recheckStacked(fresh);
        if (dto.petId !== undefined) {
          const line = fresh.items.find((i) => i.id === lineId);
          await this.applyLinePet(fresh, line!, dto.petId);
        }
        await this.recomputePricingAndPromotions(fresh);
        await this.settleAmountLine(fresh, lineId);
        await this.saleRepo.saveDraftItems(fresh);
        saved = fresh;
      });
    }

    this.eventEmitter.emit(
      'sale.item.added',
      new SaleItemAddedEvent(
        saleId,
        itemId,
        productInfo.productId,
        productInfo.variantId,
        saved.items.find((i) => i.id === lineId)?.quantity ?? quantity,
        productInfo.unitPriceCents,
      ),
    );

    return withStockWarning(saved.toResponse(), lineId, stockWarning);
  }

  /**
   * bulk-selling / T2 (S4) — an amount line («$20 de croqueta») keeps
   * grams = floor(amount × 1000 / price per kg) at the line's CURRENT price
   * before any discount (the list / tier price the recompute just resolved):
   * when the grams change the draft is recomputed again (a tier may move the
   * price; at most 3 rounds). 422 BULK_AMOUNT_TOO_SMALL / UNPRICED when the
   * amount cannot buy one gram. Runs before the save, so nothing is written.
   */
  private async settleAmountLine(sale: Sale, itemId: string): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const item = sale.items.find((i) => i.id === itemId);
      if (!item || item.requestedAmountCents === null) return;
      const grams = gramsForRequestedAmount(
        item.requestedAmountCents,
        item.prePriceCentsBeforeDiscount ?? item.unitPriceCents,
      );
      if (grams === item.quantity) return;
      sale.updateItemQuantity(itemId, grams);
      await this.recomputePricingAndPromotions(sale);
    }
  }

  /**
   * Update quantity of an existing item in a draft sale.
   * Validates ownership and stock availability for new quantity.
   */
  async updateItemQuantity(
    saleId: string,
    userId: string,
    itemId: string,
    dto: UpdateItemQuantityDto,
  ) {
    // zero-price-lines / verify L1 — the single draft lock order (sales row
    // FOR UPDATE, then the draft re-read under it), like the read reprice,
    // addItem and the gift routes: a concurrent gift either commits first
    // (and is read here) or waits for this commit, so this save never writes
    // a stale copy that drops it.
    const changed = await this.saleRepo.runInTransaction(async () => {
      await this.saleRepo.lockSaleForUpdate(saleId);
      // Load sale (under the row lock, see above)
      const sale = await this.saleRepo.findById(saleId);
      if (!sale) {
        throw new EntityNotFoundError('Sale', saleId);
      }

      // Enforce ownership
      if (sale.userId !== userId) {
        throw new BusinessRuleViolationError(
          `User ${userId} does not own this sale`,
        );
      }
      sale.ensureDraft();

      // Find the item to get product/variant info
      const item = sale.items.find((i) => i.id === itemId);
      if (!item) {
        throw new BusinessRuleViolationError(
          `Item ${itemId} not found in sale`,
        );
      }

      const previousQuantity = item.quantity;

      // bulk-selling / T2 (S4) — the new quantity: units, grams (`quantity` /
      // `quantityKg`), an amount (settled after the recompute) or packs.
      const resolved = resolveLineQuantity(
        dto,
        item.isPresentationLine()
          ? 'packs'
          : item.isScaledLine()
            ? 'bulk'
            : 'units',
      );
      const requestedAmountCents =
        resolved.kind === 'amount' ? resolved.amountCents : null;
      const newQuantity =
        resolved.kind === 'amount'
          ? gramsForRequestedAmount(
              resolved.amountCents,
              item.prePriceCentsBeforeDiscount ?? item.unitPriceCents,
            )
          : resolved.quantity;

      // zero-price-lines / S4 — the gift approval covered its units only: more
      // units need a new gift (undo, change the quantity, gift again). Fewer
      // units are fine.
      if (item.isGift() && newQuantity > previousQuantity) {
        throw new BusinessRuleViolationError(
          'GIFT_QUANTITY_LOCKED',
          'GIFT_QUANTITY_LOCKED',
          { itemId },
        );
      }

      // Check stock for new quantity. bulk-selling / T2 — in base units, over
      // every line of a bulk product/variant (they share the bucket).
      const requested = item.isBulkLine()
        ? sale.items
            .filter(
              (other) =>
                other.id !== itemId &&
                other.productId === item.productId &&
                other.variantId === item.variantId,
            )
            .reduce((sum, other) => sum + other.stockQuantity, 0) +
          newQuantity * (item.presentationBaseQuantity ?? 1)
        : newQuantity;
      const stockCheck = await this.productsService.checkStockAvailability(
        item.productId,
        item.variantId,
        requested,
      );

      // restock-backorder / T5b — same advisory rule as add-item.
      const stockWarning = reservedStockWarning(stockCheck, requested);
      if (!stockCheck.available && !stockWarning) {
        throw new BusinessRuleViolationError(
          `Insufficient stock for product ${item.productId}. ` +
            `Available: ${stockCheck.currentStock}, Requested: ${requested}`,
        );
      }

      // Update quantity
      sale.updateItemQuantity(itemId, newQuantity);
      if (item.isScaledLine()) item.setRequestedAmount(requestedAmountCents);

      // pos-manager-approval / L8 — a manual price is re-measured against the
      // tier reference of the NEW quantity (before the recompute, like the
      // override route; sticky lines keep their manual price anyway).
      const audit = await this.recheckManualPriceForQuantity(
        sale,
        itemId,
        userId,
        dto,
      );

      // Work Unit 4 — recompute (qty change can flip eligibility / re-apply).
      await this.recomputePricingAndPromotions(sale);
      await this.settleAmountLine(sale, itemId);

      await this.saveWithManualPriceAudit(sale, audit, (value) =>
        this.saleRepo.saveDraftItems(value),
      );
      return {
        sale,
        previousQuantity,
        stockWarning,
        newQuantity: item.quantity,
      };
    });

    this.eventEmitter.emit(
      'sale.item.quantity.changed',
      new SaleItemQuantityChangedEvent(
        saleId,
        itemId,
        changed.previousQuantity,
        changed.newQuantity,
      ),
    );

    return withStockWarning(
      changed.sale.toResponse(),
      itemId,
      changed.stockWarning,
    );
  }

  /**
   * customer-pets / T3 (contract §4.2) — assigns (uuid) or clears (null) the pet
   * of one draft line. Everything runs in one transaction in the order sales
   * row (FOR UPDATE) → pet (FOR SHARE) → sale_items rows, so a concurrent pet
   * erase (pet `FOR UPDATE`, then scrubs `sale_items`) or customer DELETE
   * either finished first (→ PET_NOT_FOUND / PET_CUSTOMER_MISMATCH) or waits
   * for this commit and scrubs the new line.
   */
  async setItemPet(
    saleId: string,
    userId: string,
    itemId: string,
    dto: SetItemPetDto,
  ) {
    return this.saleRepo.runInTransaction(async () => {
      // Lock order sales row → pets → sale_items rows (see `addItem`): the row
      // lock first, the draft read under it.
      await this.saleRepo.lockSaleForUpdate(saleId);
      const sale = await this.saleRepo.findById(saleId);
      if (!sale) {
        throw new EntityNotFoundError('Sale', saleId);
      }
      if (sale.userId !== userId) {
        throw new BusinessRuleViolationError(
          `User ${userId} does not own this sale`,
        );
      }
      sale.ensureDraft();
      const item = sale.items.find((i) => i.id === itemId);
      if (!item) {
        throw new BusinessRuleViolationError(
          'SALE_ITEM_NOT_FOUND',
          'SALE_ITEM_NOT_FOUND',
        );
      }
      await this.applyLinePet(sale, item, dto.petId);
      const saved = await this.saleRepo.saveDraftItems(sale);
      return saved.toResponse();
    });
  }

  /** Applies `petId` (uuid: validated + snapshot; null: clear) to a draft line. */
  private async applyLinePet(
    sale: Sale,
    item: SaleItem,
    petId: string | null,
  ): Promise<void> {
    if (petId === null) {
      item.clearPet();
      return;
    }
    const id = petId.toLowerCase();
    const snapshots = await this.lockAndResolveLinePets(sale.customerId, [id]);
    item.assignPet(snapshots.get(id)!);
  }

  /**
   * Reads the pets `FOR SHARE` (tenant-qualified, in id order) in the AMBIENT
   * transaction and applies the three line rules to each, in the order given:
   * unknown → PET_NOT_FOUND 404, another customer's (or no customer) →
   * PET_CUSTOMER_MISMATCH 422, archived → PET_ARCHIVED 422. The shared locks
   * stay until the caller's transaction ends. This takes ONLY the pet locks;
   * the caller owns what comes before. The real orders:
   *  - POS drafts: sales row FOR UPDATE → pets FOR SHARE (id order) →
   *    sale_items rows.
   *  - Bot checkout (`confirmBotSale`): phone advisory lock → customer FOR
   *    UPDATE (taken by the checkout, a plain read here) → pets FOR SHARE →
   *    products/lots/variants → backorder rows; the sale row does not exist yet.
   *  - Customer DELETE: customer → its sale rows → its pets → cascades.
   * Ids are matched in lower case (a UUID may arrive upper-cased).
   */
  private async lockAndResolveLinePets(
    customerId: string | null,
    petIds: readonly string[],
  ): Promise<Map<string, SaleLinePetSnapshot>> {
    const distinct = [...new Set(petIds.map((id) => id.toLowerCase()))];
    const snapshots = new Map<string, SaleLinePetSnapshot>();
    if (distinct.length === 0) return snapshots;
    // A sale without customer refuses any pet without reading anything.
    if (customerId === null) resolveSaleLinePet(distinct[0], null, null);
    const tenantId = this.tenantPrisma.getTenantId();
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{
        id: string;
        customerId: string;
        name: string;
        species: SaleLinePetFacts['species'];
        status: SaleLinePetFacts['status'];
      }>
    >(Prisma.sql`SELECT id, "customerId", name, species::text AS species, status::text AS status FROM customer_pets WHERE id IN (${Prisma.join([...distinct].sort())}) AND "tenantId" = ${tenantId} ORDER BY id FOR SHARE`);
    const found = new Map(rows.map((row) => [row.id, row]));
    for (const petId of distinct) {
      snapshots.set(
        petId,
        resolveSaleLinePet(petId, customerId, found.get(petId)),
      );
    }
    return snapshots;
  }

  /**
   * Clear all items from a draft sale (idempotent).
   */
  async clearItems(saleId: string, userId: string) {
    // Load sale
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new EntityNotFoundError('Sale', saleId);
    }

    // Enforce ownership
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        `User ${userId} does not own this sale`,
      );
    }
    sale.ensureDraft();

    let clearedItemCount = 0;
    const saved = await this.writeDraftInLockOrder(sale, async (draft) => {
      clearedItemCount = draft.items.length;
      draft.clearItems();
      await this.saleRepo.saveDraftItems(draft);
    });

    this.eventEmitter.emit(
      'sale.cleared',
      new SaleClearedEvent(saleId, clearedItemCount),
    );

    return saved.toResponse();
  }

  async removeItem(saleId: string, actorId: string, itemId: string) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }
    sale.ensureDraft();

    const saved = await this.writeDraftInLockOrder(sale, async (draft) => {
      draft.removeItem(itemId);
      // Work Unit 4 — recompute so any ORDER_DISCOUNT no longer references the
      // removed item, and remaining items re-evaluate against the new state.
      await this.recomputePricingAndPromotions(draft);
      await this.saleRepo.saveDraftItems(draft);
    });
    this.eventEmitter.emit(
      'sale.item.removed',
      new SaleItemRemovedEvent(saleId, itemId, actorId, new Date()),
    );

    return saved.toResponse();
  }

  /**
   * customer-pets / T3 — runs a draft write. Without any pet line it is the
   * plain lock-free flow on the loaded draft. With one, it follows the lock
   * order sales row (FOR UPDATE) → pets → sale_items rows in one transaction
   * and applies `write` to the draft RE-READ under the row lock: a customer
   * DELETE that finished meanwhile detached it (customerId null, line pets
   * nulled) and the write must not put the stale copy back.
   */
  private async writeDraftInLockOrder(
    sale: Sale,
    write: (draft: Sale) => Promise<void>,
  ): Promise<Sale> {
    if (!sale.hasLinePets()) {
      await write(sale);
      return sale;
    }
    return this.saleRepo.runInTransaction(async () => {
      await this.saleRepo.lockSaleForUpdate(sale.id);
      const fresh = await this.saleRepo.findById(sale.id);
      if (!fresh) throw new EntityNotFoundError('Sale', sale.id);
      fresh.ensureDraft();
      await write(fresh);
      return fresh;
    });
  }

  /**
   * Delete a draft sale (hard delete).
   */
  async deleteDraft(saleId: string, userId: string): Promise<void> {
    // Load sale
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new EntityNotFoundError('Sale', saleId);
    }

    // Enforce ownership
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        `User ${userId} does not own this sale`,
      );
    }
    sale.ensureDraft();

    await this.saleRepo.delete(saleId);

    this.eventEmitter.emit(
      'sale.draft.deleted',
      new SaleDraftDeletedEvent(saleId, userId),
    );
  }

  /**
   * quotation-sale-conversion / T1 (S4/S5) — open a POS DRAFT sale that is
   * pre-filled from a quotation. Called by `QuotationSaleConversionService`
   * INSIDE its ambient transaction (the save joins it), after the caller
   * validated every line (catalog + stock) and locked the quotation row.
   *
   * The lines arrive already mapped to the quoted prices: sticky `custom`
   * prices and, where the quotation had a discount, a MANUAL discount with
   * the exact quoted cents. Vetoes copied from the quotation stay vetoed.
   *
   * T2 (S8, "Exacto por defecto, se ajusta después") — the opened sale
   * totals EXACTLY the quote. Every promotion the engine would apply today
   * (line or ORDER) is added to the per-sale veto set, re-evaluating until
   * nothing applies (vetoing a best-wins winner can surface a runner-up).
   * The standard recompute then runs as usual, so the draft preview equals
   * what charge computes. The cashier adjusts afterwards with the existing
   * draft routes (re-enable: `POST /sales/drafts/:id/manual-promotions/
   * :promotionId`, which clears the veto).
   *
   * T3 (S8, defect D2) — a quoted line discount whose `quotedPromotionId`
   * the engine still reproduces EXACTLY on that line is kept as that
   * promotion's application (not vetoed, not manual), so a later ORDER
   * promotion is computed on the subtotal net of it, like a normal sale.
   * Any kept promotion that does not reproduce the quote (changed value,
   * ended, lands on another line, ...) falls back to the T2 manual quoted
   * discount; the opened total must equal the all-manual quoted total or
   * every line falls back. Each retry shrinks the kept set, so it ends.
   *
   * audit-fixes D16 — quotations now carry whole-line rewards (BUY_X_GET_Y /
   * ADVANCED / D18 capped discount) and the ORDER promotion. A quoted reward
   * (`quotedRewardDiscountCents`) is kept as the promotion's own reward when
   * the engine reproduces the same R on that line (never double-applied:
   * the line opens at the full price without the manual fallback); the
   * quoted ORDER promotion (`quotedOrderPromotion`) is kept when the engine
   * applies the same promotion for the same cents. Expected total = the
   * all-manual lines − the kept order discount. A mismatch drops it from the
   * kept set (fallback: manual line discount / order vetoed).
   */
  async openDraftFromQuotation(input: {
    userId: string;
    customerId: string | null;
    sellerUserId: string | null;
    globalPriceListId: string | null;
    priceListExplicitlySet: boolean;
    vetoedPromotionIds: ReadonlyArray<string>;
    lines: ReadonlyArray<
      Omit<SaleItemProps, 'id' | 'saleId'> & {
        /** Promotion the quoted line discount came from, when any. */
        quotedPromotionId?: string | null;
        /** pos-manager-approval / L8 — the quotation line id (errors). */
        sourceLineId?: string;
        /** pos-manager-approval / L8 — the quotation line had a custom price. */
        manualQuotedPrice?: boolean;
        /**
         * audit-fixes D16 — whole-line reward R of the quoted line (its
         * `quotedPromotionId`); null / absent on plain and per-unit lines.
         */
        quotedRewardDiscountCents?: number | null;
        /**
         * audit-fixes D16 (verify D2) — second part of the EXACT manual
         * fallback of a quoted reward (same product, the units after the
         * first part — see `mapQuotationLineToSaleLines`). Added as its own
         * line only when the reward is not kept; a kept reward opens as ONE
         * line with both parts' quantity at the full price.
         */
        fallbackRestProps?: Omit<SaleItemProps, 'id' | 'saleId'> | null;
      }
    >;
    /**
     * audit-fixes D16 (verify D1) — the quoted total (lines + ORDER
     * promotion). The opened sale must equal it; absent = legacy callers
     * (the all-manual build is the reference).
     */
    quotedTotalCents?: number;
    /**
     * audit-fixes D16 — the quotation's MANUAL opt-ins: a KEPT quoted
     * promotion that is MANUAL is opted in on the sale too (the engine only
     * applies an opted-in MANUAL promotion).
     */
    optedInManualPromotionIds?: ReadonlyArray<string>;
    /** audit-fixes D16 — the quotation's ORDER promotion (null = none). */
    quotedOrderPromotion?: {
      promotionId: string | null;
      discountAmountCents: number;
    } | null;
    /**
     * pos-manager-approval / L8 — manual price gate of the conversion.
     * Absent = no gate, no audit (legacy callers).
     */
    approvalInput?: {
      actorUserId: string;
      reason?: string;
      approval?: { approverUserId: string; pin: string };
    };
  }): Promise<Sale> {
    // move-user-customer / T7 (doc 80 §4.4) — a quotation of a customer
    // moved to another sucursal cannot open a sale (409 CUSTOMER_MOVED).
    // In the conversion's transaction, under FOR KEY SHARE on the customer
    // row (the lock the sale's FK takes anyway): a move holding the row
    // FOR UPDATE is waited for and then seen.
    if (input.customerId)
      await lockCustomerNotMoved(
        this.tenantPrisma.getClient() as unknown as CustomerMovedLockClient,
        input.customerId,
        this.tenantPrisma.getTenantId(),
      );
    const saleId = randomUUID();
    const lines = input.lines.map(
      ({
        quotedPromotionId,
        sourceLineId,
        manualQuotedPrice,
        quotedRewardDiscountCents,
        fallbackRestProps,
        ...props
      }) => ({
        id: randomUUID(),
        props,
        rest:
          fallbackRestProps && fallbackRestProps.quantity > 0
            ? { id: randomUUID(), props: fallbackRestProps }
            : null,
        quotedPromotionId: quotedPromotionId ?? null,
        sourceLineId: sourceLineId ?? null,
        manualQuotedPrice: manualQuotedPrice === true,
        quotedRewardDiscountCents:
          quotedRewardDiscountCents != null && quotedRewardDiscountCents > 0
            ? quotedRewardDiscountCents
            : null,
      }),
    );
    // The approval gate sees both fallback parts of a quoted line.
    const gateLines = lines.flatMap((line) => [
      line,
      ...(line.rest
        ? [
            {
              id: line.rest.id,
              sourceLineId: line.sourceLineId,
              manualQuotedPrice: line.manualQuotedPrice,
            },
          ]
        : []),
    ]);
    const saveOpened = (sale: Sale) =>
      this.saveOpenedQuotationDraft(sale, gateLines, input.approvalInput);
    const keptLines: KeptQuotedPromotionLine[] = lines.flatMap((line) => {
      if (
        line.quotedPromotionId === null ||
        input.vetoedPromotionIds.includes(line.quotedPromotionId)
      ) {
        return [];
      }
      // audit-fixes D16 — a quoted whole-line reward: the sale line must
      // carry the same R at the full (gross) unit price.
      if (line.quotedRewardDiscountCents !== null) {
        return [
          {
            itemId: line.id,
            promotionId: line.quotedPromotionId,
            unitPriceCents:
              line.props.prePriceCentsBeforeDiscount ??
              line.props.unitPriceCents,
            discountAmountCents: line.quotedRewardDiscountCents,
            isReward: true,
          },
        ];
      }
      return (line.props.discountAmountCents ?? 0) > 0
        ? [
            {
              itemId: line.id,
              promotionId: line.quotedPromotionId,
              unitPriceCents: line.props.unitPriceCents,
              discountAmountCents: line.props.discountAmountCents!,
            },
          ]
        : [];
    });
    const kept = new Set(keptLines.map((line) => line.promotionId));
    // audit-fixes D16 — the quoted ORDER promotion is kept like a line one.
    const quotedOrder =
      input.quotedOrderPromotion?.promotionId &&
      input.quotedOrderPromotion.discountAmountCents > 0 &&
      !input.vetoedPromotionIds.includes(input.quotedOrderPromotion.promotionId)
        ? {
            promotionId: input.quotedOrderPromotion.promotionId,
            discountAmountCents: input.quotedOrderPromotion.discountAmountCents,
          }
        : null;
    if (quotedOrder) kept.add(quotedOrder.promotionId);

    const build = (keep: ReadonlySet<string>): Sale => {
      const sale = Sale.create({ id: saleId, userId: input.userId });
      if (input.customerId) {
        sale.assignCustomer(input.customerId);
      }
      if (input.sellerUserId) {
        sale.assignSeller(input.sellerUserId);
      }
      sale.setGlobalPriceList(
        input.globalPriceListId,
        input.priceListExplicitlySet,
      );
      for (const promotionId of input.vetoedPromotionIds) {
        sale.addVetoedPromotion(promotionId);
      }
      // audit-fixes D16 — kept MANUAL promotions stay opted in.
      for (const promotionId of input.optedInManualPromotionIds ?? []) {
        if (keep.has(promotionId)) sale.optInManualPromotion(promotionId);
      }
      for (const line of lines) {
        const keepLine =
          line.quotedPromotionId !== null &&
          keep.has(line.quotedPromotionId) &&
          keptLines.some((k) => k.itemId === line.id);
        if (keepLine) {
          // A kept reward opens as ONE line at the full price (the engine
          // re-applies R on the whole quoted quantity).
          sale.addItem({
            ...withoutQuotedDiscount(line.props),
            quantity: line.props.quantity + (line.rest?.props.quantity ?? 0),
            id: line.id,
            saleId,
          });
          continue;
        }
        sale.addItem({ ...line.props, id: line.id, saleId });
        if (line.rest) {
          // verify D2 — same product, its own line (never stacked).
          sale.addUnstackedItem({
            ...line.rest.props,
            id: line.rest.id,
            saleId,
          });
        }
      }
      return sale;
    };

    // verify D1 — the reference is the QUOTE itself: Σ quoted NET lines
    // (= quoted total + its ORDER discount), minus the ORDER discount while
    // the quoted ORDER promotion is kept. The all-manual build is exact too
    // (verify D2) and is the reference for legacy callers.
    const quotedOrderCents =
      input.quotedOrderPromotion?.discountAmountCents ?? 0;
    const quotedLinesTotalCents =
      input.quotedTotalCents !== undefined
        ? input.quotedTotalCents + quotedOrderCents
        : build(new Set()).previewTotals().totalCents;
    const expectedTotalCents = (): number =>
      quotedOrder && kept.has(quotedOrder.promotionId)
        ? Math.max(0, quotedLinesTotalCents - quotedOrder.discountAmountCents)
        : quotedLinesTotalCents;

    for (;;) {
      const sale = build(kept);
      // Bounded: each round vetoes at least one new id or stops.
      for (let round = 0; round < MAX_EXACT_OPENING_ROUNDS; round++) {
        const applied = await this.evaluatePromotionsForSale(sale);
        const toVeto = promotionsToVetoForExactOpening(
          applied,
          sale.vetoedPromotionIds,
          kept,
        );
        if (toVeto.length === 0) break;
        for (const promotionId of toVeto) {
          sale.addVetoedPromotion(promotionId);
        }
      }

      await this.recomputePricingAndPromotions(sale);
      if (kept.size === 0) return saveOpened(sale);

      const mismatched = keptQuotedPromotionMismatches(
        sale.items.map((item) => ({
          id: item.id,
          promotionId: item.promotionId,
          unitPriceCents: item.unitPriceCents,
          discountAmountCents: item.discountAmountCents,
          isReward: item.isBuyXGetYReward(),
        })),
        keptLines,
        kept,
      );
      if (mismatched.length > 0) {
        for (const id of mismatched) kept.delete(id);
        continue;
      }
      // audit-fixes D16 — the kept ORDER promotion must reproduce the quote.
      if (
        quotedOrder &&
        kept.has(quotedOrder.promotionId) &&
        (sale.appliedOrderPromotion?.promotionId !== quotedOrder.promotionId ||
          sale.appliedOrderPromotion?.discountAmountCents !==
            quotedOrder.discountAmountCents)
      ) {
        kept.delete(quotedOrder.promotionId);
        continue;
      }
      if (sale.previewTotals().totalCents !== expectedTotalCents()) {
        kept.clear();
        continue;
      }
      return saveOpened(sale);
    }
  }

  /**
   * pos-manager-approval / verify fix L8 (quotation bypass) — the opened
   * sale's manual lines go through the manual price gate before the save:
   *   - lines whose quotation line had a custom price (`manualQuotedPrice`),
   *     measured by their custom price (an automatic promotion kept on top
   *     is not counted) — or by the final price when a quoted discount was
   *     carried as a manual discount;
   *   - lines carrying a manual discount on the sale (a quoted promotion
   *     discount that no longer reproduces, T2/T3 fallback).
   * Reference = the SALE's current list / tier (same rule as the draft
   * routes). Above the threshold: APPROVAL_REQUIRED listing the quotation
   * line ids, unless `reason` + `approval`; every measured line is audited
   * on the new sale (before = after = the carried price), in the ambient
   * conversion transaction.
   */
  private async saveOpenedQuotationDraft(
    sale: Sale,
    lines: ReadonlyArray<{
      id: string;
      sourceLineId: string | null;
      manualQuotedPrice: boolean;
    }>,
    approvalInput:
      | {
          actorUserId: string;
          reason?: string;
          approval?: { approverUserId: string; pin: string };
        }
      | undefined,
  ): Promise<Sale> {
    if (!approvalInput) return this.saleRepo.save(sale);
    const byId = new Map(lines.map((line) => [line.id, line] as const));
    const changes: ManualPriceChange[] = [];
    for (const item of sale.items) {
      const line = byId.get(item.id);
      const manual = this.manualPriceOf(item);
      const discounted = manual?.kind === 'DISCOUNT';
      if (!line?.manualQuotedPrice && !discounted) continue;
      const after = discounted
        ? item.unitPriceCents
        : (item.customPriceCents ?? item.unitPriceCents);
      changes.push({
        itemId: item.id,
        kind: line?.manualQuotedPrice ? 'PRICE_OVERRIDE' : 'DISCOUNT',
        beforeUnitPriceCents: after,
        afterUnitPriceCents: after,
        gated: true,
      });
    }
    const audit = await this.gateManualPriceChanges(
      sale,
      changes,
      approvalInput.actorUserId,
      approvalInput,
      {
        errorItemId: (saleItemId) =>
          byId.get(saleItemId)?.sourceLineId ?? saleItemId,
      },
    );
    return this.saveWithManualPriceAudit(sale, audit);
  }

  /**
   * Get all draft sales for a user.
   */
  /**
   * pos-orders-shipping / T3 — one draft for the POS reload (same shape as
   * the `GET /sales/drafts` rows). A missing, non-draft or foreign draft is
   * `404 SALE_NOT_FOUND`; `canManageOrders` (update:ShippingCharge) may read
   * another user's draft, as it may edit its order fields.
   */
  async getDraft(saleId: string, userId: string, canManageOrders = false) {
    const draft = await this.saleRepo.findDraftResponseById(saleId);
    if (
      !draft ||
      draft.status !== 'DRAFT' ||
      (draft.userId !== userId && !canManageOrders)
    ) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    // T1 review R1-001 — only the owner's read may write (see
    // `tryRepriceStaleZeroLines`); a manager reading another user's draft
    // gets it as stored.
    if (
      draft.userId === userId &&
      (await this.tryRepriceStaleZeroLines(draft))
    ) {
      return (await this.saleRepo.findDraftResponseById(saleId)) ?? draft;
    }
    return draft;
  }

  async getUserDrafts(userId: string) {
    // drafts-customer-summary — each row also carries `customer` and
    // `shippingAddress` (same shape as the single-draft responses).
    const drafts = await this.saleRepo.findDraftResponsesByUserId(userId);
    let repriced = false;
    for (const draft of drafts) {
      if (await this.tryRepriceStaleZeroLines(draft)) repriced = true;
    }
    return repriced ? this.saleRepo.findDraftResponsesByUserId(userId) : drafts;
  }

  /**
   * zero-price-lines / S2 — a draft line stored at $0.00 by an older build
   * (before the D15 parent-price rule) that the catalog prices NOW is
   * repriced on the draft READ, so the charge's 409 PRICE_OUT_OF_DATE → FE
   * refetch loop converges: the refetch shows the real price and the next
   * charge validates it. Reads never reprice silently at charge time (the
   * cashier must see the price they collect).
   *
   * T1 review — what this may do, and nothing more:
   *   - R1-001 (writes on a read): the ONLY write is raising the base price
   *     of a non-custom, undiscounted $0.00 line (`isStaleZeroLine`) to its
   *     catalog price, then re-evaluating promotions (see R3-001). It runs
   *     only on the draft OWNER's reads (`getDraft` checks it,
   *     `getUserDrafts` lists only the caller's drafts). No permission is
   *     added: a read-only principal can only trigger that same correction.
   *   - R3-001 (scope): only those stale lines are quoted and repriced. Every
   *     other line keeps its price verbatim, so a priced line whose catalog
   *     price changed still answers 409 PRICE_OUT_OF_DATE at charge. Because
   *     a line price changed, promotions are re-evaluated on the prices as
   *     they are (`recomputePricingAndPromotions` with `repriceLines: false`):
   *     line/order promotion discounts may change, base prices do not.
   *   - R3-002 (best-effort): any failure (resolver, lock timeout, save) is
   *     logged and the draft is answered as stored; the sales row is taken
   *     `SKIP LOCKED` with a short `lock_timeout`, so a read never waits
   *     behind a charge or an edit (the next read retries).
   *   - R3-003 (cost): nothing when the draft has no stale line; otherwise
   *     ONE batched resolver call for all its stale lines (each line's own
   *     list and the default list together), and a transaction only when
   *     that call prices at least one of them. A line the catalog cannot
   *     price stays at $0.00 (LINE_PRICE_MISSING at charge), at the cost of
   *     that one batch per read.
   *
   * Returns true when the draft was saved.
   */
  private async tryRepriceStaleZeroLines(
    draft: StaleZeroDraft,
  ): Promise<boolean> {
    try {
      return await this.repriceStaleZeroLines(draft);
    } catch (error) {
      this.logger.warn(
        `zero-price read reprice skipped for draft ${draft.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  private async repriceStaleZeroLines(draft: StaleZeroDraft): Promise<boolean> {
    const candidates = (draft.items ?? []).filter(isStaleZeroLine);
    if (candidates.length === 0) return false;
    const saleListId = draft.globalPriceListId ?? null;
    const defaultListId = await this.resolveDefaultGlobalPriceListId();

    // R3-003 — one batch: per stale line, its effective list (per-item
    // override row, else the sale list, else the default list) and the
    // default list, mirroring the charge validation's precedence.
    const effectiveOf = (item: StaleZeroDraftLine) =>
      item.appliedPriceListId !== null
        ? { priceListId: item.appliedPriceListId, global: false }
        : saleListId !== null
          ? { priceListId: saleListId, global: true }
          : defaultListId !== null
            ? { priceListId: defaultListId, global: true }
            : null;
    const inputs: Array<{
      productId: string;
      variantId: string | null;
      priceListId: string;
      globalPriceListId?: string;
      quantity: number;
    }> = [];
    for (const item of candidates) {
      const effective = effectiveOf(item);
      const lists = [
        ...(effective ? [effective] : []),
        ...(defaultListId !== null && effective?.priceListId !== defaultListId
          ? [{ priceListId: defaultListId, global: true }]
          : []),
      ];
      for (const list of lists) {
        inputs.push({
          productId: item.productId,
          variantId: item.variantId,
          priceListId: list.priceListId,
          ...(list.global ? { globalPriceListId: list.priceListId } : {}),
          quantity: item.quantity,
        });
      }
    }
    if (inputs.length === 0) return false;
    const prices = await this.productsService.batchResolvePriceMap(inputs);
    const priceIn = (item: StaleZeroDraftLine, listId: string | null) => {
      if (listId === null) return null;
      const cents = prices
        .get(`${item.productId}::${item.variantId ?? ''}::${listId}`)
        ?.get(item.quantity);
      return cents !== undefined && cents > 0 ? cents : null;
    };
    const quotes = new Map<
      string,
      { line: StaleZeroDraftLine; cents: number; fellBack: boolean }
    >();
    for (const item of candidates) {
      const effectiveId = effectiveOf(item)?.priceListId ?? null;
      const own = priceIn(item, effectiveId);
      const fallback = own === null ? priceIn(item, defaultListId) : null;
      const cents = own ?? fallback;
      if (cents === null) continue;
      quotes.set(item.id, {
        line: item,
        cents,
        fellBack: own === null && effectiveId !== defaultListId,
      });
    }
    if (quotes.size === 0) return false;

    return this.saleRepo.runInTransaction(async () => {
      // R3-002 — never wait behind a charge / edit holding the row.
      if (!(await this.saleRepo.tryLockSaleForUpdate(draft.id))) return false;
      const sale = await this.saleRepo.findById(draft.id);
      if (!sale || sale.status !== 'DRAFT') return false;
      // The quotes hold only if the sale list and the line did not change
      // since the read.
      if (sale.globalPriceListId !== saleListId) return false;
      const fellBack: SaleItem[] = [];
      let changed = false;
      for (const item of sale.items) {
        const quote = quotes.get(item.id);
        if (
          !quote ||
          !isStaleZeroLine(item) ||
          item.productId !== quote.line.productId ||
          item.variantId !== quote.line.variantId ||
          item.quantity !== quote.line.quantity ||
          item.appliedPriceListId !== quote.line.appliedPriceListId
        ) {
          continue;
        }
        item.reprice({
          priceCents: quote.cents,
          priceSource: 'price_list',
          appliedPriceListId: item.appliedPriceListId,
        });
        item.clearPriceFallback();
        if (quote.fellBack) fellBack.push(item);
        changed = true;
      }
      if (!changed) return false;
      if (defaultListId !== null) {
        await this.markPriceFallbacks(
          fellBack,
          saleListId ?? defaultListId,
          defaultListId,
        );
      }
      // R3-001 — promotions only: no other line is repriced.
      await this.recomputePricingAndPromotions(sale, false, false, {
        repriceLines: false,
      });
      await this.saleRepo.saveDraftItems(sale);
      return true;
    });
  }

  /**
   * Search POS catalog (facade to ProductsService).
   * Delegates to ProductsService.searchForPOS.
   */
  async searchPosCatalog(dto: {
    q?: string;
    limit?: number;
    offset?: number;
    categoryId?: string;
    brandId?: string;
    inStock?: boolean;
  }) {
    return this.productsService.searchForPOS(dto);
  }

  /**
   * Custom Payment Methods (custom-payment-methods / WU2 — D4):
   * POS read projection of active catalog rows. Reads the tenant id
   * from `TenantPrismaService` (the controller already enforces tenant
   * scoping via `TenantContextGuard`) and delegates to the resolver's `listActive(tenantId)`. Returns the narrow
   * `{ id, name, category, subtitle }` shape the POS selector needs
   * (no `metadataJson`, no `tenantId`, no timestamps).
   */
  async listActivePaymentMethods() {
    const tenantId = this.tenantPrisma.getTenantId();
    if (!tenantId) {
      throw new BusinessRuleViolationError(
        'TENANT_CONTEXT_REQUIRED',
        'TENANT_CONTEXT_REQUIRED',
      );
    }
    return this.paymentMethodResolver.listActive(tenantId);
  }

  async listSales(
    query: ListSalesQueryDto,
    // pos-orders-shipping / T3 — the caller's ability, for each order row's
    // `actions` (none without it).
    caller?: OrderCaller | null,
  ): Promise<SaleListResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    await this.assertHistoryPetOfCustomer(query);
    // sales-history-redesign S3 (contract §7) — the due day of a sale is the
    // UTC calendar date of `dueDate` (user-picked dates are stored at 00:00Z
    // of the picked day and the POS renders the UTC date), and a sale is
    // overdue when that day is before today's LOCAL date in the business
    // timezone. So the one shared cut-off (counts, summary and the
    // `overdue=true` filter) is 00:00Z of the local today: `dueDate < cutoff`.
    const timeZone = this.businessTimeZone();
    const overdueBefore = new Date(
      `${businessToday(this.now(), timeZone)}T00:00:00.000Z`,
    );
    const extendedFilters = this.toSalesListExtendedFilter(query);
    if (query.overdue === true) extendedFilters.overdueBefore = overdueBefore;
    // pos-orders-shipping / T3 (§10.3) — same local-today cut-off: `pickupBy`
    // (a DATE) before today's local date in the business timezone.
    if (query.pickupOverdue === true) {
      extendedFilters.pickupOverdueBefore = overdueBefore;
    }
    const baseFilters: SalesListBaseFilter = {
      q: extendedFilters.q,
      cashierUserId: extendedFilters.cashierUserId,
      customerId: extendedFilters.customerId,
      customerIncludeNull: extendedFilters.customerIncludeNull,
      confirmedFrom: extendedFilters.confirmedFrom,
      confirmedTo: extendedFilters.confirmedTo,
    };

    // Customer sales history — WU backend summary block. The
    // `aggregateSummaryConfirmed` call replaces the dedicated
    // `countConfirmed` query for the same base filters; one Prisma
    // `aggregate` returns `salesCount` + `totalSoldCents` +
    // `outstandingDebtCents`, and `summary.salesCount` doubles as
    // `counts.all` so the KPI blocks stay in sync by construction.
    // `pagination.total` and `filterSummary` are NOT KPIs: one aggregate
    // with the exact filters that drove the page (`aggregateManyConfirmed`),
    // so `?status=CANCELED&folio=…` reports the matching rows instead of
    // the base total.
    // sales-history-redesign: `findManyConfirmed` adds one items-preview query
    // per non-empty page (S1) and `aggregateOverdueConfirmed` one aggregate
    // (S3; Prisma cannot fold a conditional sum into the summary aggregate).
    const [
      data,
      filterSummary,
      summary,
      groupedPaymentStatus,
      notDelivered,
      overdue,
    ] = await Promise.all([
      this.saleRepo.findManyConfirmed({
        page,
        limit,
        sortBy: query.sortBy ?? 'confirmedAt',
        sortOrder: query.sortOrder ?? 'desc',
        ...extendedFilters,
      }),
      this.saleRepo.aggregateManyConfirmed(extendedFilters),
      this.saleRepo.aggregateSummaryConfirmed(baseFilters),
      this.saleRepo.groupByPaymentStatusConfirmed(baseFilters),
      this.saleRepo.countNotDeliveredConfirmed(baseFilters),
      this.saleRepo.aggregateOverdueConfirmed(baseFilters, overdueBefore),
    ]);

    const total = filterSummary.count;
    const kpiTotal = summary.salesCount;
    const paidCount = groupedPaymentStatus
      .filter((item) => item.paymentStatus === 'PAID')
      .reduce((acc, item) => acc + item._count._all, 0);
    const pendingPayments = Math.max(0, kpiTotal - paidCount);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      // pos-orders-shipping / T3 (§10.3) — `order` + the caller's actions.
      // T4 — `order.shipment`: the current shipment summary (null if none).
      data: data.map((row) => {
        if (!row.order) return { ...row, order: null };
        const { shipment, shipmentState, ...order } = row.order;
        return {
          ...row,
          order: {
            ...order,
            shipment: shipment ?? null,
            actions: orderActions(
              {
                status: row.status,
                deliveryMethod: order.deliveryMethod,
                deliveryStatus: row.deliveryStatus,
                openDebtCents: order.openDebtCents,
                shipment: shipmentState ?? null,
              },
              caller,
            ),
          },
        };
      }),
      pagination: { page, limit, total, totalPages },
      counts: {
        all: kpiTotal,
        pendingPayments,
        notDelivered,
        overdue: overdue.count,
      },
      summary: {
        salesCount: summary.salesCount,
        totalSoldCents: summary.totalSoldCents,
        outstandingDebtCents: summary.outstandingDebtCents,
        // S2 (contract §3) — half up, like the seller report.
        averageTicketCents:
          summary.salesCount === 0
            ? 0
            : Math.round(summary.totalSoldCents / summary.salesCount),
        overdueDebtCents: overdue.debtCents,
        // The UTC calendar date, exactly as the row's `dueDate` renders.
        oldestOverdueDueDate: overdue.oldestDueDate
          ? overdue.oldestDueDate.toISOString().slice(0, 10)
          : null,
      },
      filterSummary: {
        count: filterSummary.count,
        totalCents: filterSummary.totalCents,
        debtCents: filterSummary.debtCents,
      },
    };
  }

  /**
   * sales-history-redesign S4 (contract §5.2) — `GET /customers/:customerId/
   * sales-monthly`: one entry per local month, the last `months` months
   * ending with the current one in the business timezone, zero months
   * included; CONFIRMED sales by `confirmedAt`. A customer that is not in
   * this tenant is `404 CUSTOMER_NOT_FOUND`.
   */
  async getCustomerSalesMonthly(
    customerId: string,
    months: number,
  ): Promise<CustomerSalesMonthlyResponseDto> {
    const customer = await this.tenantPrisma.getClient().customer.findFirst({
      where: { id: customerId, tenantId: this.tenantPrisma.getTenantId() },
      select: { id: true },
    });
    if (!customer) {
      // Code-only envelope, the one `GET /customers/:customerId/pets` answers.
      throw new HttpException(
        {
          statusCode: 404,
          error: 'CUSTOMER_NOT_FOUND',
          message: 'CUSTOMER_NOT_FOUND',
        },
        404,
      );
    }

    const timeZone = this.businessTimeZone();
    const [year, month] = businessToday(this.now(), timeZone)
      .split('-')
      .map(Number);
    // `YYYY-MM` of the month `offset` months after the current local one.
    const monthKey = (offset: number) =>
      new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
    const keys = Array.from({ length: months }, (_, i) =>
      monthKey(i - months + 1),
    );
    const rows = await this.saleRepo.findMonthlyConfirmedByCustomer({
      customerId,
      from: `${keys[0]}-01`,
      to: `${monthKey(1)}-01`,
      timeZone,
    });
    const byMonth = new Map(rows.map((row) => [row.month, row]));
    return {
      customerId,
      timeZone,
      months: keys.map((key) => ({
        month: key,
        saleCount: byMonth.get(key)?.saleCount ?? 0,
        totalCents: byMonth.get(key)?.totalCents ?? 0,
      })),
    };
  }

  /**
   * pending-refund-obligations / prf-3 — tenant-scoped page of PENDING
   * refund obligations for the current tenant.
   *
   * Both repository calls share the adapter's `{ tenantId, status:
   * 'PENDING' }` predicate, so `pagination.total` cannot drift from the
   * listed rows. An empty result is a successful empty page (`data: []`,
   * `total: 0`, `totalPages: 0`) — never a 404, because "this tenant has
   * no pending refund obligations" is a normal collection state, not a
   * missing resource. The tenant id itself is resolved by the adapter
   * from the request-scoped tenant context; the service never reads or
   * forwards a caller-supplied tenant.
   */
  async listPendingRefunds(
    query: ListPendingRefundsQueryDto,
  ): Promise<PendingRefundListResponseDto> {
    // Defensive defaults mirror `listSales`: a DTO that reaches the
    // service without validation (direct unit call, future internal
    // caller) must still produce bounded pagination.
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const [data, total] = await Promise.all([
      this.saleRepo.findManyPendingRefunds({ page, limit }),
      this.saleRepo.countPendingRefunds(),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      data,
      pagination: { page, limit, total, totalPages },
    };
  }

  /**
   * rfs-3 — settle one partial refund obligation.
   *
   * `settledAt` is normalized once (a `Date` for the write, the canonical
   * `toISOString()` for the hash and the response) so an equivalent instant
   * sent with a non-UTC offset replays the same slot. The unbound path keeps
   * the legacy autocommit acquire; the repository now uses a conflict-safe
   * insert whenever it runs inside an ambient transaction (T4/T6 S5,S8), so a
   * retry can no longer abort that transaction through a P2002.
   *
   * Cash-register closing / T4 — when `dto.cashSessionId` is present the
   * ENTIRE flow (acquire included) runs inside one ambient transaction, so a
   * rejected session fence or a session-bound credit tender leaves no new
   * idempotency row; the actual settlement is recorded in the ledger in the
   * SAME transaction. An omitted session keeps legacy behavior and the exact
   * legacy hash.
   */
  async settleRefund(
    refundId: string,
    actorId: string,
    dto: SettleRefundDto,
    idempotencyKey: string,
  ): Promise<RefundSettlementResponseDto> {
    const cashSessionId = dto.cashSessionId;
    if (cashSessionId === undefined) {
      return this.executeSettleRefund(
        refundId,
        actorId,
        dto,
        idempotencyKey,
        undefined,
      );
    }

    return this.tenantPrisma.runInTransaction(() =>
      this.executeSettleRefund(
        refundId,
        actorId,
        dto,
        idempotencyKey,
        cashSessionId,
      ),
    );
  }

  private async executeSettleRefund(
    refundId: string,
    actorId: string,
    dto: SettleRefundDto,
    idempotencyKey: string,
    cashSessionId: string | undefined,
  ): Promise<RefundSettlementResponseDto> {
    const settledAt = new Date(dto.settledAt);
    const settledAtIso = settledAt.toISOString();
    const reference = dto.reference ?? null;

    // Cash-register closing / T4 — credit is not an actual tender. It stays
    // legacy behavior when no session is supplied; a session-bound credit
    // refund is rejected before the acquire, so it leaves no money effect
    // and no idempotency row. The narrowed method is what the ledger records.
    // bot-sale-cancel / T3 — a `bank_transfer` settlement is a non-cash
    // transfer for the cash ledger.
    const boundMethod =
      cashSessionId === undefined
        ? null
        : requireLedgerPaymentMethod(
            dto.method === 'bank_transfer' ? 'transfer' : dto.method,
          );

    // Actor participates in the hash: the same key sent by a different
    // user is a different request (conflict), never a silent replay.
    // Cash-register closing / T4 — `cashSessionId` participates ONLY when
    // present, so an omitted session keeps the exact legacy hash while a
    // session-bound key can never replay across sessions.
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          refundId,
          actorId,
          amountCents: dto.amountCents,
          method: dto.method,
          reference,
          settledAt: settledAtIso,
          ...(cashSessionId === undefined ? {} : { cashSessionId }),
        }),
      )
      .digest('hex');

    const idempotency = await this.saleRepo.acquireSettlementIdempotency(
      refundId,
      idempotencyKey,
      requestHash,
    );

    if (idempotency.kind === 'replay') {
      // Stored payload is untyped JSON: re-validate it instead of casting.
      if (!isRefundSettlementResponseDto(idempotency.payload)) {
        throw new Error('INVALID_SETTLEMENT_IDEMPOTENCY_PAYLOAD');
      }

      return idempotency.payload;
    }

    if (idempotency.kind === 'conflict') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_CONFLICT',
        'IDEMPOTENCY_KEY_CONFLICT',
      );
    }

    if (idempotency.kind === 'in_flight') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_IN_FLIGHT',
        'IDEMPOTENCY_KEY_IN_FLIGHT',
      );
    }

    const transaction = this.saleRepo.runInTransaction(async () => {
      // Cash-register closing / T4 — session fence (tenant/owner/OPEN) and,
      // with it, the fail-closed missing-ledger guard. Runs before the
      // refund/sale lock. A replayed idempotency key returns above and never
      // reaches this fence.
      if (cashSessionId !== undefined) {
        await this.requireCashLedger().assertOpenSession(
          cashSessionId,
          actorId,
        );
      }

      const settlement = await this.saleRepo.settleRefund({
        refundId,
        settledByUserId: actorId,
        amountCents: dto.amountCents,
        method: dto.method,
        reference,
        settledAt,
      });

      const payload: RefundSettlementResponseDto = {
        settlementId: settlement.settlementId,
        refundId,
        saleId: settlement.saleId,
        amountCents: dto.amountCents,
        method: dto.method,
        reference,
        settledAt: settledAtIso,
        settledCents: settlement.settledCents,
        outstandingCents: settlement.outstandingCents,
        // bot-sale-cancel / T3 (doc 74 §5.6) — the refund after this payment.
        status:
          settlement.outstandingCents === 0 ? 'SETTLED' : 'PARTIALLY_SETTLED',
        ...(settlement.version !== undefined
          ? { version: settlement.version }
          : {}),
      };

      // bot-sale-cancel / T3 (S13; bot contract §7.5) — the refund of a bot
      // sale reached zero: `refund.settled` (once per refund). Partial
      // settlements tell the bot nothing.
      if (settlement.outstandingCents === 0) {
        await enqueueRefundSettledIfBotSale(
          this.tenantPrisma.getClient(),
          this.tenantPrisma.getTenantId(),
          refundId,
        );
      }

      // Cash-register closing / T4 — record the ACTUAL settlement (not the
      // pending obligation) keyed by its settlement id, with the client's
      // effective date, in the SAME ambient transaction as the refund write.
      if (cashSessionId !== undefined && boundMethod !== null) {
        await this.requireCashLedger().recordRefund({
          sessionId: cashSessionId,
          actorId,
          settlementId: settlement.settlementId,
          amountCents: dto.amountCents,
          method: boundMethod,
          occurredAt: settledAt,
        });
      }

      await this.saleRepo.markSettlementIdempotencySucceeded(
        idempotency.token,
        settlement.saleId,
        payload,
      );

      return payload;
    });

    return transaction.catch(async (error: unknown) => {
      // Acquire ran OUTSIDE the transaction: release the stranded slot before
      // rethrowing. Best-effort, so the failure contract survives; the lease
      // TTL reclaims a slot whose release itself fails.
      await this.saleRepo
        .releaseSettlementIdempotency(idempotency.token)
        .catch(() => undefined);
      throw error;
    });
  }

  /**
   * customer-pets / T3 (contract §5) — `?petId=` narrows ONE customer's history,
   * so it needs exactly one `customerId` (else 400) and the pet must be of that
   * customer in this tenant; a foreign or unknown pet is `404 PET_NOT_FOUND`
   * (never an empty list).
   */
  private async assertHistoryPetOfCustomer(
    query: ListSalesQueryDto,
  ): Promise<void> {
    if (query.petId === undefined) return;
    if (query.customerId?.length !== 1) {
      // Code-only envelope, like every pet error (contract §8).
      throw new HttpException(
        {
          statusCode: 400,
          error: 'PET_FILTER_REQUIRES_CUSTOMER',
          message: 'PET_FILTER_REQUIRES_CUSTOMER',
        },
        400,
      );
    }
    const pet = await this.tenantPrisma.getClient().customerPet.findFirst({
      where: {
        id: query.petId.toLowerCase(),
        customerId: query.customerId[0],
        tenantId: this.tenantPrisma.getTenantId(),
      },
      select: { id: true },
    });
    if (!pet) throw new CustomerPetError('PET_NOT_FOUND');
  }

  private toSalesListExtendedFilter(
    query: ListSalesQueryDto,
  ): SalesListExtendedFilter {
    return {
      q: query.q,
      folio: query.folio,
      status: query.status,
      paymentStatus: query.paymentStatus,
      deliveryStatus: query.deliveryStatus,
      paymentMethod: query.paymentMethod,
      paymentMethodIncludeNull: query.paymentMethodIncludeNull,
      totalMin: query.totalMin,
      totalMax: query.totalMax,
      debtMin: query.debtMin,
      debtMax: query.debtMax,
      dueDateFrom: query.dueDateFrom,
      dueDateTo: query.dueDateTo,
      dueDateIncludeNull: query.dueDateIncludeNull,
      cashierUserId: query.cashierUserId,
      customerId: query.customerId,
      customerIncludeNull: query.customerIncludeNull,
      confirmedFrom: query.confirmedFrom,
      confirmedTo: query.confirmedTo,
      petId: query.petId?.toLowerCase(),
      deliveryMethod: query.deliveryMethod,
      shipmentStatus: query.shipmentStatus,
      ...(query.hasStockShortage === true ? { hasStockShortage: true } : {}),
    };
  }

  async getSaleDetail(
    saleId: string,
    // pos-orders-shipping / T3 — the caller's ability, for `order.actions`.
    caller?: OrderCaller | null,
    // move-sale / T4 — the person reading (the other sale's id in the trail).
    viewer?: { userId: string } | null,
  ): Promise<SaleDetailResponseDto> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        saleId,
      )
    ) {
      throw new BadRequestException('Validation failed (uuid is expected)');
    }

    const sale = await this.saleRepo.findOneWithRelations(saleId);
    if (!sale) {
      throw new NotFoundException('Sale not found');
    }

    // S1 (r2) — without read:SaleComment the comments are not even read:
    // the timeline keeps its shape, just without COMMENT events.
    const comments = this.canReadSaleComments(caller)
      ? await this.saleCommentsRepo.findActiveBySale(saleId)
      : [];
    // move-sale / T4 (doc 79 §7) — this branch's side of its moves.
    const trail = this.moveTrail
      ? await this.moveTrail.read(
          this.tenantPrisma.getTenantId(),
          saleId,
          this.detailViewerId(viewer),
        )
      : { movedTo: null, movedFrom: null };

    return {
      id: sale.id,
      folio: sale.folio,
      status: sale.status,
      channel: sale.channel,
      register: sale.register,
      confirmedAt: sale.confirmedAt?.toISOString() ?? null,
      dueDate: sale.dueDate ? sale.dueDate.toISOString() : null,
      subtotalCents: sale.subtotalCents,
      discountCents: sale.discountCents,
      ...(sale.shippingChargeCents && sale.shippingChargeCents > 0
        ? { shippingChargeCents: sale.shippingChargeCents }
        : {}),
      ...(sale.fulfillmentMode
        ? { fulfillmentMode: sale.fulfillmentMode }
        : {}),
      totalCents: sale.totalCents,
      paidCents: sale.paidCents,
      debtCents: sale.debtCents,
      changeDueCents: sale.changeDueCents,
      paymentStatus: sale.paymentStatus,
      deliveryStatus: sale.deliveryStatus,
      // reserved-stock / T1 (S8) — the stock mode captured at the charge.
      stockMode: sale.stockMode ?? 'AT_SALE',
      // reserved-stock / T2 (S7) — «falta stock» on some line.
      hasStockShortage: sale.hasStockShortage ?? false,
      customer: sale.customer,
      cashier: sale.cashier,
      seller: sale.seller,
      // audit-fixes CLIENTES-07 — the list the sale was priced with.
      priceList: sale.priceList ?? (await this.resolveDefaultGlobalPriceList()),
      // quotation-sale-conversion / T1 (S7) — only on quote-born sales.
      // global-search / T5 (S10) — quotationFolio next to it (null legacy).
      ...('quotationId' in sale && typeof sale.quotationId === 'string'
        ? {
            quotationId: sale.quotationId,
            quotationFolio:
              'quotationFolio' in sale &&
              typeof sale.quotationFolio === 'string'
                ? sale.quotationFolio
                : null,
          }
        : {}),
      shippingAddress: sale.shippingAddress ?? null,
      // pay-in-store-pickup / T1 — null unless the bot declared IN_STORE.
      hold: sale.hold ?? null,
      // pos-orders-shipping / T3 (§10.4) — null for a counter/bot sale.
      order: sale.order
        ? toOrderDetailView(
            sale.order,
            {
              status: sale.status,
              deliveryStatus: sale.deliveryStatus,
              openDebtCents: sale.status === 'CANCELED' ? 0 : sale.debtCents,
            },
            caller,
          )
        : null,
      items: sale.items,
      // Custom Payment Methods (custom-payment-methods / WU2 — D10):
      // spread the three catalog fields only when non-null so legacy rows
      // (no `catalog` key in metadataJson) stay absent on the wire.
      // Matches the spec scenario "Legacy rows fall back to base-category
      // label".
      payments: sale.payments.map((payment) => ({
        paymentId: payment.paymentId,
        method: payment.method,
        amountCents: payment.amountCents,
        tenderedCents: payment.tenderedCents,
        changeCents: payment.changeCents,
        reference: payment.reference,
        paidAt: payment.paidAt.toISOString(),
        paymentMethodId: payment.paymentMethodId ?? undefined,
        paymentMethodName: payment.paymentMethodName ?? undefined,
        paymentMethodSubtitle: payment.paymentMethodSubtitle ?? undefined,
        // linked-customers §9.7 — `{ tenantId, branchName }` on a
        // cross-branch store credit part, else null (stable key).
        storeCreditSource: payment.storeCreditSource ?? null,
      })),
      timeline: buildSaleTimeline({
        createdAt: sale.createdAt,
        confirmedAt: sale.confirmedAt,
        deliveryStatus: sale.deliveryStatus,
        register: sale.register,
        cashier: sale.cashier,
        // Pass-through for the timeline `PAYMENT_RECEIVED` event;
        // `build-sale-timeline.ts` propagates them onto the wire shape.
        // Legacy rows pass `undefined` and the event keeps the
        // base-category fallback label.
        payments: sale.payments.map((payment) => ({
          method: payment.method,
          amountCents: payment.amountCents,
          reference: payment.reference,
          createdAt: payment.createdAt,
          userId: payment.userId,
          user: payment.user,
          paymentMethodName: payment.paymentMethodName ?? undefined,
          paymentMethodSubtitle: payment.paymentMethodSubtitle ?? undefined,
        })),
        comments: comments.map((comment) => ({
          id: comment.id,
          createdAt: comment.createdAt,
          body: comment.body,
          author: comment.author,
        })),
        // move-sale / T4b (doc 79 §7) — SALE_MOVED_OUT / SALE_MOVED_IN from
        // the same trail (same `saleId` gating, no other cross-branch read).
        movedTo: trail.movedTo,
        movedFrom: trail.movedFrom,
      }),
      canceledAt: sale.canceledAt?.toISOString() ?? null,
      cancelReason: sale.cancelReason ?? null,
      // audit-fixes D8 — free text typed beside the reason (null when none).
      cancelNote: sale.cancelNote ?? null,
      // bot-sale-cancel / T1 (S6) — BOT | POS | SYSTEM; null when not
      // canceled or canceled before T1.
      canceledVia: sale.canceledVia ?? null,
      canceledBy: sale.canceledBy ?? null,
      refunds: (sale.refunds ?? []).map((refund) => ({
        ...refund,
        createdAt: refund.createdAt.toISOString(),
      })),
      movedTo: trail.movedTo,
      movedFrom: trail.movedFrom,
    };
  }

  /**
   * Get single product detail for POS (facade to ProductsService).
   * Delegates to ProductsService.findOneForPOS.
   */
  async getProductDetail(productId: string) {
    const product = await this.productsService.findOneForPOS(productId);
    if (!product) {
      throw new EntityNotFoundError('Product', productId);
    }
    return product;
  }

  async getAvailablePrices(
    saleId: string,
    itemId: string,
    actorId: string,
  ): Promise<AvailablePricesResponseDto> {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    const item = sale.items.find((i) => i.id === itemId);
    if (!item)
      throw new BusinessRuleViolationError(
        'SALE_ITEM_NOT_FOUND',
        'SALE_ITEM_NOT_FOUND',
      );

    // bulk-selling / T2 (S5) — list prices are per kg / l: a presentation
    // line has none to offer (its price per pack is fixed or computed).
    const prices = item.isPresentationLine()
      ? []
      : await this.productsService.getApplicablePrices(
          item.productId,
          item.variantId,
          item.quantity,
        );

    return {
      saleId,
      itemId,
      prices: prices.map((p) => ({
        ...p,
        currency: 'MXN' as const,
        // Strategy: when item comes from price-list override, current marker is strict by applied list id.
        // Otherwise (default/custom paths with null list id), fallback to matching current unit price.
        isCurrent:
          item.appliedPriceListId !== null
            ? item.appliedPriceListId === p.priceListId
            : item.unitPriceCents === p.priceCents,
      })),
    };
  }

  async overrideItemPrice(
    saleId: string,
    itemId: string,
    dto: OverrideItemPriceDto,
    actorId: string,
  ) {
    if (
      (dto.priceListId && dto.customPriceCents) ||
      (!dto.priceListId && !dto.customPriceCents)
    ) {
      throw new BusinessRuleViolationError('INVALID_PRICE_OVERRIDE_INPUT');
    }

    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }
    const item = sale.items.find((i) => i.id === itemId);
    if (!item)
      throw new BusinessRuleViolationError(
        'SALE_ITEM_NOT_FOUND',
        'SALE_ITEM_NOT_FOUND',
      );

    // bulk-selling / T2 (S5) — list prices are per kg / l; a presentation
    // line is priced per pack, so only a custom price per pack applies.
    if (dto.priceListId && item.isPresentationLine()) {
      throw unprocessable(
        'PRESENTATION_PRICE_LIST_NOT_SUPPORTED',
        'A presentation line takes a custom price per pack, not a price list',
      );
    }

    const previous = item.unitPriceCents;
    if (dto.priceListId) {
      const resolved = await this.productsService.resolveListPrice(
        dto.priceListId,
        item.productId,
        item.variantId,
        item.quantity,
      );
      sale.overrideItemPrice(itemId, {
        priceCents: resolved,
        priceSource: 'price_list',
        appliedPriceListId: dto.priceListId,
        customPriceCents: null,
      });
    } else {
      sale.overrideItemPrice(itemId, {
        priceCents: dto.customPriceCents!,
        priceSource: 'custom',
        appliedPriceListId: null,
        customPriceCents: dto.customPriceCents!,
      });
    }

    // pos-manager-approval / S2 + L4 — gate + audit the manual price BEFORE
    // the recompute (an automatic promotion re-applied on top is not part of
    // the manual reduction). Only a custom price is gated; picking a
    // configured list is audited but never needs approval.
    const audit = await this.gateManualPriceChanges(
      sale,
      [
        {
          itemId,
          kind: 'PRICE_OVERRIDE',
          beforeUnitPriceCents: previous,
          afterUnitPriceCents: sale.items.find((i) => i.id === itemId)!
            .unitPriceCents,
          gated: dto.customPriceCents !== undefined,
        },
      ],
      actorId,
      dto,
    );

    // Work Unit 5 — recompute after override. `overridePrice` calls
    // `clearDiscountFields()` (sale-item.entity.ts:226) which wipes any prior
    // discount / `promotionId` on the line. Without recompute, an eligible
    // auto-promo would silently disappear on override. Recompute re-applies
    // it on the NEW baseline (promo-on-top-of-price-list).
    await this.recomputePricingAndPromotions(sale);

    await this.saveWithManualPriceAudit(sale, audit);
    const updated = sale.items.find((i) => i.id === itemId)!;
    this.eventEmitter.emit(
      'sale.item.price.overridden',
      new SaleItemPriceOverriddenEvent(
        saleId,
        itemId,
        actorId,
        previous,
        updated.unitPriceCents,
        updated.priceSource === 'price_list' ? 'price_list' : 'custom',
        updated.appliedPriceListId,
        updated.customPriceCents,
        new Date(),
      ),
    );

    return sale.toResponse();
  }

  async applyItemDiscount(
    saleId: string,
    itemId: string,
    dto: ApplyItemDiscountDto,
    actorId: string,
  ) {
    if (
      (dto.type === 'amount' && dto.amountCents === undefined) ||
      (dto.type === 'percentage' && dto.percent === undefined) ||
      (dto.amountCents !== undefined && dto.percent !== undefined)
    ) {
      throw new BusinessRuleViolationError(
        'INVALID_DISCOUNT_INPUT',
        'INVALID_DISCOUNT_INPUT',
      );
    }

    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    const before = sale.items.find((i) => i.id === itemId)?.unitPriceCents;
    sale.applyItemDiscount(itemId, {
      type: dto.type,
      amountCents: dto.amountCents,
      percent: dto.percent,
      discountTitle: dto.title ?? dto.discountTitle,
    });
    // pos-manager-approval / S2 + L4 — a manual line discount is measured
    // like a manual price: the discounted unit price vs the list price.
    const audit = await this.gateManualPriceChanges(
      sale,
      [
        {
          itemId,
          kind: 'DISCOUNT',
          beforeUnitPriceCents: before!,
          afterUnitPriceCents: sale.items.find((i) => i.id === itemId)!
            .unitPriceCents,
          gated: true,
        },
      ],
      actorId,
      dto,
    );
    await this.saveWithManualPriceAudit(sale, audit);

    const updated = sale.items.find((i) => i.id === itemId)!;
    this.eventEmitter.emit(
      'sale.item.discount.applied',
      new SaleItemDiscountAppliedEvent(
        saleId,
        itemId,
        actorId,
        updated.discountType!,
        updated.discountValue!,
        updated.discountAmountCents!,
        updated.discountTitle,
        new Date(),
      ),
    );

    return sale.toResponse();
  }

  async removeItemDiscount(saleId: string, itemId: string, actorId: string) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    sale.removeItemDiscount(itemId);
    // Work Unit 4 — recompute so any remaining promo state and the
    // sale-level ORDER_DISCOUNT snapshot stay consistent after the
    // per-line removal. Mirrors `removeItem` at sales.service.ts:903
    // (which already recomputes). The aggregate-level opt-out in
    // `sale.removeItemDiscount` (Layer A — sale.entity.ts#removeItemDiscount)
    // already pruned the orphaned MANUAL opt-in; this recompute is the
    // engine-level mirror that also catches stale opt-ins that escaped
    // Layer A (Layer B — see recomputePricingAndPromotions below).
    await this.recomputePricingAndPromotions(sale);
    await this.saleRepo.save(sale);
    this.eventEmitter.emit(
      'sale.item.discount.removed',
      new SaleItemDiscountRemovedEvent(saleId, itemId, actorId, new Date()),
    );

    return sale.toResponse();
  }

  /**
   * zero-price-lines / S4 — «Regalar»
   * (`POST /sales/drafts/:id/items/:itemId/gift`). The line becomes a gift: a
   * 100% manual line discount on its price before any discount/promotion
   * (`SaleItem.applyGift`) plus the GIFT flag with the approver. The
   * approval is mandatory and verified by the MANAGER_APPROVAL port
   * (membership + validate:PriceOverride + PIN with lockout, its errors
   * unchanged); refusals come before the PIN: GIFT_NOT_APPLICABLE
   * {itemId, cause: LINE_HAS_NO_PRICE | ALREADY_GIFTED}. The draft write and
   * the GIFT audit row commit together. The promotion engine then excludes
   * the line like any manual discount.
   */
  async giftItem(
    saleId: string,
    itemId: string,
    dto: GiftItemDto,
    actorId: string,
  ) {
    // verify L1 — one transaction in the single draft lock order (sales row
    // FOR UPDATE, then the draft re-read under it), like the read reprice and
    // addItem: a concurrent line edit either commits first (and is read
    // here) or waits for this commit, so it can never save a stale copy that
    // drops the gift and orphans its GIFT audit row. A refused PIN attempt is
    // persisted by the approval port on its own connection.
    return this.saleRepo.runInTransaction(async () => {
      const sale = await this.loadLockedEditableDraftForLine(saleId, actorId);
      const item = this.findDraftLine(sale, itemId);
      const beforeUnitPriceCents =
        item.prePriceCentsBeforeDiscount ?? item.unitPriceCents;
      if (item.isGift() || beforeUnitPriceCents <= 0) {
        throw new BusinessRuleViolationError(
          'GIFT_NOT_APPLICABLE',
          'GIFT_NOT_APPLICABLE',
          {
            itemId,
            cause: item.isGift() ? 'ALREADY_GIFTED' : 'LINE_HAS_NO_PRICE',
          },
        );
      }

      const tenantId = this.tenantPrisma.getTenantId();
      await this.requireManagerApproval().verify({
        tenantId,
        approverUserId: dto.approval.approverUserId,
        pin: dto.approval.pin,
      });
      const approverUserId = dto.approval.approverUserId;
      const names = await this.approverNames([approverUserId]);
      const reason = dto.reason?.trim() ? dto.reason.trim() : null;

      item.applyGift({
        approverUserId,
        approverName: approverNameSnapshot(names, approverUserId),
        reason,
      });
      await this.recomputePricingAndPromotions(sale);

      await this.tenantPrisma.runInTransaction(async () => {
        await this.saleRepo.save(sale);
        await this.tenantPrisma.getClient().saleManualPriceAudit.create({
          data: {
            tenantId,
            saleId,
            saleItemId: itemId,
            kind: 'GIFT',
            actorUserId: actorId,
            approverUserId,
            reason,
            beforeUnitPriceCents,
            afterUnitPriceCents: 0,
            referencePriceCents: beforeUnitPriceCents,
            reductionPercent: 100,
            thresholdPercent: null,
            approvalRequired: true,
          },
        });
      });
      return sale.toResponse();
    });
  }

  /**
   * zero-price-lines / S4 — undo a gift
   * (`DELETE /sales/drafts/:id/items/:itemId/gift`). No PIN: undoing raises
   * the price. The gift's discount is removed and the line goes back to its
   * normal repricing (current catalog price, promotions). Idempotent: a line
   * that is not a gift returns the draft unchanged.
   */
  async removeGift(saleId: string, itemId: string, actorId: string) {
    // verify L1 — same lock order as `giftItem`.
    const { sale, changed } = await this.saleRepo.runInTransaction(async () => {
      const locked = await this.loadLockedEditableDraftForLine(saleId, actorId);
      const item = this.findDraftLine(locked, itemId);
      // Idempotent: a line that is not a gift is answered unchanged.
      if (!item.isGift()) return { sale: locked, changed: false };

      locked.removeItemDiscount(itemId);
      await this.recomputePricingAndPromotions(locked);
      await this.saleRepo.save(locked);
      return { sale: locked, changed: true };
    });
    if (!changed) return sale.toResponse();
    this.eventEmitter.emit(
      'sale.item.discount.removed',
      new SaleItemDiscountRemovedEvent(saleId, itemId, actorId, new Date()),
    );
    return sale.toResponse();
  }

  /**
   * zero-price-lines / S4 — the line-route guards (same codes as /discount),
   * run on the draft re-read under the sales row lock (verify L1). Must be
   * called inside `saleRepo.runInTransaction`.
   */
  private async loadLockedEditableDraftForLine(
    saleId: string,
    actorId: string,
  ): Promise<Sale> {
    await this.saleRepo.lockSaleForUpdate(saleId);
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }
    return sale;
  }

  private findDraftLine(sale: Sale, itemId: string): SaleItem {
    const item = sale.items.find((i) => i.id === itemId);
    if (!item) {
      throw new BusinessRuleViolationError(
        'SALE_ITEM_NOT_FOUND',
        'SALE_ITEM_NOT_FOUND',
      );
    }
    return item;
  }

  async applyGlobalDiscount(
    saleId: string,
    dto: ApplyItemDiscountDto,
    actorId: string,
  ) {
    if (
      (dto.type === 'amount' && dto.amountCents === undefined) ||
      (dto.type === 'percentage' && dto.percent === undefined) ||
      (dto.amountCents !== undefined && dto.percent !== undefined)
    ) {
      throw new BusinessRuleViolationError(
        'INVALID_DISCOUNT_INPUT',
        'INVALID_DISCOUNT_INPUT',
      );
    }

    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    const beforeByItem = new Map(
      sale.items.map((item) => [item.id, item.unitPriceCents] as const),
    );
    const result = sale.applyGlobalDiscount({
      type: dto.type,
      amountCents: dto.amountCents,
      percent: dto.percent,
      discountTitle: dto.title ?? dto.discountTitle,
      strategy: dto.strategy,
    });
    const skippedIds = new Set(result.skippedItems.map((item) => item.itemId));
    // pos-manager-approval / S2 + L4 — the global discount is a manual
    // discount on every non-skipped line: one approval covers the whole
    // request, one audit row per discounted line.
    const audit = await this.gateManualPriceChanges(
      sale,
      sale.items
        .filter((item) => !skippedIds.has(item.id))
        .map((item) => ({
          itemId: item.id,
          kind: 'DISCOUNT' as const,
          beforeUnitPriceCents: beforeByItem.get(item.id)!,
          afterUnitPriceCents: item.unitPriceCents,
          gated: true,
        })),
      actorId,
      dto,
    );
    await this.saveWithManualPriceAudit(sale, audit);

    for (const item of sale.items) {
      if (
        skippedIds.has(item.id) ||
        !item.discountType ||
        !item.discountValue
      ) {
        continue;
      }

      this.eventEmitter.emit(
        'sale.item.discount.applied',
        new SaleItemDiscountAppliedEvent(
          saleId,
          item.id,
          actorId,
          item.discountType,
          item.discountValue,
          item.discountAmountCents!,
          item.discountTitle,
          new Date(),
        ),
      );
    }

    return {
      sale: result.sale.toResponse(),
      skippedItems: result.skippedItems,
    };
  }

  async removeGlobalDiscount(saleId: string, actorId: string) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    // zero-price-lines / S4 — gifts keep their discount (Sale skips them).
    const discountedItemIds = sale.items
      .filter((item) => item.discountType !== null && !item.isGift())
      .map((item) => item.id);

    sale.removeGlobalDiscount();
    await this.saleRepo.save(sale);

    for (const itemId of discountedItemIds) {
      this.eventEmitter.emit(
        'sale.item.discount.removed',
        new SaleItemDiscountRemovedEvent(saleId, itemId, actorId, new Date()),
      );
    }

    return sale.toResponse();
  }

  // ============================================================================
  // Work Unit 6 — Manual apply/remove + veto endpoints (6.1, 6.2, 6.3, 6.4, 6.5)
  // ============================================================================

  /**
   * 6.1 — `GET /sales/drafts/:id/applicable-promotions`
   *
   * Read-only: returns the MANUAL promotions the engine currently marks
   * as eligible for this draft (excludes opted-in + vetoed + ineligible).
   * Does NOT mutate the in-memory Sale aggregate — the engine call is
   * non-mutating and we do NOT call `saleRepo.save`.
   *
   * The list is a snapshot of the current draft state (items, customer,
   * vetoed ids, opted-in ids). Changing any of those via a mutation
   * endpoint will change the list on the next call.
   */
  async listApplicablePromotions(
    saleId: string,
    actorId: string,
  ): Promise<ListApplicablePromotionsResponseDto> {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    if (sale.status !== 'DRAFT') {
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    }
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    // Non-mutating engine call — same input the recompute would use, but
    // we DO NOT apply the result to the sale and DO NOT save.
    const result = await this.evaluatePromotionsForSale(sale);

    return {
      saleId,
      promotions: result.availableManualPromotions,
    };
  }

  /**
   * 6.2 — `POST /sales/drafts/:id/manual-promotions/:promotionId`
   *
   * Opt a MANUAL promotion in. Adds the id to `sale.optedInManualPromotionIds`,
   * runs the recompute so the engine sees the opt-in (best-wins now
   * includes the manual candidate), then persists. If the same id was
   * previously vetoed, it is REMOVED from the veto set (reactivation
   * path per the design's precedence state machine).
   */
  async applyManualPromotion(
    saleId: string,
    actorId: string,
    promotionId: string,
  ) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    if (sale.status !== 'DRAFT') {
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    }
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    // Mutate BEFORE recompute so the engine sees the opt-in set.
    // The entity's optInManualPromotion cross-clears the veto set
    // when the same id was previously vetoed — reactivation path is
    // owned by the aggregate, NOT duplicated here.
    sale.optInManualPromotion(promotionId);

    await this.recomputePricingAndPromotions(sale);
    await this.saleRepo.save(sale);

    return sale.toResponse();
  }

  /**
   * 6.3 — `DELETE /sales/drafts/:id/manual-promotions/:promotionId`
   *
   * Remove a MANUAL opt-in. Idempotent — removing an id that is NOT
   * currently opted-in is a safe no-op. The recompute runs so any
   * per-line discount sourced from the now-removed opt-in is cleared.
   */
  async removeManualPromotion(
    saleId: string,
    actorId: string,
    promotionId: string,
  ) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    if (sale.status !== 'DRAFT') {
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    }
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    // Mutate BEFORE recompute so the engine sees the updated opt-in set.
    sale.optOutManualPromotion(promotionId);

    await this.recomputePricingAndPromotions(sale);
    await this.saleRepo.save(sale);

    return sale.toResponse();
  }

  /**
   * 6.4 — `DELETE /sales/drafts/:id/promotions/:promotionId`
   *
   * Tolerant semantics: the frontend uses this endpoint generically to
   * "remove" any applied promotion. The behavior depends on the id:
   *
   * - If the id IS in `sale.optedInManualPromotionIds` (the seller
   *   had manually applied it) → OPT IT OUT. The promo returns to
   *   the available list (the seller can re-apply it later). For a
   *   manual promo "remove" means "stop using it", not "ban it forever".
   *   `update:Sale` only, no reason, no audit (unchanged contract).
   * - A MANUAL promotion that is not opted in → veto (legacy behavior,
   *   no reason, no audit; it was not applied anyway).
   * - An AUTOMATIC promotion → pos-manager-approval / T2 (S4): needs
   *   `delete:SalePromotion` (`canExcludeAutomatic`, resolved by the
   *   controller from the caller's ability; 403 INSUFFICIENT_PERMISSIONS)
   *   and a `reason` (422 PROMOTION_EXCLUSION_REASON_REQUIRED). The veto
   *   records actor + reason + time and an EXCLUDED audit row is written
   *   in the same transaction as the draft. The engine excludes it on every
   *   later recompute, also after a customer change ("Sigue quitada").
   *   Already excluded → idempotent (first actor/reason kept, no new row).
   *
   * The Promotion catalog (status / method / discountValue) is NEVER
   * mutated — we only touch the per-draft opt-in / veto sets.
   */
  async removeAppliedPromotion(
    saleId: string,
    actorId: string,
    promotionId: string,
    options: { reason?: string; canExcludeAutomatic?: boolean } = {},
  ) {
    const sale = await this.loadOwnDraft(saleId, actorId);

    // Mutate BEFORE recompute so the engine sees the updated sets.
    if (sale.optedInManualPromotionIds.includes(promotionId)) {
      // Manual promo the seller had opted-in: remove the opt-in so
      // the promo returns to the available list. No veto added.
      sale.optOutManualPromotion(promotionId);
      await this.recomputePricingAndPromotions(sale);
      await this.saleRepo.save(sale);
      return sale.toResponse();
    }

    const promotion = await this.findPromotionForExclusion(promotionId);
    if (!promotion) {
      throw new BusinessRuleViolationError(
        'PROMOTION_NOT_FOUND',
        'PROMOTION_NOT_FOUND',
      );
    }
    if (promotion.method === 'MANUAL') {
      // Legacy: a MANUAL promotion that is not opted in is simply vetoed.
      sale.addVetoedPromotion(promotionId);
      await this.recomputePricingAndPromotions(sale);
      await this.saleRepo.save(sale);
      return sale.toResponse();
    }

    if (options.canExcludeAutomatic !== true) {
      throw new InsufficientPermissionsError();
    }
    const reason = options.reason?.trim() ?? '';
    if (reason.length === 0) {
      throw new BusinessRuleViolationError(
        'PROMOTION_EXCLUSION_REASON_REQUIRED',
        'PROMOTION_EXCLUSION_REASON_REQUIRED',
      );
    }
    if (sale.vetoedPromotionIds.includes(promotionId)) {
      // Idempotent: the first exclusion (actor, reason, time) stands.
      return sale.toResponse();
    }

    const excludedAt = this.clock?.() ?? new Date();
    const actor = await this.tenantPrisma.getClient().user.findUnique({
      where: { id: actorId },
      select: { id: true, name: true },
    });
    const scope = exclusionScopeOf(promotion.type);
    sale.addVetoedPromotion(promotionId, {
      title: promotion.title,
      scope,
      excludedBy: { id: actorId, name: actor?.name ?? '' },
      reason,
      excludedAt,
    });
    await this.recomputePricingAndPromotions(sale);
    await this.saveWithPromotionExclusionAudit(sale, {
      promotionId,
      promotionTitle: promotion.title,
      scope,
      action: 'EXCLUDED',
      actorUserId: actorId,
      reason,
      createdAt: excludedAt,
    });
    return sale.toResponse();
  }

  /**
   * pos-manager-approval / T2 (S4) —
   * `POST /sales/drafts/:id/promotions/:promotionId/restore`
   *
   * Re-applies a removed promotion: drops the veto, recomputes and saves
   * with a RESTORED audit row (optional reason) in the same transaction.
   * The promotion only comes back when the engine still finds it eligible.
   * Same permission as the removal (`delete:SalePromotion`; the route also
   * requires it). Not excluded → idempotent no-op (no save, no audit). A
   * deleted promotion can still be restored (audit title/scope null).
   */
  async restoreExcludedPromotion(
    saleId: string,
    actorId: string,
    promotionId: string,
    options: { reason?: string; canExcludeAutomatic?: boolean } = {},
  ) {
    const sale = await this.loadOwnDraft(saleId, actorId);
    if (options.canExcludeAutomatic !== true) {
      throw new InsufficientPermissionsError();
    }
    if (!sale.vetoedPromotionIds.includes(promotionId)) {
      return sale.toResponse();
    }
    const promotion = await this.findPromotionForExclusion(promotionId);
    const reason = options.reason?.trim();
    sale.removeVetoedPromotion(promotionId);
    await this.recomputePricingAndPromotions(sale);
    await this.saveWithPromotionExclusionAudit(sale, {
      promotionId,
      promotionTitle: promotion?.title ?? null,
      scope: promotion ? exclusionScopeOf(promotion.type) : null,
      action: 'RESTORED',
      actorUserId: actorId,
      reason: reason ? reason : null,
      createdAt: this.clock?.() ?? new Date(),
    });
    return sale.toResponse();
  }

  /** Work Unit 6 draft guards: exists, DRAFT, owned by the actor. */
  private async loadOwnDraft(saleId: string, actorId: string): Promise<Sale> {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    if (sale.status !== 'DRAFT') {
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    }
    if (sale.userId !== actorId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }
    return sale;
  }

  /** pos-manager-approval / T2 — the promotion facts the exclusion needs. */
  private async findPromotionForExclusion(promotionId: string): Promise<{
    id: string;
    title: string;
    type: string;
    method: string;
  } | null> {
    return this.tenantPrisma.getClient().promotion.findFirst({
      where: { id: promotionId, tenantId: this.tenantPrisma.getTenantId() },
      select: { id: true, title: true, type: true, method: true },
    });
  }

  /**
   * pos-manager-approval / T2 — the draft write and its exclusion audit row
   * commit together (one ambient transaction; `saleRepo.save` joins it).
   */
  private async saveWithPromotionExclusionAudit(
    sale: Sale,
    audit: {
      promotionId: string;
      promotionTitle: string | null;
      scope: PromotionExclusionScope | null;
      action: 'EXCLUDED' | 'RESTORED';
      actorUserId: string;
      reason: string | null;
      createdAt: Date;
    },
  ): Promise<void> {
    await this.tenantPrisma.runInTransaction(async () => {
      await this.saleRepo.save(sale);
      await this.tenantPrisma.getClient().salePromotionExclusionAudit.create({
        data: {
          tenantId: this.tenantPrisma.getTenantId(),
          saleId: sale.id,
          ...audit,
        },
      });
    });
  }

  async assignCustomer(saleId: string, userId: string, dto: AssignCustomerDto) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    const prisma = this.tenantPrisma.getClient();
    const customer = await prisma.customer.findUnique({
      where: { id: dto.customerId },
    });
    if (!customer) {
      throw new BusinessRuleViolationError(
        'CUSTOMER_NOT_FOUND',
        'CUSTOMER_NOT_FOUND',
      );
    }
    // move-user-customer / T7 (doc 80 §4.4) — a customer moved to another
    // sucursal cannot be sold to: 409 CUSTOMER_MOVED with `movedTo`, also
    // when it is already this draft's customer. Early answer; the save
    // re-checks under the customer row lock (below).
    if (customer.movedToTenantId)
      await assertCustomerNotMoved(
        prisma,
        dto.customerId,
        this.tenantPrisma.getTenantId(),
      );
    // audit-fixes D14 — an archived customer cannot be put on a POS draft
    // (409 CUSTOMER_ARCHIVED; restore it first). The customer ALREADY on this
    // draft (archived meanwhile) may be re-sent, e.g. to change the address.
    if (customer.archivedAt && sale.customerId !== dto.customerId) {
      throw new CustomerArchivedError();
    }

    // WU3 — seed the sale-level price list from
    // `Customer.globalPriceListId` ONLY when the cashier has not
    // explicitly chosen one. Sticky lines (custom price, manual
    // discount, per-item override) are NOT touched — the upstream
    // `repriceNonStickyLines` step inside recompute picks them up
    // via the existing precedence rules.
    const explicitBefore = sale.priceListExplicitlySet;
    const customerList =
      (customer as { globalPriceListId?: string | null }).globalPriceListId ??
      null;
    if (!explicitBefore && customerList !== null) {
      sale.setGlobalPriceList(customerList, false);
    }

    let shippingAddress: ShippingAddressSnapshot | null = null;
    if (dto.shippingAddressId !== undefined && dto.shippingAddressId !== null) {
      const address = await prisma.customerAddress.findUnique({
        where: {
          id: dto.shippingAddressId,
          tenantId: this.tenantPrisma.getTenantId(),
        },
      });
      if (!address) {
        throw new BusinessRuleViolationError(
          'SHIPPING_ADDRESS_NOT_FOUND',
          'SHIPPING_ADDRESS_NOT_FOUND',
        );
      }
      if (address.customerId !== dto.customerId) {
        throw new BusinessRuleViolationError(
          'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
          'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
        );
      }
      shippingAddress = address;
    }

    const previousCustomerId = sale.customerId;
    const previousShippingAddressId = sale.shippingAddressId;
    // customer-pets / T3 (contract §4.2): a different customer clears every
    // line pet; the response says so only when something was actually cleared.
    const hadLinePets = sale.hasLinePets();
    sale.assignCustomer(dto.customerId, dto.shippingAddressId ?? null);
    const petsCleared = hadLinePets && !sale.hasLinePets();
    sale.captureShippingAddress(shippingAddress);
    // Work Unit 4 — recompute (SPECIFIC / REGISTERED_ONLY promos only become
    // eligible after the eligible customer is assigned; removing the customer
    // would re-drop them).
    await this.recomputePricingAndPromotions(sale);
    // move-user-customer / T7 (doc 80 §4.4) — ONE transaction: the customer
    // row FOR KEY SHARE with the CUSTOMER_MOVED re-check (a move holding it
    // FOR UPDATE is waited for and then seen), then the save (sale row FOR
    // UPDATE). KEY SHARE does not conflict with the charge's FOR NO KEY
    // UPDATE on the customer.
    await this.tenantPrisma.runInTransaction(async () => {
      await lockCustomerNotMoved(
        this.tenantPrisma.getClient() as unknown as CustomerMovedLockClient,
        dto.customerId,
        this.tenantPrisma.getTenantId(),
      );
      await this.saleRepo.save(sale);
    });

    this.eventEmitter.emit(
      'sale.customer.assigned',
      new SaleCustomerAssignedEvent(
        sale.id,
        this.tenantPrisma.getTenantId() ?? '',
        userId,
        previousCustomerId,
        sale.customerId!,
        sale.shippingAddressId,
      ),
    );

    if (previousShippingAddressId !== sale.shippingAddressId) {
      if (sale.shippingAddressId) {
        this.eventEmitter.emit(
          'sale.shipping-address.set',
          new SaleShippingAddressSetEvent(
            sale.id,
            this.tenantPrisma.getTenantId() ?? '',
            userId,
            previousShippingAddressId,
            sale.shippingAddressId,
          ),
        );
      } else if (previousShippingAddressId) {
        this.eventEmitter.emit(
          'sale.shipping-address.cleared',
          new SaleShippingAddressClearedEvent(
            sale.id,
            this.tenantPrisma.getTenantId() ?? '',
            userId,
            previousShippingAddressId,
          ),
        );
      }
    }

    const draft = await this.saleRepo.findDraftResponseById(sale.id);
    return draft ? { ...draft, petsCleared } : draft;
  }

  async clearCustomer(saleId: string, userId: string): Promise<void> {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    if (!sale.customerId) {
      // A deleted customer nulls customerId and the address FK but keeps the
      // draft's copy; clearing must still drop that copy. Its lines may keep
      // the pet snapshot of the deleted customer's pets (contract §4.1): drop
      // them too (customer-pets / T3).
      const clearedPets = sale.clearLinePets();
      const hadAddressCopy = Boolean(sale.shippingAddressSnapshot);
      if (hadAddressCopy) {
        sale.setShippingAddress(null);
      }
      // pos-sale-ux-fixes / S2 — the deleted customer's seeded list goes too
      // (same rule as below); repricing + promotions follow it.
      const droppedSeededList = this.dropCustomerSeededPriceList(sale);
      if (droppedSeededList) {
        await this.recomputePricingAndPromotions(sale);
      }
      if (clearedPets || hadAddressCopy || droppedSeededList) {
        await this.saleRepo.save(sale);
      }
      return;
    }

    const previousCustomerId = sale.customerId;
    const previousShippingAddressId = sale.shippingAddressId;
    sale.clearCustomer();
    // pos-sale-ux-fixes / S2 — undo what assignCustomer did. A list that
    // was NOT chosen by the cashier (`priceListExplicitlySet=false`) can only
    // have been seeded from the customer, so it goes back to the default
    // (null = PUBLICO); an explicit `setSalePriceList` choice is kept. Then the
    // same recompute assignCustomer runs, so REGISTERED_ONLY / SPECIFIC
    // promotions disappear before the save.
    this.dropCustomerSeededPriceList(sale);
    await this.recomputePricingAndPromotions(sale);
    await this.saleRepo.save(sale);

    this.eventEmitter.emit(
      'sale.customer.cleared',
      new SaleCustomerClearedEvent(
        sale.id,
        this.tenantPrisma.getTenantId() ?? '',
        userId,
        previousCustomerId,
        previousShippingAddressId,
      ),
    );

    if (previousShippingAddressId) {
      this.eventEmitter.emit(
        'sale.shipping-address.cleared',
        new SaleShippingAddressClearedEvent(
          sale.id,
          this.tenantPrisma.getTenantId() ?? '',
          userId,
          previousShippingAddressId,
        ),
      );
    }
  }

  /**
   * pos-sale-ux-fixes / S2 — a sale list the cashier did NOT choose
   * (`priceListExplicitlySet=false`) can only have been seeded from the
   * customer: reset it to the default (null = PUBLICO). True when it changed.
   */
  private dropCustomerSeededPriceList(sale: Sale): boolean {
    if (sale.priceListExplicitlySet || sale.globalPriceListId === null) {
      return false;
    }
    sale.setGlobalPriceList(null, false);
    return true;
  }

  async setShippingAddress(
    saleId: string,
    userId: string,
    dto: SetShippingAddressDto,
  ) {
    if (dto.shippingAddressId === null) {
      await this.clearShippingAddress(saleId, userId);
      return this.saleRepo.findDraftResponseById(saleId);
    }

    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }
    if (!sale.customerId) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_REQUIRES_CUSTOMER',
        'SHIPPING_ADDRESS_REQUIRES_CUSTOMER',
      );
    }

    const prisma = this.tenantPrisma.getClient();
    const address = await prisma.customerAddress.findUnique({
      where: {
        id: dto.shippingAddressId,
        tenantId: this.tenantPrisma.getTenantId(),
      },
    });
    if (!address) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_NOT_FOUND',
        'SHIPPING_ADDRESS_NOT_FOUND',
      );
    }
    if (address.customerId !== sale.customerId) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
        'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
      );
    }

    const previousShippingAddressId = sale.shippingAddressId;
    sale.setShippingAddress(dto.shippingAddressId);
    sale.captureShippingAddress(address);
    await this.saleRepo.save(sale);

    if (
      previousShippingAddressId !== sale.shippingAddressId &&
      sale.shippingAddressId
    ) {
      this.eventEmitter.emit(
        'sale.shipping-address.set',
        new SaleShippingAddressSetEvent(
          sale.id,
          this.tenantPrisma.getTenantId() ?? '',
          userId,
          previousShippingAddressId,
          sale.shippingAddressId,
        ),
      );
    }

    return this.saleRepo.findDraftResponseById(sale.id);
  }

  /**
   * Resolves the current catalog price for charge-time validation.
   *
   * For per-item price-list lines (`appliedPriceListId` set) the
   * existing `resolveListPrice` path is used.  For sale-list-bound
   * lines (price-source `price_list` but no per-item override) the
   * resolution goes through `batchResolvePriceMap` with the
   * `globalPriceListId` discriminator so the query uses the FK
   * rather than treating the `sale.globalPriceListId` UUID as a
   * `PriceList.id`.
   *
   * zero-price-lines / S6 — `null` = no price anywhere (the line's list,
   * the sale list and the default list, variant and parent): the caller
   * reports LINE_PRICE_MISSING.
   */
  private async resolveChargeValidationPrice(
    item: {
      priceSource: string;
      appliedPriceListId: string | null;
      productId: string;
      variantId: string | null;
      quantity: number;
    },
    sale: { globalPriceListId: string | null },
  ): Promise<number | null> {
    if (item.priceSource === 'price_list' && item.appliedPriceListId) {
      const listCents = await this.productsService.resolveListPrice(
        item.appliedPriceListId,
        item.productId,
        item.variantId,
        item.quantity,
      );
      // S3 — a 0 list price is "no price": reprice quoted PUBLICO instead.
      return listCents > 0
        ? listCents
        : this.resolveDefaultListValidationPrice(item);
    }
    if (item.priceSource === 'price_list' && sale.globalPriceListId) {
      const tierMap = await this.productsService.batchResolvePriceMap([
        {
          productId: item.productId,
          variantId: item.variantId,
          priceListId: sale.globalPriceListId,
          globalPriceListId: sale.globalPriceListId,
          quantity: item.quantity,
        },
      ]);
      const key = `${item.productId}::${
        item.variantId ?? ''
      }::${sale.globalPriceListId}`;
      const inner = tierMap.get(key);
      const cents = inner?.get(item.quantity);
      if (cents !== undefined && cents > 0) return cents;
      // S3 — no usable price in the sale list (missing row or a non-default
      // price ≤ 0, omitted by the resolver): reprice quoted the default list.
      // S6 — a default sale list resolving 0 is "no price" too.
      return this.resolveDefaultListValidationPrice(item);
    }
    // No list on the line nor on the sale: repricing quoted the default list
    // tier-aware, so validation must expect that same price (not the PUBLICO
    // base price, which ignores quantity tiers).
    return this.resolveDefaultListValidationPrice(item);
  }

  /**
   * WU3 — `PUT /sales/drafts/:id/price-list`. Cashier-explicit
   * sale-level price-list binding.
   *
   * Contract:
   *   - Body `{ globalPriceListId: string | null }`. Null clears.
   *   - If a UUID is provided, it MUST exist in `global_price_lists`
   *     (else 400 — the request is rejected and the draft is
   *     unchanged).
   *   - Binding flips `priceListExplicitlySet` to true (including on
   *     null clears — explicit cashier choice, prevents auto-reseed
   *     from `assignCustomer`).
   *   - `recomputePricingAndPromotions` runs immediately so the
   *     response carries the full repriced DTO (spec scenario
   *     "Set list on loaded draft" — non-sticky lines reprice
   *     tier-aware from the new list; sticky + per-item override
   *     lines untouched).
   *   - On an empty draft (no items), still stores the binding so a
   *     future `addItem` reads from it (spec scenario "Set on empty
   *     draft seeds future adds").
   */
  async setSalePriceList(saleId: string, userId: string, dto: SetPriceListDto) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    if (sale.status !== 'DRAFT') {
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    }
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    if (dto.globalPriceListId !== null && dto.globalPriceListId !== undefined) {
      // Unknown-list rejection — the spec mandates a hard reject so a
      // bad cashier payload cannot silently leave the draft in its
      // current state. We read the catalog directly because a list-id
      // lookup against `price_lists.productId` is product-scoped, but
      // here we want the GLOBAL list metadata (no product bound yet at
      // this call — the binding is sale-level).
      const prisma = this.tenantPrisma.getClient();
      const exists = await prisma.globalPriceList.findUnique({
        where: { id: dto.globalPriceListId },
        select: { id: true },
      });
      if (!exists) {
        throw new BusinessRuleViolationError(
          'PRICE_LIST_NOT_FOUND',
          'PRICE_LIST_NOT_FOUND',
        );
      }
    }

    // Flip the binding + the explicit discriminator. Null clear still
    // marks the choice as explicit so a future `assignCustomer`
    // cannot reseed.
    sale.setGlobalPriceList(dto.globalPriceListId ?? null, true);

    // Re-run the full recompute (clear → reprice → eval) so the
    // returned DTO carries post-reprice totals. On an empty draft the
    // reprice + eval loops are no-ops (no items) but the set still
    // persists — future `addItem` reads the binding through
    // `findDraftResponseById` → `buildPosEvalInput`.
    await this.recomputePricingAndPromotions(sale);

    await this.saleRepo.save(sale);

    return this.saleRepo.findDraftResponseById(sale.id);
  }

  async clearShippingAddress(saleId: string, userId: string): Promise<void> {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale)
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    if (sale.status !== 'DRAFT')
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    if (sale.userId !== userId) {
      throw new BusinessRuleViolationError(
        'SALE_UPDATE_FORBIDDEN',
        'SALE_UPDATE_FORBIDDEN',
      );
    }

    const previousShippingAddressId = sale.shippingAddressId;
    if (!previousShippingAddressId) {
      // A deleted customer address nulls the FK but keeps the draft's copy;
      // clearing must still drop that copy. No address id to announce.
      if (sale.shippingAddressSnapshot) {
        sale.setShippingAddress(null);
        await this.saleRepo.save(sale);
      }
      return;
    }

    sale.setShippingAddress(null);
    await this.saleRepo.save(sale);
    this.eventEmitter.emit(
      'sale.shipping-address.cleared',
      new SaleShippingAddressClearedEvent(
        sale.id,
        this.tenantPrisma.getTenantId() ?? '',
        userId,
        previousShippingAddressId,
      ),
    );
  }

  private async refreshShippingAddressSnapshot(sale: Sale): Promise<void> {
    sale.ensureDraft();
    if (!sale.shippingAddressId) {
      sale.captureShippingAddress(null);
      return;
    }
    const address = await this.tenantPrisma
      .getClient()
      .customerAddress.findUnique({
        where: {
          id: sale.shippingAddressId,
          tenantId: this.tenantPrisma.getTenantId(),
        },
      });
    if (!address) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_NOT_FOUND',
        'SHIPPING_ADDRESS_NOT_FOUND',
      );
    }
    if (address.customerId !== sale.customerId) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
        'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
      );
    }
    sale.captureShippingAddress(address);
  }

  async chargeDraft(
    saleId: string,
    actorId: string,
    dto: ChargeSaleDto,
    idempotencyKey: string,
  ) {
    const cashSessionId = dto.cashSessionId;
    // customer-credit / T3 (verify N1) — a lost lock race (deadlock victim)
    // rolled everything back: answer the retryable 409
    // CONCURRENT_UPDATE_CONFLICT instead of a 500.
    return mapDeadlockToConflict(() => {
      if (cashSessionId === undefined) {
        return this.executeChargeDraft(
          saleId,
          actorId,
          dto,
          idempotencyKey,
          undefined,
        );
      }

      // Cash-register closing / T4 — bound path. Open the ambient transaction
      // BEFORE the idempotency acquire so a rejected session fence (or any
      // later failure) rolls the freshly acquired idempotency row back with
      // the money writes; the nested `saleRepo.runInTransaction` joins it.
      // Acquire/replay still happens BEFORE the session assertion so a
      // completed same-key replay keeps working after the session is frozen.
      return this.tenantPrisma.runInTransaction(() =>
        this.executeChargeDraft(
          saleId,
          actorId,
          dto,
          idempotencyKey,
          cashSessionId,
        ),
      );
    });
  }

  private async executeChargeDraft(
    saleId: string,
    actorId: string,
    dto: ChargeSaleDto,
    idempotencyKey: string,
    cashSessionId: string | undefined,
  ) {
    // linked-customers / T13a (doc 76 §9.7) — a `sourceTenantId` equal to
    // this sucursal is dropped here (the legacy tender, hash included).
    const normalizedPayments = normalizeStoreCreditSources(
      normalizeChargeRequestPayments(dto),
      this.tenantPrisma.getTenantId(),
    );
    const hashPayments = sortPaymentsForHash(normalizedPayments);
    const crossTenantIds = crossSourceTenantIds(normalizedPayments);

    // pos-sale-delivery -- include the `delivery` flag in the
    // idempotency requestHash (ADR-4). `?? false` makes omitted /
    // `undefined` hash identically to explicit `false`; without the
    // normalization `JSON.stringify` would drop the `undefined` key
    // and a same-key retry with a flipped flag would silently
    // replay the stale non-delivery payload.
    //
    // Cash-register closing / T4 — `cashSessionId` participates ONLY when
    // present, so an omitted session keeps the exact legacy hash while a
    // session-bound key can never replay across sessions (session + actor
    // are both in the digest).
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          saleId,
          actorId,
          payments: hashPayments,
          dueDate: dto.dueDate ?? null,
          delivery: dto.delivery ?? false,
          ...(cashSessionId === undefined ? {} : { cashSessionId }),
        }),
      )
      .digest('hex');

    const idempotency = await this.saleRepo.acquireChargeIdempotency(
      saleId,
      idempotencyKey,
      requestHash,
    );
    if (idempotency.kind === 'replay') {
      return idempotency.payload as {
        saleId: string;
        folio: string;
        subtotalCents: number;
        discountCents: number;
        totalCents: number;
        paidCents: number;
        debtCents: number;
        changeDueCents: number;
        paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
        confirmedAt: string;
        shippingChargeCents?: number;
        deliveryMethod?: SaleDeliveryMethod;
        fulfillmentMode?: 'DELIVERY' | 'PICKUP';
        deliveryStatus?: 'PENDING';
        creditWarning?: CreditWarning;
        dueDateWarning?: DueDateWarning;
      };
    }
    if (idempotency.kind === 'conflict') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_CONFLICT',
        'IDEMPOTENCY_KEY_CONFLICT',
      );
    }
    if (idempotency.kind === 'in_flight') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_IN_FLIGHT',
        'IDEMPOTENCY_KEY_IN_FLIGHT',
      );
    }

    return this.saleRepo.runInTransaction(async () => {
      const tenantId = this.tenantPrisma.getTenantId();
      // Cash-register closing / T4 — session fence (tenant/owner/OPEN) and,
      // with it, the fail-closed missing-ledger guard. Runs before
      // `findByIdForUpdate`, i.e. before any sale lock or price/stock/folio
      // write. A replayed idempotency key returns above and never reaches
      // this fence.
      if (cashSessionId !== undefined) {
        await this.requireCashLedger().assertOpenSession(
          cashSessionId,
          actorId,
        );
      }
      // customer-credit / T3 (verify N1) — lock order customer → sale row.
      // A customer DELETE locks the customer, then its sales; the bot
      // checkout locks the customer before its sale. The charge used to lock
      // the sale row first and the customer later (credit check) and
      // deadlocked with the DELETE. Moving this one lock (instead of making
      // the DELETE lock sales first) keeps every other order unchanged:
      // customer → sale row → donor sales → products …
      // Whether the charge leaves debt is only known after the in-transaction
      // recompute (under the sale lock), so every charge of a draft WITH a
      // customer takes it (FOR NO KEY UPDATE: does not block the FK key-share
      // of unrelated sale writes; only same-customer charges/edits/DELETE
      // serialize). The id is read unlocked, so it is re-checked below.
      //
      // linked-customers / T13a (doc 76 §9.7) — store credit of another
      // sucursal: the group advisory keys and the customer rows (this
      // customer + the sources, sorted) BEFORE everything below (the sale
      // row included). Without such a part nothing changes here.
      const cross =
        crossTenantIds.length > 0
          ? await this.lockCrossStoreCredit(saleId, crossTenantIds)
          : null;
      const preLockedCustomerId = this.saleCredit
        ? await this.saleCredit.lockDraftCustomer(saleId)
        : null;
      const sale = await this.saleRepo.findByIdForUpdate(saleId);
      if (!sale) {
        throw new BusinessRuleViolationError(
          'SALE_NOT_FOUND',
          'SALE_NOT_FOUND',
        );
      }
      if (sale.userId !== actorId) {
        throw new BusinessRuleViolationError(
          'SALE_NOT_FOUND',
          'SALE_NOT_FOUND',
        );
      }
      if (sale.status !== 'DRAFT') {
        throw new BusinessRuleViolationError(
          'SALE_ALREADY_CONFIRMED',
          'SALE_ALREADY_CONFIRMED',
        );
      }
      // T13a — the refusals of the source lock answer only now (after the
      // sale's own 404 / 409), and the sources were locked for THIS customer.
      const crossSources = this.crossSourcesFor(cross, sale.customerId);
      // The draft's customer changed between the unlocked read and the sale
      // lock: locking the new customer now would invert the order again, so
      // abort (nothing written yet) with the retryable 409 — the client
      // re-sends the charge, which then locks the current customer first.
      // A customer cleared meanwhile needs no lock (no credit check).
      if (
        this.saleCredit &&
        sale.customerId &&
        sale.customerId !== preLockedCustomerId
      ) {
        throw new ConcurrentLockConflictError();
      }
      // move-user-customer / T7 (doc 80 §4.4, owner «No se le puede
      // vender») — a draft whose customer was moved to another sucursal is
      // not charged: 409 CUSTOMER_MOVED (the FE offers to change or remove
      // the customer). Read after the customer row lock above; the move
      // takes that row FOR UPDATE, so the two serialize.
      if (sale.customerId)
        await assertCustomerNotMoved(
          this.tenantPrisma.getClient(),
          sale.customerId,
          tenantId,
        );
      // pos-orders-shipping / T3 (contract §3.1, §3.3) — an order draft
      // («Pasar a pedido»): the legacy `delivery` flag conflicts with its
      // method; customer, selection and quote expiry are checked before any
      // price/stock/folio/payment write (a failure rolls the transaction
      // back; no SUCCEEDED idempotency slot).
      let order: PreparedOrderCharge | null = null;
      if (sale.deliveryMethod !== null) {
        if (dto.delivery === true) {
          throw shippingHttpError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'DELIVERY_FLAG_CONFLICT',
            'The draft already has a delivery method; do not send delivery:true',
          );
        }
        order = await this.requireOrderChargeGuard().prepare(sale, this.now());
      }

      // Capture the live delivery facts inside the confirmation transaction.
      await this.refreshShippingAddressSnapshot(sale);

      // pos-sale-delivery -- POS cashier delivery flag. Placed
      // immediately after the DRAFT lifecycle guard and BEFORE
      // any recompute / pricing / stock / folio side effect so
      // a guarded failure (missing `shippingAddressId`) cannot
      // leave partial state in those tables. `markForDelivery()`
      // itself throws `SHIPPING_ADDRESS_REQUIRED_FOR_DELIVERY`
      // (HTTP 422) when the address is null; when omitted /
      // `false` the aggregate's seeded `'DELIVERED'` is unchanged.
      if (dto.delivery === true) {
        sale.markForDelivery();
      }

      // zero-price-lines / S6 — lines nothing prices are collected and
      // reported together AFTER the per-line price check (a genuine price
      // change still answers 409 first, so the refetch shows fresh prices)
      // and BEFORE the zero-total gate.
      const unpricedLines: SaleItem[] = [];
      for (const item of sale.items) {
        if (item.priceSource === 'custom') continue;
        // zero-price-lines / S4 (verify M1, M2) — a gift is already approved
        // at $0.00: it never becomes an unpriced line and skips the price
        // comparison (its `prePriceCentsBeforeDiscount` is the reference
        // price it was gifted at, kept on purpose; a later list or catalog
        // change must not answer an endless 409 PRICE_OUT_OF_DATE).
        if (item.isGift()) continue;

        // bulk-selling / T2 (S5) — a presentation line is validated against
        // its current price per pack (a removed presentation keeps its price).
        if (item.isPresentationLine() && item.presentationId === null) continue;
        const currentCents = item.isPresentationLine()
          ? await this.presentationLinePrice(item, sale)
          : await this.resolveChargeValidationPrice(item, sale);
        if (currentCents === null) {
          unpricedLines.push(item);
          continue;
        }

        const expectedBaseCents =
          item.prePriceCentsBeforeDiscount ?? item.unitPriceCents;
        if (currentCents !== expectedBaseCents) {
          throw new BusinessRuleViolationError(
            'PRICE_OUT_OF_DATE',
            'PRICE_OUT_OF_DATE',
          );
        }
      }
      const unpricedLineApprovals = await this.gateUnpricedLines(
        sale,
        unpricedLines,
        dto,
      );

      // Work Unit 5 — re-run the same engine call `addItem/qty/remove/assign`
      // already use, INSIDE the charge tx. A qty change between the last draft
      // recompute and the charge attempt can flip eligibility (date rollover,
      // customer change, etc.); the charge recompute is authoritative so the
      // charged totalCents / discountCents reflect the current state, not
      // whatever was last persisted. Reads go through the tenant+tx-scoped
      // prisma client because we are inside `runInTransaction`.
      //
      // pca-2c2 — snapshot pre-recompute applied ids (line + order) BEFORE
      // the engine runs; the recompute may strip capacity-excluded winners.
      const preRecomputeAppliedIds = sortUniquePromotionIds([
        ...sale.items
          .map((item) => item.promotionId)
          .filter((id): id is string => id != null && id !== ''),
        ...(sale.appliedOrderPromotion?.promotionId
          ? [sale.appliedOrderPromotion.promotionId]
          : []),
      ]);
      // audit-fixes D18 — the line saving of every applied promotion before
      // the recompute, so a promotion the charge recompute caps harder than
      // the preview the cashier saw is caught below.
      const preRecomputeSavings = promotionLineSavings(sale);
      const {
        promotionCapacityDemands,
        capacityExcludedPromotionIds,
        cappedPromotionIds,
      } = await this.recomputePricingAndPromotions(sale);

      // pca-2c2 — a stale preview must not silently charge: intersect the
      // excluded ids with the snapshot the cashier committed.
      const excludedSet = new Set(capacityExcludedPromotionIds);
      const staleIntersection = preRecomputeAppliedIds.filter((id) =>
        excludedSet.has(id),
      );
      // audit-fixes D18 — same rule for a partial application: a capped
      // promotion that now saves LESS than in the committed preview.
      const postRecomputeSavings = promotionLineSavings(sale);
      const staleCapped = sortUniquePromotionIds(
        (cappedPromotionIds ?? []).filter(
          (id) =>
            (postRecomputeSavings.get(id) ?? 0) <
            (preRecomputeSavings.get(id) ?? 0),
        ),
      );
      if (staleIntersection.length > 0 || staleCapped.length > 0) {
        throw new BusinessRuleViolationError(
          'Promotion capacity changed during charge — re-quote required',
          'PROMO_CAPACITY_RE_QUOTE',
          {
            appliedPromotionIds: preRecomputeAppliedIds,
            excludedPromotionIds: staleIntersection,
            ...(staleCapped.length > 0
              ? { cappedPromotionIds: staleCapped }
              : {}),
          },
        );
      }

      // Work Unit 5 — inline totals use the SAME helper the draft preview
      // uses (`sale.previewTotals()`, Unit 3). This is the single source of
      // truth for `subtotalCents / discountCents / totalCents` on BOTH paths,
      // so the charged total can NEVER drift from the draft preview (C2).
      //   subtotalCents = Σ(unitPrice·qty)
      //   orderDiscountCents = appliedOrderPromotion?.discountAmountCents ?? 0
      //   totalCents = max(0, subtotalCents − orderDiscountCents)
      //   discountCents = min(subtotalCents, orderDiscountCents)
      const {
        subtotalCents,
        discountCents,
        totalCents: merchandiseTotalCents,
      } = sale.previewTotals();

      // pos-orders-shipping / T3 — the order quote must still match the draft
      // as charged (recomputed lines, refreshed address); the order total is
      // the bot formula: merchandise + shipping charge.
      if (order) {
        await this.requireOrderChargeGuard().assertFresh(order, sale);
      }
      const shippingChargeCents = order?.shippingChargeCents ?? 0;
      const totalCents = merchandiseTotalCents + shippingChargeCents;
      // Signed 32-bit cents columns (T3 verify D4: 422 TOTAL_OUT_OF_RANGE).
      if (!Number.isSafeInteger(totalCents) || totalCents > 2_147_483_647) {
        throw new BusinessRuleViolationError(
          'TOTAL_OUT_OF_RANGE',
          'TOTAL_OUT_OF_RANGE',
        );
      }

      // audit-fixes D9 / VENTAS-06 — «Bloquearlo, salvo con autorización de
      // gerente». Before the stock lock, capacity claim, folio and every
      // money write, so a refusal leaves the draft untouched.
      // owner decision 2026-12-09 (#1) — a $0.00 total made ONLY of $0 lines
      // that already carry their own approval (gifts approved with a PIN,
      // unpriced lines approved above in `unpricedLineApprovals`) needs no
      // second, sale-level approval; any other cause still does.
      const zeroTotalApproval =
        totalCents === 0 && !zeroTotalCoveredByLineApprovals(sale)
          ? await this.gateZeroTotalCharge(dto)
          : null;

      const tenderedCents = normalizedPayments.reduce(
        (acc, payment) => acc + payment.amountCents,
        0,
      );
      const hasCash = normalizedPayments.some(
        (payment) => payment.method === 'cash',
      );
      const hasCreditMethod = normalizedPayments.some(
        (payment) => payment.method === 'credit',
      );

      if (hasCreditMethod && normalizedPayments.length > 1) {
        chargeValidationError('INVALID_CREDIT_CHARGE');
      }

      if (hasCreditMethod && tenderedCents !== 0) {
        chargeValidationError('INVALID_CREDIT_CHARGE');
      }

      // bot-sale-cancel / T4 (S11, doc 74 §8.4) — the fixed store credit
      // tender: only with a customer, never above the total (it never gives
      // change). The balance is checked (and debited) under the customer
      // lock below, before any stock, folio or money write.
      const storeCreditCents = normalizedPayments.reduce(
        (acc, payment) =>
          payment.method === 'store_credit' ? acc + payment.amountCents : acc,
        0,
      );
      if (storeCreditCents > 0 && !sale.customerId) {
        throw storeCreditCustomerRequired();
      }
      if (storeCreditCents > totalCents) {
        throw new BusinessRuleViolationError(
          'STORE_CREDIT_EXCEEDS_TOTAL',
          'STORE_CREDIT_EXCEEDS_TOTAL',
          { totalCents, details: { totalCents } },
        );
      }

      if (!hasCash && tenderedCents > totalCents) {
        chargeValidationError('PAYMENT_AMOUNT_INVALID');
      }

      // customer-collection / T1 (S1) — owner rule «Rechazar si el cambio
      // supera el efectivo»: change (tendered − total) may never exceed the
      // cash tendered, i.e. the non-cash tenders may not exceed the total.
      // The no-cash overpay keeps PAYMENT_AMOUNT_INVALID above. Runs before
      // the stock lock, capacity claim, folio and every money write.
      const cashTenderedCents = normalizedPayments.reduce(
        (acc, payment) =>
          payment.method === 'cash' ? acc + payment.amountCents : acc,
        0,
      );
      if (hasCash && tenderedCents - cashTenderedCents > totalCents) {
        chargeValidationError('CHANGE_EXCEEDS_CASH_TENDERED');
      }

      if (tenderedCents < 0) {
        chargeValidationError('PAYMENT_AMOUNT_INVALID');
      }

      if (tenderedCents < totalCents && !sale.customerId) {
        chargeValidationError('CUSTOMER_REQUIRED_FOR_CREDIT');
      }

      if (
        !hasCreditMethod &&
        tenderedCents < totalCents &&
        tenderedCents <= 0 &&
        normalizedPayments.length > 0
      ) {
        chargeValidationError('PAYMENT_AMOUNT_INVALID');
      }

      // audit-fixes VENTAS-04 — a partial card / transfer tender with a
      // customer is a sale with debt, exactly like a partial cash tender
      // (the customer check above still applies). The former «cash only»
      // PAYMENT_AMOUNT_INSUFFICIENT rule is gone.

      const paidCents = Math.min(tenderedCents, totalCents);
      const debtCents = totalCents - paidCents;
      const paymentStatus =
        paidCents === totalCents
          ? 'PAID'
          : paidCents === 0
            ? 'CREDIT'
            : 'PARTIAL';
      const changeDueCents =
        hasCash && paymentStatus === 'PAID' ? tenderedCents - totalCents : 0;

      // customer-credit / T1 (S4) — a charge that leaves debt locks the
      // customer row (already held since T3: customer → sale row → donor
      // sales → products …; re-locking is a no-op), sums
      // the open debt and applies the branch policies. A refusal (or a bad
      // PIN) throws here, before any stock, folio or money write.
      const credit =
        debtCents > 0 && sale.customerId
          ? await this.checkChargeCredit(sale.customerId, debtCents, dto)
          : null;

      // bot-sale-cancel / T4 (S11) — the store credit part is debited here,
      // in the charge transaction, under the customer row lock (taken first
      // by `lockDraftCustomer`; re-locking is a no-op): 422
      // STORE_CREDIT_INSUFFICIENT {availableCents} above the balance, before
      // any stock, folio or money write.
      //
      // linked-customers / T13a — only the OWN-sucursal parts here (the same
      // sum as before when no part names another sucursal); the parts of
      // other sucursales are checked against their locked balances now (422
      // STORE_CREDIT_INSUFFICIENT {tenantId, availableCents}) and debited
      // after the payment rows exist (their USE rows reference them).
      const ownStoreCreditCents = crossSources
        ? normalizedPayments.reduce(
            (acc, payment) =>
              payment.method === 'store_credit' && !isCrossStoreCredit(payment)
                ? acc + payment.amountCents
                : acc,
            0,
          )
        : storeCreditCents;
      if (ownStoreCreditCents > 0 && sale.customerId) {
        await applyStoreCreditMovement(
          this.tenantPrisma.getClient(),
          tenantId,
          {
            customerId: sale.customerId,
            type: 'SALE_DEBIT',
            amountCents: -ownStoreCreditCents,
            saleId,
            byUserId: actorId,
          },
        );
      }
      if (crossSources) {
        assertSourcesCover(
          normalizedPayments.flatMap((payment) =>
            isCrossStoreCredit(payment)
              ? [
                  {
                    sourceTenantId: payment.sourceTenantId!,
                    amountCents: payment.amountCents,
                  },
                ]
              : [],
          ),
          crossSources,
        );
      }

      // Custom Payment Methods (custom-payment-methods / WU2 — D5/D8):
      // resolve each non-credit entry via `IPaymentMethodResolver` and
      // attach `metadataJson.catalog` to the canonical row. Reviewer mode
      // is unreachable here (this is `chargeDraft`, not `addPayment`) so
      // only the owner path runs. Reviewer / bot path is untouched.
      const canonicalPayments = await toCanonicalChargePayments(
        normalizedPayments,
        this.paymentMethodResolver,
        tenantId,
      );

      // reserved-stock / T2 (S6) — a manager approval to sell reserved stock
      // (ALLOW_WITH_PIN): the candidate donor sales are locked here, after
      // this sale's row and BEFORE the stock (sale rows → products → lots →
      // variants → backorders). The PIN is checked only if the charge needs it.
      const reservedStockOverride = await this.prepareReservedStockOverride(
        sale,
        actorId,
        dto,
      );

      // restock-backorder / T6 — stock first, then promotion capacity: the
      // order of the bot confirmation and of the cancellation (reverse stock →
      // restore capacity), so a POS charge cannot deadlock with either.
      await this.requireSaleStock().lockStock(
        sale.items.map((item) => item.productId),
      );

      // pca-2c2 — claim (after the T6 stock lock, before the stock charge,
      // persist and outbox); a race rolls back the tx.
      await this.promotionUsageRepo.claimForSale(
        sale.id,
        promotionCapacityDemands,
      );

      // reserved-stock / T1 (S2, S8) — a sale delivered later (an order, or
      // the legacy delivery flag) under an AT_DELIVERY branch reserves its
      // units; the mode is captured on the sale below.
      const deferred = (order ? 'PENDING' : sale.deliveryStatus) === 'PENDING';

      // O1 / T4 — FEFO charge through the stock journal, in this same
      // transaction. The low-stock `stock.low.detected` outbox rows are
      // written by `SaleStockService` with the same edge gate as before.
      const chargeMovements = await this.requireSaleStock().charge({
        saleId: sale.id,
        // bulk-selling / T2 — base units drawn (grams; packs × base).
        items: sale.items.map((item) => ({
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.stockQuantity,
        })),
        actor: { kind: 'user', userId: actorId },
        // restock-backorder / T5b — the counter charge explains a shortage
        // covered by backorder reservations (STOCK_RESERVED_FOR_BACKORDER).
        reservedAware: true,
        ...(deferred ? { deferred: true } : {}),
        ...(reservedStockOverride ? { override: reservedStockOverride } : {}),
      });
      const stockMode = stockModeOf(chargeMovements);

      const confirmedAt = new Date();
      const folio = await this.saleRepo.allocateNextFolio(confirmedAt);
      const dueDate = resolveDueDate(
        dto.dueDate,
        confirmedAt,
        paymentStatus,
        credit?.creditDays,
      );
      if (dueDate !== null) {
        sale.setDueDate(dueDate);
      }
      // customer-credit / T1 (S5) — an explicit date past the effective term
      // is kept (cashier flexibility) and answered with a warning.
      const dueDateNotice: DueDateWarning | null =
        dto.dueDate && credit && paymentStatus !== 'PAID'
          ? dueDateWarning(
              new Date(dto.dueDate),
              confirmedAt,
              credit.creditDays,
            )
          : null;
      const createdPayments = await this.saleRepo.persistChargeConfirmation({
        saleId,
        userId: actorId,
        payments: canonicalPayments,
        subtotalCents,
        discountCents,
        totalCents,
        paidCents,
        debtCents,
        changeDueCents,
        paymentStatus,
        // Forward draft-level associations explicitly so the confirmation
        // preserves them. Passing `null` for "Público en General" is the
        // intentional empty-customer case, not the destructive default.
        customerId: sale.customerId,
        shippingAddressSnapshot: sale.shippingAddressSnapshot,
        sellerUserId: sale.sellerUserId,
        dueDate: sale.dueDate,
        confirmedAt,
        folio,
        // pos-sale-delivery -- ADR-2 explicit pass-through so the
        // persisted `deliveryStatus` reaches `PENDING` when the
        // cashier flagged the draft, and so today's `'DELIVERED'`
        // default survives when the flag is omitted / `false`.
        // Read from the aggregate (not re-derived from `dto.delivery`)
        // so the aggregate is the single source of truth and the
        // conditional-write rule of the prisma repo (`only write
        // explicitly-provided fields`) never silently inherits a
        // stale `'DELIVERED'` on a flagged charge.
        deliveryStatus: order ? 'PENDING' : sale.deliveryStatus,
        // Only an AT_DELIVERY charge writes it (the column defaults AT_SALE).
        ...(stockMode === 'AT_DELIVERY' ? { stockMode } : {}),
        // pos-orders-shipping / T3 — the order's shipping charge, backed by
        // its POS quote record (the sales CHECKs), and its fulfillment mode.
        ...(order
          ? {
              shippingChargeCents: order.shippingChargeCents,
              fulfillmentMode: order.fulfillmentMode,
              ...(order.shippingQuoteRecordId
                ? { shippingQuoteRecordId: order.shippingQuoteRecordId }
                : {}),
            }
          : {}),
        // Work Unit 5 — W1 fix: the charge-time recompute may have changed
        // per-line state (promotionId / discountAmountCents / unitPriceCents)
        // since the last `save`. Persist the recomputed SaleItem rows in the
        // same tx so the audit log and the charged total stay consistent.
        items: sale.items,
        // Work Unit 5 — C2 audit: the charge-time recompute may also have
        // set / cleared / kept the applied ORDER_DISCOUNT snapshot. Passing
        // it explicitly lets the repo upsert or delete the row accordingly
        // (W1 + C2).
        appliedOrderPromotion: sale.appliedOrderPromotion,
      });

      // linked-customers / T13a — each part of another sucursal: SALE_DEBIT
      // in its ledger, its payment row's source, the USE row (same
      // transaction). `createdPayments` keeps the canonical order, which is
      // `normalizedPayments` without `credit` (never combined with others).
      if (crossSources) {
        const persisted = normalizedPayments.filter(
          (payment) => payment.method !== 'credit',
        );
        for (const [index, payment] of persisted.entries()) {
          if (!isCrossStoreCredit(payment)) continue;
          await useCrossStoreCredit(this.tenantPrisma.getClient(), {
            saleTenantId: tenantId,
            source: sourceOf(crossSources, payment.sourceTenantId!),
            amountCents: payment.amountCents,
            saleId,
            salePaymentId: createdPayments[index].paymentId,
            byUserId: actorId,
          });
        }
      }

      // Cash-register closing / T4 — record the initial tender + change in
      // the SAME transaction as the SalePayment rows. Payments keep the
      // canonical input order and their resolved catalog snapshots, and the
      // sale-level `changeDueCents` is recorded exactly once, here.
      if (cashSessionId !== undefined) {
        await this.requireCashLedger().recordPayments({
          sessionId: cashSessionId,
          actorId,
          saleId,
          // bot-sale-cancel / T4 — store credit is never money of the
          // session (no cash, no channel): it stays out of the cash ledger.
          payments: createdPayments.flatMap((payment, index) =>
            payment.method === 'store_credit'
              ? []
              : [
                  {
                    paymentId: payment.paymentId,
                    method: payment.method,
                    amountCents: payment.amountCents,
                    metadataJson: canonicalPayments[index]?.metadataJson,
                  },
                ],
          ),
          changeDueCents,
          occurredAt: confirmedAt,
        });
      }

      // audit-fixes D9 — who approved the $0.00 sale and why, committed with
      // the confirmation (same ambient transaction).
      if (zeroTotalApproval) {
        await this.outboxWriter.publish(
          this.tenantPrisma.getClient(),
          tenantId,
          'Sale',
          saleId,
          'sale.zero_total_approved',
          {
            saleId,
            tenantId,
            folio,
            actorId,
            approverUserId: zeroTotalApproval.approverUserId,
            reason: zeroTotalApproval.reason,
            approvedAt: confirmedAt.toISOString(),
          },
        );
        // audit-fixes D9 (W3b2) — the same approval as a first-class row of
        // the manual price audit (sale-level: no line), in the SAME ambient
        // transaction as the confirmation. before = the lines' prices before
        // any discount or promotion, after = 0.
        await this.tenantPrisma.getClient().saleManualPriceAudit.create({
          data: {
            tenantId,
            saleId,
            saleItemId: null,
            kind: 'ZERO_TOTAL',
            actorUserId: actorId,
            approverUserId: zeroTotalApproval.approverUserId,
            reason: zeroTotalApproval.reason,
            beforeUnitPriceCents: grossLinesCents(sale),
            afterUnitPriceCents: 0,
            referencePriceCents: null,
            reductionPercent: null,
            thresholdPercent: null,
            approvalRequired: true,
          },
        });
      }

      // customer-credit / T1 (S4) — who approved the credit override and the
      // numbers checked under the customer lock, with the confirmation.
      if (credit?.override) {
        await this.tenantPrisma.getClient().saleCreditOverride.create({
          data: {
            tenantId,
            saleId,
            ...credit.override,
            actorUserId: actorId,
          },
        });
      }

      // zero-price-lines / S3 — one audit row per approved unpriced line, in
      // the SAME ambient transaction as the confirmation (the line flag rode
      // `items` above).
      if (unpricedLineApprovals.length > 0) {
        await this.tenantPrisma.getClient().saleManualPriceAudit.createMany({
          data: unpricedLineApprovals.map((approval) => ({
            tenantId,
            saleId,
            saleItemId: approval.itemId,
            kind: 'UNPRICED_LINE_ZERO' as const,
            actorUserId: actorId,
            approverUserId: approval.approverUserId,
            reason: approval.reason,
            beforeUnitPriceCents: approval.beforeUnitPriceCents,
            afterUnitPriceCents: 0,
            referencePriceCents: null,
            reductionPercent: null,
            thresholdPercent: null,
            approvalRequired: true,
          })),
        });
      }

      await this.publishSaleConfirmedEvent({
        saleId,
        tenantId,
        actorId,
        folio,
        ...(order ? { subtotalCents, discountCents, shippingChargeCents } : {}),
        totalCents,
        paidCents,
        debtCents,
        paymentStatus,
        confirmedAt,
      });

      await this.publishPaymentReceivedEvents({
        saleId,
        tenantId,
        actorId,
        payments: createdPayments,
        paidCents,
        debtCents,
        occurredAt: confirmedAt,
      });

      if (debtCents === 0) {
        await this.publishSaleFullyPaidEvent({
          saleId,
          tenantId,
          folio,
          totalCents,
          paidAt: confirmedAt,
        });
      }

      const payload = {
        saleId,
        folio,
        subtotalCents,
        discountCents,
        totalCents,
        paidCents,
        debtCents,
        changeDueCents,
        paymentStatus,
        confirmedAt: confirmedAt.toISOString(),
        // pos-orders-shipping / T3 — additive, orders only (plain drafts keep
        // the exact legacy shape).
        ...(order
          ? {
              shippingChargeCents,
              deliveryMethod: order.deliveryMethod,
              fulfillmentMode: order.fulfillmentMode,
              deliveryStatus: 'PENDING' as const,
            }
          : {}),
        // customer-credit / T1 (S4, S5) — additive, only when they apply.
        ...(credit?.warning ? { creditWarning: credit.warning } : {}),
        ...(dueDateNotice ? { dueDateWarning: dueDateNotice } : {}),
      };

      await this.saleRepo.markChargeIdempotencySucceeded(
        idempotency.token,
        saleId,
        payload,
      );

      return payload;
    });
  }

  /**
   * zero-price-lines / S6 — a non-custom line nothing prices (variant and
   * parent unpriced in every applicable list, see
   * `resolveChargeValidationPrice`) cannot be charged:
   * 422 LINE_PRICE_MISSING { items: [{ itemId, productName, variantName }] },
   * every such line of the draft, in draft order. Runs inside the charge
   * transaction before the zero-total gate and before any stock, folio or
   * money write, so a refusal leaves the draft untouched.
   *
   * zero-price-lines / S3 — `dto.unpricedLineApprovals` lets such a line be
   * charged at $0.00, one manager approval per line. Order (no PIN is
   * checked unless the charge can pass this gate):
   *   1. an entry for a line that is not in the draft (ITEM_NOT_FOUND) or
   *      that has a price (LINE_HAS_PRICE: priced, custom or gifted) →
   *      422 UNPRICED_LINE_APPROVAL_NOT_APPLICABLE { items: [{itemId, cause}] };
   *   2. unpriced lines without an entry → LINE_PRICE_MISSING listing only
   *      them;
   *   3. each distinct `{approverUserId, pin}` is verified once by the
   *      MANAGER_APPROVAL port (membership + validate:PriceOverride + PIN with
   *      lockout; its errors pass through unchanged);
   *   4. each approved line gets the `unpriced_approved` flag and is forced
   *      to $0.00 with any discount cleared (verify M1: the approval is for
   *      $0.00, whatever price the line still carried); the recompute that
   *      follows keeps it there. The caller writes the UNPRICED_LINE_ZERO
   *      audit rows (before = the line's unit price before the approval,
   *      after = 0) after the confirmation.
   * Gifts never reach this gate (the charge loop skips them).
   * The zero-total gate runs afterwards, except when every line is a gift
   * or an approved unpriced line (owner decision 2026-12-09).
   */
  private async gateUnpricedLines(
    sale: Sale,
    lines: readonly SaleItem[],
    dto: ChargeSaleDto,
  ): Promise<
    Array<{
      itemId: string;
      approverUserId: string;
      reason: string | null;
      beforeUnitPriceCents: number;
    }>
  > {
    const approvals = dto.unpricedLineApprovals ?? [];
    const unpricedIds = new Set(lines.map((line) => line.id));
    const notApplicable = approvals.flatMap((entry) => {
      if (unpricedIds.has(entry.itemId)) return [];
      const inDraft = sale.items.some((item) => item.id === entry.itemId);
      return [
        {
          itemId: entry.itemId,
          cause: inDraft ? 'LINE_HAS_PRICE' : 'ITEM_NOT_FOUND',
        },
      ];
    });
    if (notApplicable.length > 0) {
      throw new BusinessRuleViolationError(
        'UNPRICED_LINE_APPROVAL_NOT_APPLICABLE',
        'UNPRICED_LINE_APPROVAL_NOT_APPLICABLE',
        { items: notApplicable },
      );
    }

    const approvedIds = new Set(approvals.map((entry) => entry.itemId));
    const missing = lines.filter((line) => !approvedIds.has(line.id));
    if (missing.length > 0) {
      throw new BusinessRuleViolationError(
        'LINE_PRICE_MISSING',
        'LINE_PRICE_MISSING',
        {
          items: missing.map((line) => ({
            itemId: line.id,
            productName: line.productName,
            variantName: line.variantName,
          })),
        },
      );
    }
    if (approvals.length === 0) return [];

    const managerApproval = this.requireManagerApproval();
    const tenantId = this.tenantPrisma.getTenantId();
    const verified = new Set<string>();
    for (const entry of approvals) {
      const pair = JSON.stringify([
        entry.approval.approverUserId,
        entry.approval.pin,
      ]);
      if (verified.has(pair)) continue;
      // fix/charge-approval-target — a failure names the line (and every
      // line sharing these credentials, verified once).
      const lineIds = approvals
        .filter(
          (other) =>
            other.approval.approverUserId === entry.approval.approverUserId &&
            other.approval.pin === entry.approval.pin,
        )
        .map((other) => other.itemId);
      await withApprovalTarget(
        { approvalTarget: 'LINE', lineId: entry.itemId, lineIds },
        () =>
          managerApproval.verify({
            tenantId,
            approverUserId: entry.approval.approverUserId,
            pin: entry.approval.pin,
          }),
      );
      verified.add(pair);
    }

    const names = await this.approverNames(
      approvals.map((entry) => entry.approval.approverUserId),
    );
    return approvals.map((entry) => {
      const reason = entry.reason?.trim() ? entry.reason.trim() : null;
      const approverUserId = entry.approval.approverUserId;
      const line = sale.items.find((item) => item.id === entry.itemId)!;
      const beforeUnitPriceCents = line.unitPriceCents;
      line.markUnpricedApproved({
        approverUserId,
        approverName: approverNameSnapshot(names, approverUserId),
        reason,
      });
      return {
        itemId: entry.itemId,
        approverUserId,
        reason,
        beforeUnitPriceCents,
      };
    });
  }

  /** zero-price-lines / T2 — fail closed when the approval port is absent. */
  /**
   * reserved-stock / T2 (S6) — the override handle of a counter charge that
   * carries `reservedStockApproval` under an ALLOW_WITH_PIN branch: locks the
   * candidate donors (deferred sales holding units of the cart) and defers
   * the PIN check to the moment the charge really takes their units. null =
   * no approval sent, or the branch BLOCKs (the approval is ignored).
   */
  private async prepareReservedStockOverride(
    sale: Sale,
    actorId: string,
    dto: ChargeSaleDto,
  ): Promise<ReservedStockOverride | null> {
    const approval = dto.reservedStockApproval;
    if (!approval) return null;
    const stock = this.requireSaleStock();
    if ((await stock.reservedStockPolicy()) !== 'ALLOW_WITH_PIN') return null;
    const tenantId = this.tenantPrisma.getTenantId();
    const donorSaleIds = await stock.lockOverrideDonors(
      sale.id,
      sale.items.map((item) => item.productId),
    );
    return {
      donorSaleIds,
      actorUserId: actorId,
      approverUserId: approval.approverUserId,
      verify: () =>
        withApprovalTarget({ approvalTarget: 'RESERVED_STOCK' }, () =>
          this.requireManagerApproval().verify({
            tenantId,
            approverUserId: approval.approverUserId,
            pin: approval.pin,
            purpose: 'RESERVED_STOCK',
          }),
        ),
    };
  }

  /**
   * customer-credit / T1 (S4) — `SaleCreditService.lockForCharge` locks the
   * customer row and reads its override, open / overdue debt and the branch
   * settings; `evaluateCreditCharge` decides. Under ALLOW_WITH_PIN the
   * `creditApproval` is verified (purpose CREDIT_LIMIT); its errors pass
   * through unchanged. Runs inside the charge transaction. null = no credit
   * collaborator wired (direct unit constructors): legacy behaviour.
   */
  private async checkChargeCredit(
    customerId: string,
    debtCents: number,
    dto: ChargeSaleDto,
  ): Promise<ChargeCreditOutcome | null> {
    if (!this.saleCredit) return null;
    const snapshot = await this.saleCredit.lockForCharge(
      customerId,
      overdueCutoff(this.now(), this.businessTimeZone()),
    );
    const input = { ...snapshot, requestedCents: debtCents };
    const decision = evaluateCreditCharge(input);

    let override: ChargeCreditOutcome['override'] = null;
    if (decision.pinReasons.length > 0) {
      const approval = dto.creditApproval;
      if (!approval) throw creditPinRequired(decision.pinReasons, input);
      await withApprovalTarget({ approvalTarget: 'CREDIT_LIMIT' }, () =>
        this.requireManagerApproval().verify({
          tenantId: this.tenantPrisma.getTenantId(),
          approverUserId: approval.approverUserId,
          pin: approval.pin,
          purpose: 'CREDIT_LIMIT',
        }),
      );
      override = {
        customerId,
        overLimit: decision.pinReasons.includes('OVER_LIMIT'),
        overdue: decision.pinReasons.includes('OVERDUE'),
        limitCents: snapshot.credit.limitCents,
        openDebtCents: snapshot.openDebtCents,
        requestedCents: debtCents,
        overdueDebtCents: snapshot.overdueDebtCents,
        approverUserId: approval.approverUserId,
      };
    }
    return {
      creditDays: snapshot.credit.days,
      warning: decision.warning,
      override,
    };
  }

  private requireManagerApproval(): ManagerApprovalPort {
    if (!this.managerApproval) {
      throw new BusinessRuleViolationError(
        'MANAGER_APPROVAL_UNAVAILABLE',
        'MANAGER_APPROVAL_UNAVAILABLE',
      );
    }
    return this.managerApproval;
  }

  /**
   * zero-price-lines / T2 — approver display names (snapshot on the line);
   * see `approverNameSnapshot` for the never-empty fallback.
   */
  private async approverNames(
    userIds: readonly string[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return new Map();
    const users = await this.tenantPrisma.getClient().user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(users.map((user) => [user.id, user.name] as const));
  }

  /**
   * audit-fixes D9 / VENTAS-06 — a $0.00 charge needs a manager approval:
   * no `approval` → ZERO_TOTAL_APPROVAL_REQUIRED; no `reason` →
   * APPROVAL_REASON_REQUIRED (before any PIN, so no attempt is burnt); then
   * the MANAGER_APPROVAL port verifies the approver (active member holding
   * `validate:PriceOverride`, PIN with lockout). The sucursal threshold does
   * not apply: $0.00 is always gated. Fails closed when the port is absent.
   *
   * owner decision 2026-12-09 (#1) — NOT called when every line is a $0
   * line already approved on its own (gift / approved unpriced line, see
   * `zeroTotalCoveredByLineApprovals`); `approval` / `reason` are then
   * ignored exactly like on a total > 0 (no PIN check, no ZERO_TOTAL row).
   */
  private async gateZeroTotalCharge(
    dto: ChargeSaleDto,
  ): Promise<{ approverUserId: string; reason: string }> {
    if (!dto.approval) {
      throw new BusinessRuleViolationError(
        'ZERO_TOTAL_APPROVAL_REQUIRED',
        'ZERO_TOTAL_APPROVAL_REQUIRED',
        { totalCents: 0 },
      );
    }
    const reason = dto.reason?.trim() ?? '';
    if (reason === '') throw new ApprovalReasonRequiredError();
    if (!this.managerApproval) {
      throw new BusinessRuleViolationError(
        'MANAGER_APPROVAL_UNAVAILABLE',
        'MANAGER_APPROVAL_UNAVAILABLE',
      );
    }
    const managerApproval = this.managerApproval;
    const approval = dto.approval;
    await withApprovalTarget({ approvalTarget: 'ZERO_TOTAL' }, () =>
      managerApproval.verify({
        tenantId: this.tenantPrisma.getTenantId(),
        approverUserId: approval.approverUserId,
        pin: approval.pin,
      }),
    );
    return { approverUserId: approval.approverUserId, reason };
  }

  async cancelSale(
    saleId: string,
    actorId: string,
    dto: CancelSaleDto,
    options: { canEditDeductions?: boolean } = {},
  ): Promise<CancelSaleResult> {
    // bot-sale-cancel / T3 (S10, doc 74 §3) — refused before anything
    // (STORE_CREDIT until T4, a bad CLABE): no idempotency slot is taken.
    const refundDestination = dto.refundDestination
      ? normalizeRefundDestination(dto.refundDestination)
      : null;
    const idempotencyKey = `sale:cancel:${saleId}`;
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ saleId, actorId, reason: dto.reason }))
      .digest('hex');

    // pos-orders-shipping / T6 (§4.5) — before the idempotency slot, so a
    // refusal never leaves the sale's fixed cancel key behind.
    await this.saleCancelShipmentGuard?.assertNoActiveShipment(saleId);

    const idempotency = await this.saleRepo.acquireCancellationIdempotency(
      saleId,
      idempotencyKey,
      requestHash,
    );
    if (idempotency.kind === 'replay') {
      return idempotency.payload as CancelSaleResult;
    }
    if (idempotency.kind === 'conflict') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_CONFLICT',
        'IDEMPOTENCY_KEY_CONFLICT',
      );
    }
    if (idempotency.kind === 'in_flight') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_IN_FLIGHT',
        'IDEMPOTENCY_KEY_IN_FLIGHT',
      );
    }

    try {
      return await this.cancelLocked(
        saleId,
        actorId,
        dto,
        options.canEditDeductions === true,
        idempotency.token,
        refundDestination,
      );
    } catch (error) {
      // T6 — a label bought between the pre-check and the lock: the
      // transaction rolled back; release the slot (the sale's cancel key is
      // fixed) so it can be cancelled once the label is cancelled.
      // bot-sale-cancel / T2 — a refused deduction list (403 / 400 / 422)
      // rolls back the same way: the corrected retry must run.
      const deductionRefused = error instanceof RefundDeductionError;
      // bot-sale-cancel / T4 — a STORE_CREDIT destination on a sale without
      // customer: the corrected retry must run too.
      const storeCreditRefused =
        error instanceof BusinessRuleViolationError &&
        error.code === 'STORE_CREDIT_CUSTOMER_REQUIRED';
      // linked-customers / T13a — a lost lock race (retryable 409) rolled
      // everything back: the retry must run, not answer IN_FLIGHT.
      const lockRaceLost = error instanceof ConcurrentLockConflictError;
      if (
        isShipmentActiveError(error) ||
        deductionRefused ||
        storeCreditRefused ||
        lockRaceLost
      ) {
        await this.tenantPrisma.getClient().saleIdempotency.deleteMany({
          where: {
            id: idempotency.token,
            tenantId: this.tenantPrisma.getTenantId(),
            operation: 'sale_cancel',
            status: 'IN_FLIGHT',
          },
        });
      }
      if (deductionRefused) throw deductionHttpError(error);
      throw error;
    }
  }

  /** The POS cancel under its fixed idempotency slot (`canceledVia: POS`). */
  private cancelLocked(
    saleId: string,
    actorId: string,
    dto: CancelSaleDto,
    canEditDeductions: boolean,
    token: string,
    refundDestination: StoredRefundDestination | null = null,
  ): Promise<CancelSaleResult> {
    const idempotency = { token };
    return this.saleRepo.runInTransaction(async () => {
      const tenantId = this.tenantPrisma.getTenantId();
      const client = this.tenantPrisma.getClient();
      // bot-sale-cancel / T2 — lock order: the sale's cancel lock (verifier
      // follow-up: every creator / resolver of a CANCELLATION request takes
      // it first, so the open requests read below are all of them), the
      // sale's open CANCELLATION requests, then (T1, S5) the requests of its
      // pending receipts and the receipts, then the sale row (an inbox
      // resolve takes cancel lock → request → sale, a receipt confirmation
      // request → receipt → sale). bot-sale-cancel / T4 — the sale's
      // customer row comes FIRST (FOR NO KEY UPDATE): the store credit ledger
      // locks it, and every other writer takes customer → sale (charge, bot
      // checkout, customer DELETE).
      // linked-customers / T13a — store credit of other sucursales comes
      // back to them: their customers (and this one) are locked first, in
      // the use order (advisory keys → customer rows, sorted).
      await this.lockCrossStoreCreditRestore(saleId);
      await this.saleCredit?.lockDraftCustomer(saleId);
      await lockSaleCancellation(client, tenantId, saleId);
      const pendingApprovals = await lockOpenCancellationRequests(
        client,
        tenantId,
        saleId,
      );
      await lockReceiptRequestsOfSale(client, tenantId, saleId);
      const sale = await this.saleRepo.findByIdForUpdate(saleId);

      // Tenant isolation: findByIdForUpdate queries within the tenant-scoped
      // client — a null result means the sale does not belong to this tenant.
      // Authorization: RBAC (delete:Sale) is enforced at the controller
      // layer. Creator-ownership is NOT an eligibility gate; any authorized
      // actor in the same tenant may cancel. actorId is still recorded as
      // canceledByUserId for audit purposes.
      if (!sale) {
        throw new BusinessRuleViolationError(
          'SALE_NOT_FOUND',
          'SALE_NOT_FOUND',
        );
      }

      if (sale.status === 'CANCELED') {
        // A request left open on a cancelled sale (legacy) closes now.
        await this.closeCancellationRequestsOfCanceled(
          saleId,
          pendingApprovals,
          actorId,
        );
        const replayPayload = toPosCancelResult(
          await this.readCanceledFacts(sale),
        );

        await this.saleRepo.markCancellationIdempotencySucceeded(
          idempotency.token,
          saleId,
          replayPayload,
        );

        return replayPayload;
      }

      // T6 (§4.5) — re-checked under the sale lock (the purchase locks it).
      await this.saleCancelShipmentGuard?.assertNoActiveShipment(saleId);

      // bot-sale-cancel / T4 — store credit needs a customer (nothing
      // written; the caller releases the fixed key).
      if (
        refundDestination?.type === 'STORE_CREDIT' &&
        !sale.customerId &&
        sale.paidCents > 0
      ) {
        throw storeCreditCustomerRequired();
      }

      const groupKeys: string[] = [];
      const facts = await this.applyCancellation(sale, {
        actorId,
        reason: dto.reason,
        groupKeys,
        // audit-fixes D8 — not part of the idempotency hash (like the D9
        // charge reason): a retry with an edited note replays.
        cancelNote: dto.cancelNote,
        stockActor: { kind: 'user', userId: actorId },
        canceledVia: 'POS',
        refundDestination,
        deductions: {
          ...(dto.deductions !== undefined
            ? { requested: dto.deductions }
            : {}),
          ...(dto.removedDeductions !== undefined
            ? { removed: dto.removedDeductions }
            : {}),
          canEdit: canEditDeductions,
          actor: await this.actorRef(actorId),
        },
      });

      // bot-sale-cancel / T2 (doc 74 §3, bot contract §6.3) — a CANCELLATION
      // request still open closes CANCELLED (SALE_CANCELED) by the system;
      // the bot learns it from `sale.canceled_by_staff`. Its customer group
      // refreshes last (below), after the feed item.
      groupKeys.push(
        ...(await closeCancellationRequestsOfCanceledSale(
          client,
          tenantId,
          saleId,
          pendingApprovals,
          actorId,
        )),
      );

      // bot-sale-cancel / T1 (S7, owner L6) — staff cancelled a sale the bot
      // created (ONLINE): the bot tells the customer. Once per sale. T2: also
      // when the customer had asked the bot to cancel it (a CANCELLATION
      // request was open), whatever the sale's channel.
      if (sale.channel === 'ONLINE' || pendingApprovals.length > 0) {
        await enqueueSaleCanceledByStaff(
          client,
          tenantId,
          {
            id: saleId,
            folio: facts.folio,
            customerId: sale.customerId,
            canceledAt: facts.canceledAt,
            cancelReason: dto.reason,
          },
          toBotRefundBlock(facts.refund),
        );
      }
      // T2 verifier follow-up — the customer groups LAST: an enqueuer never
      // holds a group lock while it waits on the feed lock.
      await refreshCustomerGroups(client, tenantId, groupKeys);

      const payload = toPosCancelResult(facts);
      await this.saleRepo.markCancellationIdempotencySucceeded(
        idempotency.token,
        saleId,
        payload,
      );

      return payload;
    });
  }

  /** `{id, name}` of a staff actor for the deduction metadata (`byUser`). */
  private async actorRef(
    userId: string,
  ): Promise<{ id: string; name: string } | null> {
    const user = await this.tenantPrisma.getClient().user.findUnique({
      where: { id: userId },
      select: { id: true, name: true },
    });
    return user ? { id: user.id, name: user.name } : null;
  }

  /**
   * bot-sale-cancel / T2 (S12, doc 74 §3.2) — `GET /sales/:id/cancel-preview`:
   * whether `POST /sales/:id/cancel` would pass now (the POS rules: a
   * delivered counter sale stays cancellable) and the branch policy's
   * expected deductions on what was paid. Read-only.
   */
  async getCancelPreview(saleId: string): Promise<CancelPreviewResult> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const sale = await this.saleRepo.findById(saleId);
    if (!sale || sale.status === 'DRAFT') {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    let cancelBlockReason: CancelPreviewResult['cancelBlockReason'] = null;
    if (sale.status === 'CANCELED') cancelBlockReason = 'CANCELED';
    else if (sale.status !== 'CONFIRMED') cancelBlockReason = 'NOT_CONFIRMED';
    else if (sale.deliveryStatus === 'SHIPPED') cancelBlockReason = 'SHIPPED';
    else if (sale.deliveryStatus === 'DELIVERED' && !sale.isCounterSale())
      cancelBlockReason = 'DELIVERED';
    else if (
      await client.shipment.findFirst({
        where: {
          tenantId,
          saleId,
          status: { notIn: [...INACTIVE_SHIPMENT_STATUSES] },
        },
        select: { id: true },
      })
    )
      cancelBlockReason = 'SHIPMENT_ACTIVE';
    // `findById` maps the draft-oriented entity; the paid amount is read
    // from the row itself.
    const row = await client.sale.findFirst({
      where: { tenantId, id: saleId },
      select: { paidCents: true },
    });
    const paidCents = sale.status === 'CANCELED' ? 0 : (row?.paidCents ?? 0);
    const preview = await computeRefundPreview(
      client,
      tenantId,
      saleId,
      paidCents,
    );
    return {
      cancellable: cancelBlockReason === null,
      cancelBlockReason,
      paidCents,
      expectedDeductions: preview.expectedDeductions,
      expectedNetCents: preview.expectedNetCents,
      policy: preview.policy,
    };
  }

  /**
   * bot-sale-cancel / T1 (S1-S6; bot contract §4) — `POST
   * /chatbot-api/sales/:saleId/cancel`. Rules, in order:
   *
   *   1. Ownership (S1): the sale exists in the credential's sucursal AND its
   *      customer has exactly this `phoneCountryCode` + `phone` (the exact,
   *      non-canonicalized comparison of the checkout). Otherwise `404
   *      SALE_NOT_FOUND`, identical to an unknown id.
   *   2. Actor: `cashierUserId` when sent (must be an ACTIVE member of the
   *      sucursal — T2 verifier follow-up: the user is active — else `422
   *      CASHIER_NOT_FOUND`); otherwise the sale's cashier (`Sale.userId`,
   *      the bot's checkout cashier).
   *   3. Optional `X-Idempotency-Key` (S2): a slot per credential + key,
   *      bound to the sale only, acquired INSIDE the transaction — a success
   *      replays even with another reason, another sale conflicts, and any
   *      refusal rolls the slot back (the retry runs again).
   *   4. Already cancelled → the stored result (whoever cancelled it; read
   *      `canceledVia`).
   *   5. `botCancelBlockReason` (S3, the order history's rule): not
   *      CONFIRMED → 409 SALE_NOT_CANCELLABLE; SHIPPED / DELIVERED (counter
   *      sales included) → 409 SALE_DELIVERED_CANNOT_CANCEL; a live label →
   *      409 SHIPMENT_ACTIVE.
   *   6. T2 (S9): an open CANCELLATION request for the sale → `202` with it.
   *   7. T2 (S9): the branch mode requires approval for what was paid
   *      (ALWAYS_APPROVAL, or APPROVAL_ABOVE_THRESHOLD with paid ≥ the
   *      threshold; never for an unpaid sale) → a CANCELLATION request and
   *      `202 PENDING_APPROVAL` (the sale stays CONFIRMED).
   *
   * Otherwise the shared cancellation (`canceledVia: BOT`, one refund with
   * the policy's expected deductions, pending receipts closed) and, when
   * money is owed, the staff notice (S6). A bot cancel writes no feed item
   * (the bot has the response).
   */
  async cancelSaleForBot(
    input: BotCancelSaleInput,
  ): Promise<BotCancelSaleResult> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const notFound = () =>
      new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    const { credentialId: idemCredential = null, key: idemValue = null } =
      input.idempotency ?? {};

    const owned = await prisma.sale.findFirst({
      where: {
        id: input.saleId,
        tenantId,
        customer: {
          phoneCountryCode: input.phoneCountryCode,
          phone: input.phone,
        },
      },
      select: { userId: true, customerId: true },
    });
    if (!owned) throw notFound();

    let actorId = owned.userId;
    if (input.cashierUserId !== undefined) {
      // T2 (verifier follow-up) — an ACTIVE membership: memberships carry no
      // flag of their own, so the member's user must be active.
      const membership = await prisma.tenantMembership.findFirst({
        where: {
          tenantId,
          userId: input.cashierUserId,
          user: { isActive: true },
        },
        select: { id: true },
      });
      if (!membership) {
        throw new BusinessRuleViolationError(
          'CASHIER_NOT_FOUND',
          'CASHIER_NOT_FOUND',
        );
      }
      actorId = input.cashierUserId;
    }

    return this.saleRepo.runInTransaction(async () => {
      let token: string | null = null;
      if (idemCredential !== null && idemValue !== null) {
        const slot = await this.saleRepo.acquireBotCancellationIdempotency(
          `${idemCredential}:${idemValue}`,
          createHash('sha256')
            .update(JSON.stringify({ saleId: input.saleId }))
            .digest('hex'),
        );
        if (slot.kind === 'replay') {
          return slot.payload as BotCancelSaleResult;
        }
        if (slot.kind === 'conflict') {
          throw new BusinessRuleViolationError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'IDEMPOTENCY_KEY_CONFLICT',
          );
        }
        if (slot.kind === 'in_flight') {
          throw new BusinessRuleViolationError(
            'IDEMPOTENCY_KEY_IN_FLIGHT',
            'IDEMPOTENCY_KEY_IN_FLIGHT',
          );
        }
        token = slot.token;
      }
      const succeeded = async <T extends BotCancelSaleResult>(payload: T) => {
        if (token !== null) {
          await this.saleRepo.markCancellationIdempotencySucceeded(
            token,
            input.saleId,
            payload,
          );
        }
        return payload;
      };

      const client = this.tenantPrisma.getClient();
      // Same lock order as the POS cancel: the customer (T4, store credit),
      // the sale's cancel lock (one open CANCELLATION request per sale is
      // decided under it), its open CANCELLATION requests, receipts, the sale.
      // linked-customers / T13a — the sources of store credit of other
      // sucursales first (see cancelLocked).
      await this.lockCrossStoreCreditRestore(input.saleId);
      await this.saleCredit?.lockDraftCustomer(input.saleId);
      await lockSaleCancellation(client, tenantId, input.saleId);
      const pendingApprovals = await lockOpenCancellationRequests(
        client,
        tenantId,
        input.saleId,
      );
      await lockReceiptRequestsOfSale(client, tenantId, input.saleId);
      const sale = await this.saleRepo.findByIdForUpdate(input.saleId);
      // The customer may have changed before the lock: ownership again.
      if (!sale || sale.customerId !== owned.customerId) throw notFound();

      if (sale.status === 'CANCELED') {
        await this.closeCancellationRequestsOfCanceled(
          sale.id,
          pendingApprovals,
          null,
        );
        return succeeded(toBotCancelResult(await this.readCanceledFacts(sale)));
      }

      const blocked = botCancelBlockReason({
        status: sale.status,
        deliveryStatus: sale.deliveryStatus,
        hasActiveShipment: false,
      });
      if (blocked === 'NOT_CONFIRMED') throw new SaleNotCancellableError();
      if (blocked === 'DELIVERED' || blocked === 'SHIPPED') {
        throw new SaleDeliveredCannotCancelError();
      }
      // SHIPMENT_ACTIVE — the guard's own 409 {shipmentId}, under the lock.
      await this.saleCancelShipmentGuard?.assertNoActiveShipment(input.saleId);

      const settings = await readBotCancelSettings(client, tenantId);
      // T2 rule 6 — the open request answers again (202).
      if (pendingApprovals.length > 0) {
        const open = await client.chatbotRequest.findFirstOrThrow({
          where: { tenantId, id: pendingApprovals[0].id },
          select: {
            id: true,
            folio: true,
            createdAt: true,
            saleCancellationRequest: {
              select: {
                refundDestinationType: true,
                refundClabe: true,
                refundHolderName: true,
              },
            },
          },
        });
        // T3 — the destination given with that request (a new one is
        // ignored: the open request answers as it is).
        const stored = open.saleCancellationRequest;
        return succeeded(
          await this.pendingApprovalResult(
            sale,
            open,
            settings,
            undefined,
            maskDestination({
              type: stored?.refundDestinationType ?? null,
              clabe: stored?.refundClabe ?? null,
              holderName: stored?.refundHolderName ?? null,
            }),
          ),
        );
      }
      // T3 rule 7 (S10, contract §4.4) — money to give back (paid, and the
      // policy's expected net above zero) needs where to send it.
      const preview =
        sale.paidCents > 0
          ? await computeRefundPreview(
              client,
              tenantId,
              sale.id,
              sale.paidCents,
              settings,
            )
          : null;
      // T4 (S11) — what the sale was paid with store credit goes back to it
      // whatever the destination: only the rest needs one.
      // linked-customers / T14 — the same plan as the restore (parts of other
      // sucursales included), so this check and the execution agree.
      const expectedRestore =
        preview !== null
          ? await this.expectedCancellationStoreCreditedCents(sale, {
              grossCents: preview.paidCents,
              deductionsCents: preview.paidCents - preview.expectedNetCents,
              destinationIsStoreCredit: false,
            })
          : 0;
      if (
        preview !== null &&
        preview.expectedNetCents - expectedRestore > 0 &&
        input.refundDestination === undefined
      ) {
        throw new BusinessRuleViolationError(
          'REFUND_DESTINATION_REQUIRED',
          'REFUND_DESTINATION_REQUIRED',
        );
      }
      const refundDestination =
        sale.paidCents > 0 ? (input.refundDestination ?? null) : null;
      // T2 rule 8 — the branch mode.
      if (
        preview !== null &&
        botCancelNeedsApproval(settings, sale.paidCents)
      ) {
        const record = await client.sale.findFirstOrThrow({
          where: { tenantId, id: sale.id },
          select: { fulfillmentMode: true },
        });
        const created = await createCancellationRequest(client, tenantId, {
          sale: {
            id: sale.id,
            folio: sale.folio ?? null,
            // SAFETY: ownership above proves the sale has this customer.
            customerId: sale.customerId as string,
            paidCents: sale.paidCents,
            totalCents: sale.totalCents,
            deliveryStatus: sale.deliveryStatus ?? null,
            fulfillmentMode: record.fulfillmentMode ?? null,
          },
          reason: input.reason,
          requestedByUserId: actorId,
          // Contract §6.2: the bot's key when it is a UUID, else generated.
          sourceRequestId:
            idemValue !== null && isUUID(idemValue) ? idemValue : randomUUID(),
          credentialId: idemCredential,
          refundPreview: {
            paidCents: preview.paidCents,
            expectedDeductions: preview.expectedDeductions,
            expectedNetCents: preview.expectedNetCents,
          },
          reminderHours: settings.botCancelApprovalReminderHours,
          refundDestination,
          now: new Date(),
        });
        return succeeded(
          await this.pendingApprovalResult(
            sale,
            created,
            settings,
            preview,
            maskDestination(destinationColumns(refundDestination)),
          ),
        );
      }

      const groupKeys: string[] = [];
      const facts = await this.applyCancellation(sale, {
        actorId,
        reason: input.reason,
        stockActor: { kind: 'bot', userId: actorId },
        canceledVia: 'BOT',
        refundDestination,
        deductions: { canEdit: false, actor: null },
        groupKeys,
      });
      await this.notifyBotRefundPending(sale, facts);
      await refreshCustomerGroups(client, tenantId, groupKeys);
      return succeeded(toBotCancelResult(facts));
    });
  }

  /** The 202 of a sale with an open (or just created) CANCELLATION request. */
  private async pendingApprovalResult(
    sale: Sale,
    request: { id: string; folio: number; createdAt: Date },
    settings: Awaited<ReturnType<typeof readBotCancelSettings>>,
    preview?: RefundPreview,
    destination: MaskedRefundDestination | null = null,
  ): Promise<BotCancelPendingResult> {
    const client = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const refund =
      preview ??
      (await computeRefundPreview(
        client,
        tenantId,
        sale.id,
        sale.paidCents,
        settings,
      ));
    // T4.1 — the split the approval would write (same plan as
    // `applyCancellation`, with the expected deductions).
    // linked-customers / T14 — `planCancellationRestore`, the plan the
    // restore executes (parts of other sucursales included).
    const expectedStoreCreditedCents =
      refund.paidCents > 0
        ? await this.expectedCancellationStoreCreditedCents(sale, {
            grossCents: refund.paidCents,
            deductionsCents: refund.paidCents - refund.expectedNetCents,
            destinationIsStoreCredit: destination?.type === 'STORE_CREDIT',
          })
        : 0;
    return {
      outcome: 'PENDING_APPROVAL',
      saleId: sale.id,
      folio: sale.folio ?? null,
      status: 'CONFIRMED',
      requestId: request.id,
      requestFolio: formatFolio(request.folio),
      requestedAt: request.createdAt.toISOString(),
      refundPreview: {
        paidCents: refund.paidCents,
        expectedDeductions: refund.expectedDeductions,
        expectedNetCents: refund.expectedNetCents,
        destination,
        expectedStoreCreditedCents,
        expectedRefundPendingCents:
          refund.expectedNetCents - expectedStoreCreditedCents,
      },
    };
  }

  /**
   * bot-sale-cancel / T1 (S6) — a bot cancellation (at once, or T2 when an
   * approval runs it) that leaves money owed: the in-app notice for the
   * `read:SaleRefund` holders.
   */
  private async notifyBotRefundPending(
    sale: Sale,
    facts: CanceledSaleFacts,
  ): Promise<void> {
    const refund = toBotRefundBlock(facts.refund);
    if (!refund || refund.refundPendingCents <= 0) return;
    const tenantId = this.tenantPrisma.getTenantId();
    const customer = sale.customerId
      ? await this.tenantPrisma.getClient().customer.findFirst({
          where: { tenantId, id: sale.customerId },
          select: { firstName: true, lastName: true },
        })
      : null;
    await enqueueRefundBotCancelPendingNotice(
      this.tenantPrisma.getClient(),
      tenantId,
      {
        refundId: refund.refundId,
        saleId: sale.id,
        saleFolio: facts.folio,
        amountCents: refund.refundPendingCents,
        canceledVia: 'BOT',
        customerId: sale.customerId,
        customerName: customer
          ? [customer.firstName, customer.lastName].filter(Boolean).join(' ')
          : null,
      },
    );
  }

  /**
   * bot-sale-cancel / T2 (S9; doc 74 §4.2, bot contract §6.3) — the inbox
   * resolve of a CANCELLATION request, inside the command's transaction (the
   * request row is already locked and closed RESOLVED by the caller, so the
   * lock order is request → receipts → sale).
   *
   *   APPROVE  the cancellation runs now: the sale's bot rules again (a sale
   *            shipped / delivered meanwhile → 409, nothing written), channel
   *            BOT, the customer's reason, actor = the approver, the policy's
   *            expected deductions at this moment unless the approver sends
   *            another list (`update:RefundDeduction` + reasons). Then the
   *            staff refund notice (S6) and `sale.cancel_approved`.
   *   REJECT   the order stays active; `sale.cancel_rejected` with the
   *            customer text.
   *
   * Either way the reminders stop.
   */
  async resolveBotCancellation(
    input: ResolveBotCancellationInput,
  ): Promise<void> {
    await this.saleRepo.runInTransaction(async () => {
      const tenantId = this.tenantPrisma.getTenantId();
      const client = this.tenantPrisma.getClient();
      const wrapped = await client.saleCancellationRequest.findFirst({
        where: { tenantId, id: input.saleCancellationRequestId },
        select: {
          saleId: true,
          reason: true,
          // T3 (S10) — the destination the customer gave with the request.
          refundDestinationType: true,
          refundClabe: true,
          refundHolderName: true,
        },
      });
      if (!wrapped) throw new Error('CANCELLATION request without its row');
      await stopReminders(client, tenantId, input.saleCancellationRequestId);
      const requestRef = {
        requestId: input.requestId,
        requestFolio: formatFolio(input.requestFolio),
      };

      if (input.action === 'REJECT') {
        const sale = await client.sale.findFirstOrThrow({
          where: { tenantId, id: wrapped.saleId },
          select: { id: true, folio: true, customerId: true },
        });
        await enqueueSaleCancelRequestItem(client, tenantId, sale, requestRef, {
          type: 'rejected',
          rejectedAt: new Date(),
          customerReason: input.customerReason,
        });
        return;
      }

      // T4 — the customer before the receipts and the sale (store credit).
      // Follow-up D1: the command store already locked it before the cancel
      // lock and the request row (lockSaleCancellationOfRequest), so this is
      // a re-entrant no-op unless the sale's customer changed meanwhile.
      // linked-customers / T13a — the sources of store credit of other
      // sucursales: here after the request row (the command store locked it
      // first); a lock race is the retryable 409.
      await this.lockCrossStoreCreditRestore(wrapped.saleId);
      await this.saleCredit?.lockDraftCustomer(wrapped.saleId);
      await lockReceiptRequestsOfSale(client, tenantId, wrapped.saleId);
      const sale = await this.saleRepo.findByIdForUpdate(wrapped.saleId);
      if (!sale) throw new SaleNotCancellableError();
      const blocked = botCancelBlockReason({
        status: sale.status,
        deliveryStatus: sale.deliveryStatus,
        hasActiveShipment: false,
      });
      if (blocked === 'CANCELED' || blocked === 'NOT_CONFIRMED') {
        throw new SaleNotCancellableError();
      }
      if (blocked === 'DELIVERED' || blocked === 'SHIPPED') {
        throw new SaleDeliveredCannotCancelError();
      }
      await this.saleCancelShipmentGuard?.assertNoActiveShipment(sale.id);

      const groupKeys: string[] = [];
      const facts = await this.applyCancellation(sale, {
        actorId: input.actorUserId,
        reason: wrapped.reason,
        groupKeys,
        stockActor: { kind: 'user', userId: input.actorUserId },
        canceledVia: 'BOT',
        refundDestination: storedDestinationOf({
          type: wrapped.refundDestinationType,
          clabe: wrapped.refundClabe,
          holderName: wrapped.refundHolderName,
        }),
        deductions: {
          ...(input.deductions !== undefined
            ? { requested: input.deductions }
            : {}),
          ...(input.removedDeductions !== undefined
            ? { removed: input.removedDeductions }
            : {}),
          canEdit: input.canEditDeductions,
          actor: await this.actorRef(input.actorUserId),
        },
      });
      await this.notifyBotRefundPending(sale, facts);
      await enqueueSaleCancelRequestItem(
        client,
        tenantId,
        { id: sale.id, folio: facts.folio, customerId: sale.customerId },
        requestRef,
        {
          type: 'approved',
          canceledAt: facts.canceledAt,
          cancelReason: wrapped.reason,
          refund: toBotRefundBlock(facts.refund),
        },
      );
      // The receipt requests' groups last, after the feed item.
      await refreshCustomerGroups(client, tenantId, groupKeys);
    });
  }

  /**
   * bot-sale-cancel / T2 verifier follow-up — CANCELLATION requests left
   * open on a sale that is already CANCELED (a legacy race, or a cancel path
   * that does not take them, e.g. the hold expiry): each closes CANCELLED
   * (`SALE_CANCELED`) by the system, like a POS cancel would have done, and
   * when staff cancelled the sale the bot gets `sale.canceled_by_staff`
   * (once per sale). The caller holds the request rows (`requests`) on its
   * transaction. Returns false (nothing written) when the sale is not
   * CANCELED or there is nothing to close. Used by the inbox resolve (before
   * an APPROVE / REJECT runs), the reminder sweep and the cancel replays.
   */
  async closeCancellationRequestsOfCanceled(
    saleId: string,
    requests: readonly ChatbotRequestRow[],
    actorUserId: string | null,
  ): Promise<boolean> {
    if (requests.length === 0) return false;
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const sale = await client.sale.findFirst({
      where: { tenantId, id: saleId },
      select: {
        id: true,
        status: true,
        folio: true,
        customerId: true,
        canceledAt: true,
        cancelReason: true,
        canceledVia: true,
      },
    });
    if (!sale || sale.status !== 'CANCELED') return false;
    const customerKeys = await closeCancellationRequestsOfCanceledSale(
      client,
      tenantId,
      saleId,
      requests,
      actorUserId,
    );
    if (sale.canceledVia === 'POS') {
      const stored = await this.saleRepo.findCancellationFacts(saleId);
      await enqueueSaleCanceledByStaff(
        client,
        tenantId,
        {
          id: sale.id,
          folio: sale.folio ?? null,
          customerId: sale.customerId,
          canceledAt: sale.canceledAt ?? new Date(),
          cancelReason: sale.cancelReason ?? 'OTHER',
        },
        toBotRefundBlock(summarizeRefunds(stored?.refunds ?? [])),
      );
    }
    await refreshCustomerGroups(client, tenantId, customerKeys);
    return true;
  }

  /**
   * The cancellation facts of an already cancelled sale (replays): its
   * channel, folio, date and reason plus its refund obligation(s), read on
   * the caller's client. `refundedCents` is what was recorded as paid (the
   * gross; a legacy CREDIT sale cancelled before T1 with abonos reads 0, as
   * it was).
   */
  private async readCanceledFacts(sale: Sale): Promise<CanceledSaleFacts> {
    const stored = await this.saleRepo.findCancellationFacts(sale.id);
    const refund = summarizeRefunds(stored?.refunds ?? []);
    return {
      saleId: sale.id,
      folio: sale.folio ?? null,
      canceledAt: sale.canceledAt ?? new Date(),
      canceledVia: stored?.canceledVia ?? null,
      cancelReason: sale.cancelReason ?? null,
      refundedCents: refund?.grossCents ?? 0,
      restockedItems: restockedItemsOf(sale),
      refund,
    };
  }

  /**
   * pay-in-store-pickup / T2 (S2) — the hold sweep's cancellation of an
   * expired, unpaid pay-in-store sale: reason HOLD_EXPIRED, actor the system.
   *
   * Exactly the internals of `cancelSale` (stock reversed through the
   * journal, promotion usage restored, `sale.canceled` outbox row) WITHOUT its
   * up-front idempotency acquire: the caller already holds the sale row
   * (`FOR UPDATE SKIP LOCKED`) inside its ambient transaction and re-checked
   * the hold version and stage under that lock, and the `holdStage` it writes
   * in the same transaction is the idempotency. Eligibility (CONFIRMED,
   * CREDIT, nothing paid, no pending receipt) is the caller's decision under
   * the same lock. Never called outside a transaction.
   *
   * T6 (S11) — a staff manual expiry («Vencer apartado ahora») passes the
   * acting user: `canceledByUserId`, the `sale.canceled` actor and the stock
   * reversal actor are that user instead of the system. Omitted = the sweep.
   * bot-sale-cancel / T1 (S6) — `canceledVia`: POS for the staff expiry,
   * SYSTEM for the sweep; no `sale.canceled_by_staff` item (the hold flow
   * keeps `sale.pickup_expired`).
   */
  async expireHeldSale(
    saleId: string,
    actor?: { userId: string },
  ): Promise<CancelSaleResult> {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error(
        'expireHeldSale must run inside the hold expiry transaction',
      );
    }
    // Re-entrant: the sweep's transaction already holds this row lock.
    const sale = await this.saleRepo.findByIdForUpdate(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }
    if (actor) {
      return toPosCancelResult(
        await this.applyCancellation(sale, {
          actorId: actor.userId,
          reason: 'HOLD_EXPIRED',
          stockActor: { kind: 'user', userId: actor.userId },
          canceledVia: 'POS',
        }),
      );
    }
    return toPosCancelResult(
      await this.applyCancellation(sale, {
        actorId: SYSTEM_ACTOR_ID,
        reason: 'HOLD_EXPIRED',
        stockActor: { kind: 'system', userId: SYSTEM_ACTOR_ID },
        canceledVia: 'SYSTEM',
      }),
    );
  }

  /**
   * The cancellation itself, on a sale locked by the caller's ambient
   * transaction: domain transition, exact stock reversal, the refund (one
   * per sale), the pending receipts closed (S5), promotion capacity restore
   * and the `sale.canceled` outbox row. Shared by `cancelSale` (behind its
   * idempotency row), `cancelSaleForBot` and `expireHeldSale`.
   */
  private async applyCancellation(
    sale: Sale,
    input: {
      actorId: string;
      reason: SaleCancelReason;
      /** audit-fixes D8 — optional free text beside `reason`. */
      cancelNote?: string;
      stockActor: SaleStockActor;
      /** bot-sale-cancel / T1 (S6). */
      canceledVia: SaleCancelChannel;
      /** bot-sale-cancel / T3 (S10) — where the refund goes (none = null). */
      refundDestination?: StoredRefundDestination | null;
      /**
       * bot-sale-cancel / T2 (S12, owner L6) — omitted = the branch policy's
       * expected deductions, applied without asking (the hold sweep, staff
       * expiry). A different list needs `canEdit` and reasons.
       */
      deductions?: CancelDeductionsInput;
      /**
       * T2 verifier follow-up — collects the customer keys of the receipt
       * requests it closes; the caller refreshes them LAST, after its own
       * feed items. Omitted = refreshed here (the hold expiry paths, which
       * never have a pending receipt).
       */
      groupKeys?: string[];
    },
  ): Promise<CanceledSaleFacts> {
    const tenantId = this.tenantPrisma.getTenantId();
    const saleId = sale.id;
    const { actorId, reason } = input;
    const restockedItems = restockedItemsOf(sale);

    const { sale: canceledSale, refundedCents } = sale.cancel(reason, {
      actorId,
    });

    // bot-sale-cancel / T2 (S12) — the expected deductions of EVERY
    // cancellation (bot and POS), decided before anything is written (a
    // refused list throws a RefundDeductionError and rolls back).
    let deductions: AppliedDeduction[] = [];
    if (refundedCents > 0) {
      const client = this.tenantPrisma.getClient();
      const preview = await computeRefundPreview(
        client,
        tenantId,
        saleId,
        refundedCents,
      );
      deductions = resolveDeductions({
        baseline: preview.expectedDeductions,
        requested: input.deductions?.requested,
        removed: input.deductions?.removed,
        facts: {
          paidCents: refundedCents,
          shippingChargeCents: await readShippingChargeCents(
            client,
            tenantId,
            saleId,
          ),
        },
        canEdit: input.deductions?.canEdit ?? false,
        actor: input.deductions?.actor ?? null,
        now: canceledSale.canceledAt ?? new Date(),
      }).deductions;
    }

    // O1 — restore exactly what the journal consumed. A sale confirmed
    // before the journal went live is restored from its lines through the
    // journal too; a replayed cancellation restores nothing twice.
    await this.requireSaleStock().reverse({
      saleId,
      actor: input.stockActor,
      lines: restockedItems,
      confirmedAt: sale.confirmedAt,
    });

    const detail =
      refundedCents === 0
        ? null
        : await this.saleRepo.findOneWithRelations(saleId);
    const refunds =
      refundedCents === 0
        ? []
        : buildCancellationRefunds(
            (detail?.payments ?? []).map((payment) => ({
              paymentId: payment.paymentId,
              method: payment.method,
              amountCents: payment.amountCents,
            })),
            refundedCents,
            reason,
            deductions,
            input.refundDestination ?? null,
          );

    await this.saleRepo.persistCancellation(canceledSale, refunds, {
      ...(input.cancelNote ? { cancelNote: input.cancelNote } : {}),
      canceledVia: input.canceledVia,
    });

    // bot-sale-cancel / T4 (S11; doc 74 §5.1) — what was paid with store
    // credit comes back to it, and a STORE_CREDIT destination takes the rest
    // of the net: automatic `store_credit` settlements of the new refund
    // (it never stays pending for that part). Deductions come out of the part
    // not paid with store credit first (owner open point, doc 74 §13-11).
    // linked-customers / T13a (doc 76 §9.7) — parts paid with the store
    // credit of OTHER sucursales go back there (`restoreCrossStoreCredit`);
    // without such a part the block below runs exactly as before.
    const storeCreditParts =
      refunds.length > 0
        ? await readStoreCreditParts(
            this.tenantPrisma.getClient(),
            tenantId,
            saleId,
          )
        : [];
    if (storeCreditParts.some((part) => part.source !== null)) {
      await this.restoreCrossStoreCredit(sale, {
        parts: storeCreditParts,
        grossCents: refundedCents,
        deductionsCents: sumDeductions(deductions),
        destinationIsStoreCredit:
          input.refundDestination?.type === 'STORE_CREDIT',
        now: canceledSale.canceledAt ?? new Date(),
        actor:
          input.stockActor.kind === 'user'
            ? await this.actorRef(actorId)
            : null,
      });
    } else if (refunds.length > 0 && sale.customerId) {
      const plan = planCancellationStoreCredit({
        grossCents: refundedCents,
        storeCreditPaidCents: (detail?.payments ?? []).reduce(
          (sum, payment) =>
            payment.method.toUpperCase() === 'STORE_CREDIT'
              ? sum + payment.amountCents
              : sum,
          0,
        ),
        deductionsCents: sumDeductions(deductions),
        destinationIsStoreCredit:
          input.refundDestination?.type === 'STORE_CREDIT',
        hasCustomer: true,
      });
      if (plan.restoreCents > 0 || plan.refundCreditCents > 0) {
        const client = this.tenantPrisma.getClient();
        const created = await client.saleRefund.findFirstOrThrow({
          where: { tenantId, saleId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true },
        });
        const now = canceledSale.canceledAt ?? new Date();
        const actor =
          input.stockActor.kind === 'user'
            ? await this.actorRef(actorId)
            : null;
        await creditRefundToStoreCredit(client, tenantId, {
          refundId: created.id,
          customerId: sale.customerId,
          saleId,
          amountCents: plan.restoreCents,
          type: 'SALE_CANCEL_RESTORE',
          actor,
          atCreation: true,
          now,
        });
        await creditRefundToStoreCredit(client, tenantId, {
          refundId: created.id,
          customerId: sale.customerId,
          saleId,
          amountCents: plan.refundCreditCents,
          type: 'REFUND_CREDIT',
          actor,
          atCreation: true,
          now,
        });
      }
    }

    // pca-2d2 — return every capacity unit this sale claimed, in the same
    // ambient transaction, regardless of the monetary refund amount. A
    // restore rejection must reject the cancellation before the outbox and
    // the idempotency-success stamp, so the typed error is not caught here.
    await this.promotionUsageRepo.restoreForSale(saleId);

    // bot-sale-cancel / T1 (S5) — nobody may approve a payment for a
    // cancelled sale: its PENDING receipts are rejected (SALE_CANCELED) and
    // their requests closed by the system. T2 verifier follow-up: after the
    // promotion restore (its `request.cancelled` items take the feed lock,
    // and nothing that waits on another row lock runs after that), and the
    // customer groups are refreshed by the caller, last.
    const closedReceipts = await closePendingReceiptsOfCanceledSale(
      this.tenantPrisma.getClient(),
      tenantId,
      saleId,
      input.stockActor.kind === 'user' ? actorId : null,
    );
    if (input.groupKeys) {
      input.groupKeys.push(...closedReceipts.customerKeys);
    } else {
      await refreshCustomerGroups(
        this.tenantPrisma.getClient(),
        tenantId,
        closedReceipts.customerKeys,
      );
    }

    const canceledAt = canceledSale.canceledAt ?? new Date();
    const facts: CanceledSaleFacts = {
      saleId,
      folio: canceledSale.folio ?? null,
      canceledAt,
      canceledVia: input.canceledVia,
      cancelReason: reason,
      refundedCents,
      restockedItems,
      refund:
        refundedCents === 0
          ? null
          : summarizeRefunds(
              (await this.saleRepo.findCancellationFacts(saleId))?.refunds ??
                [],
            ),
    };

    await this.outboxWriter.publish(
      this.tenantPrisma.getClient(),
      tenantId,
      'Sale',
      saleId,
      'sale.canceled',
      {
        saleId,
        tenantId,
        actorId,
        folio: canceledSale.folio ?? 'N/A',
        reason,
        refundedCents,
        restockedItems,
        canceledAt: canceledAt.toISOString(),
      },
    );

    return facts;
  }

  /** Read-only quote: no transaction, persistence, capacity claim or stock effects. */
  async previewBotPricing(input: {
    customerId: string | null;
    items: CartItemForEvaluation[];
    /**
     * bulk-selling / T4 — `BASE`: the quantities are already base units
     * (grams of a stored bulk backorder) and are never rescaled; the default
     * `REQUESTED` reads a bulk quantity as the bot's kg / l.
     */
    quantityUnit?: BotQuantityUnit;
  }): Promise<BotPricingPreview> {
    let customerList: string | null = null;
    if (input.customerId !== null) {
      const customer = await this.tenantPrisma.getClient().customer.findUnique({
        where: {
          id: input.customerId,
          tenantId: this.tenantPrisma.getTenantId(),
        },
      });
      if (!customer) {
        throw new BusinessRuleViolationError(
          'CUSTOMER_NOT_FOUND',
          'CUSTOMER_NOT_FOUND',
        );
      }
      customerList = customer.globalPriceListId ?? null;
    }
    // bulk-selling / T3 (S8) — kg / l of a bulk product → grams (by-weight
    // lines priced per kg); the response echoes the quantity as sent.
    const baseItems = await this.botBaseItems(input.items, {
      quantityUnit: input.quantityUnit,
    });
    const { sale } = await this.buildBotPricingSale(
      {
        customerId: input.customerId,
        cashierUserId: 'bot-pricing-preview',
        items: baseItems.map((item) => ({
          ...item,
          productName: item.productId,
          // Never seed a quote from the informational submitted price.
          unitPriceCents: 0,
        })),
      },
      customerList,
      true,
    );

    // addItem stacks product/variant duplicates. Project back to input order,
    // using the stacked quantity's tier and per-unit rounding. Whole-line
    // rewards are allocated cumulatively so their sum remains exact.
    const allocatedQuantities = new Map<string, number>();
    const items = baseItems.map((inputItem) => {
      const item = sale.items.find((line) =>
        line.matches(inputItem.productId, inputItem.variantId),
      )!;
      const unitPriceCents =
        item.prePriceCentsBeforeDiscount ?? item.unitPriceCents;
      // bulk-selling / T3 — never qty × price on a by-weight line.
      const scale = item.quantityScale;
      const originalPriceCents = scaledLineCents(
        unitPriceCents,
        inputItem.quantity,
        scale,
      );
      const allocated = allocatedQuantities.get(item.id) ?? 0;
      const next = allocated + inputItem.quantity;
      allocatedQuantities.set(item.id, next);
      const reward = item.isBuyXGetYReward()
        ? (item.discountAmountCents ?? 0)
        : 0;
      const rewardShare =
        Math.floor((reward * next) / item.quantity) -
        Math.floor((reward * allocated) / item.quantity);
      const finalPriceCents =
        scaledLineCents(item.unitPriceCents, inputItem.quantity, scale) -
        rewardShare;
      return {
        productId: inputItem.productId,
        variantId: inputItem.variantId,
        quantity: inputItem.requestedQuantity,
        unitPriceCents,
        originalPriceCents,
        finalPriceCents,
        discountAmountCents: originalPriceCents - finalPriceCents,
        appliedPromotionTitle: item.discountTitle ?? null,
        // bulk-selling / T3 (S8) — bulk lines only: `quantity` above is kg /
        // l, `baseQuantity` its grams; `unitPriceCents` is per kg / l.
        ...(inputItem.bulk
          ? {
              soldInBulk: true as const,
              baseQuantity: inputItem.quantity,
              quantityDisplay: quantityDisplay(
                inputItem.quantity,
                inputItem.bulk.quantityScale,
              ),
              displayUnit: inputItem.bulk.quantityUnit,
            }
          : {}),
      };
    });

    const orderPromotion = sale.appliedOrderPromotion;
    if (orderPromotion) {
      const subtotal = items.reduce(
        (sum, item) => sum + item.finalPriceCents,
        0,
      );
      // Allocate only the charged discount: previewTotals clamps at zero.
      const discount = subtotal - sale.previewTotals().totalCents;
      if (discount > 0 && subtotal > 0) {
        const denominator = BigInt(subtotal);
        const shares = items.map((item, index) => {
          // Integer remainders avoid floating-point ties on fractional cents.
          const numerator = BigInt(discount) * BigInt(item.finalPriceCents);
          return {
            index,
            cents: Number(numerator / denominator),
            remainder: numerator % denominator,
          };
        });
        let remaining =
          discount - shares.reduce((sum, share) => sum + share.cents, 0);
        shares.sort((a, b) =>
          a.remainder === b.remainder
            ? a.index - b.index
            : a.remainder > b.remainder
              ? -1
              : 1,
        );
        for (const share of shares) {
          if (remaining > 0) {
            share.cents++;
            remaining--;
          }
          if (share.cents === 0) continue;
          // The charged discount never exceeds subtotal, so no share can
          // exceed its line's post-line-discount amount.
          const item = items[share.index];
          item.finalPriceCents -= share.cents;
          item.discountAmountCents += share.cents;
          item.appliedPromotionTitle = item.appliedPromotionTitle
            ? `${item.appliedPromotionTitle} + ${orderPromotion.discountTitle}`
            : orderPromotion.discountTitle;
        }
      }
    }

    return { items };
  }

  private async buildBotPricingSale(
    input: {
      customerId: string | null;
      cashierUserId: string;
      shippingAddressId?: string | null;
      // `fixedPriceCents` (restock-backorder / T3): a backorder line at its
      // frozen price, added after the promotion engine ran.
      items: Array<
        ConfirmBotSaleInput['items'][number] & {
          fixedPriceCents?: number;
          // customer-pets / T3 — the validated snapshot of `petId`.
          pet?: SaleLinePetSnapshot;
        }
      >;
      excludeRegisteredOnlyPromotions?: boolean;
    },
    customerList: string | null,
    seedFromCatalog = false,
  ) {
    const saleId = randomUUID();
    const sale = Sale.create({ id: saleId, userId: input.cashierUserId });
    if (input.customerId !== null) {
      sale.assignCustomer(input.customerId, input.shippingAddressId ?? null);
    }
    sale.assignSeller(input.cashierUserId);
    const fixedPriceItems = input.items.filter(
      (item) => item.fixedPriceCents !== undefined,
    );
    for (const item of input.items) {
      if (item.fixedPriceCents !== undefined) continue;
      sale.addItem({
        id: randomUUID(),
        saleId,
        productId: item.productId,
        variantId: item.variantId ?? null,
        productName: item.productName,
        variantName: item.variantName ?? null,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        unitPriceCurrency: 'MXN',
        ...linePetProps(item.pet),
        ...botBulkProps(item.bulk),
      });
    }
    // D5 — bind the customer's default price list BEFORE the engine runs, so
    // repriceNonStickyLines quotes the customer's list instead of silently
    // falling back to PUBLICO. null deliberately binds PUBLICO, exactly as for
    // a new checkout customer.
    sale.setGlobalPriceList(customerList, false);
    if (seedFromCatalog && sale.items.length > 0) {
      await this.seedBotPreviewPrices(sale);
    }
    // Re-evaluate with the full POS engine, but only bot-eligible promotions.
    // Preview, bot confirmation and atomic checkout share this path; POS
    // drafts, charge and quotations keep the default candidate set.
    // restock-backorder / T3: a cart made only of backorder lines has nothing
    // for the engine (owner Q3: no promotion again on those lines).
    const metadata =
      sale.items.length === 0 && fixedPriceItems.length > 0
        ? {
            promotionCapacityDemands: [] as PromotionCapacityClaim[],
            capacityExcludedPromotionIds: [] as string[],
          }
        : await this.recomputePricingAndPromotions(
            sale,
            true,
            input.excludeRegisteredOnlyPromotions,
          );
    // Backorder lines join AFTER the engine: never promoted, never stacked.
    for (const item of fixedPriceItems) {
      sale.addFixedPriceItem({
        id: randomUUID(),
        saleId,
        productId: item.productId,
        variantId: item.variantId ?? null,
        productName: item.productName,
        variantName: item.variantName ?? null,
        quantity: item.quantity,
        unitPriceCents: item.fixedPriceCents!,
        unitPriceCurrency: 'MXN',
        ...linePetProps(item.pet),
        ...botBulkProps(item.bulk),
      });
    }
    return { sale, ...metadata };
  }

  /** bulk-selling / T3 (S8) — bot quantities in base units (see bot-bulk-quantity.ts). */
  private async botBaseItems<
    T extends {
      productId: string;
      quantity: number;
      backorderId?: string | null;
    },
  >(
    items: readonly T[],
    options: BotBaseItemsOptions = {},
  ): Promise<Array<BotBaseItem<T>>> {
    // Explicit tenant predicate: the confirmation runs on the raw
    // transaction client (see O1 in confirmBotSale). A product missing here
    // is left to the existing membership checks.
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    const products = new Map<string, BotBulkProduct>();
    for (const productId of new Set(items.map((item) => item.productId))) {
      const row = await prisma.product.findUnique({
        where: { id: productId, tenantId },
        select: { soldInBulk: true, quantityScale: true, unit: true },
      });
      if (row)
        products.set(productId, {
          id: productId,
          soldInBulk: row.soldInBulk === true,
          quantityScale: row.quantityScale ?? 1,
          unit: row.unit ?? '',
        });
    }
    return toBotBaseItems(items, products, options);
  }

  private async seedBotPreviewPrices(sale: Sale): Promise<void> {
    const publicList = await this.resolveDefaultGlobalPriceListId();
    const listIds = [
      ...new Set(
        [sale.globalPriceListId, publicList].filter(
          (id): id is string => id !== null,
        ),
      ),
    ];
    const prices = await this.productsService.batchResolvePriceMap(
      sale.items.flatMap((item) =>
        listIds.map((priceListId) => ({
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          priceListId,
          globalPriceListId: priceListId,
        })),
      ),
    );
    for (const item of sale.items) {
      const price = listIds
        .map((id) =>
          prices
            .get(`${item.productId}::${item.variantId ?? ''}::${id}`)
            ?.get(item.quantity),
        )
        .find((cents) => cents !== undefined);
      // Repricing preserves the seed when the bound list lacks a product.
      // Seed from PUBLICO in that case, never from the caller's price. With
      // no catalog price at all, fail rather than inventing a zero-price quote.
      if (price === undefined) {
        throw new BusinessRuleViolationError(
          'PRICE_OUT_OF_DATE',
          'PRICE_OUT_OF_DATE',
        );
      }
      item.reprice({
        priceCents: price,
        priceSource: 'price_list',
        appliedPriceListId: null,
      });
    }
  }

  async confirmBotSale(
    input: ConfirmBotSaleInput,
  ): Promise<ConfirmBotSaleResult> {
    const shipping = input.shipping;
    const shippingQuote = input.shippingQuote;
    const pickup = input.fulfillmentMode === 'PICKUP';
    if (
      (shipping && shippingQuote) ||
      (pickup && (shipping || shippingQuote))
    ) {
      throw new BusinessRuleViolationError(
        'INVALID_SHIPPING_QUOTE',
        'INVALID_SHIPPING_QUOTE',
      );
    }
    if (pickup && input.shippingAddressId) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_NOT_ALLOWED_FOR_PICKUP',
        'SHIPPING_ADDRESS_NOT_ALLOWED_FOR_PICKUP',
      );
    }
    if (shippingQuote) {
      if (!input.shippingAddressId) {
        throw new BusinessRuleViolationError(
          'SHIPPING_ADDRESS_REQUIRED',
          'SHIPPING_ADDRESS_REQUIRED',
        );
      }
      if (
        !Number.isSafeInteger(shippingQuote.chargeCents) ||
        shippingQuote.chargeCents < 0 ||
        shippingQuote.chargeCents > 2_147_483_647
      ) {
        throw new BusinessRuleViolationError(
          'INVALID_SHIPPING_CHARGE',
          'INVALID_SHIPPING_CHARGE',
        );
      }
    }
    // The charge actually added to the sale, whichever contract set it.
    const shippingChargeCents =
      shipping?.chargeCents ?? shippingQuote?.chargeCents;
    if (shipping) {
      if (!input.shippingAddressId) {
        throw new BusinessRuleViolationError(
          'SHIPPING_ADDRESS_REQUIRED',
          'SHIPPING_ADDRESS_REQUIRED',
        );
      }
      // Prisma's INTEGER columns are signed 32-bit cents; this is a storage
      // limit, not a commercial shipping cap (that belongs to configuration).
      if (
        !Number.isSafeInteger(shipping.chargeCents) ||
        shipping.chargeCents <= 0 ||
        shipping.chargeCents > 2_147_483_647
      ) {
        throw new BusinessRuleViolationError(
          'INVALID_SHIPPING_CHARGE',
          'INVALID_SHIPPING_CHARGE',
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
    }
    return this.saleRepo.runInTransaction(async () => {
      // bulk-selling / T3 (S8) — kg / l of a bulk product → grams before any
      // price, stock or line rule (all of them work in base units).
      input = {
        ...input,
        items: (await this.botBaseItems(input.items)).map((item) => {
          const line: ConfirmBotSaleInput['items'][number] & {
            requestedQuantity?: number;
          } = { ...item };
          delete line.requestedQuantity;
          return line;
        }),
      };
      // restock-backorder / T3 — lines that confirm a backorder are validated
      // first (no locks yet; the locked re-check runs right before the stock
      // charge) and carry the backorder's frozen price. Without a backorder
      // line none of this runs and the confirmation is exactly as before.
      const backorderIds = input.items.flatMap((item) =>
        item.backorderId ? [item.backorderId] : [],
      );
      let frozenPrices: ReadonlyMap<string, number> = new Map();
      if (backorderIds.length > 0) {
        if (!input.backorders) {
          throw new BusinessRuleViolationError(
            'Backorder lines are only accepted by the atomic checkout',
            'BACKORDER_CHECKOUT_UNAVAILABLE',
          );
        }
        frozenPrices = await input.backorders.inspect(new Date());
      }

      for (const item of input.items) {
        // A backorder line has no list price to compare with: `inspect` already
        // proved `unitPriceCents === finalPriceCents` of a valid reservation.
        if (item.backorderId) continue;
        const applicablePrices = await this.productsService.getApplicablePrices(
          item.productId,
          item.variantId ?? null,
          item.quantity,
        );

        const hasMatchingLivePrice = applicablePrices.some(
          (candidate) => candidate.priceCents === item.unitPriceCents,
        );

        if (!hasMatchingLivePrice) {
          // D6 — PRICE_OUT_OF_DATE stays 409 (existing mapping).
          throw new BusinessRuleViolationError(
            'PRICE_OUT_OF_DATE',
            'PRICE_OUT_OF_DATE',
          );
        }
      }

      // O1 — resolve the tenant id and the transaction-aware Prisma
      // client ONCE. Inside `runInTransaction` the client can be the RAW
      // Prisma transaction client when `$extends` is unavailable (see
      // `TenantPrismaService.getClient`), so the CLS tenant extension is
      // NOT guaranteed to be active here. Every relation lookup below
      // therefore carries an explicit `tenantId` predicate instead of
      // relying on the extension.
      const tenantId = this.tenantPrisma.getTenantId();
      const prisma = this.tenantPrisma.getClient();

      // Keep live-price errors first, but check current membership before
      // any confirmation writes. The POS helper also checks sellInPos,
      // which is deliberately not a requirement for bot sales.
      for (const item of input.items) {
        const { productId } = item;
        const variantId = item.variantId ?? null;
        const details = { productId, ...(variantId ? { variantId } : {}) };
        const product = await prisma.product.findUnique({
          where: { id: productId, tenantId },
          select: { hasVariants: true },
        });
        if (!product) throw new EntityNotFoundError('Product', productId);
        if (product.hasVariants && !variantId) {
          throw new BusinessRuleViolationError(
            'A variant is required for this product',
            'BOT_ITEM_VARIANT_REQUIRED',
            details,
          );
        }
        if (!product.hasVariants && variantId) {
          throw new BusinessRuleViolationError(
            'This product does not allow a variant',
            'BOT_ITEM_VARIANT_NOT_ALLOWED',
            details,
          );
        }
        if (variantId) {
          const variant = await prisma.variant.findFirst({
            where: { id: variantId, productId, tenantId },
            select: { id: true },
          });
          if (!variant) {
            throw new BusinessRuleViolationError(
              'Variant does not belong to this product',
              'BOT_ITEM_VARIANT_MISMATCH',
              details,
            );
          }
        }
      }

      // O1 — the customer must exist INSIDE this tenant before any of its
      // identifiers reach the aggregate. A missing customer and a foreign
      // (other-tenant) customer are indistinguishable through the
      // tenant-qualified predicate, so both keep the existing
      // `CUSTOMER_NOT_FOUND` contract.
      const customer = await prisma.customer.findUnique({
        where: { id: input.customerId, tenantId },
      });
      if (!customer) {
        throw new BusinessRuleViolationError(
          'CUSTOMER_NOT_FOUND',
          'CUSTOMER_NOT_FOUND',
        );
      }

      // customer-pets / T3 (contract §4.2) — the lines' pets: ACTIVE, of this
      // customer, read FOR SHARE right after the customer step and before any
      // stock lock (order: phone → customer → pets → products/lots/variants →
      // backorder rows), so a concurrent pet erase (pet FOR UPDATE, then
      // scrubs sale_items) cannot race the insert below. Without a petId on
      // any line nothing is read.
      const linePets = await this.lockAndResolveLinePets(
        customer.id,
        input.items.flatMap((item) => (item.petId ? [item.petId] : [])),
      );

      // O1 — an optional shipping address must exist in this tenant AND
      // belong to the selected customer. Mirrors the POS contracts in
      // `assignCustomer` (sales.service.ts:2081) and
      // `setShippingAddress` (sales.service.ts:2222). A null/omitted
      // address stays valid and never touches the address delegate.
      const shippingAddressId = input.shippingAddressId ?? null;
      let shippingAddress: ShippingAddressSnapshot | null = null;
      if (shippingAddressId !== null) {
        const address = await prisma.customerAddress.findUnique({
          where: { id: shippingAddressId, tenantId },
        });
        if (!address) {
          throw new BusinessRuleViolationError(
            'SHIPPING_ADDRESS_NOT_FOUND',
            'SHIPPING_ADDRESS_NOT_FOUND',
          );
        }
        if (address.customerId !== input.customerId) {
          throw new BusinessRuleViolationError(
            'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
            'SHIPPING_ADDRESS_NOT_FOR_CUSTOMER',
          );
        }
        shippingAddress = address;
      }

      // shipping-zones / T7 (S8) — single use. The row lock serializes two
      // checkouts racing for the same quote; the unique
      // `sales.shippingQuoteRecordId` index is the database backstop.
      // T8 — expiry is re-checked under the lock: the caller verified the
      // quote earlier, and it may have expired while this sale waited.
      if (shippingQuote) {
        // T8 — lock order customer → quote, the order a checkout takes (it
        // locks the customer before verifying the quote). Otherwise a
        // checkout holding the customer and this sale holding the quote
        // deadlock once the sale insert needs its customer FK key share.
        // Inside a checkout the customer is already locked: a no-op.
        await prisma.$queryRaw(
          Prisma.sql`SELECT id FROM customers WHERE id = ${input.customerId} AND "tenantId" = ${tenantId} FOR UPDATE`,
        );
        const locked = await prisma.$queryRaw<
          Array<{ id: string; expiresAt: Date }>
        >(
          Prisma.sql`SELECT id, "expiresAt" FROM shipping_quotes WHERE id = ${shippingQuote.quoteRecordId} AND "tenantId" = ${tenantId} FOR UPDATE`,
        );
        if (locked.length === 0) {
          throw new BusinessRuleViolationError(
            'SHIPPING_QUOTE_NOT_FOUND',
            'SHIPPING_QUOTE_NOT_FOUND',
          );
        }
        // Same rule as the verifier: expired once now ≥ expiresAt.
        if (Date.now() >= locked[0].expiresAt.getTime()) {
          throw new BusinessRuleViolationError(
            'Shipping quote expired',
            'SHIPPING_QUOTE_EXPIRED',
          );
        }
        const usedBy = await prisma.sale.findFirst({
          where: {
            tenantId,
            shippingQuoteRecordId: shippingQuote.quoteRecordId,
          },
          select: { id: true },
        });
        if (usedBy) {
          throw new BusinessRuleViolationError(
            'Shipping quote already backs a sale',
            'SHIPPING_QUOTE_ALREADY_USED',
          );
        }
      }

      const { sale, promotionCapacityDemands } = await this.buildBotPricingSale(
        {
          ...input,
          shippingAddressId,
          items: input.items.map((item) => {
            const pet = item.petId
              ? linePets.get(item.petId.toLowerCase())
              : undefined;
            if (!item.backorderId) return pet ? { ...item, pet } : item;
            const fixedPriceCents = frozenPrices.get(item.backorderId);
            if (fixedPriceCents === undefined) {
              throw new BusinessRuleViolationError(
                'Backorder price missing',
                'BACKORDER_NOT_FOUND',
              );
            }
            return { ...item, fixedPriceCents, ...(pet ? { pet } : {}) };
          }),
        },
        customer.globalPriceListId ?? null,
      );
      sale.captureShippingAddress(shippingAddress);
      const saleId = sale.id;

      // D4 — totals are the SINGLE source of truth from
      // `sale.previewTotals()`: the same helper the draft preview and the
      // POS charge path use. Never hand-roll `originalPriceCents` (which
      // is null for bot items added via `addItem`). Returns:
      //   subtotalCents = ∑((prePrice ?? unitPrice) × qty)
      //   totalCents    = post-line − order discount (clamped ≥ 0)
      //   discountCents = subtotalCents − totalCents (always ≥ 0)
      const {
        subtotalCents,
        discountCents,
        totalCents: merchandiseTotalCents,
      } = sale.previewTotals();
      const totalCents = merchandiseTotalCents + (shippingChargeCents ?? 0);
      if (!Number.isSafeInteger(totalCents) || totalCents > 2_147_483_647) {
        throw new BusinessRuleViolationError(
          'INVALID_SHIPPING_CHARGE',
          'INVALID_SHIPPING_CHARGE',
        );
      }

      // D7 — optional re-quote guard. When the bot sent an expected
      // total, compare it against the engine-recomputed total. Drift
      // → `PROMO_RE_QUOTE` 409 with the three relevant fields so the
      // bot can re-quote and re-issue. NO stock, folio, or outbox side
      // effects happen on this branch (we throw before `save` /
      // `decrementStockForCharge` / `persistChargeConfirmation`).
      if (
        input.expectedTotalCents !== undefined &&
        input.expectedTotalCents !== totalCents
      ) {
        throw new BusinessRuleViolationError(
          'Promotion re-quote required: client total differs from engine recomputation',
          'PROMO_RE_QUOTE',
          {
            recomputedTotalCents: totalCents,
            expectedTotalCents: input.expectedTotalCents,
            discountCents,
            ...(shippingChargeCents !== undefined
              ? { shippingChargeCents }
              : {}),
          },
        );
      }

      // bot-sale-cancel / T4 (S11; bot contract §8.2) — store credit as a
      // tender: ≤ the total and ≤ the balance read under the customer lock
      // (the checkout locked the customer row first; FOR NO KEY UPDATE is a
      // no-op then). Refused before any stock, sale or money write.
      const storeCreditCents = input.storeCreditCents ?? 0;
      if (storeCreditCents > 0) {
        if (storeCreditCents > totalCents) {
          throw new BusinessRuleViolationError(
            'STORE_CREDIT_EXCEEDS_TOTAL',
            'STORE_CREDIT_EXCEEDS_TOTAL',
            { totalCents, details: { totalCents } },
          );
        }
        const available =
          (await lockStoreCreditBalance(prisma, tenantId, customer.id)) ?? 0;
        if (storeCreditCents > available) {
          throw storeCreditInsufficient(available);
        }
      }

      // O1 / T4 — FEFO charge through the stock journal (actor "Bot"), in
      // this same transaction; low-stock outbox rows as for the POS charge.
      const chargeItems = input.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: item.quantity,
      }));

      // restock-backorder / T6 — lock the stock BEFORE the sale lines exist:
      // `save` inserts sale_items whose FKs take FOR KEY SHARE on the product /
      // variant rows, and the charge below asks FOR UPDATE on the same rows.
      // Two confirmations of one product both held KEY SHARE and both waited
      // for UPDATE (40P01 → 500 CHECKOUT_CREATE_FAILED). Order: customer →
      // shipping quote (above) → stock → sale lines → promotion capacity →
      // backorder rows (the stock lock is a no-op the second time).
      await this.requireSaleStock().lockStock(
        chargeItems.map((item) => item.productId),
      );

      await this.saleRepo.save(sale);

      // pca-2c2 — claim after `save` (id durable), before stock/outbox.
      await this.promotionUsageRepo.claimForSale(
        sale.id,
        promotionCapacityDemands,
      );

      // bot-sale-cancel / T4 — the store credit part is paid now.
      const paidCents = storeCreditCents;
      const debtCents = totalCents - paidCents;
      const paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT' =
        paidCents === 0 ? 'CREDIT' : debtCents === 0 ? 'PAID' : 'PARTIAL';
      const storeCreditMovement =
        storeCreditCents > 0
          ? await applyStoreCreditMovement(prisma, tenantId, {
              customerId: customer.id,
              type: 'SALE_DEBIT',
              amountCents: -storeCreditCents,
              saleId,
              byUserId: null,
            })
          : null;

      // reserved-stock / T1 (S9) — a bot sale is always delivered later
      // (deliveryStatus PENDING): it follows the branch stock mode.
      let chargeMovements: AppliedStockMovement[];

      if (backorderIds.length > 0) {
        // restock-backorder / T3 — stock locks first (every product of the
        // cart), then the backorder rows, after the promotion-capacity claim
        // above: the global lock order. The reservation is consumed by a
        // release WITHOUT allocation plus the normal charge of the whole cart.
        const lockedAt = new Date();
        await input.backorders!.lockAndVerify(lockedAt);
        chargeMovements =
          await this.requireSaleStock().chargeConsumingBackorders({
            saleId: sale.id,
            items: chargeItems,
            actor: { kind: 'bot', userId: input.cashierUserId },
            backorderIds,
            now: lockedAt,
            deferred: true,
          });
      } else {
        chargeMovements = await this.requireSaleStock().charge({
          saleId: sale.id,
          items: chargeItems,
          actor: { kind: 'bot', userId: input.cashierUserId },
          deferred: true,
        });
      }
      const stockMode = stockModeOf(chargeMovements);

      const confirmedAt = new Date();
      const folio = await this.saleRepo.allocateNextFolio(confirmedAt);
      // customer-credit / T1 (S6) — a bot sale is never blocked by the credit
      // limit (it counts toward the debt like any CREDIT sale); its due date
      // uses the effective term: customer days, otherwise the branch's.
      const dueDate = resolveDueDate(
        undefined,
        confirmedAt,
        paymentStatus,
        await this.saleCredit?.creditDays({
          creditEnabled: customer.creditEnabled ?? null,
          creditLimitCents: customer.creditLimitCents ?? null,
          creditDays: customer.creditDays ?? null,
          creditNote: customer.creditNote ?? null,
        }),
      );
      // customer-credit / T2 (S6) — never blocks: when the sale leaves the
      // customer outside its credit, staff get `credit.bot_over_limit` (an
      // outbox row of this transaction). Read before the sale is CONFIRMED,
      // so the open debt excludes it.
      await this.saleCredit?.noticeBotSale({
        customer: {
          id: customer.id,
          firstName: customer.firstName,
          lastName: customer.lastName ?? null,
          creditEnabled: customer.creditEnabled ?? null,
          creditLimitCents: customer.creditLimitCents ?? null,
          creditDays: customer.creditDays ?? null,
          creditNote: customer.creditNote ?? null,
        },
        saleId,
        folio,
        requestedCents: debtCents,
        overdueBefore: overdueCutoff(confirmedAt, this.businessTimeZone()),
      });

      // Q2 / WU3 — persist the real engine-recomputed discountCents
      // (was hardcoded `0` pre-WU3), plus the per-line promo state from
      // the recompute + the applied-order-promo snapshot so the charge
      // row carries the same totals as the wire response.
      const createdPayments = await this.saleRepo.persistChargeConfirmation({
        saleId,
        userId: input.cashierUserId,
        payments:
          storeCreditCents > 0
            ? [{ method: 'store_credit', amountCents: storeCreditCents }]
            : [],
        subtotalCents,
        discountCents,
        totalCents,
        paidCents,
        debtCents,
        ...(shipping
          ? {
              shippingChargeCents: shipping.chargeCents,
              shippingApprovalId: shipping.approvalId.trim(),
              shippingQuoteId: shipping.quoteId?.trim(),
            }
          : {}),
        ...(shippingQuote
          ? {
              shippingChargeCents: shippingQuote.chargeCents,
              shippingQuoteRecordId: shippingQuote.quoteRecordId,
            }
          : {}),
        // A legacy approved charge is a delivery too; the response keeps its
        // pre-T7 shape (no `fulfillmentMode`).
        ...(input.fulfillmentMode || shipping
          ? { fulfillmentMode: input.fulfillmentMode ?? 'DELIVERY' }
          : {}),
        changeDueCents: 0,
        paymentStatus,
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        ...(stockMode === 'AT_DELIVERY' ? { stockMode } : {}),
        customerId: input.customerId,
        shippingAddressSnapshot: sale.shippingAddressSnapshot,
        sellerUserId: input.cashierUserId,
        dueDate,
        // payment-reminders / T1 (S1): the business payment deadline
        // (`confirmedAt + paymentDeadlineHours`), apart from the 15-day
        // credit `dueDate`. Pay-in-store is declared AFTER this confirm
        // (PATCH /chatbot-api/sales/:id/payment-intent), which clears it.
        // bot-sale-cancel / T4 — a sale paid in full with store credit has
        // nothing left to pay: no deadline (no payment reminders).
        paymentDueFromSettings: debtCents > 0,
        confirmedAt,
        folio,
        items: sale.items,
        appliedOrderPromotion: sale.appliedOrderPromotion ?? null,
      });

      if (backorderIds.length > 0) {
        await input.backorders!.markConfirmed(saleId, confirmedAt);
      }

      await this.publishSaleConfirmedEvent({
        saleId,
        tenantId,
        actorId: input.cashierUserId,
        folio,
        subtotalCents,
        discountCents,
        ...(shippingChargeCents !== undefined ? { shippingChargeCents } : {}),
        totalCents,
        paidCents,
        debtCents,
        paymentStatus,
        confirmedAt,
      });

      // bot-sale-cancel / T4 — the store credit payment's outbox rows, like
      // every charge payment.
      if (createdPayments.length > 0) {
        await this.publishPaymentReceivedEvents({
          saleId,
          tenantId,
          actorId: input.cashierUserId,
          payments: createdPayments,
          paidCents,
          debtCents,
          occurredAt: confirmedAt,
        });
        if (debtCents === 0) {
          await this.publishSaleFullyPaidEvent({
            saleId,
            tenantId,
            folio,
            totalCents,
            paidAt: confirmedAt,
          });
        }
      }

      return {
        saleId,
        folio,
        paymentStatus,
        channel: 'ONLINE',
        deliveryStatus: 'PENDING',
        totalCents,
        discountCents,
        ...(shippingChargeCents !== undefined
          ? { subtotalCents, shippingChargeCents }
          : {}),
        ...(input.fulfillmentMode
          ? { fulfillmentMode: input.fulfillmentMode }
          : {}),
        paidCents,
        debtCents,
        confirmedAt: confirmedAt.toISOString(),
        ...(storeCreditMovement
          ? {
              storeCreditAppliedCents: storeCreditCents,
              storeCreditBalanceCents: storeCreditMovement.balanceAfterCents,
            }
          : {}),
      };
    });
  }

  async setDueDate(
    saleId: string,
    dto: UpdateSaleDueDateDto,
  ): Promise<SaleDetailResponseDto> {
    const sale = await this.saleRepo.findById(saleId);
    if (sale?.status === 'CANCELED') {
      throw new SaleCanceledError();
    }
    // move-sale / T2 (doc 79 §7) — the origin of a move is read-only.
    if (sale?.status === 'MOVED') {
      throw new SaleMovedError();
    }
    if (!sale || sale.status !== 'CONFIRMED') {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }

    const detail = await this.saleRepo.findOneWithRelations(saleId);
    if (!detail) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }

    if (detail.paymentStatus === 'PAID') {
      throw new SaleFullyPaidError();
    }

    if (dto.dueDate !== null && dto.dueDate !== undefined) {
      const requestedDate = new Date(dto.dueDate);
      const todayStartOfDayUtc = new Date();
      todayStartOfDayUtc.setUTCHours(0, 0, 0, 0);

      const requestedStartOfDayUtc = new Date(requestedDate);
      requestedStartOfDayUtc.setUTCHours(0, 0, 0, 0);

      if (requestedStartOfDayUtc < todayStartOfDayUtc) {
        throw new InvalidDueDateError();
      }
    }

    sale.setDueDate(dto.dueDate ? new Date(dto.dueDate) : null);
    await this.saleRepo.save(sale);

    return this.getSaleDetail(saleId);
  }

  async assignSeller(
    saleId: string,
    actorUserId: string,
    dto: AssignSellerDto,
  ) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }

    const seller = await this.tenantPrisma
      .getClient()
      .user.findUnique({ where: { id: dto.sellerUserId } });

    if (!seller) {
      throw new SellerNotFoundError();
    }

    const previousSellerUserId = sale.sellerUserId;
    sale.assignSeller(dto.sellerUserId);
    await this.saleRepo.save(sale);

    if (previousSellerUserId !== dto.sellerUserId) {
      this.eventEmitter.emit('sale.seller.assigned', {
        saleId: sale.id,
        tenantId: this.tenantPrisma.getTenantId() ?? '',
        userId: actorUserId,
        previousSellerUserId,
        sellerUserId: dto.sellerUserId,
      });
    }

    if (sale.status === 'DRAFT') {
      return this.saleRepo.findDraftResponseById(sale.id);
    }

    return this.getSaleDetail(sale.id);
  }

  async clearSeller(saleId: string, actorUserId: string) {
    const sale = await this.saleRepo.findById(saleId);
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }

    const previousSellerUserId = sale.sellerUserId;
    sale.clearSeller();
    await this.saleRepo.save(sale);

    if (previousSellerUserId !== null) {
      this.eventEmitter.emit('sale.seller.cleared', {
        saleId: sale.id,
        tenantId: this.tenantPrisma.getTenantId() ?? '',
        userId: actorUserId,
        previousSellerUserId,
      });
    }

    if (sale.status === 'DRAFT') {
      return this.saleRepo.findDraftResponseById(sale.id);
    }

    return this.getSaleDetail(sale.id);
  }

  async addPayment(
    saleId: string,
    actorId: string,
    dto: {
      method?:
        | 'cash'
        | 'card_credit'
        | 'card_debit'
        | 'transfer'
        | 'voucher'
        | 'other'
        | 'credit'
        | 'store_credit';
      amountCents?: number;
      reference?: string;
      // Custom Payment Methods (custom-payment-methods / WU2 — D5)
      paymentMethodId?: string;
      // linked-customers / T13a — `store_credit` of another sucursal.
      sourceTenantId?: string;
      payments?: Array<{
        method:
          | 'cash'
          | 'card_credit'
          | 'card_debit'
          | 'transfer'
          | 'voucher'
          | 'other'
          | 'credit'
          | 'store_credit';
        amountCents: number;
        reference?: string;
        paymentMethodId?: string;
        sourceTenantId?: string;
      }>;
      // Cash-register closing / T4 — optional explicit POS session binding.
      cashSessionId?: string;
    },
    idempotencyKey: string,
    authMode: AddPaymentAuthMode = 'owner',
  ) {
    const cashSessionId = dto.cashSessionId;
    if (cashSessionId === undefined) {
      return this.executeAddPayment(
        saleId,
        actorId,
        dto,
        idempotencyKey,
        authMode,
        undefined,
      );
    }

    // Cash-register closing / T4 — bound path. Open the ambient transaction
    // BEFORE the idempotency acquire so a rejected session fence (or any
    // later failure) rolls the freshly acquired idempotency row back with
    // the payment writes; the nested `saleRepo.runInTransaction` joins it.
    // Acquire/replay still happens BEFORE the session assertion so a
    // completed same-key replay keeps working after the session is frozen.
    return this.tenantPrisma.runInTransaction(() =>
      this.executeAddPayment(
        saleId,
        actorId,
        dto,
        idempotencyKey,
        authMode,
        cashSessionId,
      ),
    );
  }

  private async executeAddPayment(
    saleId: string,
    actorId: string,
    dto: {
      method?:
        | 'cash'
        | 'card_credit'
        | 'card_debit'
        | 'transfer'
        | 'voucher'
        | 'other'
        | 'credit'
        | 'store_credit';
      amountCents?: number;
      reference?: string;
      // Custom Payment Methods (custom-payment-methods / WU2 — D5)
      paymentMethodId?: string;
      // linked-customers / T13a — `store_credit` of another sucursal.
      sourceTenantId?: string;
      payments?: Array<{
        method:
          | 'cash'
          | 'card_credit'
          | 'card_debit'
          | 'transfer'
          | 'voucher'
          | 'other'
          | 'credit'
          | 'store_credit';
        amountCents: number;
        reference?: string;
        paymentMethodId?: string;
        sourceTenantId?: string;
      }>;
      cashSessionId?: string;
    },
    idempotencyKey: string,
    authMode: AddPaymentAuthMode,
    cashSessionId: string | undefined,
  ) {
    // Cash-register closing / T4 — a session must never be selected by the
    // reviewer/bot identity. Rejected BEFORE the acquire, so no money effect
    // and no new idempotency row; the union of session + reviewer is a
    // contradiction, not a fallback.
    if (cashSessionId !== undefined && authMode === 'reviewer') {
      throw new BusinessRuleViolationError(
        'CASH_SESSION_REVIEWER_NOT_ALLOWED',
        'CASH_SESSION_REVIEWER_NOT_ALLOWED',
      );
    }

    // linked-customers / T13a (doc 76 §9.7) — a `sourceTenantId` equal to
    // this sucursal is dropped (the legacy tender, hash included); one on
    // any other tender is 400. Non-owner modes refuse `store_credit` above.
    const normalizedPayments = normalizeStoreCreditSources(
      normalizeCollectionRequestPayments(dto, {
        allowStoreCredit: authMode === 'owner',
      }),
      this.tenantPrisma.getTenantId(),
    );
    const hashPayments = sortPaymentsForHash(normalizedPayments);
    const paysWithStoreCredit = normalizedPayments.some(
      (payment) => payment.method === 'store_credit',
    );
    const crossTenantIds = crossSourceTenantIds(normalizedPayments);

    // Cash-register closing / T4 — `cashSessionId` participates ONLY when
    // present, so an omitted session keeps the exact legacy hash while a
    // session-bound key can never replay across sessions (session + actor
    // are both in the digest).
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          saleId,
          actorId,
          payments: hashPayments,
          ...(cashSessionId === undefined ? {} : { cashSessionId }),
        }),
      )
      .digest('hex');

    const idempotency = await this.saleRepo.acquirePaymentIdempotency(
      saleId,
      idempotencyKey,
      requestHash,
    );
    if (idempotency.kind === 'replay') {
      return idempotency.payload;
    }
    if (idempotency.kind === 'conflict') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_CONFLICT',
        'IDEMPOTENCY_KEY_CONFLICT',
      );
    }
    if (idempotency.kind === 'in_flight') {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_IN_FLIGHT',
        'IDEMPOTENCY_KEY_IN_FLIGHT',
      );
    }

    return this.saleRepo.runInTransaction(async () => {
      // Cash-register closing / T4 — session fence (tenant/owner/OPEN) and,
      // with it, the fail-closed missing-ledger guard. Runs before the sale
      // lock. A replayed idempotency key returns above and never reaches
      // this fence.
      if (cashSessionId !== undefined) {
        await this.requireCashLedger().assertOpenSession(
          cashSessionId,
          actorId,
        );
      }
      // bot-sale-cancel / S11 follow-up — a `store_credit` abono debits the
      // sale customer's balance: lock order customer → sale row (the store
      // credit ledger, the POS charge, the cancellation and the customer
      // DELETE). The customer id is read unlocked here and re-checked under
      // the sale lock below.
      //
      // linked-customers / T13a — parts of other sucursales: the group
      // advisory keys and the customer rows (this customer + sources,
      // sorted) first; the own row lock below is then a no-op.
      const cross =
        crossTenantIds.length > 0
          ? await this.lockCrossStoreCredit(saleId, crossTenantIds)
          : null;
      const preLockedCustomerId = paysWithStoreCredit
        ? await this.lockSaleCustomer(saleId)
        : null;
      const sale = await this.saleRepo.findByIdForUpdate(saleId);
      // Owner rule: a POS sale (draft or confirmed) is collected only by its
      // own cashier. pay-in-store-pickup / T1 — ONLINE (bot) sales are
      // collected at the counter by any staff member: their `userId` is the
      // bot's configured cashier, never the person at the register, and the
      // route already requires `update:Sale`. A PARTIAL/PAID result takes the
      // sale out of the hold-expiry flow (T2 only expires CREDIT, 0 paid).
      //
      // pos-orders-shipping / T3 — a POS order (`deliveryMethod` set) is
      // fulfilled later (route, carrier, counter pickup) and its balance is
      // collected by whoever is at the register then, like a bot sale. Only
      // a CONFIRMED order is relaxed (T3 verify D2): another cashier's order
      // draft or a canceled order stays 404, as before, so existence never
      // leaks.
      //
      // audit-decisions-r2 / T8 (S13) — `route-stop` skips this owner rule:
      // route ownership, checked by the stop-payment service, is the control
      // (a null-deliveryMethod POS delivery on a route is collectable there).
      const collectableOrder =
        sale?.deliveryMethod != null && sale.status === 'CONFIRMED';
      // Explicit allow-list (review R3-001): a future mode must opt out of the
      // owner rule deliberately; anything not listed here enforces it.
      const skipsOwnerRule =
        authMode === 'reviewer' || authMode === 'route-stop';
      if (
        !sale ||
        (!skipsOwnerRule &&
          sale.userId !== actorId &&
          sale.channel !== 'ONLINE' &&
          !collectableOrder)
      ) {
        throw new BusinessRuleViolationError(
          'SALE_NOT_FOUND',
          'SALE_NOT_FOUND',
        );
      }
      if (sale.status !== 'CONFIRMED') {
        throw new BusinessRuleViolationError(
          'SALE_NOT_CONFIRMABLE_FOR_PAYMENT',
          'SALE_NOT_CONFIRMABLE_FOR_PAYMENT',
        );
      }
      if (paysWithStoreCredit) {
        if (!sale.customerId) throw storeCreditCustomerRequired();
        // The customer changed between the unlocked read and the sale lock:
        // locking the new one now would invert the order — abort (nothing
        // written) with the retryable 409, like the POS charge.
        if (sale.customerId !== preLockedCustomerId) {
          throw new ConcurrentLockConflictError();
        }
      }
      // T13a — refusals of the source lock (switch, link) answer here.
      const crossSources = this.crossSourcesFor(cross, sale.customerId);
      const updated = await this.collectPayments(
        sale,
        actorId,
        normalizedPayments,
        authMode,
        cashSessionId,
        crossSources,
      );

      const payload = {
        saleId,
        paidCents: updated.paidCents,
        debtCents: updated.debtCents,
        totalCents: updated.totalCents,
        paymentStatus: updated.paymentStatus,
        paymentIds: updated.paymentIds,
        // bot-sale-cancel / S11 follow-up — only when `store_credit` was sent.
        ...(updated.storeCredit
          ? {
              storeCreditAppliedCents: updated.storeCredit.appliedCents,
              storeCreditBalanceCents: updated.storeCredit.balanceAfterCents,
            }
          : {}),
        // linked-customers / T13a — only when a part came from another
        // sucursal: what each one gave and its balance left.
        ...(updated.storeCreditSources
          ? { storeCreditSources: updated.storeCreditSources }
          : {}),
      };

      await this.saleRepo.markPaymentIdempotencySucceeded(
        idempotency.token,
        saleId,
        payload,
      );

      return payload;
    });
  }

  /**
   * reserved-stock / T1 (S4) — a delivery point outside this service (the
   * bot dispatch) turns the sale's AT_DELIVERY reservation into a SALE. Must
   * run in the caller's transaction after the sale row was written/locked.
   * No-op for a sale that holds nothing.
   */
  async convertStockReservation(
    saleId: string,
    actor: SaleStockActor,
  ): Promise<void> {
    await this.requireSaleStock().convertReservation({ saleId, actor });
  }

  /**
   * reserved-stock / T2 (S7) — `POST /sales/:id/stock/re-reserve`: re-reserves
   * from the available stock (FEFO) every unit a deferred sale lost to a
   * manager-approved sale and clears its shortage. All or nothing: when the
   * available stock does not cover every line, 409 `SALE_STOCK_SHORTAGE`
   * `{details}` and nothing changes. No shortage → 200 with `reReserved: []`.
   * A sale that already left (carrier SHIPPED / DELIVERED with a kept
   * shortage) converts the re-reserved units at once (`SALE_RELEASE` +
   * `SALE`). Any staff member with `update:Sale`. Lock order: sale row →
   * products → lots → variants.
   */
  async reReserveSaleStock(
    saleId: string,
    actorId: string,
  ): Promise<{
    saleId: string;
    hasStockShortage: false;
    reReserved: Array<{
      productId: string;
      variantId: string | null;
      quantity: number;
    }>;
  }> {
    return this.tenantPrisma.runInTransaction(async () => {
      const sale = await this.saleRepo.findByIdForUpdate(saleId);
      if (!sale) {
        throw new BusinessRuleViolationError(
          'SALE_NOT_FOUND',
          'SALE_NOT_FOUND',
        );
      }
      // move-sale verify L3 (doc 79 §7) — the origin of a move is read-only.
      if (sale.status === 'MOVED') throw new SaleMovedError();
      const stock = this.requireSaleStock();
      const actor: SaleStockActor = { kind: 'user', userId: actorId };
      const reReserved = await stock.reReserveShortage({ saleId, actor });
      if (reReserved.length > 0 && sale.deliveryStatus !== 'PENDING') {
        await stock.convertReservation({ saleId, actor });
      }
      return { saleId, hasStockShortage: false, reReserved };
    });
  }

  /**
   * pos-orders-shipping / T3 (contract §3.4, owner Q2) — `POST
   * /sales/:id/handover`: a STORE_PICKUP order (CONFIRMED, PENDING) is handed
   * over at the counter (reserved-stock / T2: also a bot PICKUP sale — ONLINE,
   * `fulfillmentMode` PICKUP). Optional `payments[]` (the `POST /sales/:id/payments`
   * tenders and cash-session rules, through the same collection core) are
   * applied in the SAME transaction; a balance still due afterwards is `422
   * ORDER_BALANCE_DUE {openDebtCents}` and rolls everything back. Already
   * DELIVERED → 200 with the current state, nothing applied. Any staff member
   * with `update:Sale` (not only the order's cashier). No sweep, no
   * auto-cancel.
   */
  async handoverOrder(
    saleId: string,
    actorId: string,
    dto: {
      payments?: Array<{
        method:
          | 'cash'
          | 'card_credit'
          | 'card_debit'
          | 'transfer'
          | 'voucher'
          | 'other'
          | 'store_credit';
        amountCents: number;
        reference?: string;
        paymentMethodId?: string;
        sourceTenantId?: string;
      }>;
      cashSessionId?: string;
    },
    idempotencyKey: string,
  ): Promise<HandoverOrderResult> {
    const cashSessionId = dto.cashSessionId;
    // linked-customers / T13a — the handover refuses `store_credit` (any
    // source); a `sourceTenantId` on another tender is 400 like the abono.
    const normalizedPayments =
      dto.payments && dto.payments.length > 0
        ? normalizeStoreCreditSources(
            normalizeCollectionRequestPayments({ payments: dto.payments }),
            this.tenantPrisma.getTenantId(),
          )
        : [];
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          saleId,
          actorId,
          payments: sortPaymentsForHash(normalizedPayments),
          ...(cashSessionId === undefined ? {} : { cashSessionId }),
        }),
      )
      .digest('hex');

    // One ambient transaction for the slot and the writes: a rejected
    // handover (balance due, session fence, tender) leaves no slot behind.
    return this.tenantPrisma.runInTransaction(async () => {
      const idempotency = await this.saleRepo.acquireHandoverIdempotency(
        saleId,
        idempotencyKey,
        requestHash,
      );
      if (idempotency.kind === 'replay') {
        return idempotency.payload as HandoverOrderResult;
      }
      if (idempotency.kind === 'conflict') {
        throw new BusinessRuleViolationError(
          'IDEMPOTENCY_KEY_CONFLICT',
          'IDEMPOTENCY_KEY_CONFLICT',
        );
      }
      if (idempotency.kind === 'in_flight') {
        throw new BusinessRuleViolationError(
          'IDEMPOTENCY_KEY_IN_FLIGHT',
          'IDEMPOTENCY_KEY_IN_FLIGHT',
        );
      }

      return this.saleRepo.runInTransaction(async () => {
        if (cashSessionId !== undefined) {
          await this.requireCashLedger().assertOpenSession(
            cashSessionId,
            actorId,
          );
        }
        const sale = await this.saleRepo.findByIdForUpdate(saleId);
        if (!sale) {
          throw new BusinessRuleViolationError(
            'SALE_NOT_FOUND',
            'SALE_NOT_FOUND',
          );
        }
        // reserved-stock / T2 (gap) — a bot PICKUP sale (ONLINE,
        // `fulfillmentMode` PICKUP, pay in store or prepaid) is collected by
        // the customer at the counter too: same handover, same rules.
        const isPickup =
          sale.status === 'CONFIRMED' &&
          (sale.deliveryMethod === 'STORE_PICKUP' ||
            (sale.channel === 'ONLINE' &&
              (await this.fulfillmentModeOf(saleId)) === 'PICKUP'));
        let payload: HandoverOrderResult;
        if (isPickup && sale.deliveryStatus === 'DELIVERED') {
          payload = {
            saleId,
            deliveryStatus: 'DELIVERED',
            totalCents: sale.totalCents,
            paidCents: sale.paidCents,
            debtCents: sale.debtCents,
            paymentStatus: sale.paymentStatus,
            paymentIds: [],
          };
        } else {
          if (!isPickup || sale.deliveryStatus !== 'PENDING') {
            throw shippingHttpError(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'HANDOVER_NOT_ALLOWED',
              'Only a confirmed store-pickup order pending delivery can be handed over',
              {
                deliveryMethod: sale.deliveryMethod,
                deliveryStatus: sale.deliveryStatus,
              },
            );
          }
          let balance = {
            totalCents: sale.totalCents,
            paidCents: sale.paidCents,
            debtCents: sale.debtCents,
            paymentStatus: sale.paymentStatus,
            paymentIds: [] as string[],
          };
          if (normalizedPayments.length > 0) {
            balance = await this.collectPayments(
              sale,
              actorId,
              normalizedPayments,
              'owner',
              cashSessionId,
            );
          }
          if (balance.debtCents > 0) {
            throw shippingHttpError(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'ORDER_BALANCE_DUE',
              'The order has a balance due; collect it to hand it over',
              { openDebtCents: balance.debtCents },
            );
          }
          if (!(await this.saleRepo.markPickupHandedOver(saleId))) {
            throw shippingHttpError(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'HANDOVER_NOT_ALLOWED',
              'Only a confirmed store-pickup order pending delivery can be handed over',
              {
                deliveryMethod: sale.deliveryMethod,
                deliveryStatus: sale.deliveryStatus,
              },
            );
          }
          // reserved-stock / T1 (S4) — the handover delivers: an AT_DELIVERY
          // reservation becomes a SALE (no-op for an AT_SALE sale). Sale row
          // locked above, then the stock (journal lock order).
          await this.requireSaleStock().convertReservation({
            saleId,
            actor: { kind: 'user', userId: actorId },
          });
          payload = { saleId, deliveryStatus: 'DELIVERED', ...balance };
        }
        await this.saleRepo.markHandoverIdempotencySucceeded(
          idempotency.token,
          saleId,
          payload,
        );
        return payload;
      });
    });
  }

  /** reserved-stock / T2 — `fulfillmentMode` of a (locked) sale row. */
  private async fulfillmentModeOf(
    saleId: string,
  ): Promise<'DELIVERY' | 'PICKUP' | null> {
    const row = await this.tenantPrisma.getClient().sale.findFirst({
      where: { id: saleId, tenantId: this.tenantPrisma.getTenantId() },
      select: { fulfillmentMode: true },
    });
    return row?.fulfillmentMode ?? null;
  }

  /**
   * The shared collection core of `POST /sales/:id/payments` and of the
   * pickup handover (pos-orders-shipping / T3): catalog snapshots (owner) or
   * bot origin (reviewer), the SalePayment rows and recomputed balance, the
   * cash-ledger movement of a session-bound collection and the payment
   * events — all in the caller's transaction, on a locked CONFIRMED sale.
   */
  private async collectPayments(
    sale: Sale,
    actorId: string,
    normalizedPayments: CollectionPaymentEntry[],
    authMode: AddPaymentAuthMode,
    cashSessionId: string | undefined,
    // linked-customers / T13a — the locked sources of the parts of other
    // sucursales (null = none: the pre-T13a path).
    crossSources: LockedStoreCreditSource[] | null = null,
  ) {
    const tenantId = this.tenantPrisma.getTenantId();
    // Custom Payment Methods (custom-payment-methods / WU2 — D5):
    // owner mode resolves each non-credit entry with `paymentMethodId`
    // via the resolver and snapshots it under `metadataJson.catalog`.
    // Reviewer mode stays unchanged (origin key only).
    let paymentsToPersist: Array<{
      method: SupportedPaymentCollectionMethod;
      amountCents: number;
      reference?: string;
      metadataJson?: unknown;
      paymentMethodId?: string;
      sourceTenantId?: string;
    }>;
    if (authMode === 'reviewer') {
      paymentsToPersist = normalizedPayments.map((payment) => ({
        ...payment,
        method: 'transfer' as const,
        metadataJson: {
          origin: { kind: 'bot', channel: sale.channel },
        },
      }));
    } else {
      const ownerPayments: typeof normalizedPayments = [];
      for (const payment of normalizedPayments) {
        // `store_credit` never has a catalog row (a `paymentMethodId` with it
        // was already refused by the normalizer).
        if (!payment.paymentMethodId || payment.method === 'store_credit') {
          ownerPayments.push(payment);
          continue;
        }
        const resolved = await this.paymentMethodResolver.resolveActive({
          paymentMethodId: payment.paymentMethodId,
          tenantId,
          expectedCategory: payment.method,
        });
        const snapshot: {
          paymentMethodId: string;
          name: string;
          subtitle?: string;
        } = {
          paymentMethodId: payment.paymentMethodId,
          name: resolved.name,
        };
        if (resolved.subtitle !== null) {
          snapshot.subtitle = resolved.subtitle;
        }
        ownerPayments.push({
          ...payment,
          metadataJson: { catalog: snapshot },
        });
      }
      paymentsToPersist = ownerPayments;
    }

    const updated = await this.saleRepo.persistCollectedPayments({
      saleId: sale.id,
      userId: authMode === 'reviewer' ? null : actorId,
      payments: paymentsToPersist,
    });

    // bot-sale-cancel / S11 follow-up (doc 74 §13-12) — the `store_credit`
    // part is debited from the sale customer's balance in this transaction
    // (SALE_DEBIT, under the customer row lock the caller took first; 422
    // STORE_CREDIT_INSUFFICIENT {availableCents} rolls the payment rows
    // back). It is never money of the cash session (filtered below).
    //
    // linked-customers / T13a — `storeCreditCents` is the OWN-sucursal part
    // (identical to before without parts of other sucursales); each part of
    // another sucursal is debited in ITS ledger (locked source balance,
    // 422 STORE_CREDIT_INSUFFICIENT {tenantId, availableCents}) with its
    // payment row's source and a USE row.
    const storeCreditCents = paymentsToPersist.reduce(
      (sum, payment) =>
        payment.method === 'store_credit' && !isCrossStoreCredit(payment)
          ? sum + payment.amountCents
          : sum,
      0,
    );
    let storeCredit: {
      appliedCents: number;
      balanceAfterCents: number;
    } | null = null;
    if (storeCreditCents > 0) {
      if (!sale.customerId) throw storeCreditCustomerRequired();
      const movement = await applyStoreCreditMovement(
        this.tenantPrisma.getClient(),
        tenantId,
        {
          customerId: sale.customerId,
          type: 'SALE_DEBIT',
          amountCents: -storeCreditCents,
          saleId: sale.id,
          byUserId: actorId,
        },
      );
      storeCredit = {
        appliedCents: storeCreditCents,
        balanceAfterCents: movement.balanceAfterCents,
      };
    }
    let storeCreditSources: Array<{
      tenantId: string;
      appliedCents: number;
      balanceAfterCents: number;
    }> | null = null;
    const crossParts = paymentsToPersist.flatMap((payment, index) =>
      isCrossStoreCredit(payment) ? [{ payment, index }] : [],
    );
    if (crossParts.length > 0) {
      if (!sale.customerId) throw storeCreditCustomerRequired();
      if (!crossSources) throw sharedStoreCreditDisabled();
      assertSourcesCover(
        crossParts.map(({ payment }) => ({
          sourceTenantId: payment.sourceTenantId!,
          amountCents: payment.amountCents,
        })),
        crossSources,
      );
      storeCreditSources = [];
      for (const { payment, index } of crossParts) {
        const movement = await useCrossStoreCredit(
          this.tenantPrisma.getClient(),
          {
            saleTenantId: tenantId,
            source: sourceOf(crossSources, payment.sourceTenantId!),
            amountCents: payment.amountCents,
            saleId: sale.id,
            salePaymentId: updated.paymentIds[index],
            byUserId: actorId,
          },
        );
        storeCreditSources.push({
          tenantId: payment.sourceTenantId!,
          appliedCents: payment.amountCents,
          balanceAfterCents: movement.balanceAfterCents,
        });
      }
      // The response's store credit figures cover every part; the balance
      // left stays this sucursal's (read under its row lock).
      const ownBalance =
        storeCredit?.balanceAfterCents ??
        (await lockStoreCreditBalance(
          this.tenantPrisma.getClient(),
          tenantId,
          sale.customerId,
        )) ??
        0;
      storeCredit = {
        appliedCents:
          storeCreditCents +
          crossParts.reduce((sum, { payment }) => sum + payment.amountCents, 0),
        balanceAfterCents: ownBalance,
      };
    }

    // Cash-register closing / T4 — later collection: `changeDueCents` is
    // always 0 on this path, the created rows keep the resolved catalog /
    // bot-origin snapshots, and the movement lands in the SAME ambient
    // transaction as the SalePayment rows.
    if (cashSessionId !== undefined) {
      await this.requireCashLedger().recordPayments({
        sessionId: cashSessionId,
        actorId,
        saleId: sale.id,
        payments: paymentsToPersist.flatMap((payment, index) =>
          payment.method === 'store_credit'
            ? []
            : [
                {
                  paymentId: updated.paymentIds[index],
                  method: payment.method,
                  amountCents: payment.amountCents,
                  metadataJson: payment.metadataJson,
                },
              ],
        ),
        changeDueCents: 0,
        occurredAt: new Date(),
      });
    }

    const eventPayments = paymentsToPersist.map((payment, index) => ({
      paymentId: updated.paymentIds[index],
      method: payment.method,
      amountCents: payment.amountCents,
      reference: payment.reference ?? null,
    }));

    await this.publishPaymentReceivedEvents({
      saleId: sale.id,
      tenantId,
      actorId: authMode === 'reviewer' ? null : actorId,
      payments: eventPayments,
      paidCents: updated.paidCents,
      debtCents: updated.debtCents,
      occurredAt: new Date(),
      resultingPaymentStatus: updated.paymentStatus,
    });

    if (updated.debtCents === 0) {
      await this.publishSaleFullyPaidEvent({
        saleId: sale.id,
        tenantId,
        folio: sale.folio ?? 'N/A',
        totalCents: updated.totalCents,
        paidAt: new Date(),
      });
    }

    return { ...updated, storeCredit, storeCreditSources };
  }

  /**
   * linked-customers / T13a (S6, doc 76 §9.7) — the first locks of a
   * cancellation of a sale paid (in part) with store credit of other
   * sucursales: its payment sources and customer are read WITHOUT a lock,
   * then `SharedStoreCredit.lockForRestore` (advisory keys of the sale
   * customer and every source, then their rows, sorted) — the order of a
   * use. No such part = nothing (the pre-T13a path). Money always goes back
   * where it came from: no switch or group check here. Payments added
   * between this read and the sale lock (a concurrent abono) are restored
   * too; their source row is then locked late (still inside this
   * transaction; a deadlock is the retryable 409).
   */
  private async lockCrossStoreCreditRestore(saleId: string): Promise<void> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const { customerId, sources } = await readCrossSources(
      client,
      tenantId,
      saleId,
    );
    if (sources.length === 0) return;
    if (!this.sharedStoreCredit) return;
    await this.sharedStoreCredit.lockForRestore(
      client,
      customerId ? { tenantId, customerId } : null,
      sources,
    );
  }

  /**
   * T13a — the store credit of a cancelled sale that has parts of other
   * sucursales. Same totals as `planCancellationStoreCredit` (what was paid
   * with store credit comes back, deductions first out of the money part,
   * a STORE_CREDIT destination takes the rest of the net for the sale's
   * customer); the restore is split over the parts by
   * `splitStoreCreditRestore` (excess deduction: own part first, then the
   * other sucursales) and targeted by `planCancellationRestore` (the same
   * plan the previews use). Each part of another sucursal goes back to ITS
   * customer (SALE_CANCEL_RESTORE in its ledger + REVERSAL).
   *
   * T14 — a source customer that no longer exists: its share is credited to
   * the SALE's customer (SALE_CANCEL_RESTORE in the own ledger) and NO
   * REVERSAL is written (the source sucursal's liability to the customer is
   * gone, so it keeps owing the selling sucursal). Without a sale customer
   * that share, like the own parts, stays in the refund (money, as before).
   * The source rows are (re-)locked in (tenant, customer) order before
   * anything is written; a lost lock race anywhere here is the retryable
   * 409 CONCURRENT_UPDATE_CONFLICT, never a 500.
   */
  private async restoreCrossStoreCredit(
    sale: Pick<Sale, 'id' | 'customerId'>,
    input: {
      parts: Awaited<ReturnType<typeof readStoreCreditParts>>;
      grossCents: number;
      deductionsCents: number;
      destinationIsStoreCredit: boolean;
      now: Date;
      actor: { id: string; name: string | null } | null;
    },
  ): Promise<void> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    await mapLockRaceToConflict(async () => {
      const sources = crossSourcesOf(input.parts);
      const alive = new Set<string>();
      for (const [key, source] of sources) {
        const balance = await lockStoreCreditBalance(
          client,
          source.tenantId,
          source.customerId,
        );
        if (balance !== null) alive.add(key);
      }
      const customerId = sale.customerId ?? null;
      const plan = planCancellationRestore({
        parts: input.parts,
        grossCents: input.grossCents,
        deductionsCents: input.deductionsCents,
        destinationIsStoreCredit: input.destinationIsStoreCredit,
        hasCustomer: customerId !== null,
        sourceExists: (source) => alive.has(sourceKeyOf(source)),
      });
      const created = await client.saleRefund.findFirstOrThrow({
        where: { tenantId, saleId: sale.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      const ownCreditCents = (fromSource: boolean) =>
        plan.shares
          .filter(
            (share) =>
              share.target === 'OWN_CUSTOMER' &&
              (share.part.source !== null) === fromSource,
          )
          .reduce((sum, share) => sum + share.restoreCents, 0);
      const toSaleCustomer = (
        amountCents: number,
        type: 'SALE_CANCEL_RESTORE' | 'REFUND_CREDIT',
      ) =>
        customerId === null
          ? Promise.resolve()
          : creditRefundToStoreCredit(client, tenantId, {
              refundId: created.id,
              customerId,
              saleId: sale.id,
              amountCents,
              type,
              actor: input.actor,
              atCreation: true,
              now: input.now,
            });
      await toSaleCustomer(ownCreditCents(false), 'SALE_CANCEL_RESTORE');
      for (const { part, restoreCents, target } of plan.shares) {
        if (target !== 'SOURCE' || part.source === null) continue;
        await restoreRefundToSourceStoreCredit(client, tenantId, {
          refundId: created.id,
          saleId: sale.id,
          salePaymentId: part.paymentId,
          source: part.source,
          amountCents: restoreCents,
          actor: input.actor,
          now: input.now,
        });
      }
      // T14 — shares whose source customer was deleted: no REVERSAL.
      await toSaleCustomer(ownCreditCents(true), 'SALE_CANCEL_RESTORE');
      await toSaleCustomer(plan.refundCreditCents, 'REFUND_CREDIT');
    });
  }

  /**
   * linked-customers / T14 (doc 76 §9.7) — what a cancellation of the sale
   * would settle with store credit (`planCancellationRestore`, the plan the
   * restore executes): the bot's REFUND_DESTINATION_REQUIRED check and the
   * 202 refundPreview use it so preview and execution agree, also for parts
   * of other sucursales (live source → back there; deleted source → the
   * sale's customer; no sale customer → money). Unlocked reads: the parts
   * and, only when there are parts of other sucursales, which of their
   * customers still exist.
   */
  private async expectedCancellationStoreCreditedCents(
    sale: Pick<Sale, 'id' | 'customerId'>,
    input: {
      grossCents: number;
      deductionsCents: number;
      destinationIsStoreCredit: boolean;
    },
  ): Promise<number> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const parts = await readStoreCreditParts(client, tenantId, sale.id);
    const sources = crossSourcesOf(parts);
    const alive = new Set<string>();
    if (sources.length > 0) {
      const ids = sources.map(([, source]) => source.customerId);
      const rows = await client.$queryRaw<
        Array<{ tenantId: string; id: string }>
      >(Prisma.sql`
        SELECT "tenantId", "id" FROM "customers" WHERE "id" = ANY(${ids})`);
      for (const row of rows) {
        alive.add(sourceKeyOf({ tenantId: row.tenantId, customerId: row.id }));
      }
    }
    return planCancellationRestore({
      parts,
      grossCents: input.grossCents,
      deductionsCents: input.deductionsCents,
      destinationIsStoreCredit: input.destinationIsStoreCredit,
      hasCustomer: (sale.customerId ?? null) !== null,
      sourceExists: (source) => alive.has(sourceKeyOf(source)),
    }).storeCreditedCents;
  }

  /**
   * linked-customers / T13a (S6, doc 76 §9.7) — the first locks of a charge
   * or an abono that uses the store credit of other sucursales: reads the
   * sale's customer WITHOUT a lock and takes `SharedStoreCredit.lockSources`
   * (group advisory keys, then the customer rows of this customer and the
   * sources, sorted). Runs BEFORE every other customer / sale lock of the
   * caller. The switch / link refusals are kept (`refusal`) and answered by
   * `crossSourcesFor` after the sale's own checks (a 404 of someone else's
   * sale stays a 404). No customer at the read = nothing locked.
   */
  private async lockCrossStoreCredit(
    saleId: string,
    sourceTenantIds: readonly string[],
  ): Promise<CrossStoreCreditLock> {
    const tenantId = this.tenantPrisma.getTenantId();
    const client = this.tenantPrisma.getClient();
    const [row] = await client.$queryRaw<Array<{ customerId: string | null }>>(
      Prisma.sql`
        SELECT s."customerId" FROM "sales" s
        WHERE s."id" = ${saleId} AND s."tenantId" = ${tenantId}`,
    );
    const customerId = row?.customerId ?? null;
    if (!customerId) return { customerId: null, sources: [], refusal: null };
    if (!this.sharedStoreCredit) {
      return { customerId, sources: [], refusal: sharedStoreCreditDisabled() };
    }
    try {
      const sources = await this.sharedStoreCredit.lockSources(
        client,
        { tenantId, customerId },
        sourceTenantIds,
      );
      return { customerId, sources, refusal: null };
    } catch (error) {
      if (
        error instanceof BusinessRuleViolationError &&
        (error.code === 'SHARED_STORE_CREDIT_DISABLED' ||
          error.code === 'STORE_CREDIT_SOURCE_NOT_LINKED')
      ) {
        return { customerId, sources: [], refusal: error };
      }
      throw error;
    }
  }

  /**
   * T13a — under the sale lock: null = no part of another sucursal; [] = the
   * sale has no customer (STORE_CREDIT_CUSTOMER_REQUIRED answers later); a
   * customer other than the one locked → retryable 409 (locking the new one
   * now would invert the order); then the kept refusal, else the sources.
   */
  private crossSourcesFor(
    cross: CrossStoreCreditLock | null,
    saleCustomerId: string | null,
  ): LockedStoreCreditSource[] | null {
    if (cross === null) return null;
    if (saleCustomerId === null) return [];
    if (cross.customerId !== saleCustomerId) {
      throw new ConcurrentLockConflictError();
    }
    if (cross.refusal) throw cross.refusal;
    return cross.sources;
  }

  /**
   * bot-sale-cancel / S11 follow-up — locks the customer of a sale `FOR NO
   * KEY UPDATE` (the store credit ledger lock) BEFORE the sale row, and
   * returns its id (null: no such sale / no customer). The id is read
   * unlocked, so callers re-check it under the sale lock.
   */
  private async lockSaleCustomer(saleId: string): Promise<string | null> {
    const tenantId = this.tenantPrisma.getTenantId();
    const row = await this.tenantPrisma.getClient().sale.findFirst({
      where: { id: saleId, tenantId },
      select: { customerId: true },
    });
    if (!row?.customerId) return null;
    const balance = await lockStoreCreditBalance(
      this.tenantPrisma.getClient(),
      tenantId,
      row.customerId,
    );
    return balance === null ? null : row.customerId;
  }

  /**
   * PATCH /sales/:saleId/payments/:paymentId/reference
   *
   * Updates the `reference` of an existing payment belonging to the given
   * sale. `reference` accepts a string (non-empty) or null (clear); an empty
   * string is normalized to null so the stored value stays nullable. The
   * update is scoped to the sale via the repository port, so a payment that
   * does not belong to the sale (or does not exist) yields a 404.
   *
   * move-sale verify M1 (doc 79 §7) — a MOVED sale (the origin of a move) is
   * read-only: 422 `SALE_MOVED`, checked under the sale row lock (the move
   * takes the same lock). A CANCELED sale keeps its editable reference.
   * L14 — the guard locks and reads only the status (no aggregate load); a
   * sale outside this branch ends in the same 404 before any write, and the
   * repository write names the tenant too (SalePayment is not auto-scoped).
   */
  async updatePaymentReference(
    saleId: string,
    paymentId: string,
    dto: UpdateSalePaymentReferenceDto,
  ) {
    const normalized = dto.reference?.trim() ? dto.reference : null;

    const updated = await this.saleRepo.runInTransaction(async () => {
      const status = await this.saleRepo.findStatusForUpdate(saleId);
      // Not in this sucursal (tenant-qualified lookup): the same 404 as a
      // payment outside the sale, before any write.
      if (status === null) return null;
      if (status === 'MOVED') throw new SaleMovedError();
      return this.saleRepo.updatePaymentReference({
        saleId,
        paymentId,
        reference: normalized,
      });
    });

    if (!updated) {
      throw new EntityNotFoundError('SalePayment', paymentId);
    }

    return updated;
  }
}
