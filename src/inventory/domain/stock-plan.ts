import { allocateFefo, isLotExpired } from './fefo-allocator';
import {
  InsufficientStockError,
  StockBucketNotFoundError,
  StockNotTrackedError,
  StockVersionConflictError,
} from './stock-journal.errors';
import type {
  LotStockState,
  PlannedMovement,
  ProductStockState,
  StockBucketRef,
  StockChange,
  StockChargeItem,
  VariantStockState,
} from './stock-journal.types';

/**
 * Pure planner for one journal write: applies signed bucket changes to an
 * in-memory copy of the (already locked) stock state, enforcing S4/S10, and
 * records the movement rows plus what must be persisted. Persistence and
 * locking live in the writer; nothing here touches I/O.
 */
export class StockPlan {
  readonly movements: PlannedMovement[] = [];
  /** Products whose `quantity` changed; `bumpVersion` when the untracked bucket changed. */
  readonly touchedProducts = new Map<
    string,
    { quantity: number; bumpVersion: boolean }
  >();
  readonly touchedLots = new Map<string, number>();
  readonly touchedVariants = new Map<string, number>();

  private readonly products = new Map<string, ProductStockState>();

  constructor(
    products: ProductStockState[],
    private readonly today: string,
  ) {
    for (const p of products) {
      this.products.set(p.id, {
        ...p,
        lots: p.lots.map((l) => ({ ...l })),
        variants: p.variants.map((v) => ({ ...v })),
      });
    }
  }

  /**
   * Sale line: variant lines hit the variant, product lines go FEFO (S6).
   * move-sale / T2 — `allowNegative` (the destination of a moved sale only):
   * the variant, or what non-expired lots cannot cover from the untracked
   * portion, may go below zero; a lot never does.
   */
  charge(item: StockChargeItem, opts: { allowNegative?: boolean } = {}): void {
    const allowNegative = opts.allowNegative === true;
    if (item.variantId) {
      this.apply({
        bucket: {
          kind: 'VARIANT',
          productId: item.productId,
          variantId: item.variantId,
        },
        delta: -item.quantity,
        allowNegative,
      });
      return;
    }
    const product = this.requireProduct(item.productId, 'PRODUCT_UNTRACKED');
    if (!product.useStock) return;
    const allocations = allocateFefo({
      productId: item.productId,
      quantity: item.quantity,
      untrackedAvailable: allowNegative
        ? Number.MAX_SAFE_INTEGER
        : this.untracked(product),
      lots: product.lots,
      today: this.today,
    });
    for (const a of allocations) {
      this.apply({
        bucket: a.lotId
          ? { kind: 'LOT', productId: item.productId, lotId: a.lotId }
          : { kind: 'PRODUCT_UNTRACKED', productId: item.productId },
        delta: -a.quantity,
        allowNegative: a.lotId ? false : allowNegative,
      });
    }
  }

  apply(change: StockChange): void {
    if (!Number.isInteger(change.delta) || change.delta === 0) {
      throw new RangeError('Stock delta must be a non-zero integer');
    }
    const { bucket } = change;
    switch (bucket.kind) {
      case 'PRODUCT_UNTRACKED':
        return this.applyUntracked(bucket.productId, change);
      case 'LOT':
        return this.applyLot(bucket.productId, bucket.lotId, change);
      case 'VARIANT':
        return this.applyVariant(bucket.productId, bucket.variantId, change);
    }
  }

  /** Whether the bucket exists in the loaded state (reversals skip vanished ones). */
  has(bucket: StockBucketRef): boolean {
    const product = this.products.get(bucket.productId);
    if (!product) return false;
    switch (bucket.kind) {
      case 'PRODUCT_UNTRACKED':
        return !product.hasVariants;
      case 'LOT':
        return product.lots.some((l) => l.id === bucket.lotId);
      case 'VARIANT':
        return product.variants.some((v) => v.id === bucket.variantId);
    }
  }

  /** Whether the product exists and tracks stock (`useStock`); false for services. */
  tracksStock(productId: string): boolean {
    return this.products.get(productId)?.useStock ?? false;
  }

  /**
   * Units a sale (or a backorder reservation) may take now: the variant's own
   * quantity, or for a non-variant product the untracked portion plus the
   * NON-expired lots (an expired lot is never sellable, S6). `null` when the
   * product exists but does not track stock; 0 for an unknown product/variant.
   */
  sellable(productId: string, variantId: string | null): number | null {
    const product = this.products.get(productId);
    if (!product) return 0;
    if (!product.useStock) return null;
    if (variantId) {
      const variant = product.variants.find((v) => v.id === variantId);
      return Math.max(variant?.quantity ?? 0, 0);
    }
    if (product.hasVariants) return 0;
    const validLots = product.lots
      .filter((l) => !isLotExpired(l.expirationDate, this.today))
      .reduce((sum, l) => sum + l.quantity, 0);
    return validLots + Math.max(this.untracked(product), 0);
  }

