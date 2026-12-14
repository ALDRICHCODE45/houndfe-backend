import type { SaleMoveLink } from '../infrastructure/sale-move-trail.reader';
import type { SaleLinePetView } from '../../customer-pets/domain/customer-pet-sale-line';
import type { SaleCancelReason } from '../domain/sale.entity';
import type { SaleItemZeroPriceApproval } from '../domain/sale-item.entity';
import type { SaleRefundMethod } from '../domain/sale.repository';
import type { SaleShippingAddressDto } from './sale-shipping-address.dto';
import type { StaffSaleHoldView } from '../domain/sale-hold';
import type { OrderDetailView } from '../orders/pos-order-read';

export type SaleTimelineEventType =
  | 'SALE_REGISTERED'
  | 'PAYMENT_RECEIVED'
  | 'PRODUCTS_DELIVERED'
  | 'COMMENT'
  | 'SALE_MOVED_OUT'
  | 'SALE_MOVED_IN';

type TimelineActor = { id: string; name: string } | null;

export type SaleDetailTimelineEventDto =
  | {
      type: 'SALE_REGISTERED';
      at: string;
      actor: TimelineActor;
      register: string;
    }
  | {
      type: 'PAYMENT_RECEIVED';
      at: string;
      method: string;
      amountCents: number;
      reference: string | null;
      actor: TimelineActor;
      register: string;
      // Custom Payment Methods (custom-payment-methods / WU2 — D10):
      // optional branded name/subtitle from `metadataJson.catalog`.
      // Falls back to the base-category label when absent.
      paymentMethodName?: string;
      paymentMethodSubtitle?: string;
    }
  | {
      type: 'PRODUCTS_DELIVERED';
      at: string;
      actor: TimelineActor;
      register: string;
    }
  | {
      type: 'COMMENT';
      at: string;
      actor: { id: string; name: string };
      body: string;
      commentId: string;
    }
  /**
   * move-sale / T4b (doc 79 §7) — the move in the history of both sales,
   * from the same `movedTo` / `movedFrom` links (no other read of the other
   * branch). `saleId` follows their gating: null without `read:Sale` there.
   */
  | {
      type: 'SALE_MOVED_OUT';
      at: string;
      by: SaleMoveLink['by'];
      reason: string;
      to: SaleTimelineMoveBranch;
    }
  | {
      type: 'SALE_MOVED_IN';
      at: string;
      by: SaleMoveLink['by'];
      reason: string;
      from: SaleTimelineMoveBranch;
    };

/** move-sale / T4b — the other side of a move, as shown in the timeline. */
export type SaleTimelineMoveBranch = Pick<
  SaleMoveLink,
  'tenantId' | 'branchName' | 'folio' | 'saleId'
>;

