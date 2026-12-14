import type { SaleLinePetView } from '../../customer-pets/domain/customer-pet-sale-line';
import type { StaffSaleHoldView } from './sale-hold';
import { Sale } from './sale.entity';
import { SaleItem, type SaleItemZeroPriceApproval } from './sale-item.entity';
import type { ShippingAddressSnapshot } from './shipping-address-snapshot';
import type { SaleShippingAddressView } from './shipping-address-source-status';
import type {
  AppliedOrderPromotionSnapshot,
  SaleCancelReason,
} from './sale.entity';
import type {
  SalesListBaseFilter,
  SalesListExtendedFilter,
} from '../dto/sales-list-filter.types';
import type {
  OrderDetailFacts,
  OrderDetailView,
  OrderListFacts,
} from '../orders/pos-order-read';
import type { Prisma } from '@prisma/client';
import type { StoredRefundDestination } from './refund-destination';

/** sales-history-redesign S1 — one line of a `GET /sales` row preview. */
export type SaleListItemPreview = {
  productName: string;
  variantName: string | null;
  quantity: number;
};

export type PersistedChargePayment = {
  method:
    | 'cash'
    | 'card_credit'
    | 'card_debit'
    | 'transfer'
    | 'voucher'
    | 'other'
    // bot-sale-cancel / T4 (S11) — «Saldo a favor» (charge / bot checkout).
    | 'store_credit';
  amountCents: number;
  reference?: string;
  // Custom Payment Methods (custom-payment-methods / WU2 — D7): the
  // sales service attaches a `metadataJson` snapshot under the
  // dedicated `catalog` key when an entry carried a `paymentMethodId`.
  // The adapter writes `undefined → Prisma.JsonNull` exactly like
  // `persistCollectedPayments` so legacy charge rows stay absent on
  // the wire.
  metadataJson?: unknown;
};

export type PersistedSalePaymentRecord = {
  paymentId: string;
  method:
    | 'cash'
    | 'card_credit'
    | 'card_debit'
    | 'transfer'
    | 'voucher'
    | 'other'
    | 'store_credit';
  amountCents: number;
  reference: string | null;
};

export type PersistedSaleRefundRecord = {
  salePaymentId: string | null;
  method:
    | 'cash'
    | 'card_credit'
    | 'card_debit'
    | 'transfer'
    | 'voucher'
    | 'other'
    | 'credit'
    | 'store_credit';
  /** The NET owed (bot-sale-cancel / T2: gross − deductions). */
  amountCents: number;
  reason: NonNullable<ReturnType<Sale['toResponse']>['cancelReason']>;
  /** bot-sale-cancel / T2 (S12) — what was paid; omitted = amountCents. */
  grossCents?: number;
  /** bot-sale-cancel / T2 (S12) — the applied deductions snapshot. */
  deductions?: ReadonlyArray<Record<string, unknown> | object>;
  /** bot-sale-cancel / T3 (S10) — where the money goes; omitted = none. */
  destination?: StoredRefundDestination | null;
};

/**
 * pending-refund-obligations / prf-2 — domain tender-method union for a
 * refund obligation. Mirrors the lowercase union already carried by
 * `PersistedSaleRefundRecord.method` so the read path speaks the same
 * domain language instead of leaking the Prisma `SalePaymentMethod` enum.
 */
export type SaleRefundMethod =
  | 'cash'
  | 'card_credit'
  | 'card_debit'
  | 'transfer'
  | 'voucher'
  | 'other'
  | 'credit'
  | 'store_credit';

/**
 * pending-refund-obligations / prf-2 — minimal read projection for a
 * PENDING refund obligation.
 *
 * Carries ONLY the fields the pending-refund listing needs. Nested
 * relations (`sale`, `salePayment`, customer) are deliberately absent:
 * any nested relation would need its own tenant predicate, so v1 omits
 * them instead of widening the isolation surface.
 */
export type PendingSaleRefundRecord = {
  id: string;
  /** bot-sale-cancel / T4 — null for a store credit payout. */
  saleId: string | null;
  method: SaleRefundMethod;
  amountCents: number;
  settledCents: number;
  outstandingCents: number;
  reason: SaleCancelReason;
  status: 'PENDING';
  createdAt: Date;
};

