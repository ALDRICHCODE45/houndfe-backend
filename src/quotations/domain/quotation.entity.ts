import {
  BusinessRuleViolationError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import {
  QuotationItem,
  type QuotationItemProps,
} from './quotation-item.entity';
import {
  QuotationAlreadyConvertedError,
  QuotationCancelledError,
  QuotationExpiredError,
  QuotationHasNoItemsError,
  QuotationItemNotFoundError,
  QuotationNotDraftError,
} from './quotation.errors';
import {
  IVA_CLASSIFICATION_BUCKET_ORDER,
  type QuotationIvaBreakdownEntry,
  type QuotationIvaClassification,
} from './quotation-tax.types';

/**
 * Quotation lifecycle states. Distinct from Sale (CONFIRMED/CANCELED)
 * because a quotation is a pre-sale pricing document — it goes
 * DRAFT → SENT → EXPIRED/CANCELLED, never CONFIRMED.
 *
 * - `DRAFT`     — open for edits (items, customer, price list, expiry, promos)
 * - `SENT`      — delivered to the customer (PDF + email). Immutable.
 * - `EXPIRED`   — lazy transition when `expiresAt` is in the past on any read.
 *                 Idempotent: subsequent reads keep the same effective status.
 * - `CANCELLED` — terminal. `cancelReason` is set.
 * - `CONVERTED_TO_SALE` — terminal (quotation-sale-conversion / T1): the
 *                 quotation became a POS DRAFT sale (`convertedSaleId`).
 *                 Immune to the lazy EXPIRED transition. A NULL link (the
 *                 draft sale was later discarded) makes it convertible again.
 */
export type QuotationStatus =
  | 'DRAFT'
  | 'SENT'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'CONVERTED_TO_SALE';

/**
 * Reason captured when a quotation is cancelled. Mirrors the Sale enum
 * minus the order-error/out-of-stock cases (a quotation never goes to
 * order-confirmation, so those reasons don't apply) and adds
 * `PRICE_OBJECTION` (sales-rep override path) + `EXPIRED` (auto-cancel
 * path).
 */
export type QuotationCancelReason =
  | 'CUSTOMER_REQUEST'
  | 'PRICE_OBJECTION'
  | 'EXPIRED'
  | 'OTHER';

/**
 * audit-fixes D16 / COT-02 — the ORDER_DISCOUNT a quotation applies, like
 * the POS sale's `appliedOrderPromotion` (same fields). Persisted in
 * `quotation_promotion_applied`; recomputed with the DRAFT, frozen once
 * SENT. `discountAmountCents` is computed on the subtotal net of every line
 * discount.
 */
export interface QuotationAppliedOrderPromotion {
  promotionId: string | null;
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;
  discountAmountCents: number;
  discountTitle: string | null;
}

export interface CreateQuotationProps {
  id: string;
  sellerUserId: string;
  customerId?: string | null;
  globalPriceListId?: string | null;
}

export interface QuotationFromPersistenceProps {
  id: string;
  sellerUserId: string;
  customerId: string | null;
  globalPriceListId: string | null;
  /**
   * WU1 — cashier-explicit price-list discriminator. False on freshly-
   * created drafts and after `assignCustomer` auto-seeds; true after any
   * `PUT /price-list` (including a null clear). When true,
   * `assignCustomer` MUST NOT auto-seed — protects the cashier's
   * choice against an unrelated customer change.
   */
  priceListExplicitlySet: boolean;
  status: QuotationStatus;
  expiresAt: Date | null;
  cancelReason: QuotationCancelReason | null;
  canceledAt?: Date | null;
  /**
   * move-user-customer / T10 (doc 80 §4.3) — free-text note of the
   * cancellation, written only by the customer move («Movida a Norte —
   * C-…»). Read-only here: `save` never writes it. Null otherwise.
   */
  cancelNote?: string | null;
  /**
   * audit-decisions-r2 T9 / S14 — the stored root totals are a projection of
   * the lines (written by every save for the list filter / sort / search).
   * They are accepted for row-shape compatibility but IGNORED: the aggregate
   * always derives its totals from the lines (`recomputeTotals()`), so a
   * stale stored value (the legacy always-0 rows) can never leak back.
   */
  subtotalCents?: number;
  discountCents?: number;
  totalCents?: number;
  manuallyEnded: boolean;
  items: QuotationItemProps[];
  vetoedPromotionIds: ReadonlyArray<string>;
  optedInManualPromotionIds: ReadonlyArray<string>;
  customerNotes?: string | null;
  taxRate?: number;
  /** quotation-sale-conversion / T1 — linked POS draft sale (nullable). */
  convertedSaleId?: string | null;
  convertedAt?: Date | null;
  /** audit-fixes COT-16 — when the quotation was sent (null = never). */
  sentAt?: Date | null;
  /**
   * global-search T1 (S5) — `C-YYYYMM-NNNNNN`, assigned by the repository
   * on insert. Nullable only for rows a legacy reader might still see
   * before the backfill migration ran.
   */
  folio?: string | null;
  /** audit-fixes D16 — the applied ORDER promotion (null = none). */
  appliedOrderPromotion?: QuotationAppliedOrderPromotion | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Quotation Aggregate Root — manages quotation drafts.
 *
 * Mirrors the Sale aggregate layout (private constructor, `static create()`
 * + `static fromPersistence()`, mutation methods reject non-DRAFT). WU1
 * covers the persistence-only surface; WU2 wires the service, WU3 adds
 * item/promo/expiry mutation methods, and WU4 adds the PDF/email send
 * path.
 *
 * Business rules:
 * - Status starts as `DRAFT` on `create()`.
 * - All item/customer/price-list/expiry mutations reject non-DRAFT.
 * - `cancel(reason)` is idempotent: calling it on a CANCELLED quotation
 *   returns the same instance; on a non-terminal status it returns a new
 *   CANCELLED instance.
 * - `expiresAt` triggers a lazy `EXPIRED` transition on any read past the
 *   date — never on writes.
 */
export class Quotation {
  private _items: QuotationItem[] = [];
  private _sellerUserId: string;
  private _customerId: string | null;
  private _globalPriceListId: string | null;
  private _priceListExplicitlySet: boolean;
  private _expiresAt: Date | null;
  private _vetoedPromotionIds: string[];
  private _optedInManualPromotionIds: string[];
  private _customerNotes: string | null;
  private _taxRate: number;
  private _convertedSaleId: string | null;
  private _convertedAt: Date | null;
  private _folio: string | null;
  private _sentAt: Date | null;
  private _appliedOrderPromotion: QuotationAppliedOrderPromotion | null;

  private constructor(
    public readonly id: string,
    sellerUserId: string,
    public readonly status: QuotationStatus,
    public readonly manuallyEnded: boolean = false,
    public readonly cancelReason: QuotationCancelReason | null = null,
    public readonly canceledAt: Date | null = null,
    public readonly createdAt?: Date,
    public readonly updatedAt?: Date,
    customerId: string | null = null,
    globalPriceListId: string | null = null,
    priceListExplicitlySet: boolean = false,
    expiresAt: Date | null = null,
    items: QuotationItem[] = [],
    vetoedPromotionIds: ReadonlyArray<string> = [],
    optedInManualPromotionIds: ReadonlyArray<string> = [],
    customerNotes: string | null = null,
    taxRate: number = 0.16,
    convertedSaleId: string | null = null,
    convertedAt: Date | null = null,
    folio: string | null = null,
    sentAt: Date | null = null,
    appliedOrderPromotion: QuotationAppliedOrderPromotion | null = null,
    // move-user-customer / T10 — appended last so every positional call
    // keeps its meaning; status copies carry it through.
    public readonly cancelNote: string | null = null,
  ) {
    this._sentAt = sentAt;
    this._appliedOrderPromotion = appliedOrderPromotion
      ? { ...appliedOrderPromotion }
      : null;
    this._items = items;
    this._sellerUserId = sellerUserId;
    this._customerId = customerId;
    this._globalPriceListId = globalPriceListId;
    this._priceListExplicitlySet = priceListExplicitlySet;
    this._expiresAt = expiresAt;
    this._vetoedPromotionIds = [...vetoedPromotionIds];
    this._optedInManualPromotionIds = [...optedInManualPromotionIds];
    this._customerNotes = customerNotes;
    this._taxRate = taxRate;
    this._convertedSaleId = convertedSaleId;
    this._convertedAt = convertedAt;
    this._folio = folio;
  }

  // ── Factories ────────────────────────────────────────────────────────

  static create(props: CreateQuotationProps): Quotation {
    if (!props.id || props.id.trim() === '') {
      throw new InvalidArgumentError('Quotation ID cannot be empty');
    }
    if (!props.sellerUserId || props.sellerUserId.trim() === '') {
      throw new InvalidArgumentError('Seller user ID cannot be empty');
    }

    return new Quotation(
      props.id,
      props.sellerUserId,
      'DRAFT',
      false,
      null,
      null,
      undefined,
      undefined,
      props.customerId ?? null,
      props.globalPriceListId ?? null,
      false,
      null,
    );
  }

  static fromPersistence(props: QuotationFromPersistenceProps): Quotation {
    const items = props.items.map((item) =>
      QuotationItem.fromPersistence(item),
    );

    return new Quotation(
      props.id,
      props.sellerUserId,
      props.status,
      props.manuallyEnded,
      props.cancelReason,
      props.canceledAt ?? null,
      props.createdAt,
      props.updatedAt,
      props.customerId ?? null,
      props.globalPriceListId ?? null,
      props.priceListExplicitlySet ?? false,
      props.expiresAt ?? null,
      items,
      props.vetoedPromotionIds ?? [],
      props.optedInManualPromotionIds ?? [],
      props.customerNotes ?? null,
      props.taxRate ?? 0.16,
      props.convertedSaleId ?? null,
      props.convertedAt ?? null,
      props.folio ?? null,
      props.sentAt ?? null,
      props.appliedOrderPromotion ?? null,
      props.cancelNote ?? null,
    );
  }

  // ── Root totals (audit-decisions-r2 T9 / S14) ─────────────────────────

  /**
   * The root totals are DERIVED from the lines by `recomputeTotals()` — the
   * single function the API response (`toResponse()`) uses too — so the
   * values `save` persists always equal what GET returns, including on the
   * `send` / `cancel` / `markConvertedToSale` copies (a SENT quotation's
   * totals are those of its frozen lines).
   */
  get subtotalCents(): number {
    return this.recomputeTotals().subtotalCents;
  }

  get discountCents(): number {
    return this.recomputeTotals().discountCents;
  }

  get totalCents(): number {
    return this.recomputeTotals().totalCents;
  }

  // ── Item accessors + lifecycle ───────────────────────────────────────

  get items(): ReadonlyArray<QuotationItem> {
    return this._items;
  }

  get sellerUserId(): string {
    return this._sellerUserId;
  }

  get customerId(): string | null {
    return this._customerId;
  }

  get globalPriceListId(): string | null {
    return this._globalPriceListId;
  }

  /**
   * WU1 — cashier-explicit price-list discriminator. False on freshly-
   * created drafts and after `assignCustomer` auto-seeds; true after any
   * `PUT /price-list` (including a null clear). `assignCustomer` only
   * seeds when this flag is false.
   */
  get priceListExplicitlySet(): boolean {
    return this._priceListExplicitlySet;
  }

  get expiresAt(): Date | null {
    return this._expiresAt;
  }

  get vetoedPromotionIds(): ReadonlyArray<string> {
    return this._vetoedPromotionIds;
  }

  get optedInManualPromotionIds(): ReadonlyArray<string> {
    return this._optedInManualPromotionIds;
  }

  get customerNotes(): string | null {
    return this._customerNotes;
  }

  get taxRate(): number {
    return this._taxRate;
  }

  /** quotation-sale-conversion / T1 — the POS draft sale this became. */
  get convertedSaleId(): string | null {
    return this._convertedSaleId;
  }

  get convertedAt(): Date | null {
    return this._convertedAt;
  }

  /**
   * audit-fixes COT-16 — when the quotation was sent: stamped by `send()`,
   * or by a conversion when it was never sent. Null on DRAFT / never sent.
   */
  get sentAt(): Date | null {
    return this._sentAt;
  }

  /**
   * global-search T1 (S5) — `C-YYYYMM-NNNNNN`. Null until the repository
   * inserts the row (it allocates the folio inside the insert transaction).
   */
  get folio(): string | null {
    return this._folio;
  }

  /** audit-fixes D16 — the ORDER promotion this quotation applies. */
  get appliedOrderPromotion(): QuotationAppliedOrderPromotion | null {
    return this._appliedOrderPromotion
      ? { ...this._appliedOrderPromotion }
      : null;
  }

  /** audit-fixes D16 — set by the DRAFT recompute (engine ORDER winner). */
  setAppliedOrderPromotion(snapshot: QuotationAppliedOrderPromotion): void {
    this.ensureDraft();
    if (
      !Number.isInteger(snapshot.discountAmountCents) ||
      snapshot.discountAmountCents < 0
    ) {
      throw new InvalidArgumentError('QUOTATION_ORDER_PROMOTION_INVALID');
    }
    this._appliedOrderPromotion = { ...snapshot };
  }

  /** audit-fixes D16 — cleared by the DRAFT recompute when nothing applies. */
  clearAppliedOrderPromotion(): void {
    this.ensureDraft();
    this._appliedOrderPromotion = null;
  }

  /** Add a new line or stack the quantity on a matching product+variant. */
  addItem(itemProps: QuotationItemProps): void {
    this.ensureDraft();
    const newItem = QuotationItem.create(itemProps);

    // bulk-selling / T2 — plus same presentation / scale, never amount lines.
    const existingItem = this._items.find((item) => item.canStackWith(newItem));

    if (existingItem) {
      existingItem.changeQuantity(existingItem.quantity + newItem.quantity);
    } else {
      this._items.push(newItem);
    }
  }

  updateItemQuantity(itemId: string, newQuantity: number): void {
    this.ensureDraft();
    if (!Number.isInteger(newQuantity) || newQuantity < 1) {
      throw new InvalidArgumentError('Quantity must be at least 1');
    }
    const item = this._items.find((i) => i.id === itemId);
    if (!item) {
      throw new QuotationItemNotFoundError(itemId);
    }
    item.changeQuantity(newQuantity);
  }

  removeItem(itemId: string): void {
    this.ensureDraft();
    const itemIndex = this._items.findIndex((item) => item.id === itemId);
    if (itemIndex === -1) {
      throw new QuotationItemNotFoundError(itemId);
    }
    this._items.splice(itemIndex, 1);
  }

  clearItems(): void {
    this.ensureDraft();
    this._items = [];
  }

  /**
   * WU3 — Override an item's unit price. Delegates to
   * `QuotationItem.overridePrice` which marks the line sticky
   * (`priceSource = 'CUSTOM'`) and clears prior per-line discount
   * fields so the recompute can re-apply AUTO promos on the new
   * baseline. Mirrors `Sale.overrideItemPrice`.
   */
  overrideItemPrice(
    itemId: string,
    input: {
      priceCents: number;
      priceSource: 'PRICE_LIST' | 'CUSTOM';
      appliedPriceListId: string | null;
      customPriceCents: number | null;
    },
  ): void {
    this.ensureDraft();
    const item = this._items.find((i) => i.id === itemId);
    if (!item) {
      throw new QuotationItemNotFoundError(itemId);
    }
    item.overridePrice(input);
  }

  /**
   * WU3 — Apply the engine's per-line result row. Only the per-unit
   * `PRODUCT_DISCOUNT` shape is supported on quotations (BXGY/ADVANCED
   * whole-line rewards are excluded by the engine's `isSupportedEngineType`
   * gate when the quotation surfaces its `context` — the WU3 widening is
   * additive but the engine evaluator is identical at this layer).
   */
  applyItemDiscount(
    itemId: string,
    input: {
      type: 'amount' | 'percentage';
      amountCents?: number;
      percent?: number;
      discountTitle?: string;
      promotionId?: string | null;
    },
  ): void {
    this.ensureDraft();
    const item = this._items.find((i) => i.id === itemId);
    if (!item) {
      throw new QuotationItemNotFoundError(itemId);
    }
    item.applyDiscount(input);
  }

  // ── Customer + price list ────────────────────────────────────────────

  /**
   * WU1 — Assign a customer to the quotation. When the caller supplies a
   * `priceListId`, the quotation's `globalPriceListId` auto-seeds UNLESS
   * the cashier has already set one explicitly (`priceListExplicitlySet`).
   *
   * The service layer resolves the customer's `globalPriceListId` and
   * passes it down — the entity just stores what it's told.
   */
  assignCustomer(customerId: string, priceListId: string | null): void {
    this.ensureDraft();
    if (!customerId || customerId.trim() === '') {
      throw new InvalidArgumentError('Customer ID cannot be empty');
    }
    this._customerId = customerId;
    if (!this._priceListExplicitlySet) {
      this._globalPriceListId = priceListId;
    }
  }

  clearCustomer(): void {
    this.ensureDraft();
    this._customerId = null;
    if (!this._priceListExplicitlySet) {
      this._globalPriceListId = null;
    }
  }

  /**
   * WU1 — Set the quotation-level price list. `id === null` is a clear;
   * `explicit === true` records the cashier's choice (including the null
   * clear so an unrelated `assignCustomer` cannot re-seed).
   */
  setGlobalPriceList(id: string | null, explicit: boolean): void {
    this.ensureDraft();
    if (id !== null && (typeof id !== 'string' || id.trim() === '')) {
      throw new InvalidArgumentError('INVALID_PRICE_LIST_ID');
    }
    this._globalPriceListId = id;
    this._priceListExplicitlySet = explicit;
  }

  // ── Seller assignment ────────────────────────────────────────────────

  /**
   * Assign the seller user who brought in the client. Distinct from the
   * authenticated user who created/sends the quotation — a sales rep may
   * hand the document to a different seller. Mirrors `Sale.assignSeller`.
   * Only allowed while the quotation is DRAFT.
   */
  assignSeller(userId: string): void {
    this.ensureDraft();
    this._sellerUserId = userId;
  }

  // ── Promotion state (veto / opt-in) ──────────────────────────────────

  /**
   * Add a promotion id to the veto set (idempotent). Cross-clears the
   * opt-in set: if the same id is currently opted-in, the veto wins and
   * the id is REMOVED from the opted-in set. Enforces
   * `optedInManualPromotionIds ∩ vetoedPromotionIds = ∅` at the aggregate
   * level — see the Sale entity for the symmetric invariant.
   */
  addVetoedPromotion(promotionId: string): void {
    this.optOutManualPromotion(promotionId);
    if (!this._vetoedPromotionIds.includes(promotionId)) {
      this._vetoedPromotionIds.push(promotionId);
    }
  }

  removeVetoedPromotion(promotionId: string): void {
    this._vetoedPromotionIds = this._vetoedPromotionIds.filter(
      (id) => id !== promotionId,
    );
  }

  /**
   * Opt in a MANUAL promotion (idempotent). Cross-clears the veto set:
   * if the same id was previously vetoed, the opt-in wins and the id is
   * REMOVED from the veto set.
   */
  optInManualPromotion(promotionId: string): void {
    this.removeVetoedPromotion(promotionId);
    if (!this._optedInManualPromotionIds.includes(promotionId)) {
      this._optedInManualPromotionIds.push(promotionId);
    }
  }

  optOutManualPromotion(promotionId: string): void {
    this._optedInManualPromotionIds = this._optedInManualPromotionIds.filter(
      (id) => id !== promotionId,
    );
  }

  // ── Expiry + lazy status ─────────────────────────────────────────────

  setExpiry(date: Date | null): void {
    this.ensureDraft();
    this._expiresAt = date;
  }

  setNotes(notes: string | null): void {
    this.ensureDraft();
    if (notes && notes.length > 280) {
      throw new InvalidArgumentError(
        'Customer notes must be 280 characters or fewer',
        'NOTES_TOO_LONG',
      );
    }
    this._customerNotes = notes;
  }

  /**
   * WU1 — explicit compatibility name for the legacy root-rate write.
   * Retains the exact `0..1` invariant and the `ensureDraft()` guard.
   * The stored `_taxRate` value is carried by every aggregate copy
   * constructor (`send` / `cancel`) so a status transition can never
   * silently reset it to the `0.16` column default.
   *
   * The deprecated PATCH endpoint persists ONLY this root column — it
   * MUST NOT touch the per-line snapshot pipeline, `ivaBreakdown[]`,
   * or the PDF aggregate.
   */
  setDeprecatedTaxRate(rate: number): void {
    this.ensureDraft();
    if (rate < 0 || rate > 1) {
      throw new InvalidArgumentError(
        'Tax rate must be between 0 and 1',
        'INVALID_TAX_RATE',
      );
    }
    this._taxRate = rate;
  }

  /**
   * Lazy status read — applies the `EXPIRED` transition on any read past
   * `expiresAt` (idempotent). CANCELLED is preserved across the check
   * because cancellation is terminal. `SENT` + `expiresAt` past → EXPIRED.
   * `SENT` + no expiry → SENT forever. `DRAFT` + any expiry → DRAFT (the
   * draft mutation will surface EXPIRED on the next read).
   *
   * Pass `now` explicitly in tests for determinism.
   */
  getEffectiveStatus(now?: Date): QuotationStatus {
    if (
      this.status === 'CANCELLED' ||
      this.status === 'EXPIRED' ||
      // quotation-sale-conversion / T1 — terminal; never lazily EXPIRED.
      this.status === 'CONVERTED_TO_SALE'
    ) {
      return this.status;
    }
    if (this._expiresAt === null) {
      return this.status;
    }
    const reference = now ?? new Date();
    return this._expiresAt.getTime() <= reference.getTime()
      ? 'EXPIRED'
      : this.status;
  }

  // ── Send (WU4) ───────────────────────────────────────────────────────

  /**
   * WU4 — Transition the quotation from DRAFT to SENT.
   *
   * The send flow is the ONLY gate to `SENT` — there is no manual
   * transition in the controller surface (per spec scenario "Send is
   * the only gate to SENT"). The service layer calls this method
   * AFTER the email provider confirms the PDF was delivered, so a
   * failure upstream keeps the entity in DRAFT and the throw propagates.
   *
   * Validations (enforced here so the domain is the source of truth,
   * not the service):
   *   - `status === 'DRAFT'` — otherwise `QuotationNotDraftError` (409
   *     via the DomainExceptionFilter).
   *   - `items.length >= 1` — otherwise `QuotationHasNoItemsError` (422).
   *
   * Returns a new instance with `status === 'SENT'` and a fresh
   * `updatedAt`. Mirrors the `cancel` factory pattern (the entity's
   * `status` field is `readonly`, so an in-place mutation would not
   * type-check).
   *
   * The caller (`QuotationsService.send`) is responsible for
   * persisting via `repo.save(sent)`.
   */
  send(sentAt: Date = new Date()): Quotation {
    if (this.status !== 'DRAFT') {
      throw new QuotationNotDraftError(this.status);
    }
    if (this._items.length === 0) {
      throw new QuotationHasNoItemsError(this.id);
    }

    return new Quotation(
      this.id,
      this.sellerUserId,
      'SENT',
      this.manuallyEnded,
      this.cancelReason,
      this.canceledAt,
      this.createdAt,
      sentAt,
      this._customerId,
      this._globalPriceListId,
      this._priceListExplicitlySet,
      this._expiresAt,
      [...this._items],
      [...this._vetoedPromotionIds],
      [...this._optedInManualPromotionIds],
      this._customerNotes,
      // WU1 — carry the legacy root rate through the status copy so a
      // transition can never silently reset it to the 0.16 default.
      this._taxRate,
      this._convertedSaleId,
      this._convertedAt,
      this._folio,
      // audit-fixes COT-16.
      sentAt,
      this._appliedOrderPromotion,
      this.cancelNote,
    );
  }

  // ── Cancel ───────────────────────────────────────────────────────────

  /**
   * Cancel the quotation. Idempotent: if already CANCELLED, returns the
   * same instance unchanged. On a non-terminal status (DRAFT/SENT/EXPIRED)
   * returns a new CANCELLED instance with `cancelReason` and `canceledAt`
   * set. The caller (service) is responsible for persisting via
   * `repo.save(cancelled)`.
   */
  cancel(
    reason: QuotationCancelReason,
    canceledAt: Date = new Date(),
  ): Quotation {
    if (this.status === 'CANCELLED') {
      return this;
    }
    // quotation-sale-conversion / T1 — a quotation that already has a live
    // sale cannot be cancelled (cancel the sale instead). A NULL link means
    // the draft sale was discarded, so the quotation may be cancelled.
    if (this.status === 'CONVERTED_TO_SALE' && this._convertedSaleId !== null) {
      throw new QuotationAlreadyConvertedError(this.id, this._convertedSaleId);
    }

    return new Quotation(
      this.id,
      this.sellerUserId,
      'CANCELLED',
      this.manuallyEnded,
      reason,
      canceledAt,
      this.createdAt,
      new Date(),
      this._customerId,
      this._globalPriceListId,
      this._priceListExplicitlySet,
      this._expiresAt,
      [...this._items],
      [...this._vetoedPromotionIds],
      [...this._optedInManualPromotionIds],
      this._customerNotes,
      // WU1 — carry the legacy root rate through the status copy.
      this._taxRate,
      this._convertedSaleId,
      this._convertedAt,
      this._folio,
      this._sentAt,
      this._appliedOrderPromotion,
      this.cancelNote,
    );
  }

  // ── Conversion to sale (quotation-sale-conversion / T1) ──────────────

  /**
   * S5/S6 guard: only DRAFT or SENT quotations that are not expired, not
   * cancelled and not already converted can become a sale. Order matters:
   * the most specific terminal reason wins (cancelled, converted, expired),
   * then the empty-quotation guard.
   *
   * `CONVERTED_TO_SALE` with a NULL `convertedSaleId` (the draft sale was
   * discarded later, FK `ON DELETE SET NULL`) is convertible again.
   */
  assertConvertibleToSale(now: Date = new Date()): void {
    if (this.status === 'CANCELLED') {
      throw new QuotationCancelledError(this.id);
    }
    if (this.status === 'CONVERTED_TO_SALE' && this._convertedSaleId !== null) {
      throw new QuotationAlreadyConvertedError(this.id, this._convertedSaleId);
    }
    if (
      this.status === 'EXPIRED' ||
      (this._expiresAt !== null && this._expiresAt.getTime() <= now.getTime())
    ) {
      throw new QuotationExpiredError(this.id);
    }
    if (this._items.length === 0) {
      throw new QuotationHasNoItemsError(this.id);
    }
  }

  /**
   * Returns a new CONVERTED_TO_SALE instance linked to `saleId`. Mirrors the
   * `send` / `cancel` copy pattern (`status` is readonly). The persistence
   * write is a compare-and-set owned by the conversion store, not `save`.
   */
  markConvertedToSale(
    saleId: string,
    convertedAt: Date = new Date(),
  ): Quotation {
    if (!saleId || saleId.trim() === '') {
      throw new InvalidArgumentError('Sale ID cannot be empty');
    }
    this.assertConvertibleToSale(convertedAt);
    return new Quotation(
      this.id,
      this.sellerUserId,
      'CONVERTED_TO_SALE',
      this.manuallyEnded,
      this.cancelReason,
      this.canceledAt,
      this.createdAt,
      convertedAt,
      this._customerId,
      this._globalPriceListId,
      this._priceListExplicitlySet,
      this._expiresAt,
      [...this._items],
      [...this._vetoedPromotionIds],
      [...this._optedInManualPromotionIds],
      this._customerNotes,
      this._taxRate,
      saleId,
      convertedAt,
      this._folio,
      // audit-fixes COT-16 — a never-sent quotation counts as sent when it
      // becomes a sale.
      this._sentAt ?? convertedAt,
      this._appliedOrderPromotion,
      this.cancelNote,
    );
  }

  // ── Totals + wire shape ──────────────────────────────────────────────

  /**
   * Order-discount-aware preview totals. Source of truth for DRAFT
   * responses and the future PDF render (WU4). Mirrors Sale's
   * `previewTotals()` contract:
   *
   *   subtotalCents = Σ (basePrice × quantity) BEFORE any per-line discount
   *   discountCents = Σ per-line discountAmountCents
   *   totalCents    = Σ (unitPriceCents × quantity)  (NET, clamped to ≥ 0)
   *
   * WU3 — the engine-driven recompute path can apply per-line discounts
   * (`item.unitPriceCents` is mutated by `applyDiscount` and the saving
   * rides on `discountAmountCents`). The subtotal sums the per-line
   * `discountAmountCents` (the engine's per-line saving) and the total
   * sums the post-discount `unitPriceCents × quantity` (NET).
   *
   * On a fresh DRAFT with no items `subtotalCents === discountCents === 0`
   * and `totalCents === 0`. Symmetric to Sale's `previewTotals()`.
   */
  recomputeTotals(): {
    subtotalCents: number;
    discountCents: number;
    totalCents: number;
  } {
    // audit-fixes D16 — gross = pre-discount lines (a reward line keeps its
    // unit price full); net = what each line costs after its own discount
    // (per-unit or whole-line reward); the ORDER promotion comes off last.
    const subtotalCents = this._items.reduce(
      // bulk-selling / T2 — scaled on by-weight lines.
      (sum, item) => sum + item.grossLineCents,
      0,
    );
    const netLinesCents = this._items.reduce(
      (sum, item) => sum + item.lineNetCents,
      0,
    );
    const orderDiscountCents =
      this._appliedOrderPromotion?.discountAmountCents ?? 0;
    const totalCents = Math.max(0, netLinesCents - orderDiscountCents);
    const discountCents = Math.max(0, subtotalCents - totalCents);
    return { subtotalCents, discountCents, totalCents };
  }

  /**
   * audit-fixes D16 — share of the ORDER promotion carried by each line,
   * proportional to the line's NET amount (largest remainder, ties to the
   * earlier line), so the included IVA follows the discounted total. Pure
   * function of persisted facts: the recompute and every later read agree.
   */
  orderDiscountShares(): Map<string, number> {
    const shares = new Map<string, number>();
    const nets = this._items.map((item) => ({
      id: item.id,
      net: Math.max(0, item.lineNetCents),
    }));
    const totalNet = nets.reduce((sum, line) => sum + line.net, 0);
    const discount = Math.min(
      this._appliedOrderPromotion?.discountAmountCents ?? 0,
      totalNet,
    );
    if (discount <= 0 || totalNet <= 0) return shares;
    let allocated = 0;
    const remainders = nets.map((line, index) => {
      const exact = (discount * line.net) / totalNet;
      const floor = Math.floor(exact);
      allocated += floor;
      shares.set(line.id, floor);
      return { id: line.id, index, remainder: exact - floor };
    });
    remainders.sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    for (let i = 0; allocated < discount && i < remainders.length; i++) {
      const id = remainders[i].id;
      shares.set(id, (shares.get(id) ?? 0) + 1);
      allocated++;
    }
    return shares;
  }

  /**
   * WU2 (T2.2) + audit-fixes D16 — re-derive the taxable base of every line
   * with a complete classification pair from its final NET amount minus its
   * share of the ORDER promotion. Legacy lines without a pair are left
   * untouched (no fabricated base).
   */
  recomputeTaxableBases(): void {
    const shares = this.orderDiscountShares();
    for (const item of this._items) {
      if (
        item.ivaRateClassification === null ||
        item.chargeProductTaxesSnapshot === null
      ) {
        continue;
      }
      item.recomputeTaxableBase(shares.get(item.id) ?? 0);
    }
  }

  toResponse() {
    const totals = this.recomputeTotals();
    return {
      id: this.id,
      // global-search T1 (S5) — human folio `C-YYYYMM-NNNNNN`.
      folio: this._folio,
      sellerUserId: this.sellerUserId,
      status: this.status,
      customerId: this._customerId,
      globalPriceListId: this._globalPriceListId,
      priceListExplicitlySet: this._priceListExplicitlySet,
      expiresAt: this._expiresAt,
      cancelReason: this.cancelReason,
      canceledAt: this.canceledAt,
      // move-user-customer / T10 (doc 80 §4.3) — «Movida a Norte — C-…» on
      // the original of a moved quotation; null otherwise.
      cancelNote: this.cancelNote,
      subtotalCents: totals.subtotalCents,
      discountCents: totals.discountCents,
      totalCents: totals.totalCents,
      manuallyEnded: this.manuallyEnded,
      items: this._items.map((item) => item.toResponse()),
      appliedPromotions: this.computeAppliedPromotions(),
      // audit-fixes D16 — the ORDER promotion (null = none).
      appliedOrderPromotion: this.appliedOrderPromotion,
      vetoedPromotionIds: [...this._vetoedPromotionIds],
      optedInManualPromotionIds: [...this._optedInManualPromotionIds],
      customerNotes: this._customerNotes,
      // WU2 (T2.3) — activated wire contract: `ivaBreakdown[]` from
      // the all-or-nothing aggregation. Ships in the SAME deployable
      // unit as the T2.2 snapshot producer pipeline; the legacy
      // `taxRate` / informational `taxCents` fields are removed with
      // it (they never participated in line, subtotal, discount, or
      // grand totals — only the removed informational field was
      // derived from the root column).
      ivaBreakdown: this.computeIvaBreakdown(),
      // quotation-sale-conversion / T1 (S7) — the linked POS draft sale.
      // Null unless `status === 'CONVERTED_TO_SALE'` with a live sale.
      saleId: this._convertedSaleId,
      convertedAt: this._convertedAt,
      // audit-fixes COT-16 — null while never sent.
      sentAt: this._sentAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  /**
   * WU1 — All-or-nothing `ivaBreakdown[]` aggregation:
   *
   *   1. No items → `[]`.
   *   2. Any line missing ANY snapshot field → `[]` (never a partial
   *      breakdown, never a fabricated aggregate zero).
   *   3. Otherwise visit every line once, map
   *      `chargeProductTaxesSnapshot=false` to `NOT_TAXABLE`, and add
   *      `includedIvaCents` to that represented bucket.
   *   4. Return only represented buckets in deterministic order
   *      (`IVA_16`, `IVA_8`, `IVA_0`, `IVA_EXENTO`, `NOT_TAXABLE`).
   *
   * Buckets are created on first representation, NOT pre-seeded, so
   * zero-valued entries survive for represented zero-tax lines while
   * absent classifications are never fabricated. Aggregation is exact
   * integer addition — rounding happened once per line at snapshot time.
   */
  computeIvaBreakdown(): QuotationIvaBreakdownEntry[] {
    if (this._items.length === 0) return [];
    if (this._items.some((item) => !item.hasCompleteTaxSnapshot)) {
      return [];
    }

    const buckets = new Map<QuotationIvaClassification, number>();
    const shares = this.orderDiscountShares();
    for (const item of this._items) {
      const classification = item.effectiveIvaClassification!;
      const included = item.includedIvaCentsAfterOrderDiscount(
        shares.get(item.id) ?? 0,
      )!;
      const existing = buckets.get(classification);
      buckets.set(classification, (existing ?? 0) + included);
    }

    return IVA_CLASSIFICATION_BUCKET_ORDER.filter((classification) =>
      buckets.has(classification),
    ).map((classification) => ({
      classification,
      amountCents: buckets.get(classification)!,
    }));
  }

  /**
   * Derive the `appliedPromotions` snapshot from items that carry a
   * `promotionId`. Deduplicated by promotionId, discount summed across
   * all items that the promotion touched.
   *
   * audit COT-06 — the saving is the LINE total (`discountAmountCents` is
   * per unit, so × quantity), never the discount of a single unit.
   */
  private computeAppliedPromotions() {
    const byPromo = new Map<string, { title: string; discountCents: number }>();
    for (const item of this._items) {
      if (!item.promotionId) continue;
      const existing = byPromo.get(item.promotionId);
      // audit-fixes D16 — a reward line already carries the whole-line cents.
      const lineDiscountCents = item.lineDiscountCents;
      if (existing) {
        existing.discountCents += lineDiscountCents;
      } else {
        byPromo.set(item.promotionId, {
          title: item.discountTitle ?? item.promotionId,
          discountCents: lineDiscountCents,
        });
      }
    }
    const applied = Array.from(byPromo.entries()).map(([promotionId, v]) => ({
      promotionId,
      title: v.title,
      discountCents: v.discountCents,
    }));
    // audit-fixes D16 — the ORDER promotion is an applied promotion too.
    const order = this._appliedOrderPromotion;
    if (order && order.promotionId && order.discountAmountCents > 0) {
      applied.push({
        promotionId: order.promotionId,
        title: order.discountTitle ?? order.promotionId,
        discountCents: order.discountAmountCents,
      });
    }
    return applied;
  }

  // ── Internal ─────────────────────────────────────────────────────────

  private ensureDraft(): void {
    if (this.status !== 'DRAFT') {
      throw new QuotationNotDraftError(this.status);
    }
  }
}