export interface SaleDetailItemDto {
  /**
   * reserved-stock / T1 (S3) — units of this line an AT_DELIVERY sale still
   * holds (apartado) until delivery; 0 once delivered / cancelled and for
   * every AT_SALE sale. Optional only so older fixtures type-check.
   */
  reservedQuantity?: number;
  /**
   * reserved-stock / T2 (S7) — units of this line the deferred sale lost to a
   * manager-approved sale («falta stock»); it cannot be delivered until they
   * are re-reserved. 0 otherwise. Optional only so older fixtures type-check.
   */
  stockShortageQuantity?: number;
  /**
   * bulk-read-gaps — display texts of the two base-unit quantities above
   * ("0.400" on by-weight / presentation lines, "2" otherwise). Optional only
   * so older fixtures type-check.
   */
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
  /**
   * Wire-level BXGY discriminator (design.md Decision 6; spec.md:97-106).
   * `'buy_x_get_y'` iff the persisted row satisfies the column-derived
   * predicate (`promotionId != null && discountAmountCents > 0 &&
   * prePriceCentsBeforeDiscount != null && unitPriceCents ===
   * prePriceCentsBeforeDiscount`). Null on every other line so the
   * frontend can render the "free"/reward badge without inferring it.
   */
  // WU7 — D4 wire discriminator. Widened to include 'advanced' for the
  // new ADVANCED promotion kind (Slice 2 / WU5). Both kinds ride the
  // applyBuyXGetYReward rail; the column-derived predicate cannot
  // distinguish them, so the mapper now reads the persisted
  // `SaleItemRewardKind` column to populate this field.
  rewardKind: 'buy_x_get_y' | 'advanced' | null;
  /**
   * Exact BUY_X_GET_Y `getDiscountPercent` (0..100; 100=free, 50=half) of the
   * applied promotion, persisted verbatim (never derived from cents). Null on
   * every non-reward line — same `isBxgy` guard as `rewardKind`. Lets the
   * frontend show "GRATIS" only at 100%, otherwise the real percent.
   */
  rewardDiscountPercent: number | null;
  /**
   * Id of the promotion the line was sourced from (WUA — frontend asks).
   * Set when `item.promotionId` is non-null (AUTO PD winner, AUTO BXGY
   * winner, or opted-in MANUAL winner). Null on plain lines (no promo
   * applied) and on lines with a free-form seller discount. The value is
   * already selected by the mapper so we just surface it on the wire.
   */
  promotionId: string | null;
  /**
   * customer-pets / T3 (contract §4.1): the pet the line is for. `id`, `name`
   * and `species` come from the snapshot copied at assignment, `status` is the
   * pet's CURRENT status (null when the pet row is gone but the snapshot
   * stays). `null` — never an object of nulls — for old lines, lines without
   * a pet and erased pets.
   */
  pet: SaleLinePetView | null;
  /**
   * zero-price-lines / T2 (S3, S4): the line is at $0.00 with a manager's
   * approval. `kind` `gift` = «Regalo» (S4); `unpriced_approved` = «Sin
   * precio, aprobado» (S3). `approverName` is the name at approval time.
   * Null for every other line.
   */
  zeroPriceApproval: SaleItemZeroPriceApproval | null;
  /**
   * bulk-selling / T2 (S6) — 1000 = `quantity` in grams / millilitres (a
   * bulk product by weight, `unitPriceCents` per kg / l); 1 = units or packs.
   * Optional in the type for older fixtures; the detail always sends them.
   */
  quantityScale?: number;
  /** "kg" / "l" on by-weight lines, else null. */
  displayUnit?: 'kg' | 'l' | null;
  /** "0.400" on by-weight lines, the plain integer otherwise. */
  quantityDisplay?: string;
  /** The amount an amount-based line was sold by («$20»), else null. */
  requestedAmountCents?: number | null;
  /** bulk-selling / T2 (S5) — presentation line snapshot, else null. */
  presentation?: {
    id: string | null;
    name: string;
    baseQuantity: number;
    baseQuantityDisplay: string;
    displayUnit: 'kg' | 'l' | null;
  } | null;
  /** Base units drawn (packs × base quantity); reserved / shortage too. */
  stockQuantity?: number;
  stockQuantityDisplay?: string;
}

export interface SaleDetailPaymentDto {
  paymentId: string;
  method: string;
  amountCents: number;
  tenderedCents: number;
  changeCents: number;
  reference: string | null;
  paidAt: string;
  // Custom Payment Methods (custom-payment-methods / WU2 — D10):
  // optional branded identity from `metadataJson.catalog`. Absent on
  // legacy rows (no `catalog` key) — the base `method` field remains the
  // fallback. Surface only when non-null so legacy rows stay absent on
  // the wire (matches the spec scenario "Legacy rows fall back to
  // base-category label").
  paymentMethodId?: string;
  paymentMethodName?: string;
  paymentMethodSubtitle?: string;
  /**
   * linked-customers §9.7 — the sucursal a cross-branch store credit part
   * came from («Saldo a favor · Sucursal Centro»). `null` on own-branch
   * store credit and on every other method; always present on
   * GET /sales/:id (optional only so older fixtures type-check). Only the
   * branch name is exposed, never the source customer.
   */
  storeCreditSource?: { tenantId: string; branchName: string } | null;
}

/** Refund obligation recorded when a paid sale was canceled. */
export interface SaleDetailRefundDto {
  id: string;
  method: SaleRefundMethod;
  amountCents: number;
  settledCents: number;
  outstandingCents: number;
  reason: SaleCancelReason;
  status: 'PENDING';
  createdAt: string;
}

