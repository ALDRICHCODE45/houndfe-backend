import {
  InvalidArgumentError,
  BusinessRuleViolationError,
} from '../../shared/domain/domain-error';
import {
  SaleItem,
  SaleItemProps,
  OverrideSaleItemPriceInput,
  ApplySaleItemDiscountInput,
  SaleItemAppliedPromotion,
  SaleItemPriceFallbackView,
} from './sale-item.entity';
import {
  InvalidDueDateError,
  SaleCanceledError,
  SaleMovedError,
  SaleNotCancellableError,
  SaleDeliveredCannotCancelError,
  SaleNotDeliverableError,
} from './sale.errors';

import {
  copyShippingAddress,
  type ShippingAddressSnapshot,
} from './shipping-address-snapshot';

/** move-sale / T2 — MOVED: the origin of a move (read-only, doc 79 §7). */
export type SaleStatus = 'DRAFT' | 'CONFIRMED' | 'CANCELED' | 'MOVED';
export type SaleChannel = 'POS' | 'ONLINE';
export type SaleDeliveryStatus =
  | 'PENDING'
  | 'DELIVERED'
  | 'NOT_APPLICABLE'
  | 'SHIPPED';
export type SalePaymentStatus = 'PAID' | 'PARTIAL' | 'CREDIT';
export type SaleCancelReason =
  | 'CUSTOMER_REQUEST'
  | 'ORDER_ERROR'
  | 'OUT_OF_STOCK'
  | 'DUPLICATE_SALE'
  | 'OTHER'
  // pay-in-store-pickup — system-only (T2 hold expiry sweep); the staff and
  // bot cancel DTOs keep their explicit lists and never accept it.
  | 'HOLD_EXPIRED';

export interface CancelSaleActor {
  actorId: string;
  canceledAt?: Date;
}

export interface CancelSaleResult {
  sale: Sale;
  refundedCents: number;
}

export interface ConfirmSaleInput {
  confirmedAt: Date;
  folio: string;
}

export interface CreateSaleProps {
  id: string;
  userId: string;
}

export interface SaleFromPersistenceProps {
  id: string;
  userId: string;
  status: SaleStatus;
  channel?: SaleChannel;
  register?: string;
  deliveryStatus?: SaleDeliveryStatus;
  customerId?: string | null;
  shippingAddressId?: string | null;
  shippingAddressSnapshot?: ShippingAddressSnapshot | null;
  sellerUserId?: string | null;
  dueDate?: Date | null;
  items: SaleItemProps[];
  confirmedAt?: Date | null;
  folio?: string | null;
  totalCents?: number;
  paidCents?: number;
  debtCents?: number;
  changeDueCents?: number;
  paymentStatus?: SalePaymentStatus | null;
  canceledAt?: Date | null;
  cancelReason?: SaleCancelReason | null;
  canceledByUserId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** Delivery metadata — added for bot-created ONLINE sales (Slice 6) */
  carrierName?: string | null;
  trackingRef?: string | null;
  estimatedDeliveryAt?: Date | null;
  /**
   * Sale-level ORDER_DISCOUNT promotion snapshot. Null = no order promotion
   * applied. Persisted to `sale_promotion_applied`. Defaults to null so
   * existing fromPersistence call sites stay unchanged.
   */
  appliedOrderPromotion?: AppliedOrderPromotionSnapshot | null;
  /**
   * Promotion ids the seller has dismissed on this draft. Persisted to
   * `sale_promotion_vetoes` and feeds the engine's exclusion list.
   */
  vetoedPromotionIds?: ReadonlyArray<string>;
  /**
   * pos-manager-approval / T2 (S4) — who / why / when of each veto plus the
   * promotion title and scope (hydrated from `sale_promotion_vetoes` joined
   * with the promotion and the user). Entries whose id is not in
   * `vetoedPromotionIds` are ignored. Optional: absent = no detail.
   */
  promotionExclusions?: ReadonlyArray<PromotionExclusion>;
  /**
   * MANUAL promotion ids the seller has opted into on this draft.
   * Default: empty array.
   */
  optedInManualPromotionIds?: ReadonlyArray<string>;
  /**
   * WU1 — Sale-level price list binding. Null = no list chosen (default
   * tier-aware or the catalog PUBLICO list). Tier-aware re-resolution on
   * non-sticky lines happens in `recomputePricingAndPromotions`
   * (sales.service.ts) using `batchResolvePriceMap`.
   */
  globalPriceListId?: string | null;
  /**
   * WU1 — Cashier-explicit price-list discriminator. False on
   * freshly-created drafts and after `assignCustomer` auto-seeds;
   * flipped to true on `PUT /price-list` (including a null clear). When
   * true, `assignCustomer` MUST NOT auto-seed — protects the cashier's
   * choice against an unrelated customer change.
   */
  priceListExplicitlySet?: boolean;
  /**
   * quotation-sale-conversion / T1 — id of the quotation this draft was
   * created from (back-relation of `Quotation.convertedSaleId`). Optional
   * so every existing `fromPersistence` call site stays unchanged.
   */
  sourceQuotationId?: string | null;
  /**
   * global-search / T5 (S10) — folio (`C-YYYYMM-NNNNNN`) of that source
   * quotation, loaded in the same query as the link. Null for legacy
   * quotations created before folios existed (or when not hydrated).
   */
  sourceQuotationFolio?: string | null;
  /**
   * pos-orders-shipping / T2 — «Pasar a pedido» delivery method (read-only
   * here; written by the POS order store). Optional so every existing
   * `fromPersistence` call site stays unchanged.
   */
  deliveryMethod?: SaleDeliveryMethod | null;
}

export type SaleDeliveryMethod = 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP';

/** pos-manager-approval / T2 (S4) — ORDER_DISCOUNT = ORDER, any other = LINE. */
export type PromotionExclusionScope = 'ORDER' | 'LINE';

/**
 * pos-manager-approval / T2 (S4) — one excluded (vetoed) promotion of a
 * draft, as listed in the DRAFT response (`excludedPromotions`). `title` /
 * `scope` are null when the promotion is unknown; `excludedBy` / `reason` /
 * `excludedAt` are null for legacy, MANUAL and quotation-sourced vetoes.
 */
export interface PromotionExclusion {
  promotionId: string;
  title: string | null;
  scope: PromotionExclusionScope | null;
  excludedBy: { id: string; name: string } | null;
  reason: string | null;
  excludedAt: Date | null;
}

export type PromotionExclusionDetail = Omit<PromotionExclusion, 'promotionId'>;