/**
 * pending-refund-obligations / prf-2 — bounded offset pagination input.
 * Same 1-based `page` / `limit` contract used by the neighboring sale
 * list queries (`findManyConfirmed`).
 */
export type PendingRefundPageInput = {
  page: number;
  limit: number;
};

/** rfs-2 — write input for one real money return; `settledAt` is the required
 * client cash-event date and method/reference belong to this installment. */
/**
 * bot-sale-cancel / T3 (doc 74 §5.6) — how a refund installment is paid: the
 * refund tenders plus `bank_transfer` (SPEI to the customer's CLABE).
 * `store_credit` is reserved for the automatic T4 settlements and never
 * accepted on the settlement route.
 */
export type RefundSettlementMethod = SaleRefundMethod | 'bank_transfer';

export type SettleRefundInput = {
  refundId: string;
  settledByUserId: string | null;
  amountCents: number;
  method: RefundSettlementMethod;
  reference: string | null;
  settledAt: Date;
};

/** rfs-2 — one atomic append result: cumulative ledger total plus the
 * outstanding balance derived from the immutable obligation amount. */
export type RefundSettlementResult = {
  settlementId: string;
  /** bot-sale-cancel / T4 — null for a store credit payout. */
  saleId: string | null;
  settledCents: number;
  outstandingCents: number;
  /** bot-sale-cancel / T3 — the refund's version after the settlement. */
  version?: number;
};

export type DraftCustomerSummary = {
  id: string;
  firstName: string;
  lastName: string | null;
  /** bot-sale-cancel / T4 (S11, doc 74 §7) — store credit, ≥ 0. */
  storeCreditBalanceCents?: number;
};

export type DraftShippingAddressSummary = {
  id: string | null;
  street: string | null;
  exteriorNumber: string | null;
  interiorNumber: string | null;
  zipCode: string | null;
  neighborhood: string | null;
  municipality: string | null;
  city: string | null;
  state: string | null;
};

export type DraftSaleResponse = ReturnType<Sale['toResponse']> & {
  customer: DraftCustomerSummary | null;
  shippingAddress: DraftShippingAddressSummary | null;
  /**
   * pos-orders-shipping / T3 — the preview total of the lines; `totalCents`
   * is `merchandiseTotalCents + shippingChargeCents` (what the charge will
   * collect). Optional only so older repository mocks type-check.
   */
  merchandiseTotalCents?: number;
  shippingChargeCents?: number;
  /** pos-orders-shipping / T3 — the order block; null for a counter draft. */
  order?: OrderDetailView | null;
};

/**
 * delivery-routes / WU2 + ODD O1 — outcome of the tenant-qualified
 * CONDITIONAL `markSaleDelivered` transition. See the port method doc for
 * the semantics carried by each variant.
 */
export type MarkSaleDeliveredOutcome =
  | { kind: 'delivered' }
  | { kind: 'not_deliverable' }
  | { kind: 'missing' };

/**
 * Sale Repository Port - defines persistence operations for Sales
 *
 * This is a port (interface) in hexagonal architecture.
 * Concrete implementation (adapter) will be in infrastructure layer.
 */
export interface ISaleRepository {
  /**
   * Save a sale (create or update)
   */
  save(sale: Sale): Promise<Sale>;

  saveDraftItems(sale: Sale): Promise<Sale>;

  /**
   * Find sale by ID
   */
  findById(id: string): Promise<Sale | null>;

  findDraftResponseById(id: string): Promise<DraftSaleResponse | null>;

  /**
   * Find all DRAFT sales owned by a user
   */
  findDraftsByUserId(userId: string): Promise<Sale[]>;

  /**
   * drafts-customer-summary — the current user's DRAFT rows as served by
   * `GET /sales/drafts`: `toResponse()` plus the same `customer` /
   * `shippingAddress` summaries as `findDraftResponseById`, newest first,
   * loaded with a bounded number of queries (no per-row reads).
   */
  findDraftResponsesByUserId(userId: string): Promise<DraftSaleResponse[]>;

  /**
   * Delete a sale by ID
   */
  delete(id: string): Promise<void>;

  /**
   * Find a sale by id and lock it for charge transaction.
   */
  findByIdForUpdate(id: string): Promise<Sale | null>;