export interface SaleDetailResponseDto {
  id: string;
  folio: string | null;
  status: string;
  channel: 'POS' | 'ONLINE';
  register: string;
  confirmedAt: string | null;
  dueDate: string | null;
  subtotalCents: number;
  discountCents: number;
  /** Positive shipping charge, omitted on legacy/POS sales without a charge. */
  shippingChargeCents?: number;
  /**
   * shipping-zones / T7 — additive. `PICKUP` = store pickup (no address, no
   * shipping charge); `DELIVERY` = bot delivery. Omitted when not recorded
   * (POS and legacy sales).
   */
  fulfillmentMode?: 'DELIVERY' | 'PICKUP';
  totalCents: number;
  paidCents: number;
  debtCents: number;
  changeDueCents: number;
  paymentStatus: string | null;
  deliveryStatus: 'PENDING' | 'DELIVERED' | 'NOT_APPLICABLE' | 'SHIPPED';
  /**
   * reserved-stock / T1 (S8) — the stock mode captured at the charge:
   * `AT_DELIVERY` = the charge reserved and the delivery deducts; `AT_SALE`
   * = deducted at the charge. Optional only so older fixtures type-check.
   */
  stockMode?: 'AT_SALE' | 'AT_DELIVERY';
  /**
   * reserved-stock / T2 (S7) — some line has `stockShortageQuantity > 0`.
   * Optional only so older fixtures type-check.
   */
  hasStockShortage?: boolean;
  /** bot-sale-cancel / T4 (S11, doc 74 §7) — + storeCreditBalanceCents. */
  customer: {
    id: string;
    name: string;
    storeCreditBalanceCents?: number;
  } | null;
  cashier: { id: string; name: string };
  seller: { id: string; name: string } | null;
  /**
   * quotation-sale-conversion / T1 (S7) — the quotation this sale was
   * created from. Present ONLY on quote-born sales (omitted otherwise).
   */
  quotationId?: string;
  /**
   * global-search / T5 (S10) — folio (`C-YYYYMM-NNNNNN`) of that quotation.
   * Present exactly when `quotationId` is; null for a legacy quotation
   * created before folios existed.
   */
  quotationFolio?: string | null;
  /** Sale-time shipping snapshot with its source status; null without one. */
  shippingAddress: SaleShippingAddressDto | null;
  /**
   * pay-in-store-pickup / T1 — `{ paymentIntent, expiresAt, reminderAt,
   * stage, version }` when the bot declared IN_STORE, else null. Always
   * present on GET /sales/:id (optional only so older fixtures type-check).
   */
  hold?: StaffSaleHoldView | null;
  /**
   * pos-orders-shipping / T3 (contract §10.4) — the «pedido» block; null for
   * a counter/bot sale. Always present on GET /sales/:id (optional only so
   * older fixtures type-check).
   */
  order?: OrderDetailView | null;
  items: SaleDetailItemDto[];
  payments: SaleDetailPaymentDto[];
  timeline: SaleDetailTimelineEventDto[];
  /**
   * audit-fixes CLIENTES-07 — the price list the sale was priced with: the
   * sale's own list (cashier choice or the customer's list), else the
   * default list (PUBLICO). Null only when no default list exists.
   */
  priceList: { id: string; name: string } | null;
  /** Cancellation facts; all null and `refunds: []` unless canceled. */
  canceledAt: string | null;
  cancelReason: SaleCancelReason | null;
  /** audit-fixes D8 — optional free text typed beside `cancelReason`. */
  cancelNote: string | null;
  /** bot-sale-cancel / T1 (S6) — null when not canceled or before T1. */
  canceledVia: 'BOT' | 'POS' | 'SYSTEM' | null;
  canceledBy: { id: string; name: string } | null;
  refunds: SaleDetailRefundDto[];
  /**
   * move-sale / T4 (doc 79 §7) — on a MOVED origin: where it went; on a
   * moved-in sale: where it came from (a re-moved sale has both). Other
   * branch by id and name only; `saleId` only with `read:Sale` there. Null
   * when the sale never moved (optional only so older fixtures type-check).
   */
  movedTo?: SaleMoveLink | null;
  movedFrom?: SaleMoveLink | null;
}