/**
 * audit-fixes D18 / COT-13 («Descuento parcial hasta el cupo, con aviso») —
 * a promotion of the LAST recompute limited by its remaining capacity:
 *   - `PROMOTION_CAPACITY_PARTIAL`: applied to `appliedUnits` of the
 *     `requestedUnits` it would discount (= `remainingUnits`);
 *   - `PROMOTION_CAPACITY_INSUFFICIENT`: left out (nothing left, an
 *     ORDER_DISCOUNT over its capacity, or a better fallback won);
 *     `requestedUnits` / `appliedUnits` are null.
 * Not persisted: computed by the recompute of the request that answers.
 */
export interface SalePromotionNotice {
  code: 'PROMOTION_CAPACITY_PARTIAL' | 'PROMOTION_CAPACITY_INSUFFICIENT';
  promotionId: string;
  title: string;
  remainingUnits: number | null;
  requestedUnits: number | null;
  appliedUnits: number | null;
}

/**
 * Sale-level ORDER_DISCOUNT snapshot. Mirrors the columns on
 * `sale_promotion_applied`. `promotionId` may be null when the underlying
 * Promotion row was deleted (SetNull on the FK).
 */
export interface AppliedOrderPromotionSnapshot {
  promotionId: string | null;
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;
  discountAmountCents: number;
  discountTitle: string | null;
}

/**
 * pos-manager-approval / S9 — how an applied promotion got onto the draft:
 * `MANUAL` = the seller opted it in (it is in `optedInManualPromotionIds`,
 * the same check `removeAppliedPromotion` uses for opt-out vs exclusion),
 * `AUTOMATIC` otherwise. `null` when there is no promotion id (cashier's
 * manual discount, or a promotion deleted after it applied).
 */
export type AppliedPromotionMethod = 'AUTOMATIC' | 'MANUAL';

/** DRAFT response shape of the order promotion (snapshot + S9 method). */
export type AppliedOrderPromotionView = AppliedOrderPromotionSnapshot & {
  method: AppliedPromotionMethod | null;
};

/** DRAFT response shape of a line's discount (S1 view + S9 method). */
export type SaleItemAppliedPromotionView = SaleItemAppliedPromotion & {
  method: AppliedPromotionMethod | null;
};

export interface DiscountApplicationResult {
  sale: Sale;
  skippedItems: Array<{ itemId: string; reason: string }>;
}

/**
 * Sale Aggregate Root - manages POS sale drafts
 *
 * Business rules:
 * - Status is always DRAFT in v1
 * - Each sale is owned by a single user
 * - Items stack by product+variant combination
 * - Price is frozen at add-time
 * - Multiple drafts per user are allowed
 */
export class Sale {
  private _items: SaleItem[] = [];
  private _customerId: string | null;
  private _shippingAddressId: string | null;
  private _shippingAddressSnapshot: ShippingAddressSnapshot | null;
  private _sellerUserId: string | null;
  private _dueDate: Date | null;
  private _carrierName: string | null;
  private _trackingRef: string | null;
  private _estimatedDeliveryAt: Date | null;
  private _appliedOrderPromotion: AppliedOrderPromotionSnapshot | null;
  private _vetoedPromotionIds: string[];
  // pos-manager-approval / T2 — detail of each veto, keyed by promotion id.
  private _exclusionDetails = new Map<string, PromotionExclusionDetail>();
  /** audit-fixes D18 — notices of the last recompute (never persisted). */
  private _promotionNotices: SalePromotionNotice[] = [];
  private _optedInManualPromotionIds: string[];
  // WU1 — sale-level price list binding.
  private _globalPriceListId: string | null;
  private _priceListExplicitlySet: boolean;
  private _deliveryStatus: SaleDeliveryStatus;
  // quotation-sale-conversion / T1 — read-only provenance, hydrated by the
  // repository read paths that load the `sourceQuotation` back-relation.
  private _sourceQuotationId: string | null = null;
  // global-search / T5 (S10) — folio of the source quotation (read-only).
  private _sourceQuotationFolio: string | null = null;
  private _deliveryMethod: SaleDeliveryMethod | null = null;

  private constructor(
    public readonly id: string,
    public readonly userId: string,
    public readonly status: SaleStatus,
    public readonly channel: SaleChannel,
    public readonly register: string,
    deliveryStatus: SaleDeliveryStatus,
    customerId: string | null,
    shippingAddressId: string | null,
    sellerUserId: string | null,
    dueDate: Date | null,
    items: SaleItem[] = [],
    public readonly confirmedAt?: Date,
    public readonly folio?: string,
    public readonly totalCents: number = 0,
    public readonly paidCents: number = 0,
    public readonly debtCents: number = 0,
    public readonly changeDueCents: number = 0,
    public readonly paymentStatus: SalePaymentStatus | null = null,
    public readonly canceledAt: Date | null = null,
    public readonly cancelReason: SaleCancelReason | null = null,
    public readonly canceledByUserId: string | null = null,
    public readonly createdAt?: Date,
    public readonly updatedAt?: Date,
    carrierName: string | null = null,
    trackingRef: string | null = null,
    estimatedDeliveryAt: Date | null = null,
    appliedOrderPromotion: AppliedOrderPromotionSnapshot | null = null,
    vetoedPromotionIds: ReadonlyArray<string> = [],
    optedInManualPromotionIds: ReadonlyArray<string> = [],
    // WU1 — sale-level price list binding. Null + false on a fresh
    // `Sale.create({...})`; round-trip from persistence via `fromPersistence`.
    globalPriceListId: string | null = null,
    priceListExplicitlySet: boolean = false,
    shippingAddressSnapshot: ShippingAddressSnapshot | null = null,
  ) {
    this._items = items;
    this._customerId = customerId;
    this._shippingAddressId = shippingAddressId;
    this._shippingAddressSnapshot = shippingAddressSnapshot
      ? copyShippingAddress(shippingAddressSnapshot)
      : null;
    this._sellerUserId = sellerUserId;
    this._dueDate = dueDate;
    this._carrierName = carrierName;
    this._trackingRef = trackingRef;
    this._estimatedDeliveryAt = estimatedDeliveryAt;
    this._appliedOrderPromotion = appliedOrderPromotion;
    this._vetoedPromotionIds = [...vetoedPromotionIds];
    this._optedInManualPromotionIds = [...optedInManualPromotionIds];
    this._globalPriceListId = globalPriceListId;
    this._priceListExplicitlySet = priceListExplicitlySet;
    this._deliveryStatus = deliveryStatus;
  }

  static create(props: CreateSaleProps): Sale {
    if (!props.id || props.id.trim() === '') {
      throw new InvalidArgumentError('Sale ID cannot be empty');
    }
    if (!props.userId || props.userId.trim() === '') {
      throw new InvalidArgumentError('User ID cannot be empty');
    }

    return new Sale(
      props.id,
      props.userId,
      'DRAFT',
      'POS',
      'Principal',
      'DELIVERED',
      null,
      null,
      null,
      null,
    );
  }

