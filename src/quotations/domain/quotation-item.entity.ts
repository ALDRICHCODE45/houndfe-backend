import { InvalidArgumentError } from '../../shared/domain/domain-error';
import {
  bulkLineSnapshot,
  bulkLineView,
  scaledLineCents,
  stockQuantityOf,
  type BulkLineColumns,
  type BulkLineSnapshot,
} from '../../products/domain/bulk-line';
import {
  IVA_RATE_PERCENT,
  isQuotationIvaRateClassification,
  type QuotationIvaClassification,
  type QuotationIvaRateClassification,
} from './quotation-tax.types';

export type QuotationItemPriceSource = 'PRICE_LIST' | 'CUSTOM';

export type QuotationItemDiscountType = 'amount' | 'percentage';

/**
 * audit-fixes D16 / D18 — whole-line promotion reward of a line (mirrors
 * `SaleItem.rewardKind`): BUY_X_GET_Y / ADVANCED rewards, and
 * CAPPED_DISCOUNT = a PRODUCT_DISCOUNT applied only to the units its
 * remaining capacity covers.
 */
export type QuotationItemRewardKind =
  | 'BUY_X_GET_Y'
  | 'ADVANCED'
  | 'CAPPED_DISCOUNT';

/** audit-fixes D16 / D18 — input of `QuotationItem.applyReward`. */
export interface ApplyQuotationRewardInput {
  kind: QuotationItemRewardKind;
  /** R — whole-line saving in cents (`perUnitRewardCents × discountedUnitCount`). */
  lineDiscountCents: number;
  /** Saving of each discounted unit. */
  perUnitRewardCents: number;
  /** Units that receive the saving. */
  discountedUnitCount: number;
  /** Reward / discount percent (null for a FIXED capped discount). */
  discountPercent: number | null;
  /** D18 — units left at full price by the promotion's capacity (null = none). */
  cappedUnits: number | null;
  discountTitle: string;
  promotionId: string;
}

/**
 * bulk-selling / T2 (S9) — `BulkLineColumns` exactly like `SaleItem`:
 * `quantityScale` 1000 = `quantity` in grams / millilitres priced per kg / l;
 * presentation lines keep `quantity` = packs.
 */