  /** Whether a lot of the loaded state is expired on the plan's business day. */
  isLotExpired(productId: string, lotId: string): boolean {
    const lot = this.products
      .get(productId)
      ?.lots.find((candidate) => candidate.id === lotId);
    return lot ? isLotExpired(lot.expirationDate, this.today) : false;
  }

  /** bulk-selling / T1 — the in-plan `quantityScale` of a product (1 when unknown). */
  quantityScale(productId: string): number {
    return this.products.get(productId)?.quantityScale ?? 1;
  }

  /**
   * bulk-selling / T1 (S2) — rescales every bucket of one product to
   * `toScale` (1 ↔ 1000): lots, then the untracked portion (non-variant
   * products), then variants. One movement per bucket whose value changes
   * (delta = new − old raw value, balanceAfter in the NEW scale), all stamped
   * with the new scale. Bypasses the non-negative guards on purpose (a legacy
   * negative untracked portion is rescaled as is). A division that is not
   * whole throws RangeError: callers validate first and answer 409. A product
   * without stock tracking has its raw column scaled with no movement.
   */
  rescale(productId: string, toScale: number): void {
    const product = this.requireProduct(productId, 'PRODUCT_UNTRACKED');
    const from = product.quantityScale ?? 1;
    if (from === toScale) return;
    const convert = (quantity: number): number => {
      const next =
        toScale > from
          ? quantity * (toScale / from)
          : quantity / (from / toScale);
      if (!Number.isSafeInteger(next)) {
        throw new RangeError(
          `Quantity ${quantity} cannot be rescaled from ${from} to ${toScale}`,
        );
      }
      return next;
    };
    product.quantityScale = toScale;
    const record = product.useStock;

    if (!product.hasVariants) {
      const untracked = this.untracked(product);
      let lotsChanged = false;
      for (const lot of product.lots) {
        const next = convert(lot.quantity);
        const delta = next - lot.quantity;
        if (delta === 0) continue;
        lot.quantity = next;
        product.quantity += delta;
        lotsChanged = true;
        this.touchedLots.set(lot.id, lot.quantity);
        if (record) {
          this.record(product, {
            bucketKind: 'LOT',
            lot,
            delta,
            balanceAfter: lot.quantity,
            bucketVersionAfter: lot.stockVersion + 1,
          });
        }
      }
      const nextUntracked = convert(untracked);
      const untrackedDelta = nextUntracked - untracked;
      if (untrackedDelta !== 0) {
        product.quantity += untrackedDelta;
        this.touchedProducts.set(productId, {
          quantity: product.quantity,
          bumpVersion: true,
        });
        if (record) {
          this.record(product, {
            bucketKind: 'PRODUCT_UNTRACKED',
            delta: untrackedDelta,
            balanceAfter: nextUntracked,
            bucketVersionAfter: product.stockVersion + 1,
          });
        }
      } else if (lotsChanged) {
        const prior = this.touchedProducts.get(productId);
        this.touchedProducts.set(productId, {
          quantity: product.quantity,
          bumpVersion: prior?.bumpVersion ?? false,
        });
      }
    }

    for (const variant of product.variants) {
      const next = convert(variant.quantity);
      const delta = next - variant.quantity;
      if (delta === 0) continue;
      variant.quantity = next;
      this.touchedVariants.set(variant.id, variant.quantity);
      if (record) {
        this.record(product, {
          bucketKind: 'VARIANT',
          variant,
          delta,
          balanceAfter: variant.quantity,
          bucketVersionAfter: variant.stockVersion + 1,
        });
      }
    }
  }

  /** Current in-plan quantity of a product (non-variant products only). */
  productQuantity(productId: string): number | undefined {
    return this.products.get(productId)?.quantity;
  }