  static fromPersistence(props: SaleFromPersistenceProps): Sale {
    const items = props.items.map((itemData) =>
      SaleItem.fromPersistence(itemData),
    );

    const sale = new Sale(
      props.id,
      props.userId,
      props.status,
      props.channel ?? 'POS',
      props.register ?? 'Principal',
      props.deliveryStatus ?? 'DELIVERED',
      props.customerId ?? null,
      props.shippingAddressId ?? null,
      props.sellerUserId ?? null,
      props.dueDate ?? null,
      items,
      props.confirmedAt ?? undefined,
      props.folio ?? undefined,
      props.totalCents ?? 0,
      props.paidCents ?? 0,
      props.debtCents ?? 0,
      props.changeDueCents ?? 0,
      props.paymentStatus ?? null,
      props.canceledAt ?? null,
      props.cancelReason ?? null,
      props.canceledByUserId ?? null,
      props.createdAt,
      props.updatedAt,
      props.carrierName ?? null,
      props.trackingRef ?? null,
      props.estimatedDeliveryAt ?? null,
      props.appliedOrderPromotion ?? null,
      props.vetoedPromotionIds ?? [],
      props.optedInManualPromotionIds ?? [],
      // WU1 — round-trip the optional persistence fields. `?? null` /
      // `?? false` lets legacy rows reload cleanly (existing drafts do
      // not have the new columns populated yet).
      props.globalPriceListId ?? null,
      props.priceListExplicitlySet ?? false,
      props.shippingAddressSnapshot ?? null,
    );
    sale._sourceQuotationId = props.sourceQuotationId ?? null;
    sale._sourceQuotationFolio = props.sourceQuotationFolio ?? null;
    sale._deliveryMethod = props.deliveryMethod ?? null;
    for (const { promotionId, ...detail } of props.promotionExclusions ?? []) {
      if (sale._vetoedPromotionIds.includes(promotionId)) {
        sale._exclusionDetails.set(promotionId, { ...detail });
      }
    }
    return sale;
  }

  /**
   * audit-fixes D8 — a plain counter sale: POS channel, no «Pasar a pedido»
   * delivery method and no carrier dispatch data.
   */
  isCounterSale(): boolean {
    return (
      this.channel === 'POS' &&
      this._deliveryMethod === null &&
      this._carrierName === null &&
      this._trackingRef === null
    );
  }

  /** pos-orders-shipping / T2 — null for a plain counter sale. */
  get deliveryMethod(): SaleDeliveryMethod | null {
    return this._deliveryMethod;
  }

  /** quotation-sale-conversion / T1 — the quotation this sale came from. */
  get sourceQuotationId(): string | null {
    return this._sourceQuotationId;
  }

  confirm(input: ConfirmSaleInput): Sale {
    if (this.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        'SALE_ALREADY_CONFIRMED',
        'SALE_ALREADY_CONFIRMED',
      );
    }

    if (!(input.confirmedAt instanceof Date)) {
      throw new InvalidArgumentError('confirmedAt must be a valid date');
    }

    if (!input.folio || input.folio.trim() === '') {
      throw new InvalidArgumentError('folio cannot be empty');
    }