  /**
   * move-sale L14 — locks the sale row `FOR UPDATE` (tenant-qualified) and
   * reads only its status; null when the sale is not in this tenant. For
   * writes that only need the status guard (no aggregate load).
   */
  findStatusForUpdate(id: string): Promise<Sale['status'] | null>;

  /**
   * Locks the sale row `FOR UPDATE` (tenant-qualified; no-op when it does not
   * exist) WITHOUT reading it. First step of the lock order sales row → pets
   * → sale_items rows for the draft writes that carry a pet (customer-pets /
   * T3).
   */
  lockSaleForUpdate(id: string): Promise<void>;

  /**
   * zero-price-lines / T1 review R3-002 — the non-blocking twin of
   * `lockSaleForUpdate` for best-effort work (the draft READ reprice): takes
   * the sales row `FOR UPDATE SKIP LOCKED` and caps every later lock wait of
   * the SAME transaction with a short `lock_timeout`. Returns false, without
   * waiting, when another transaction (a charge, an edit) holds the row or
   * the row does not exist. Must run inside `runInTransaction`.
   */
  tryLockSaleForUpdate(id: string): Promise<boolean>;

  acquireChargeIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  markChargeIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void>;

  acquirePaymentIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  markPaymentIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void>;

  /**
   * pos-orders-shipping / T3 — `sale_handover` slot of `POST
   * /sales/:id/handover`. Called inside the handover transaction
   * (conflict-safe acquire), so a rejected handover rolls the slot back.
   */
  acquireHandoverIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  markHandoverIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void>;

  /**
   * pos-orders-shipping / T3 — conditional STORE_PICKUP handover flip:
   * `{ id, tenant, CONFIRMED, STORE_PICKUP, PENDING }` → `DELIVERED`.
   * Returns false when no row matched (the caller re-checked under lock).
   */
  markPickupHandedOver(saleId: string): Promise<boolean>;