  private applyUntracked(productId: string, change: StockChange): void {
    const product = this.requireProduct(productId, 'PRODUCT_UNTRACKED');
    if (product.hasVariants) {
      throw new StockBucketNotFoundError('PRODUCT_UNTRACKED', productId);
    }
    if (!product.useStock) {
      if (change.skipIfNotStocked) return;
      throw new StockNotTrackedError(productId);
    }
    this.checkVersion(
      'PRODUCT_UNTRACKED',
      productId,
      product.stockVersion,
      change,
    );
    const untracked = this.untracked(product);
    // move-sale / T2 — only a DECREASE is refused below zero: an increase
    // of a negative bucket (left by a moved sale, S6) recovers it.
    if (
      change.delta < 0 &&
      untracked + change.delta < 0 &&
      change.allowNegative !== true
    ) {
      throw new InsufficientStockError(
        'PRODUCT_UNTRACKED',
        productId,
        untracked,
        -change.delta,
      );
    }
    product.quantity += change.delta;
    this.touchedProducts.set(productId, {
      quantity: product.quantity,
      bumpVersion: true,
    });
    this.record(product, {
      bucketKind: 'PRODUCT_UNTRACKED',
      delta: change.delta,
      balanceAfter: untracked + change.delta,
      bucketVersionAfter: product.stockVersion + 1,
    });
  }

  private applyLot(
    productId: string,
    lotId: string,
    change: StockChange,
  ): void {
    const product = this.requireProduct(productId, 'LOT');
    const lot = product.lots.find((l) => l.id === lotId);
    if (!lot || product.hasVariants) {
      throw new StockBucketNotFoundError('LOT', lotId);
    }
    this.checkVersion('LOT', lotId, lot.stockVersion, change);
    if (lot.quantity + change.delta < 0) {
      throw new InsufficientStockError(
        'LOT',
        lotId,
        lot.quantity,
        -change.delta,
      );
    }
    if (change.delta < 0 && product.quantity + change.delta < 0) {
      throw new InsufficientStockError(
        'PRODUCT',
        productId,
        product.quantity,
        -change.delta,
      );
    }
    lot.quantity += change.delta;
    product.quantity += change.delta;
    this.touchedLots.set(lotId, lot.quantity);
    const prior = this.touchedProducts.get(productId);
    this.touchedProducts.set(productId, {
      quantity: product.quantity,
      bumpVersion: prior?.bumpVersion ?? false,
    });
    this.record(product, {
      bucketKind: 'LOT',
      lot,
      delta: change.delta,
      balanceAfter: lot.quantity,
      bucketVersionAfter: lot.stockVersion + 1,
    });
  }

  private applyVariant(
    productId: string,
    variantId: string,
    change: StockChange,
  ): void {
    const product = this.requireProduct(productId, 'VARIANT');
    const variant = product.variants.find((v) => v.id === variantId);
    if (!variant) throw new StockBucketNotFoundError('VARIANT', variantId);
    this.checkVersion('VARIANT', variantId, variant.stockVersion, change);
    if (
      change.delta < 0 &&
      variant.quantity + change.delta < 0 &&
      change.allowNegative !== true
    ) {
      throw new InsufficientStockError(
        'VARIANT',
        variantId,
        variant.quantity,
        -change.delta,
      );
    }
    variant.quantity += change.delta;
    this.touchedVariants.set(variantId, variant.quantity);
    this.record(product, {
      bucketKind: 'VARIANT',
      variant,
      delta: change.delta,
      balanceAfter: variant.quantity,
      bucketVersionAfter: variant.stockVersion + 1,
    });
  }

  private record(
    product: ProductStockState,
    row: {
      bucketKind: PlannedMovement['bucketKind'];
      lot?: LotStockState;
      variant?: VariantStockState;
      delta: number;
      balanceAfter: number;
      bucketVersionAfter: number;
    },
  ): void {
    this.movements.push({
      bucketKind: row.bucketKind,
      productId: product.id,
      variantId: row.variant?.id ?? null,
      lotId: row.lot?.id ?? null,
      productName: product.name,
      variantLabel: row.variant?.name ?? null,
      lotNumber: row.lot?.lotNumber ?? null,
      delta: row.delta,
      balanceAfter: row.balanceAfter,
      productBalanceAfter: product.hasVariants
        ? product.variants.reduce((sum, v) => sum + v.quantity, 0)
        : product.quantity,
      bucketVersionAfter: row.bucketVersionAfter,
      quantityScale: product.quantityScale ?? 1,
    });
  }

  private untracked(product: ProductStockState): number {
    return product.quantity - product.lots.reduce((s, l) => s + l.quantity, 0);
  }

  private checkVersion(
    kind: string,
    id: string,
    current: number,
    change: StockChange,
  ): void {
    if (
      change.expectedVersion !== undefined &&
      change.expectedVersion !== current
    ) {
      throw new StockVersionConflictError(kind, id, current);
    }
  }

  private requireProduct(id: string, kind: string): ProductStockState {
    const product = this.products.get(id);
    if (!product) throw new StockBucketNotFoundError(kind, id);
    return product;
  }
}