    return new Sale(
      this.id,
      this.userId,
      'CONFIRMED',
      this.channel,
      this.register,
      this.deliveryStatus,
      this.customerId,
      this.shippingAddressId,
      this.sellerUserId,
      this._dueDate,
      [...this._items],
      input.confirmedAt,
      input.folio,
      this.totalCents,
      this.paidCents,
      this.debtCents,
      this.changeDueCents,
      this.paymentStatus,
      this.canceledAt,
      this.cancelReason,
      this.canceledByUserId,
      this.createdAt,
      this.updatedAt,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      // WU1 — preserve the sale-level price list state across the
      // DRAFT→CONFIRMED transition. The repriced totals travel in
      // `totalCents` / `discountCents` (set by the charge path); the
      // binding itself is the cashier's standing choice and stays.
      this._globalPriceListId,
      this._priceListExplicitlySet,
      this._shippingAddressSnapshot,
    );
  }

  cancel(reason: SaleCancelReason, actor: CancelSaleActor): CancelSaleResult {
    if (this.status !== 'CONFIRMED') {
      throw new SaleNotCancellableError();
    }

    // audit-fixes D8 / VENTAS-03 — a counter sale is born DELIVERED (the
    // customer took the goods at the till). It stays cancellable: the
    // controller already demands `delete:Sale` and a reason, the stock goes
    // back through the journal and what was paid becomes a refund. Shipped
    // sales and delivered orders / bot / carrier sales keep the guard.
    if (
      this.deliveryStatus === 'SHIPPED' ||
      (this.deliveryStatus === 'DELIVERED' && !this.isCounterSale())
    ) {
      throw new SaleDeliveredCannotCancelError();
    }

    const canceledAt = actor.canceledAt ?? new Date();
    // bot-sale-cancel / T1 (S4, L2) — what was paid is refunded whatever the
    // payment status: a CREDIT sale that received abonos (paidCents > 0)
    // refunds them, for every origin (bot, POS, system). Its remaining debt
    // is annulled below.
    const refundedCents = this.paidCents > 0 ? this.paidCents : 0;
    const resultingDebtCents =
      this.paymentStatus === 'CREDIT' || this.paidCents === 0
        ? 0
        : this.debtCents;

    return {
      sale: new Sale(
        this.id,
        this.userId,
        'CANCELED',
        this.channel,
        this.register,
        this.deliveryStatus,
        this.customerId,
        this.shippingAddressId,
        this.sellerUserId,
        this._dueDate,
        [...this._items],
        this.confirmedAt,
        this.folio,
        this.totalCents,
        this.paidCents,
        resultingDebtCents,
        this.changeDueCents,
        this.paymentStatus,
        canceledAt,
        reason,
        actor.actorId,
        this.createdAt,
        this.updatedAt,
        this.carrierName,
        this.trackingRef,
        this.estimatedDeliveryAt,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        this._shippingAddressSnapshot,
      ),
      refundedCents,
    };
  }

  get items(): ReadonlyArray<SaleItem> {
    return this._items;
  }

  get customerId(): string | null {
    return this._customerId;
  }

  get shippingAddressId(): string | null {
    return this._shippingAddressId;
  }

  get shippingAddressSnapshot(): ShippingAddressSnapshot | null {
    return this._shippingAddressSnapshot
      ? copyShippingAddress(this._shippingAddressSnapshot)
      : null;
  }

  captureShippingAddress(address: ShippingAddressSnapshot | null): void {
    this.ensureDraft();
    this._shippingAddressSnapshot = address
      ? copyShippingAddress(address)
      : null;
  }

  get dueDate(): Date | null {
    return this._dueDate;
  }

  get deliveryStatus(): SaleDeliveryStatus {
    return this._deliveryStatus;
  }

  get sellerUserId(): string | null {
    return this._sellerUserId;
  }

  get carrierName(): string | null {
    return this._carrierName;
  }

  get trackingRef(): string | null {
    return this._trackingRef;
  }

  get estimatedDeliveryAt(): Date | null {
    return this._estimatedDeliveryAt;
  }

  // ---------------------------------------------------------------------------
  // Promotion state (Unit 3 — promotionId/sale row mirrors `sale_promotion_applied`
  // and `sale_promotion_vetoes`. The engine (Unit 4) mutates these via the
  // helpers below; persistence mirrors them via the repo's `save`.
  // ---------------------------------------------------------------------------

  /** Sale-level ORDER_DISCOUNT snapshot (null = none). */
  get appliedOrderPromotion(): AppliedOrderPromotionSnapshot | null {
    return this._appliedOrderPromotion;
  }

  /** audit-fixes D18 — capacity notices of the last recompute. */
  get promotionNotices(): SalePromotionNotice[] {
    return this._promotionNotices.map((notice) => ({ ...notice }));
  }

  /** audit-fixes D18 — set by the promotions recompute (replaces). */
  setPromotionNotices(notices: ReadonlyArray<SalePromotionNotice>): void {
    this._promotionNotices = notices.map((notice) => ({ ...notice }));
  }

  /** Promotion ids the seller has dismissed on this draft. */
  get vetoedPromotionIds(): ReadonlyArray<string> {
    return this._vetoedPromotionIds;
  }

  /**
   * pos-manager-approval / T2 (S4) — every vetoed promotion with its detail
   * (null fields when the veto carries none), in veto order.
   */
  get promotionExclusions(): PromotionExclusion[] {
    return this._vetoedPromotionIds.map((promotionId) => {
      const detail = this._exclusionDetails.get(promotionId);
      return detail
        ? {
            promotionId,
            ...detail,
            excludedBy: detail.excludedBy ? { ...detail.excludedBy } : null,
          }
        : {
            promotionId,
            title: null,
            scope: null,
            excludedBy: null,
            reason: null,
            excludedAt: null,
          };
    });
  }

  /** MANUAL promotion ids the seller has opted into on this draft. */
  get optedInManualPromotionIds(): ReadonlyArray<string> {
    return this._optedInManualPromotionIds;
  }

  /**
   * WU1 — Sale-level price-list binding. Null when no list is bound;
   * non-sticky lines reprice tier-aware from this list during recompute.
   * Surfaced on `toResponse()` for the FE contract.
   */
  get globalPriceListId(): string | null {
    return this._globalPriceListId;
  }

  /**
   * WU1 — Cashier-explicit setter discriminator. False on freshly-created
   * drafts and after `assignCustomer` auto-seeds. True after any
   * `PUT /price-list` (including a null clear). `assignCustomer` only
   * seeds when this flag is false.
   */
  get priceListExplicitlySet(): boolean {
    return this._priceListExplicitlySet;
  }

  /**
   * WU1 — Set the sale-level price list. `id === null` is a clear;
   * `explicit === true` records the cashier's choice (including the
   * null clear so an unrelated `assignCustomer` cannot re-seed). Called
   * from `SalesService.setSalePriceList` (PUT endpoint).
   */
  setGlobalPriceList(id: string | null, explicit: boolean): void {
    this.ensureDraft();
    if (id !== null && (typeof id !== 'string' || id.trim() === '')) {
      throw new InvalidArgumentError('INVALID_PRICE_LIST_ID');
    }
    this._globalPriceListId = id;
    this._priceListExplicitlySet = explicit;
  }

  /** Replace the sale-level ORDER_DISCOUNT snapshot. */
  setAppliedOrderPromotion(snapshot: AppliedOrderPromotionSnapshot): void {
    this._appliedOrderPromotion = { ...snapshot };
  }

  /** Clear any applied ORDER_DISCOUNT (used when recompute drops the promo). */
  clearAppliedOrderPromotion(): void {
    this._appliedOrderPromotion = null;
  }

  /**
   * Add a promotion id to the veto set (idempotent).
   *
   * Cross-clears the opt-in set: if the same id is currently opted-in
   * (the seller had manually applied it), the veto wins and the id is
   * REMOVED from the opted-in set. This enforces the
   * `optedInManualPromotionIds ∩ vetoedPromotionIds = ∅` invariant at
   * the aggregate level — a draft can never reach the
   * (opted-in, vetoed) corrupt state via entity mutations. Legacy
   * corrupt drafts persisted in the DB before this guard are still
   * tolerated at the engine layer (see engine MANUAL apply branch,
   * which now also consults the veto set).
   */
  addVetoedPromotion(
    promotionId: string,
    detail?: PromotionExclusionDetail,
  ): void {
    this.optOutManualPromotion(promotionId);
    if (!this._vetoedPromotionIds.includes(promotionId)) {
      this._vetoedPromotionIds.push(promotionId);
      // pos-manager-approval / T2 — the FIRST exclusion's detail stands;
      // re-vetoing an id never rewrites who removed it or why.
      if (detail) {
        this._exclusionDetails.set(promotionId, {
          ...detail,
          excludedBy: detail.excludedBy ? { ...detail.excludedBy } : null,
        });
      }
    }
  }

  /** Remove a promotion id from the veto set (idempotent). */
  removeVetoedPromotion(promotionId: string): void {
    this._vetoedPromotionIds = this._vetoedPromotionIds.filter(
      (id) => id !== promotionId,
    );
    this._exclusionDetails.delete(promotionId);
  }

  /**
   * Opt in a MANUAL promotion (idempotent).
   *
   * Cross-clears the veto set: if the same id was previously vetoed
   * (the seller vetoed it, then later opted it back in via applyManual),
   * the opt-in wins and the id is REMOVED from the veto set. This is
   * the reactivation path and enforces the
   * `optedInManualPromotionIds ∩ vetoedPromotionIds = ∅` invariant at
   * the aggregate level — see `addVetoedPromotion` for the symmetric
   * guarantee.
   */
  optInManualPromotion(promotionId: string): void {
    this.removeVetoedPromotion(promotionId);
    if (!this._optedInManualPromotionIds.includes(promotionId)) {
      this._optedInManualPromotionIds.push(promotionId);
    }
  }

  /** Remove a MANUAL opt-in (idempotent). */
  optOutManualPromotion(promotionId: string): void {
    this._optedInManualPromotionIds = this._optedInManualPromotionIds.filter(
      (id) => id !== promotionId,
    );
  }

  /**
   * C2 + documented-contract: order-discount-aware preview totals. Source of
   * truth for BOTH draft preview (Unit 4) and charge totals (Unit 5) — never
   * duplicate the math.
   *
   * Documented contract (docs/sales-pos-charge-frontend.md:473-475):
   *   subtotalCents = "Suma base antes de descuentos"
   *   discountCents = "Diferencia subtotal - total"
   *   totalCents    = "Monto final a cobrar"
   *
   * Implementation:
   *   baseCents(item)        = prePriceCentsBeforeDiscount ?? unitPriceCents
   *                            (the price BEFORE any per-line discount; falls
   *                            back to the current unitPrice when no per-line
   *                            discount is present)
   *   subtotalCents          = Σ baseCents(item) × quantity         (BEFORE discounts)
   *   postLineSubtotalCents  = Σ unitPriceCents × quantity          (AFTER per-line)
   *   orderDiscountCents     = appliedOrderPromotion?.discountAmountCents ?? 0
   *   totalCents             = max(0, postLineSubtotalCents − orderDiscountCents)
   *                            (what the customer actually pays)
   *   discountCents          = subtotalCents − totalCents           (ALL savings)
   *
   * Invariants:
   *   - The charged `totalCents` is EXACTLY the customer's charge — it is
   *     never larger than the post-line sum and is clamped to 0 when an
   *     order discount exceeds the post-line sum (order-discount ceiling).
   *   - `subtotalCents >= totalCents` always (the base is the upper bound).
   *   - `discountCents >= 0` always and equals `subtotalCents − totalCents`,
   *     which is the sum of per-line savings plus the order discount.
   *   - `discountCents` therefore carries the FULL savings (per-line + order)
   *     and is the value the receipt's "Descuentos" line must show, not
   *     just the order discount. (This is the S-1 fix: the U5 gate caught
   *     that pre-fix, a per-line PRODUCT_DISCOUNT would persist
   *     `discountCents=0` and the per-line savings vanished from the
   *     receipt, violating the documented contract.)
   */
  previewTotals(): {
    subtotalCents: number;
    discountCents: number;
    totalCents: number;
  } {
    // Subtotal = base BEFORE any discount (per-line + order). For each line
    // the "base" is `prePriceCentsBeforeDiscount` when the per-line discount
    // is present, otherwise it equals the current `unitPriceCents` (no
    // per-line discount to roll back).
    const subtotalCents = this._items.reduce(
      (sum, item) =>
        sum +
        // bulk-selling / T2 — scaled amount on by-weight lines.
        item.lineAmountCents(
          item.prePriceCentsBeforeDiscount ?? item.unitPriceCents,
        ),
      0,
    );
    // Post-line sum = Σ(unitPriceCents × quantity). For per-unit discounts
    // (PRODUCT_DISCOUNT, manual free-form) the reduction is already baked
    // into `unitPriceCents`. For BUY_X_GET_Y whole-line rewards (design.md
    // Decision 1) `unitPriceCents` STAYS FULL — the reward `R` rides
    // `discountAmountCents` instead — so the sum is GROSS on those lines.
    // The column-derived `item.isBuyXGetYReward()` discriminator subtracts
    // `R` to render NET on this aggregate read path. The receipt mapper
    // (`prisma-sale.repository.ts:1393`) applies the SAME discriminator so
    // both readers compute NET identically.
    const postLineSubtotalCents = this._items.reduce(
      (sum, item) =>
        sum +
        item.subtotalCents -
        (item.isBuyXGetYReward() ? item.discountAmountCents! : 0),
      0,
    );
    const orderDiscountCents =
      this._appliedOrderPromotion?.discountAmountCents ?? 0;
    // Total = what the customer actually pays (post-line − order discount,
    // clamped to 0 to never go negative when an order discount exceeds the
    // post-line sum).
    const totalCents = Math.max(0, postLineSubtotalCents - orderDiscountCents);
    // discountCents = full savings (per-line + order combined) = subtotal - total.
    // Math.min guards against any floating-point round-trip making
    // `subtotalCents - totalCents` marginally exceed `subtotalCents`; the
    // invariant `discountCents ≤ subtotalCents` is preserved.
    const discountCents = Math.min(subtotalCents, subtotalCents - totalCents);
    return { subtotalCents, discountCents, totalCents };
  }

  /**
   * Set delivery carrier metadata for ONLINE/bot-created sales.
   * Called when a sale is dispatched or delivery is scheduled.
   */
  setDeliveryMetadata(input: {
    carrierName: string | null;
    trackingRef: string | null;
    estimatedDeliveryAt: Date | null;
  }): void {
    this._carrierName = input.carrierName;
    this._trackingRef = input.trackingRef;
    this._estimatedDeliveryAt = input.estimatedDeliveryAt;
  }

  setDueDate(date: Date | null): void {
    this.ensureNotCanceled();
    if (
      date !== null &&
      this.confirmedAt !== undefined &&
      date.getTime() < this.confirmedAt.getTime()
    ) {
      throw new InvalidDueDateError();
    }

    this._dueDate = date;
  }

  /**
   * delivery-routes / WU2 — narrow aggregate mutation that flips the
   * Sale's `deliveryStatus` to `DELIVERED` (status-only mirror; design
   * ADR-2 + ADR-3). Called by the route check-in flow inside the same
   * `runInTransaction` as the stop write; the Sale aggregate carries
   * the status flip so the domain guard runs BEFORE the repository
   * write and the chatbot's `SHIPPED` path remains orthogonal.
   *
   * Semantics:
   *   - Idempotent: a second call when already `DELIVERED` is a no-op
   *     (returns `this` without throwing). The check-in pipeline
   *     relies on this so a replayed transaction does not surface as
   *     a 422.
   *   - Guard: throws `SaleNotDeliverableError` (HTTP 422) when the
   *     sale is not in the `CONFIRMED` lifecycle status. This is the
   *     only transition guard for the route flow — the route service
   *     never opens a sale from DRAFT or re-checks delivery after
   *     CANCELLED.
   *   - No timestamp: canonical "when delivered" lives on
   *     `DeliveryRouteStop.checkedInAt` / `completedAt` and
   *     `DeliveryRoute.completedAt`. The Sale mirror carries status
   *     only.
   *   - No carrier metadata: `Sale.setDeliveryMetadata` is the
   *     chatbot's SHIPPED-side writer; this method does not touch it.
   */
  markDelivered(): Sale {
    // Idempotency first: a second invocation on an already-DELIVERED
    // sale is a no-op (no throw, no state mutation). The route check-in
    // replays inside the same Prisma transaction can call this twice
    // without surfacing a 422 to the caller.
    if (this.deliveryStatus === 'DELIVERED') {
      return this;
    }
    if (this.status !== 'CONFIRMED') {
      throw new SaleNotDeliverableError();
    }
    this._deliveryStatus = 'DELIVERED';
    return this;
  }

  assignSeller(userId: string): void {
    this.ensureNotCanceled();
    this._sellerUserId = userId;
  }

  clearSeller(): void {
    this.ensureNotCanceled();
    this._sellerUserId = null;
  }

  /**
   * A canceled sale stays readable but is frozen for edits; so is a moved
   * one (move-sale / T2, doc 79 §7).
   */
  private ensureNotCanceled(): void {
    if (this.status === 'CANCELED') {
      throw new SaleCanceledError();
    }
    if (this.status === 'MOVED') {
      throw new SaleMovedError();
    }
  }

  assignCustomer(customerId: string, shippingAddressId?: string | null): void {
    this.ensureDraft();

    if (customerId !== this._customerId) {
      this._shippingAddressId = null;
      // customer-pets / T3 (contract §4.2): the pets belong to the previous
      // customer; a different customer clears every line pet and snapshot.
      this.clearLinePets();
    }

    this._customerId = customerId;
    this._shippingAddressId = shippingAddressId ?? null;
    this._shippingAddressSnapshot = null;
  }

  clearCustomer(): void {
    this.ensureDraft();
    this.clearLinePets();
    this._customerId = null;
    this._shippingAddressId = null;
    this._shippingAddressSnapshot = null;
  }

  /** True when some line carries a pet or a leftover snapshot of one. */
  hasLinePets(): boolean {
    return this._items.some((item) => item.hasPet());
  }

  /** Clears the pet and snapshot of every line; true when something changed. */
  clearLinePets(): boolean {
    const had = this.hasLinePets();
    for (const item of this._items) item.clearPet();
    return had;
  }

  setShippingAddress(addressId: string | null): void {
    this.ensureDraft();

    if (addressId !== null && this._customerId === null) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_REQUIRES_CUSTOMER',
        'SHIPPING_ADDRESS_REQUIRES_CUSTOMER',
      );
    }

    this._shippingAddressId = addressId;
    this._shippingAddressSnapshot = null;
  }

  /**
   * pos-sale-delivery -- draft-only POS delivery marker. Called by
   * SalesService.chargeDraft when the cashier sets delivery: true at
   * charge time. Mirrors the setShippingAddress / markDelivered
   * precedent: ensureDraft() is the lifecycle guard, the address
   * invariant throws a dedicated BusinessRuleViolationError
   * (SHIPPING_ADDRESS_REQUIRED_FOR_DELIVERY) that
   * DomainExceptionFilter maps to HTTP 422 via its default branch
   * (no per-code override exists), and the state mutation
   * (_deliveryStatus = 'PENDING') is the last step so a guarded
   * failure cannot leave the aggregate in a partial state.
   *
   * Centralized here so the conditional-write rule of
   * PrismaSaleRepository.save and any future charge-like writer
   * inherit the same invariant, keeping chargeDraft policy-free.
   *
   * No 'SHIPPED' write: the route check-in path owns the
   * PENDING -> DELIVERED flip via markDelivered, and any SHIPPED
   * writer stays ONLINE/bot-only.
   */
  markForDelivery(): void {
    this.ensureDraft();

    if (this._shippingAddressId === null) {
      throw new BusinessRuleViolationError(
        'SHIPPING_ADDRESS_REQUIRED_FOR_DELIVERY',
        'SHIPPING_ADDRESS_REQUIRED_FOR_DELIVERY',
      );
    }

    this._deliveryStatus = 'PENDING';
  }

  ensureDraft(): void {
    if (this.status !== 'DRAFT') {
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    }
  }

  /**
   * Add item to sale, stacking if same product+variant already exists
   */
  addItem(itemProps: SaleItemProps): void {
    this.ensureDraft();

    // Validate item data
    const newItem = SaleItem.create(itemProps);

    // Check if item with same product+variant exists (stacking logic).
    // zero-price-lines / S4 — never onto a gift: the approval covered its
    // units only, so new units open a normally priced line.
    // bulk-selling / T2 — plus same presentation, never amount lines.
    const existingItem = this._items.find((item) => item.canStackWith(newItem));

    if (existingItem) {
      // Stack quantities
      existingItem.changeQuantity(existingItem.quantity + newItem.quantity);
    } else {
      // Add as new item
      this._items.push(newItem);
    }
  }

  /**
   * restock-backorder / T3 — adds a line at a price fixed outside the price
   * lists: the backorder's `finalPriceCents` (contract v1 §7, owner Q3). Never
   * stacks onto a line of the same product/variant (that one is priced by the
   * lists and promotions, this one is not), and is stored as a `custom` price so
   * the repricing pass treats it as sticky. Callers add it AFTER the promotion
   * engine ran: the engine never sees it.
   */
  addFixedPriceItem(
    itemProps: Omit<
      SaleItemProps,
      'priceSource' | 'customPriceCents' | 'originalPriceCents'
    >,
  ): void {
    this.ensureDraft();
    this._items.push(
      SaleItem.create({
        ...itemProps,
        priceSource: 'custom',
        customPriceCents: itemProps.unitPriceCents,
      }),
    );
  }

  /**
   * audit-fixes D16 (verify D2) — add a line WITHOUT stacking onto a line of
   * the same product + variant (the second part of an exact quotation
   * fallback: same product, another unit price). Props are taken as given.
   */
  addUnstackedItem(itemProps: SaleItemProps): void {
    this.ensureDraft();
    this._items.push(SaleItem.create(itemProps));
  }

  /**
   * Update quantity of an existing item by ID
   */
  updateItemQuantity(itemId: string, newQuantity: number): void {
    this.ensureDraft();

    if (newQuantity < 1) {
      throw new InvalidArgumentError('Quantity must be at least 1');
    }

    const item = this._items.find((i) => i.id === itemId);
    if (!item) {
      throw new BusinessRuleViolationError(
        `Item with ID ${itemId} not found in sale`,
      );
    }

    item.changeQuantity(newQuantity);
  }

  /**
   * Remove all items from the sale (idempotent)
   */
  clearItems(): void {
    this.ensureDraft();

    this._items = [];
  }

  removeItem(itemId: string): void {
    this.ensureDraft();

    const itemIndex = this._items.findIndex((item) => item.id === itemId);
    if (itemIndex === -1) {
      throw new BusinessRuleViolationError(
        'SALE_ITEM_NOT_FOUND',
        'SALE_ITEM_NOT_FOUND',
      );
    }

    // Capture the per-line promotionId BEFORE the splice. After the
    // splice the line is gone and we can't ask it for its promo. If the
    // removed line carried a MANUAL promo and NO other remaining line
    // still references that promo, the SALE-scoped opt-in set now has
    // an orphan — opt out so the next `addItem` of a matching product
    // does NOT re-apply the still-opted-in MANUAL promo (the
    // resurrection bug — see sales.service.ts:478+ recompute and
    // SalesService.removeItem for the service-level caller).
    //
    // The "no other line still references that promo" guard preserves
    // the two-lines-same-promo case: a seller who opted a promo in for
    // two lines and then removed ONE line must NOT silently kill the
    // opt-in the OTHER line still depends on. (Veto is a different
    // concept — ban an AUTO promo — and is intentionally NOT used
    // here; see Sale.addVetoedPromotion for the symmetric cross-clear
    // and the §3 spec note on the opt-in/veto mutual-exclusion
    // invariant.)
    const removedPromotionId = this._items[itemIndex]?.promotionId ?? null;
    this._items.splice(itemIndex, 1);
    if (
      removedPromotionId !== null &&
      !this._items.some((i) => i.promotionId === removedPromotionId)
    ) {
      this.optOutManualPromotion(removedPromotionId);
    }
  }

  overrideItemPrice(itemId: string, input: OverrideSaleItemPriceInput): void {
    const item = this._items.find((i) => i.id === itemId);
    if (!item) {
      throw new BusinessRuleViolationError(
        'SALE_ITEM_NOT_FOUND',
        'SALE_ITEM_NOT_FOUND',
      );
    }

    item.overridePrice(input);
  }

  applyItemDiscount(itemId: string, input: ApplySaleItemDiscountInput): void {
    const item = this._items.find((i) => i.id === itemId);
    if (!item) {
      throw new BusinessRuleViolationError(
        'SALE_ITEM_NOT_FOUND',
        'SALE_ITEM_NOT_FOUND',
      );
    }
    item.applyDiscount(input);
  }

  applyGlobalDiscount(
    input: ApplySaleItemDiscountInput,
  ): DiscountApplicationResult {
    const skippedItems: Array<{ itemId: string; reason: string }> = [];
    const strategy = input.strategy ?? 'replace';

    for (const item of this._items) {
      // zero-price-lines / S4 — a global discount never touches a gift (it
      // would raise its price and drop the manager's approval).
      if (item.isGift()) {
        skippedItems.push({ itemId: item.id, reason: 'GIFT' });
        continue;
      }
      if (strategy === 'skip' && item.discountType !== null) {
        skippedItems.push({
          itemId: item.id,
          reason: 'ALREADY_DISCOUNTED',
        });
        continue;
      }

      try {
        item.applyDiscount(input);
      } catch (error) {
        if (
          input.type === 'amount' &&
          ((error instanceof BusinessRuleViolationError &&
            error.code === 'DISCOUNT_AMOUNT_INVALID') ||
            (error instanceof InvalidArgumentError &&
              error.message === 'DISCOUNT_AMOUNT_INVALID'))
        ) {
          skippedItems.push({
            itemId: item.id,
            reason: 'DISCOUNT_AMOUNT_INVALID',
          });
          continue;
        }
        throw error;
      }
    }

    return {
      sale: this,
      skippedItems,
    };
  }

  removeItemDiscount(itemId: string): void {
    const item = this._items.find((i) => i.id === itemId);
    if (!item) {
      throw new BusinessRuleViolationError(
        'SALE_ITEM_NOT_FOUND',
        'SALE_ITEM_NOT_FOUND',
      );
    }
    // Capture the per-line promotionId BEFORE `item.removeDiscount()`
    // nulls it (clearDiscountFields at sale-item.entity.ts:312-320
    // resets `_promotionId = null` along with the other discount
    // fields). After the discount is cleared, opt-out of the MANUAL
    // promo iff no remaining line still references that promotionId.
    //
    // The "no other line still references that promo" guard preserves
    // the two-lines-same-promo case: a seller who opted a promo in for
    // two lines and then removed the discount from ONE line must NOT
    // silently kill the opt-in the OTHER line still depends on. Manual
    // free-form discounts (input.promotionId == null) leave
    // `removedPromotionId` as null and skip the opt-out entirely.
    //
    // This is the SURGICAL Layer A fix for the resurrection bug. The
    // durable Layer B self-heal lives in `recomputePromotions`
    // (sales.service.ts:478+) for opt-ins that escape this path
    // (e.g. stale opt-ins loaded from a prior session whose target
    // line was removed before the fix was wired).
    const removedPromotionId = item.promotionId;
    item.removeDiscount();
    if (
      removedPromotionId !== null &&
      !this._items.some((i) => i.promotionId === removedPromotionId)
    ) {
      this.optOutManualPromotion(removedPromotionId);
    }
  }

  removeGlobalDiscount(): Sale {
    for (const item of this._items) {
      // zero-price-lines / S4 — gifts are undone only through their own route.
      if (item.isGift()) continue;
      item.removeDiscount();
    }

    return this;
  }

  toResponse(): {
    id: string;
    userId: string;
    status: SaleStatus;
    channel: SaleChannel;
    register: string;
    deliveryStatus: SaleDeliveryStatus;
    customerId: string | null;
    shippingAddressId: string | null;
    sellerUserId: string | null;
    dueDate: string | null;
    confirmedAt?: Date;
    folio?: string;
    totalCents: number;
    paidCents: number;
    debtCents: number;
    changeDueCents: number;
    paymentStatus: SalePaymentStatus | null;
    canceledAt: Date | null;
    cancelReason: SaleCancelReason | null;
    canceledByUserId: string | null;
    items: Array<
      ReturnType<SaleItem['toResponse']> & {
        /**
         * pos-sale-ux-fixes / S1 — the discount that affected the line
         * (see `SaleItem.appliedPromotionView`). Only present for DRAFT sales.
         */
        appliedPromotion?: SaleItemAppliedPromotionView | null;
        /**
         * pos-sale-ux-fixes / S4 — the line was priced from the default list
         * because the requested list had no usable price (see
         * `SaleItem.priceFallbackView`). Only present for DRAFT sales.
         */
        priceFallback?: SaleItemPriceFallbackView | null;
      }
    >;
    createdAt?: Date;
    updatedAt?: Date;
    /** Live subtotal (Σ prePrice·qty). Only present for DRAFT sales. */
    subtotalCents?: number;
    /** Live discount (subtotalCents − totalCents). Only present for DRAFT sales. */
    discountCents?: number;
    /**
     * pos-sale-ux-fixes / S1 — the applied ORDER_DISCOUNT snapshot (null when
     * none applies), plus the S9 `method`. Only present for DRAFT sales.
     */
    appliedOrderPromotion?: AppliedOrderPromotionView | null;
    /**
     * pos-sale-ux-fixes / S1 — `discountCents` − order promotion amount −
     * Σ items[].appliedPromotion.discountCents, clamped at 0. Normally 0; a
     * positive value is a saving the backend holds no discount record for.
     * Only present for DRAFT sales.
     */
    unattributedDiscountCents?: number;
    /**
     * WU1 — Sale-level price list binding. Null on drafts with no
     * cashier-chosen list and no seeded customer list. Surfaced
     * verbatim so the frontend can render the active list and switch
     * it via `PUT /sales/drafts/:id/price-list`. The
     * `priceListExplicitlySet` discriminator is intentionally
     * omitted from the wire — it is internal bookkeeping for
     * `assignCustomer` and carries no FE-contract meaning.
     */
    globalPriceListId?: string | null;
    /**
     * quotation-sale-conversion / T1 (S7) — present ONLY when the sale was
     * created from a quotation (absent otherwise, so every existing
     * response keeps its exact shape).
     */
    quotationId?: string;
    /**
     * global-search / T5 (S10) — folio of that quotation, next to
     * `quotationId` and with the same presence rule (null for a legacy
     * quotation without folio).
     */
    quotationFolio?: string | null;
    /**
     * pos-manager-approval / T2 (S4) — promotions removed from this draft
     * (vetoes), for the «Quitaste "…"» banner with undo. Only present for
     * DRAFT sales.
     */
    excludedPromotions?: PromotionExclusion[];
    /**
     * audit-fixes D18 — capacity notices of the recompute this request ran
     * (`[]` when none / not recomputed). Only present for DRAFT sales.
     */
    promotionNotices?: SalePromotionNotice[];
  } {
    const base = {
      id: this.id,
      userId: this.userId,
      status: this.status,
      channel: this.channel,
      register: this.register,
      deliveryStatus: this.deliveryStatus,
      customerId: this.customerId,
      shippingAddressId: this.shippingAddressId,
      sellerUserId: this.sellerUserId,
      dueDate: this.dueDate ? this.dueDate.toISOString() : null,
      confirmedAt: this.confirmedAt,
      folio: this.folio,
      totalCents: this.totalCents,
      paidCents: this.paidCents,
      debtCents: this.debtCents,
      changeDueCents: this.changeDueCents,
      paymentStatus: this.paymentStatus,
      canceledAt: this.canceledAt,
      cancelReason: this.cancelReason,
      canceledByUserId: this.canceledByUserId,
      items: this._items.map((item) => item.toResponse()),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      // WU1 — exposed on ALL surfaces (draft, confirmed, canceled). The
      // binding is set on DRAFT and travels forward with the sale.
      globalPriceListId: this._globalPriceListId,
      ...(this._sourceQuotationId !== null
        ? {
            quotationId: this._sourceQuotationId,
            quotationFolio: this._sourceQuotationFolio,
          }
        : {}),
    };
    // For DRAFT sales, surface live preview totals on the response. The
    // persisted `totalCents` is 0 for drafts (subtotalCents / discountCents /
    // totalCents columns are only written at CHARGE time), so every
    // POS-facing service path that returned `sale.toResponse()` (addItem,
    // updateItemQuantity, removeItem, clearItems, getUserDrafts,
    // overrideItemPrice, applyItemDiscount, removeItemDiscount,
    // applyGlobalDiscount, removeGlobalDiscount, applyManualPromotion,
    // removeManualPromotion, removeAppliedPromotion — ~13 call sites) used
    // to emit `totalCents: 0` and the POS rendered Subtotal/Total as $0.00.
    //
    // `previewTotals()` is order-discount-aware and per-line-discount-aware
    // (single source of truth, shared with the charge path) and is
    // well-tested for empty drafts, plain items, per-line discounts,
    // order-level promotions, and the order-discount-exceeds-subtotal
    // clamping case.
    //
    // For CONFIRMED / CANCELED sales we MUST keep the persisted
    // `totalCents` (the charged amount). `previewTotals()` is a draft-time
    // projection; using it on a confirmed response would regress receipts
    // and list mappers that read the charged totalCents and do not expect
    // subtotalCents / discountCents keys on a confirmed sale. The DRAFT
    // guard below preserves the confirmed-sale shape byte-for-byte.
    if (this.status === 'DRAFT') {
      return {
        ...base,
        ...this.previewTotals(),
        ...this.discountAttribution(),
        excludedPromotions: this.promotionExclusions,
        promotionNotices: this.promotionNotices,
      };
    }
    return base;
  }

  /**
   * pos-sale-ux-fixes / S1 — DRAFT discount attribution: which promotion
   * produced each part of `previewTotals().discountCents`. Per line it is the
   * line's discount (`SaleItem.appliedPromotionView`); at sale level the
   * applied ORDER_DISCOUNT snapshot; the remainder (clamped ≥ 0) is the
   * saving no discount record explains.
   */
  private discountAttribution() {
    const items = this._items.map((item) => {
      const view = item.appliedPromotionView();
      const appliedPromotion: SaleItemAppliedPromotionView | null = view
        ? { ...view, method: this.promotionMethod(view.promotionId) }
        : null;
      return {
        ...item.toResponse(),
        appliedPromotion,
        // S4 — DRAFT-only, like the attribution keys.
        priceFallback: item.priceFallbackView(),
      };
    });
    const appliedOrderPromotion: AppliedOrderPromotionView | null = this
      ._appliedOrderPromotion
      ? {
          ...this._appliedOrderPromotion,
          method: this.promotionMethod(this._appliedOrderPromotion.promotionId),
        }
      : null;
    const attributedCents =
      (appliedOrderPromotion?.discountAmountCents ?? 0) +
      items.reduce(
        (sum, item) => sum + (item.appliedPromotion?.discountCents ?? 0),
        0,
      );
    const unattributedDiscountCents = Math.max(
      0,
      this.previewTotals().discountCents - attributedCents,
    );
    return { items, appliedOrderPromotion, unattributedDiscountCents };
  }

  /**
   * pos-manager-approval / S9 — MANUAL iff the id is in the opted-in manual
   * set (already loaded on the aggregate; no extra query), AUTOMATIC
   * otherwise, null without a promotion id.
   */
  private promotionMethod(
    promotionId: string | null,
  ): AppliedPromotionMethod | null {
    if (promotionId === null) return null;
    return this._optedInManualPromotionIds.includes(promotionId)
      ? 'MANUAL'
      : 'AUTOMATIC';
  }
}