export interface QuotationItemProps extends BulkLineColumns {
  id: string;
  quotationId: string;
  productId: string;
  variantId: string | null;
  productName: string;
  variantName: string | null;
  quantity: number;
  unitPriceCents: number;
  unitPriceCurrency?: string;
  /**
   * Source of `unitPriceCents`. Defaults to `PRICE_LIST` (the price-list
   * resolver result). `CUSTOM` is set when the seller overrides the price
   * via `overrideItemPrice` (WU3).
   */
  priceSource?: QuotationItemPriceSource;
  /** Price list that resolved `unitPriceCents`. Null for CUSTOM overrides. */
  appliedPriceListId?: string | null;
  /** CUSTOM override value. Null when `priceSource === 'PRICE_LIST'`. */
  customPriceCents?: number | null;
  /** Per-line discount type. Null = no per-line discount. */
  discountType?: QuotationItemDiscountType | null;
  /** Per-line discount value (cents for amount, 1..99 for percentage). */
  discountValue?: number | null;
  /** Per-line discount amount in cents. Defaults to 0. */
  discountAmountCents?: number;
  /**
   * Promotion back-reference. Null = no per-line promo applied; set when
   * a MANUAL or AUTOMATIC promotion was applied via recompute.
   */
  promotionId?: string | null;
  /**
   * WU1 — parent-product IVA snapshot. All three fields are nullable
   * ONLY to permit legacy rows created before the migration; a new
   * line must always be created with a complete snapshot via
   * `snapshotTaxClassification` + `recomputeTaxableBase`.
   *
   * - `taxableBaseCents` — the IVA-exclusive base derived from the
   *   line's final post-discount inclusive amount.
   * - `ivaRateClassification` — the parent product's raw `ivaRate`
   *   enum (never `NOT_TAXABLE` — that is derived from the flag).
   * - `chargeProductTaxesSnapshot` — the parent product's
   *   `chargeProductTaxes` flag; `false` forces the `NOT_TAXABLE`
   *   classification regardless of the stored rate.
   */
  taxableBaseCents?: number | null;
  ivaRateClassification?: QuotationIvaRateClassification | null;
  chargeProductTaxesSnapshot?: boolean | null;
  /**
   * audit-fixes D16 / D18 — whole-line reward state (see
   * `applyReward`). Null on plain / per-unit lines and legacy rows.
   */
  rewardKind?: QuotationItemRewardKind | null;
  rewardDiscountPercent?: number | null;
  rewardUnitCount?: number | null;
  cappedUnits?: number | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * QuotationItem — line item on a quotation.
 *
 * Mirrors the SaleItem aggregate shape, minus BXGY/ADVANCED reward state
 * (quotations don't carry whole-line cents rewards). Mutation surface is
 * intentionally narrow in WU1; price override + recompute land in WU3.
 *
 * Business rules:
 * - Quantity must be >= 1.
 * - Unit price must be >= 0.
 * - `priceSource` is always either `PRICE_LIST` (default) or `CUSTOM`.
 * - `promotionId` round-trips through `fromPersistence` so a reload
 *   preserves the engine's per-line attribution.
 */
export class QuotationItem {
  /**
   * WU3 — promotion title snapshot. Set by `applyDiscount`; surfaced on
   * the wire via `toResponse().discountTitle`. Null on non-discounted
   * lines. Mirrors `SaleItem.discountTitle`.
   */
  private _discountTitle: string | null = null;

  /** audit-fixes D16 / D18 — whole-line reward state (null = none). */
  private _rewardKind: QuotationItemRewardKind | null = null;
  private _rewardDiscountPercent: number | null = null;
  private _rewardUnitCount: number | null = null;
  private _cappedUnits: number | null = null;

  /** bulk-selling / T2 — scale, unit, presentation and amount snapshot. */
  private _bulk: BulkLineSnapshot = bulkLineSnapshot(null);

  private constructor(
    public readonly id: string,
    public readonly quotationId: string,
    public readonly productId: string,
    public readonly variantId: string | null,
    public readonly productName: string,
    public readonly variantName: string | null,
    private _quantity: number,
    private _unitPriceCents: number,
    public readonly unitPriceCurrency: string,
    private _priceSource: QuotationItemPriceSource,
    private _appliedPriceListId: string | null,
    private _customPriceCents: number | null,
    private _discountType: QuotationItemDiscountType | null,
    private _discountValue: number | null,
    private _discountAmountCents: number,
    private _promotionId: string | null,
    private _taxableBaseCents: number | null,
    private _ivaRateClassification: QuotationIvaRateClassification | null,
    private _chargeProductTaxesSnapshot: boolean | null,
    public readonly createdAt?: Date,
    public readonly updatedAt?: Date,
  ) {}

  static create(props: QuotationItemProps): QuotationItem {
    if (!props.id || props.id.trim() === '') {
      throw new InvalidArgumentError('QuotationItem ID cannot be empty');
    }
    if (!props.productId || props.productId.trim() === '') {
      throw new InvalidArgumentError('Product ID cannot be empty');
    }
    if (!props.productName || props.productName.trim() === '') {
      throw new InvalidArgumentError('Product name cannot be empty');
    }
    if (!Number.isInteger(props.quantity) || props.quantity < 1) {
      throw new InvalidArgumentError('Quantity must be at least 1');
    }
    if (!Number.isInteger(props.unitPriceCents) || props.unitPriceCents < 0) {
      throw new InvalidArgumentError('Unit price cannot be negative');
    }

    return QuotationItem.build(props);
  }

  static fromPersistence(props: QuotationItemProps): QuotationItem {
    return QuotationItem.build(props);
  }

  private static build(props: QuotationItemProps): QuotationItem {
    const item = new QuotationItem(
      props.id,
      props.quotationId,
      props.productId,
      props.variantId ?? null,
      props.productName,
      props.variantName ?? null,
      props.quantity,
      props.unitPriceCents,
      props.unitPriceCurrency ?? 'MXN',
      props.priceSource ?? 'PRICE_LIST',
      props.appliedPriceListId ?? null,
      props.customPriceCents ?? null,
      props.discountType ?? null,
      props.discountValue ?? null,
      props.discountAmountCents ?? 0,
      props.promotionId ?? null,
      props.taxableBaseCents ?? null,
      props.ivaRateClassification ?? null,
      props.chargeProductTaxesSnapshot ?? null,
      props.createdAt,
      props.updatedAt,
    );
    item._rewardKind = props.rewardKind ?? null;
    item._rewardDiscountPercent = props.rewardDiscountPercent ?? null;
    item._rewardUnitCount = props.rewardUnitCount ?? null;
    item._cappedUnits = props.cappedUnits ?? null;
    item._bulk = bulkLineSnapshot(props);
    return item;
  }

  // ── Getters ──────────────────────────────────────────────────────────

  get quantity(): number {
    return this._quantity;
  }

  get unitPriceCents(): number {
    return this._unitPriceCents;
  }

  /**
   * `unitPriceCents × qty`: the gross line for a reward line (whose unit
   * price stays full), the NET line for a per-unit discounted line.
   */
  get subtotalCents(): number {
    return this.lineAmountCents(this._unitPriceCents);
  }

  /**
   * bulk-selling / T2 (S3) — the line amount of `unitPriceCents`: `unit ×
   * qty`, or round(unit × g / 1000) half-up on a by-weight line.
   */
  lineAmountCents(unitPriceCents: number): number {
    return scaledLineCents(
      unitPriceCents,
      this._quantity,
      this._bulk.quantityScale,
    );
  }

  /** Gross (pre-discount) line amount. */
  get grossLineCents(): number {
    return this.lineAmountCents(this.grossUnitPriceCents);
  }

  get quantityScale(): number {
    return this._bulk.quantityScale;
  }

  get presentationId(): string | null {
    return this._bulk.presentationId;
  }

  get requestedAmountCents(): number | null {
    return this._bulk.requestedAmountCents;
  }

  /** bulk-selling / T2 — the persisted bulk columns of the line. */
  get bulkColumns(): BulkLineSnapshot {
    return { ...this._bulk };
  }

  /** Base units the line would draw (packs × base on a presentation). */
  get stockQuantity(): number {
    return stockQuantityOf(this._quantity, this._bulk);
  }

  isPresentationLine(): boolean {
    return this._bulk.presentationBaseQuantity !== null;
  }

  isScaledLine(): boolean {
    return this._bulk.quantityScale !== 1;
  }

  /** bulk-selling / T2 (S4) — amount-based line (by-weight lines only). */
  setRequestedAmount(amountCents: number | null): void {
    if (amountCents !== null && !this.isScaledLine()) {
      throw new InvalidArgumentError('REQUESTED_AMOUNT_NOT_BULK');
    }
    this._bulk = { ...this._bulk, requestedAmountCents: amountCents };
  }

  /**
   * Stacking rule: same product + variant and — bulk-selling / T2 — same
   * presentation and scale, never to or from an amount-based line.
   */
  canStackWith(other: QuotationItem): boolean {
    return (
      this.matches(other.productId, other.variantId) &&
      this.presentationId === other.presentationId &&
      this.quantityScale === other.quantityScale &&
      this.requestedAmountCents === null &&
      other.requestedAmountCents === null
    );
  }

  /** audit-fixes D16 / D18 — true when the line carries a whole-line reward. */
  get isReward(): boolean {
    return this._rewardKind !== null;
  }

  /** NET line amount the customer pays (before any order promotion). */
  get lineNetCents(): number {
    return this.isReward
      ? this.subtotalCents - this._discountAmountCents
      : this.subtotalCents;
  }

  /** Whole-line saving of the line's promotion / discount. */
  get lineDiscountCents(): number {
    return this.isReward
      ? this._discountAmountCents
      : this.lineAmountCents(this.grossUnitPriceCents) - this.subtotalCents;
  }

  /** Pre-discount unit price. */
  get grossUnitPriceCents(): number {
    return this.isReward
      ? this._unitPriceCents
      : this._unitPriceCents + this._discountAmountCents;
  }

  get rewardKind(): QuotationItemRewardKind | null {
    return this._rewardKind;
  }

  get rewardDiscountPercent(): number | null {
    return this._rewardDiscountPercent;
  }

  get rewardUnitCount(): number | null {
    return this._rewardUnitCount;
  }

  get cappedUnits(): number | null {
    return this._cappedUnits;
  }

  get priceSource(): QuotationItemPriceSource {
    return this._priceSource;
  }

  get appliedPriceListId(): string | null {
    return this._appliedPriceListId;
  }

  get customPriceCents(): number | null {
    return this._customPriceCents;
  }

  get discountType(): QuotationItemDiscountType | null {
    return this._discountType;
  }

  get discountValue(): number | null {
    return this._discountValue;
  }

  get discountAmountCents(): number {
    return this._discountAmountCents;
  }

  get discountTitle(): string | null {
    return this._discountTitle;
  }

  get promotionId(): string | null {
    return this._promotionId;
  }

  // ── WU1 — tax snapshot surface ──────────────────────────────────────

  /** Persisted IVA-exclusive base. Null on legacy (pre-migration) rows. */
  get taxableBaseCents(): number | null {
    return this._taxableBaseCents;
  }

  /**
   * Persisted parent-product rate classification. Null on legacy rows.
   * Never `NOT_TAXABLE` — that classification is derived from the
   * `chargeProductTaxesSnapshot` flag at aggregation time.
   */
  get ivaRateClassification(): QuotationIvaRateClassification | null {
    return this._ivaRateClassification;
  }

  /** Persisted parent-product charge flag. Null on legacy rows. */
  get chargeProductTaxesSnapshot(): boolean | null {
    return this._chargeProductTaxesSnapshot;
  }

  /**
   * WU1 — the snapshot is complete only when ALL THREE fields are
   * non-null. `false` is a valid non-null boolean (the `NOT_TAXABLE`
   * intent), so completeness uses explicit `!== null` checks.
   */
  get hasCompleteTaxSnapshot(): boolean {
    return (
      this._taxableBaseCents !== null &&
      this._ivaRateClassification !== null &&
      this._chargeProductTaxesSnapshot !== null
    );
  }

  /**
   * WU1 — effective response classification. `NOT_TAXABLE` precedence:
   * when the charge flag is `false` the stored rate is ignored. Null
   * while the snapshot is incomplete (the aggregate's all-or-nothing
   * rule never classifies an incomplete line).
   */
  get effectiveIvaClassification(): QuotationIvaClassification | null {
    if (
      this._ivaRateClassification === null ||
      this._chargeProductTaxesSnapshot === null
    ) {
      return null;
    }
    return this._chargeProductTaxesSnapshot
      ? this._ivaRateClassification
      : 'NOT_TAXABLE';
  }

  /**
   * WU1 — per-line included IVA. `lineTotalCents − taxableBaseCents`
   * for a complete line (IVA is always the exact remainder of the
   * inclusive total), or `null` when the snapshot is incomplete.
   */
  get includedIvaCents(): number | null {
    return this.includedIvaCentsAfterOrderDiscount(0);
  }

  /**
   * audit-fixes D16 — included IVA of the line once its share of the
   * quotation's ORDER promotion (`orderShareCents`, allocated by the
   * aggregate) is taken off: `(lineNet − share) − taxableBaseCents`.
   */
  includedIvaCentsAfterOrderDiscount(orderShareCents: number): number | null {
    if (!this.hasCompleteTaxSnapshot) return null;
    return this.lineNetCents - orderShareCents - this._taxableBaseCents!;
  }

  // ── Mutators ─────────────────────────────────────────────────────────

  changeQuantity(newQuantity: number): void {
    if (!Number.isInteger(newQuantity) || newQuantity < 1) {
      throw new InvalidArgumentError('Quantity must be at least 1');
    }
    this._quantity = newQuantity;
  }

  matches(productId: string, variantId: string | null): boolean {
    return this.productId === productId && this.variantId === variantId;
  }

  /**
   * WU3 — Engine-driven tier re-resolution on non-sticky lines (addItem,
   * updateItemQuantity, setPriceList). Mutates `_unitPriceCents` +
   * `_priceSource` + `_appliedPriceListId` only — NEVER touches discount
   * fields and NEVER sets `priceSource: 'CUSTOM'` (the sticky override
   * is exclusively an `overridePrice` contract).
   *
   * Mirrors `SaleItem.reprice` (sales/domain/sale-item.entity.ts:381).
   * The `priceSource` is restricted to `'PRICE_LIST'` here; `'CUSTOM'` is
   * rejected because marking a line sticky is `overridePrice`'s contract.
   */
  reprice(input: {
    priceCents: number;
    priceSource: 'PRICE_LIST' | 'CUSTOM';
    appliedPriceListId: string | null;
  }): void {
    if (input.priceSource === 'CUSTOM') {
      throw new InvalidArgumentError('INVALID_REPRICE_INPUT');
    }
    if (!Number.isInteger(input.priceCents) || input.priceCents < 0) {
      throw new InvalidArgumentError('INVALID_REPRICE_INPUT');
    }
    this._unitPriceCents = input.priceCents;
    this._priceSource = input.priceSource;
    this._appliedPriceListId = input.appliedPriceListId;
  }

  /**
   * WU3 — Cashier-explicit price override. Marks the line sticky
   * (`priceSource = 'CUSTOM'`) and clears any prior per-line discount
   * fields so the recompute can re-apply AUTO promos on the new baseline.
   * Mirrors `SaleItem.overridePrice` (sales/domain/sale-item.entity.ts:348).
   */
  overridePrice(input: {
    priceCents: number;
    priceSource: 'PRICE_LIST' | 'CUSTOM';
    appliedPriceListId: string | null;
    customPriceCents: number | null;
  }): void {
    if (input.priceSource === 'PRICE_LIST') {
      if (!input.appliedPriceListId || input.customPriceCents !== null) {
        throw new InvalidArgumentError('INVALID_PRICE_OVERRIDE_INPUT');
      }
    }
    if (input.priceSource === 'CUSTOM') {
      if (!input.customPriceCents || input.appliedPriceListId !== null) {
        throw new InvalidArgumentError('INVALID_PRICE_OVERRIDE_INPUT');
      }
    }
    if (!Number.isInteger(input.priceCents) || input.priceCents < 0) {
      throw new InvalidArgumentError('INVALID_PRICE_OVERRIDE_INPUT');
    }
    this._unitPriceCents = input.priceCents;
    this._priceSource = input.priceSource;
    this._appliedPriceListId = input.appliedPriceListId;
    this._customPriceCents = input.customPriceCents;
    this.clearDiscountFields();
  }

  /**
   * WU3 — Apply a per-line discount (the engine's per-unit result row).
   * Mirrors `SaleItem.applyDiscount` (sales/domain/sale-item.entity.ts:394).
   * Used by the recompute pipeline after every draft mutation.
   */
  applyDiscount(input: {
    type: 'amount' | 'percentage';
    amountCents?: number;
    percent?: number;
    discountTitle?: string;
    promotionId?: string | null;
  }): void {
    const hasAmount = input.amountCents !== undefined;
    const hasPercent = input.percent !== undefined;

    if (hasAmount === hasPercent) {
      throw new InvalidArgumentError('INVALID_DISCOUNT_INPUT');
    }
    if (input.type === 'amount' && !hasAmount) {
      throw new InvalidArgumentError('INVALID_DISCOUNT_INPUT');
    }
    if (input.type === 'percentage' && !hasPercent) {
      throw new InvalidArgumentError('INVALID_DISCOUNT_INPUT');
    }

    const baseline = this._unitPriceCents;
    const discountAmountCents = this.computeDiscountAmountCents(
      input,
      baseline,
    );
    if (baseline - discountAmountCents < 1) {
      throw new InvalidArgumentError('DISCOUNT_AMOUNT_INVALID');
    }

    this._discountType = input.type;
    this._discountValue =
      input.type === 'amount' ? input.amountCents! : input.percent!;
    this._discountAmountCents = discountAmountCents;
    this._discountTitle = input.discountTitle ?? null;
    this._promotionId = input.promotionId ?? null;
    this._unitPriceCents = baseline - discountAmountCents;
  }

  /**
   * WU3 — Remove any per-line discount applied by `applyDiscount` (manual
   * or promo-sourced). Restores `unitPriceCents` to the pre-discount
   * baseline. Mirrors `SaleItem.removeDiscount`
   * (sales/domain/sale-item.entity.ts:430).
   */
  removeDiscount(): void {
    // A whole-line reward never touched the unit price (audit D16).
    if (this._discountAmountCents > 0 && !this.isReward) {
      this._unitPriceCents += this._discountAmountCents;
    }
    this.clearDiscountFields();
  }

  /**
   * audit-fixes D16 / D18 — apply a whole-line promotion reward exactly
   * like the POS (`SaleItem.applyBuyXGetYReward`): the unit price stays
   * FULL, `discountAmountCents` is the WHOLE-line saving R and
   * `discountValue` the per-unit saving of the `discountedUnitCount`
   * discounted units. Guard: `0 < R <= unitPriceCents × quantity`.
   */
  applyReward(input: ApplyQuotationRewardInput): void {
    if (
      !Number.isInteger(input.lineDiscountCents) ||
      input.lineDiscountCents <= 0 ||
      input.lineDiscountCents > this.lineAmountCents(this._unitPriceCents)
    ) {
      throw new InvalidArgumentError('QUOTATION_REWARD_INVALID');
    }
    if (!input.promotionId) {
      throw new InvalidArgumentError('QUOTATION_REWARD_INVALID');
    }
    this._discountType = 'amount';
    this._discountValue = input.perUnitRewardCents;
    this._discountAmountCents = input.lineDiscountCents;
    this._discountTitle = input.discountTitle;
    this._promotionId = input.promotionId;
    this._rewardKind = input.kind;
    this._rewardDiscountPercent = input.discountPercent;
    this._rewardUnitCount = input.discountedUnitCount;
    this._cappedUnits =
      input.cappedUnits !== null && input.cappedUnits > 0
        ? input.cappedUnits
        : null;
  }

  private clearDiscountFields(): void {
    this._discountType = null;
    this._discountValue = null;
    this._discountAmountCents = 0;
    this._promotionId = null;
    this._rewardKind = null;
    this._rewardDiscountPercent = null;
    this._rewardUnitCount = null;
    this._cappedUnits = null;
  }

  private computeDiscountAmountCents(
    input: {
      type: 'amount' | 'percentage';
      amountCents?: number;
      percent?: number;
    },
    baseline: number,
  ): number {
    if (input.type === 'amount') {
      return Math.min(input.amountCents ?? 0, baseline);
    }
    // percentage — clamp 1..99 (mirrors the engine's clamp invariant).
    const raw = input.percent ?? 0;
    const safePercent = Math.min(Math.max(Math.trunc(raw), 1), 99);
    return Math.round((baseline * safePercent) / 100);
  }

  // ── WU1 — tax snapshot mutators ──────────────────────────────────────

  /**
   * WU1 — store the parent product's tax pair as it stands right now.
   * Called by the application service at line creation and on every
   * DRAFT reprice of a resolved PRICE_LIST line. Does NOT touch the
   * taxable base — call `recomputeTaxableBase()` after the line's
   * final post-discount amount is settled.
   */
  snapshotTaxClassification(
    rate: QuotationIvaRateClassification,
    chargeProductTaxes: boolean,
  ): void {
    if (!isQuotationIvaRateClassification(rate)) {
      throw new InvalidArgumentError('INVALID_IVA_RATE_CLASSIFICATION');
    }
    if (typeof chargeProductTaxes !== 'boolean') {
      throw new InvalidArgumentError('INVALID_CHARGE_PRODUCT_TAXES');
    }
    this._ivaRateClassification = rate;
    this._chargeProductTaxesSnapshot = chargeProductTaxes;
  }

  /**
   * WU1 — derive and store the IVA-exclusive base from the line's
   * final post-discount inclusive amount. Integer half-up division:
   *
   *   divisor = 100 + effectiveRatePercent
   *   base = floor((inclusiveLineCents × 100 + floor(divisor / 2)) / divisor)
   *
   * Equivalent to rounding `inclusiveLineCents / (1 + rate)` without
   * ever touching a float rate multiplier. Throws on an incomplete
   * snapshot so a legacy row can never silently produce a fake base.
   */
  recomputeTaxableBase(orderShareCents = 0): void {
    if (
      this._ivaRateClassification === null ||
      this._chargeProductTaxesSnapshot === null
    ) {
      throw new InvalidArgumentError('TAX_SNAPSHOT_INCOMPLETE');
    }
    // audit-fixes D16 — the NET line (whole-line reward off) minus its share
    // of the quotation's ORDER promotion.
    const inclusiveLineCents = this.lineNetCents - orderShareCents;
    if (!Number.isInteger(inclusiveLineCents) || inclusiveLineCents < 0) {
      throw new InvalidArgumentError('INVALID_INCLUSIVE_LINE_CENTS');
    }
    const effectiveRatePercent = this._chargeProductTaxesSnapshot
      ? IVA_RATE_PERCENT[this._ivaRateClassification]
      : 0;
    const divisor = 100 + effectiveRatePercent;
    this._taxableBaseCents = Math.floor(
      (inclusiveLineCents * 100 + Math.floor(divisor / 2)) / divisor,
    );
  }

  toResponse() {
    return {
      id: this.id,
      quotationId: this.quotationId,
      productId: this.productId,
      variantId: this.variantId,
      productName: this.productName,
      variantName: this.variantName,
      quantity: this.quantity,
      unitPriceCents: this.unitPriceCents,
      unitPriceCurrency: this.unitPriceCurrency,
      priceSource: this._priceSource,
      appliedPriceListId: this._appliedPriceListId,
      customPriceCents: this._customPriceCents,
      discountType: this._discountType,
      discountValue: this._discountValue,
      discountAmountCents: this._discountAmountCents,
      // audit COT-06 / COT-09 — the whole-line saving and the pre-discount
      // unit price, so a card / PDF line can show «2 × $29.00 − $8.70».
      // audit-fixes D16 / D18 — a reward line keeps its unit price full and
      // carries the whole-line saving on `discountAmountCents`.
      lineDiscountCents: this.lineDiscountCents,
      grossUnitPriceCents: this.grossUnitPriceCents,
      rewardKind: this._rewardKind,
      rewardDiscountPercent: this._rewardDiscountPercent,
      rewardUnitCount: this._rewardUnitCount,
      cappedUnits: this._cappedUnits,
      // WU4 — surface the per-line discount title on the wire so the
      // PDF template + email body can render the discount column
      // verbatim (matches the Sale item contract).
      discountTitle: this._discountTitle,
      promotionId: this._promotionId,
      /** NET per-line subtotal. For WU1, equals `unitPrice × qty` because no
       *  per-line discount has been applied yet. WU3 widens this once the
       *  recompute path lands. */
      subtotalCents: this.lineNetCents,
      // bulk-selling / T2 (S6, S9) — quantityScale, displayUnit,
      // quantityDisplay, requestedAmountCents, presentation, stockQuantity.
      ...bulkLineView(this._quantity, this._bulk),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}