  /**
   * customer-collection / T2 — `customer_collection` slot (`saleId` stays
   * null: a collection spans several sales). Must run inside the caller's
   * transaction (conflict-safe acquire), so a rejected collection rolls the
   * slot back with everything else.
   */
  acquireCollectionIdempotency(
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  /** Throws unless exactly one `customer_collection` slot row is updated. */
  markCollectionIdempotencySucceeded(
    token: string,
    payload: unknown,
  ): Promise<void>;

  acquireCancellationIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  markCancellationIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void>;

  /**
   * bot-sale-cancel / T1 (S2) — the bot's optional `X-Idempotency-Key` slot
   * of `POST /chatbot-api/sales/:saleId/cancel`. Acquired INSIDE the cancel
   * transaction (conflict-safe branch), so any refusal rolls the slot back
   * and a retry with the same key runs again. `key` is already scoped to the
   * credential; `requestHash` binds the sale only (another reason replays,
   * another sale conflicts). Stamped with
   * `markCancellationIdempotencySucceeded`.
   */
  acquireBotCancellationIdempotency(
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  /** pay-in-store-pickup / T6 — POST /sales/:id/hold/expire idempotency slot. */
  acquireHoldExpireIdempotency(
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  markHoldExpireIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void>;

  /**
   * Q3 / WU2 — Bot sale registration idempotency. Reserves the
   * `SaleIdempotency` slot atomically for `operation='bot_sale_register'`
   * (D8). Unlike the charge/payment/cancel variants, the `saleId` is
   * `null` at acquire time and only filled by
   * `markSaleRegistrationIdempotencySucceeded` after `confirmBotSale`
   * produces the real sale id.
   *
   * Returns the same four-outcome discriminated union as the other
   * idempotency acquire methods — `replay` (caller returns the cached
   * `BotSaleResponse`), `conflict` (caller throws
   * `IDEMPOTENCY_KEY_CONFLICT`, 409), `in_flight` (caller throws
   * `IDEMPOTENCY_KEY_IN_FLIGHT`, 409), `acquired` (caller proceeds to
   * `confirmBotSale` and stamps SUCCEEDED).
   */
  acquireSaleRegistrationIdempotency(
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  markSaleRegistrationIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void>;

  /**
   * shipping-zones / T7 — free a `bot_sale_register` slot that is still
   * IN_FLIGHT after `confirmBotSale` rejected a shipping quote. That
   * rejection rolled back the whole confirmation, so no sale exists and the
   * same key may be retried with a fresh quote. Other failures keep D10.
   */
  releaseSaleRegistrationIdempotency(token: string): Promise<void>;

  /** rfs-2 — settlement idempotency; same union as the other acquires, keyed
   * by `refund:settle:<refundId>:<key>`; stale IN_FLIGHT reclaims post-lease. */
  acquireSettlementIdempotency(
    refundId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  >;

  /** rfs-2 — release an acquired settlement token after its guarded
   * transaction rolled back; tenant + operation + IN_FLIGHT scoped. */
  releaseSettlementIdempotency(token: string): Promise<void>;

  /** rfs-2 — stamp the settlement slot SUCCEEDED with the PARENT sale id. */
  markSettlementIdempotencySucceeded(
    token: string,
    saleId: string | null,
    payload: unknown,
  ): Promise<void>;

  runInTransaction<T>(work: () => Promise<T>): Promise<T>;

  /**
   * delivery-routes / WU2 + ODD O1 — Narrow, tenant-qualified CONDITIONAL
   * transition for the route flow's `Sale.deliveryStatus='DELIVERED'` mirror
   * write (design ADR-3).
   *
   * Runs inside the caller-supplied `tx` (the route check-in passes the same
   * client it uses for the stop update, so both commit — or roll back —
   * atomically) and re-evaluates the persisted sale lifecycle IN THE
   * PREDICATE instead of trusting a caller-side pre-read:
   *
   * ```
   * tx.sale.updateMany({
   *   where: { id, tenantId, status: 'CONFIRMED',
   *            deliveryStatus: { in: ['PENDING', 'SHIPPED', 'DELIVERED'] } },
   *   data: { deliveryStatus: 'DELIVERED' },
   * })
   * ```
   *
   * A concurrent cancellation that committed first therefore loses: the
   * predicate no longer matches and NO row is written. `tenantId` is
   * required in the `where` clause as defense in depth on top of the
   * `TenantPrismaService` CLS-injection, so a cross-tenant sale can never be
   * mutated even if a future tenant-scoping regression sneaks past the
   * allowlist.
   *
   * Already-`DELIVERED` sales stay inside the predicate so a completed-stop
   * replay remains a successful, idempotent write. `NOT_APPLICABLE` is
   * deliberately EXCLUDED: that state means the delivery-routes flow does
   * not own the sale's delivery lifecycle.
   *
   * A conditional miss is classified with one explicit `{ id, tenantId }`
   * read on the SAME `tx`, so a missing sale and another tenant's sale are
   * indistinguishable to the caller (no tenant-existence disclosure):
   *   - `{ kind: 'delivered' }` — the conditional write matched (fresh flip
   *     or already-delivered replay).
   *   - `{ kind: 'not_deliverable' }` — the sale exists in the caller's
   *     tenant but its persisted lifecycle forbids the flip (e.g. CANCELED,
   *     or `deliveryStatus='NOT_APPLICABLE'`). The caller maps this to
   *     `SaleNotDeliverableError` (HTTP 422).
   *   - `{ kind: 'missing' }` — no `{ id, tenantId }` match (missing or
   *     foreign). The caller maps this to its own 404 contract.
   */
  markSaleDelivered(
    tx: Prisma.TransactionClient,
    input: { tenantId: string; saleId: string },
  ): Promise<MarkSaleDeliveredOutcome>;

  allocateNextFolio(now?: Date): Promise<string>;

  persistChargeConfirmation(input: {
    saleId: string;
    shippingAddressSnapshot?: ShippingAddressSnapshot | null;
    userId: string;
    payments: PersistedChargePayment[];
    subtotalCents: number;
    discountCents: number;
    totalCents: number;
    paidCents: number;
    debtCents: number;
    changeDueCents: number;
    paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
    channel?: 'POS' | 'ONLINE';
    register?: string;
    deliveryStatus?: 'PENDING' | 'DELIVERED' | 'NOT_APPLICABLE' | 'SHIPPED';
    /** reserved-stock / T1 (S8) — the stock mode the charge applied. */
    stockMode?: 'AT_SALE' | 'AT_DELIVERY';
    /** Bot-only shipment snapshot; omitted for legacy and POS charges. */
    shippingChargeCents?: number;
    shippingApprovalId?: string;
    shippingQuoteId?: string | null;
    /** shipping-zones / T7 — verified backend quote (unique: single use). */
    shippingQuoteRecordId?: string;
    fulfillmentMode?: 'DELIVERY' | 'PICKUP';
    customerId?: string | null;
    sellerUserId?: string | null;
    dueDate?: Date | null;
    /**
     * payment-reminders / T1 (S1): bot confirmations only. When `true`, the
     * row also gets `paymentDueAt = confirmedAt + paymentDeadlineHours`, the
     * tenant's chatbot attention setting read on the same transaction.
     */
    paymentDueFromSettings?: boolean;
    confirmedAt: Date;
    folio: string;
    /**
     * Work Unit 5 — W1 fix. When provided, the SaleItem rows are
     * deleteMany + createMany-re-written INSIDE the charge tx so the
     * charge-time recomputed per-line promo state (promotionId /
     * discountAmountCents / unitPriceCents) is persisted alongside the
     * charged total. Same pattern as `save`. When omitted, no item re-write
     * happens (back-compat for non-promo charges).
     */
    items?: ReadonlyArray<SaleItem>;
    /**
     * Work Unit 5 — C2 audit. When provided (incl. explicit null), the
     * `sale_promotion_applied` row is upserted (non-null) or deleted
     * (null). When omitted entirely, the table is left alone (back-compat).
     */
    appliedOrderPromotion?: AppliedOrderPromotionSnapshot | null;
  }): Promise<PersistedSalePaymentRecord[]>;

  persistCancellation(
    sale: Sale,
    refunds: PersistedSaleRefundRecord[],
    /**
     * audit-fixes D8 — optional free text stored beside `cancelReason`.
     * bot-sale-cancel / T1 (S6) — `canceledVia`: the channel of the
     * cancellation (omitted = column untouched).
     */
    options?: {
      cancelNote?: string | null;
      canceledVia?: 'BOT' | 'POS' | 'SYSTEM';
    },
  ): Promise<void>;

  /**
   * bot-sale-cancel / T1 — what a cancel response reads back about a
   * cancelled sale: its channel and its refund obligation rows (oldest
   * first; one per sale from T1, one per payment before).
   */
  findCancellationFacts(saleId: string): Promise<{
    canceledVia: 'BOT' | 'POS' | 'SYSTEM' | null;
    refunds: Array<{
      id: string;
      amountCents: number;
      settledCents: number;
      /** bot-sale-cancel / T3 — the destination columns. */
      destinationType?: 'BANK_TRANSFER' | 'STORE_CREDIT' | null;
      destinationClabe?: string | null;
      destinationHolderName?: string | null;
    }>;
  }>;

  persistCollectedPayment(input: {
    saleId: string;
    method:
      | 'cash'
      | 'card_credit'
      | 'card_debit'
      | 'transfer'
      | 'voucher'
      | 'other';
    amountCents: number;
    reference?: string | null;
    userId: string | null;
    metadataJson?: unknown;
  }): Promise<{
    paymentId: string;
    paidCents: number;
    debtCents: number;
    paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
    totalCents: number;
  }>;

  persistCollectedPayments(input: {
    saleId: string;
    userId: string | null;
    /** customer-collection / T2 — the «Cobrar todo» the rows belong to. */
    collectionId?: string;
    payments: Array<{
      method:
        | 'cash'
        | 'card_credit'
        | 'card_debit'
        | 'transfer'
        | 'voucher'
        | 'other'
        // bot-sale-cancel / S11 follow-up — «Saldo a favor» on an abono (the
        // caller debits the customer's balance in the same transaction).
        | 'store_credit';
      amountCents: number;
      reference?: string | null;
      metadataJson?: unknown;
    }>;
  }): Promise<{
    paymentIds: string[];
    paidCents: number;
    debtCents: number;
    paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
    totalCents: number;
  }>;

  updatePaymentReference(input: {
    saleId: string;
    paymentId: string;
    reference: string | null;
  }): Promise<{
    paymentId: string;
    method: string;
    amountCents: number;
    reference: string | null;
    paidAt: Date;
  } | null>;

  findManyConfirmed(
    input: SalesListExtendedFilter & {
      page: number;
      limit: number;
      /**
       * Ties break by `confirmedAt`, then `id`, in the same direction.
       * `debtCents` sorts by the open debt (canceled sales count as 0).
       */
      sortBy: 'confirmedAt' | 'totalCents' | 'createdAt' | 'debtCents';
      sortOrder: 'asc' | 'desc';
    },
  ): Promise<
    Array<{
      id: string;
      folio: string | null;
      status: string;
      /** pay-in-store-pickup / T5 (S7). Absent on older repository mocks. */
      channel?: 'POS' | 'ONLINE';
      /** pay-in-store-pickup / T5 (S7) — null unless canceled. Absent on older repository mocks. */
      cancelReason?: SaleCancelReason | null;
      /** bot-sale-cancel / T1 (S6). Absent on older repository mocks. */
      canceledVia?: 'BOT' | 'POS' | 'SYSTEM' | null;
      /** reserved-stock / T2 (S7). Absent on older repository mocks. */
      hasStockShortage?: boolean;
      paymentStatus: string | null;
      deliveryStatus: string;
      totalCents: number;
      debtCents: number;
      confirmedAt: Date | null;
      dueDate: string | null;
      /** bot-sale-cancel / T4.1 — + `storeCreditBalanceCents` (doc 74). */
      customer: {
        id: string;
        name: string;
        storeCreditBalanceCents?: number;
      } | null;
      cashier: { id: string; name: string };
      seller: { id: string; name: string } | null;
      paymentMethods: string[];
      /** Snapshot plus source status; null when the sale has no snapshot. */
      shippingAddress: SaleShippingAddressView | null;
      /**
       * pos-orders-shipping / T3 — order facts (null for a counter sale);
       * the service adds the caller's `actions`. Absent on older mocks.
       */
      order?: OrderListFacts | null;
      /** pay-in-store-pickup / T1 — null without a payment intent. Absent on older repository mocks. */
      hold?: StaffSaleHoldView | null;
      /**
       * sales-history-redesign S1 (contract §1) — first 3 lines (`createdAt`,
       * then `id`) from the line snapshot; `[]` without lines. One extra query
       * per page, never per row.
       */
      itemsPreview: SaleListItemPreview[];
      /** Number of lines of the sale (not units). */
      itemsCount: number;
    }>
  >;

  /**
   * GET /sales `pagination.total` + `filterSummary`: one aggregate over the
   * rows `findManyConfirmed` can return for the same filters (same WHERE, no
   * paging/sorting). `count` is the row count, `totalCents` sums
   * `totalCents` (canceled included when the filter includes them) and
   * `debtCents` sums the open debt (canceled sales count as 0). The adapter
   * MUST normalize null sums (empty match) to 0.
   */
  aggregateManyConfirmed(input: SalesListExtendedFilter): Promise<{
    count: number;
    totalCents: number;
    debtCents: number;
  }>;

  countConfirmed(input: SalesListBaseFilter): Promise<number>;

  /**
   * Customer sales history — WU backend summary block. Single Prisma
   * `aggregate` call replaces the dedicated `countConfirmed` query for
   * the GET /sales summary block: returns `salesCount` (`_count._all`)
   * + `totalSoldCents` (`_sum.totalCents`) + `outstandingDebtCents`
   * (`_sum.debtCents`) in one DB roundtrip — no extra DB query added.
   *
   * Same base filters as `countConfirmed` (confirmed-only, customerId
   * honored, etc.) so `summary.salesCount === counts.all` holds by
   * construction. `pagination.total` uses `aggregateManyConfirmed` instead.
   *
   * The adapter MUST normalize Prisma's null sums (empty match) to 0
   * before returning so the wire shape is `number` (never null).
   */
  aggregateSummaryConfirmed(input: SalesListBaseFilter): Promise<{
    salesCount: number;
    totalSoldCents: number;
    outstandingDebtCents: number;
  }>;

  groupByPaymentStatusConfirmed(input: SalesListBaseFilter): Promise<
    Array<{
      paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT' | null;
      _count: { _all: number };
    }>
  >;

  countNotDeliveredConfirmed(input: SalesListBaseFilter): Promise<number>;

  /**
   * sales-history-redesign S3 (contract §7) — overdue sales under the BASE
   * filters: CONFIRMED (base default), `openDebtCents > 0`, `dueDate <
   * overdueBefore` (00:00Z of the local today: the due day is the UTC date of
   * `dueDate`). `debtCents` sums the open debt, `oldestDueDate` is the
   * minimum `dueDate` (null when none). Null sums are normalized to 0.
   */
  aggregateOverdueConfirmed(
    input: SalesListBaseFilter,
    overdueBefore: Date,
  ): Promise<{ count: number; debtCents: number; oldestDueDate: Date | null }>;

  /**
   * sales-history-redesign S4 (contract §5.2) — CONFIRMED sales of one
   * customer grouped by local month of `confirmedAt` in `timeZone`, over the
   * local dates `[from, to)` (`YYYY-MM-DD`). Sparse: months without sales are
   * absent (the service fills them). Tenant-scoped.
   */
  findMonthlyConfirmedByCustomer(input: {
    customerId: string;
    from: string;
    to: string;
    timeZone: string;
  }): Promise<Array<{ month: string; saleCount: number; totalCents: number }>>;

  /**
   * pending-refund-obligations / prf-2 — tenant-scoped page of PENDING
   * `SaleRefund` obligations.
   *
   * Ordering is oldest-first (`createdAt asc`, then `id asc`) and the
   * adapter applies top-level `tenantId`, `status: 'PENDING'` and
   * `amountCents > settledCents`, so fully settled rows are excluded.
   */
  findManyPendingRefunds(
    input: PendingRefundPageInput,
  ): Promise<PendingSaleRefundRecord[]>;

  /**
   * pending-refund-obligations / prf-2 — total PENDING refund
   * obligations with positive outstanding, feeding the listing's
   * pagination metadata. MUST share the exact predicate of
   * `findManyPendingRefunds` so `total` matches the page source.
   */
  countPendingRefunds(): Promise<number>;

  /** rfs-2 — atomic append. MUST run inside an ambient `runInTransaction`:
   * locks the obligation (`FOR UPDATE`), re-sums the append-only ledger under
   * that lock (authoritative over the cached counter) and rewrites the parent
   * `settledCents` to `ledgerSum + amountCents`. Missing/foreign →
   * `REFUND_NOT_FOUND`; non-positive → `INVALID_SETTLEMENT_AMOUNT`; covered or
   * overpaid → `REFUND_ALREADY_SETTLED` / `SETTLEMENT_EXCEEDS_REFUND`. */
  settleRefund(input: SettleRefundInput): Promise<RefundSettlementResult>;

  findOneWithRelations(id: string): Promise<{
    id: string;
    folio: string | null;
    status: string;
    channel: 'POS' | 'ONLINE';
    register: string;
    confirmedAt: Date | null;
    dueDate: Date | null;
    createdAt: Date;
    subtotalCents: number;
    discountCents: number;
    /** Additive confirmed-sale snapshot. Absent on older repository mocks. */
    shippingChargeCents?: number;
    /** shipping-zones / T7 — bot DELIVERY/PICKUP; null for POS and legacy. */
    fulfillmentMode?: 'DELIVERY' | 'PICKUP' | null;
    totalCents: number;
    paidCents: number;
    debtCents: number;
    changeDueCents: number;
    paymentStatus: string | null;
    deliveryStatus: 'PENDING' | 'DELIVERED' | 'NOT_APPLICABLE' | 'SHIPPED';
    /** reserved-stock / T1 (S8). Absent on older repository mocks. */
    stockMode?: 'AT_SALE' | 'AT_DELIVERY';
    /** reserved-stock / T2 (S7). Absent on older repository mocks. */
    hasStockShortage?: boolean;
    /** bot-sale-cancel / T4 — `storeCreditBalanceCents` (doc 74 §7). */
    customer: {
      id: string;
      name: string;
      storeCreditBalanceCents?: number;
    } | null;
    cashier: { id: string; name: string };
    seller: { id: string; name: string } | null;
    /**
     * audit-fixes CLIENTES-07 — the sale's own price list; null = none (the
     * service resolves the default list). Optional for narrow test doubles.
     */
    priceList?: { id: string; name: string } | null;
    /** Snapshot plus source status; null without a snapshot. Absent on older repository mocks. */
    shippingAddress?: SaleShippingAddressView | null;
    /** pay-in-store-pickup / T1 — null without a payment intent. Absent on older repository mocks. */
    hold?: StaffSaleHoldView | null;
    /**
     * pos-orders-shipping / T3 — selection + adjustments of a POS order; null
     * for a counter/bot sale. Absent on older repository mocks.
     */
    order?: OrderDetailFacts | null;
    items: Array<{
      /** reserved-stock / T1 (S3). Absent on older repository mocks. */
      reservedQuantity?: number;
      /** reserved-stock / T2 (S7). Absent on older repository mocks. */
      stockShortageQuantity?: number;
      /** bulk-read-gaps — display texts. Absent on older repository mocks. */
      reservedQuantityDisplay?: string;
      stockShortageQuantityDisplay?: string;
      productName: string;
      variantName: string | null;
      imageUrl: string | null;
      unitPriceCents: number;
      quantity: number;
      discountCents: number;
      subtotalCents: number;
      originalPriceCents: number | null;
      priceSource: 'default' | 'price_list' | 'custom' | null;
      appliedPriceListId: string | null;
      discountType: 'amount' | 'percentage' | null;
      discountValue: number | null;
      discountAmountCents: number | null;
      discountTitle: string | null;
      prePriceCentsBeforeDiscount: number | null;
      // WU7 — D4 wire discriminator. Slice 1 had `rewardKind: 'buy_x_get_y'
      // | null`; WU7 widens to `| 'advanced'` (the new persisted kind).
      // CRITICAL: the port type MUST carry the new value so the mapper's
      // return type matches the interface (a prior identical change in WU3
      // broke the build with TS2322 by omitting the shared field here).
      rewardKind: 'buy_x_get_y' | 'advanced' | null;
      /**
       * WU3 — exact BXGY reward percent (0..100), persisted verbatim. Null
       * on non-reward lines (same `isBxgy` guard as `rewardKind`). CRITICAL:
       * the port type MUST carry this so the mapper's return type matches the
       * DTO (a prior identical change broke the build with TS2322 by omitting
       * the shared field here).
       */
      rewardDiscountPercent: number | null;
      /**
       * WUA — promotionId of the line's promo source (or null when no
       * promotion was applied). Mirrors `SaleDetailItemDto.promotionId`
       * on the wire. The value was already selected by the mapper for
       * the BXGY discriminator — we're just promoting it to the wire.
       */
      promotionId: string | null;
      /** customer-pets / T3 (contract §4.1): the line's pet or null. */
      pet: SaleLinePetView | null;
      /** zero-price-lines / T2 — gift / approved unpriced line, or null. */
      zeroPriceApproval: SaleItemZeroPriceApproval | null;
    }>;
    payments: Array<{
      paymentId: string;
      method: string;
      amountCents: number;
      tenderedCents: number;
      changeCents: number;
      reference: string | null;
      paidAt: Date;
      createdAt: Date;
      userId: string | null;
      user: { id: string; name: string } | null;
      // Custom Payment Methods (custom-payment-methods / WU2 — D10):
      // optional branded identity surfaced from `metadataJson.catalog`.
      // Null on legacy rows (no `catalog` key); the mapper MUST default
      // to null when the snapshot is absent so `getSaleDetail` can omit
      // the wire fields on legacy rows. Payment method id is opaque
      // (no live FK).
      paymentMethodId: string | null;
      paymentMethodName: string | null;
      paymentMethodSubtitle: string | null;
      /**
       * linked-customers §9.7 — source sucursal of a cross-branch store
       * credit part; null on own-branch store credit and every other
       * method. Optional only so older repository mocks type-check.
       */
      storeCreditSource?: { tenantId: string; branchName: string } | null;
    }>;
    /** Cancellation facts; null on non-canceled sales. Absent on older repository mocks. */
    canceledAt?: Date | null;
    cancelReason?: SaleCancelReason | null;
    /** audit-fixes D8 — free text typed beside `cancelReason`. */
    cancelNote?: string | null;
    /** bot-sale-cancel / T1 (S6) — channel of the cancellation. */
    canceledVia?: 'BOT' | 'POS' | 'SYSTEM' | null;
    canceledBy?: { id: string; name: string } | null;
    /** Refund obligations recorded at cancellation, oldest first. */
    refunds?: Array<{
      id: string;
      method: SaleRefundMethod;
      amountCents: number;
      settledCents: number;
      outstandingCents: number;
      reason: SaleCancelReason;
      status: 'PENDING';
      createdAt: Date;
    }>;
  } | null>;
}

/**
 * Injection token for ISaleRepository
 */
export const SALE_REPOSITORY = Symbol('ISaleRepository');
