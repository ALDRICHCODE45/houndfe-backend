/**
 * Wire shape returned by the quotations endpoints (mirrors
 * `sale-detail-response.dto.ts` minus the payment/timeline/customer-jack
 * surface that is irrelevant for a pre-sale document).
 *
 * The totals (`subtotalCents`, `discountCents`, `totalCents`) and the
 * applied-promotions snapshot are computed on every recompute; WU2 ships
 * a stub recompute that returns the entity's own totals, so the wire
 * shape remains stable across WU3.
 *
 * Status semantics:
 *   - `status`            — the PERSISTED status (DRAFT | SENT | EXPIRED
 *                            | CANCELLED | CONVERTED_TO_SALE).
 *   - `effectiveStatus`   — the lazy-resolved status. For SENT drafts
 *                            whose `expiresAt` is in the past this is
 *                            'EXPIRED'; identical to `status` otherwise.
 *                            Mirrors Sale's `getEffectiveStatus` lazy
 *                            transition.
 */
import type { QuotationStatus } from '../domain/quotation.entity';
import { IsArray, IsEnum, IsInt, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { QUOTATION_IVA_CLASSIFICATIONS } from '../domain/quotation-tax.types';

export interface AppliedPromotionDto {
  /** ID of the promotion entity. */
  promotionId: string;
  /**
   * Human-readable promotion title (e.g. "10% off en jeans"). audit COT-06 —
   * resolved from the promotion when the line snapshot has no title (a
   * reloaded line), never the raw promotion id unless the promotion is gone.
   */
  title: string;
  /**
   * Total discount in cents this promotion contributed across all items —
   * audit COT-06: the LINE totals (per-unit discount × quantity), summed.
   */
  discountCents: number;
}

/**
 * audit D18 / COT-13 — a promotion of the CURRENT evaluation limited by its
 * remaining capacity («Descuento parcial hasta el cupo, con aviso»):
 *   - `PROMOTION_CAPACITY_PARTIAL`: applied only to the units left —
 *     `appliedUnits` of the `requestedUnits` it would discount
 *     (`appliedUnits === remainingUnits`); `discountCents` = the saving
 *     actually quoted; `kind` = the promotion type.
 *   - `PROMOTION_CAPACITY_INSUFFICIENT`: left out — nothing left
 *     (`remainingUnits: 0`), an ORDER_DISCOUNT over its capacity, or a
 *     better fallback promotion won; units / cents null.
 *   - `PROMOTION_NOT_QUOTABLE`: NO LONGER EMITTED (audit D16 — BUY_X_GET_Y,
 *     ADVANCED and ORDER_DISCOUNT now apply on the quotation like the POS).
 *     Kept in the union only so older readers keep compiling.
 */
export interface QuotationPromotionNoticeDto {
  code:
    | 'PROMOTION_CAPACITY_PARTIAL'
    | 'PROMOTION_CAPACITY_INSUFFICIENT'
    | 'PROMOTION_NOT_QUOTABLE';
  promotionId: string;
  title: string;
  kind:
    | 'PRODUCT_DISCOUNT'
    | 'BUY_X_GET_Y'
    | 'ADVANCED'
    | 'ORDER_DISCOUNT'
    | null;
  discountCents: number | null;
  remainingUnits: number | null;
  /** PARTIAL only: units the promotion would discount without the cap. */
  requestedUnits: number | null;
  /** PARTIAL only: units actually discounted. */
  appliedUnits: number | null;
}

/** audit D16 — the ORDER_DISCOUNT the quotation applies (null = none). */
export interface QuotationAppliedOrderPromotionDto {
  promotionId: string | null;
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;
  /** Saving of the order promotion (on the subtotal net of line discounts). */
  discountAmountCents: number;
  discountTitle: string | null;
}

export interface QuotationItemResponseDto {
  id: string;
  quotationId: string;
  productId: string;
  variantId: string | null;
  productName: string;
  variantName: string | null;
  quantity: number;
  unitPriceCents: number;
  unitPriceCurrency: string;
  priceSource: 'PRICE_LIST' | 'CUSTOM';
  appliedPriceListId: string | null;
  customPriceCents: number | null;
  discountType: 'amount' | 'percentage' | null;
  /**
   * Per-unit discount value (cents for amount, 1..99 for percentage). On a
   * reward line (`rewardKind` set): the saving of EACH discounted unit.
   */
  discountValue: number | null;
  /**
   * Per-UNIT discount in cents (0 when none). audit D16 — on a reward line
   * (`rewardKind` set) it is the WHOLE-line saving (like the POS sale).
   */
  discountAmountCents: number;
  /**
   * audit COT-06 — whole-line saving (`discountAmountCents × quantity`, or
   * `discountAmountCents` on a reward line). What a card / the PDF shows.
   */
  lineDiscountCents: number;
  /**
   * audit COT-09 — pre-discount unit price. `unitPriceCents` is NET on a
   * per-unit discounted line and stays FULL on a reward line.
   */
  grossUnitPriceCents: number;
  /**
   * audit D16 / D18 — whole-line reward: `BUY_X_GET_Y` / `ADVANCED`
   * («compra X lleva Y»), or `CAPPED_DISCOUNT` (a product discount applied
   * only to the units the promotion's capacity still covers). Null on plain
   * and per-unit discounted lines.
   */
  rewardKind: 'BUY_X_GET_Y' | 'ADVANCED' | 'CAPPED_DISCOUNT' | null;
  /** Reward percent (100 = free); null for a FIXED capped discount. */
  rewardDiscountPercent: number | null;
  /** Units that received the reward / capped discount. */
  rewardUnitCount: number | null;
  /** D18 — units left at full price by the promotion's capacity. */
  cappedUnits: number | null;
  /**
   * WU4 — Human-readable discount title (e.g. "Cliente frecuente",
   * "Promo 2x1"). Mirrors `SaleDetailItemDto.discountTitle` so the
   * PDF receipt + email body can render the discount row verbatim.
   * Null when no discount is applied to the line.
   */
  discountTitle: string | null;
  promotionId: string | null;
  /** NET line amount (after the line's own discount / reward). */
  subtotalCents: number;
  /**
   * bulk-selling / T2 (S6, S9) — 1000 = `quantity` in grams / millilitres
   * (a bulk product by weight, `unitPriceCents` per kg / l); 1 otherwise
   * (units, or packs on a presentation line).
   */
  quantityScale: number;
  /** "kg" / "l" on by-weight lines; null otherwise. */
  displayUnit: 'kg' | 'l' | null;
  /** "0.400" on by-weight lines; the plain integer otherwise. */
  quantityDisplay: string;
  /** The amount an amount-based line was quoted by («$20»); else null. */
  requestedAmountCents: number | null;
  /** Presentation line («Bolsa 400 g»); null otherwise. */
  presentation: {
    id: string | null;
    name: string;
    baseQuantity: number;
    baseQuantityDisplay: string;
    displayUnit: 'kg' | 'l' | null;
  } | null;
  /** Base units the line draws (packs × base quantity on presentations). */
  stockQuantity: number;
  stockQuantityDisplay: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * WU2 (T2.3) — one entry of the quotation-level `ivaBreakdown[]`
 * wire contract. The classification enum is CLOSED over exactly the
 * five public values (`NOT_TAXABLE` included — it is a response-only
 * classification derived from `chargeProductTaxesSnapshot=false`).
 * `amountCents` is exact integer addition over every snapshot-
 * complete line mapped to the classification: integer (no fractions)
 * and non-negative by construction.
 */
export class QuotationIvaBreakdownEntryDto {
  @IsEnum(QUOTATION_IVA_CLASSIFICATIONS)
  classification!: (typeof QUOTATION_IVA_CLASSIFICATIONS)[number];

  @IsInt()
  @Min(0)
  amountCents!: number;
}

export class QuotationResponseDto {
  id: string;
  /**
   * global-search T1 (S5) — human folio `C-YYYYMM-NNNNNN` (per sucursal
   * and UTC month, like the sale folio `A-YYYYMM-NNNNNN`). Assigned at
   * creation (DRAFT included) and never changes; legacy quotations were
   * backfilled by creation order. Typed nullable only for defensive reads.
   * audit D19 — creation happens only on an explicit user action (the
   * first product / customer of «Nueva cotización», or «Pasar a
   * cotización»), so the folio is assigned «al guardar».
   */
  folio: string | null;
  sellerUserId: string;
  status: QuotationStatus;
  effectiveStatus?: QuotationStatus;
  customerId: string | null;
  globalPriceListId: string | null;
  priceListExplicitlySet: boolean;
  expiresAt: Date | null;
  cancelReason: string | null;
  canceledAt: Date | null;
  /**
   * move-user-customer / T10 (doc 80 §4.3) — note of the cancellation:
   * «Movida a Norte — C-202612-000003» on the original of a quotation that
   * a customer move took to another sucursal. Null otherwise.
   */
  cancelNote: string | null;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  manuallyEnded: boolean;
  items: QuotationItemResponseDto[];
  /**
   * Promotions currently applied, deduplicated by promotionId — line
   * promotions and (audit D16) the ORDER promotion.
   */
  appliedPromotions: AppliedPromotionDto[];
  /**
   * audit D16 — the ORDER_DISCOUNT the quotation applies, like the POS
   * sale's order promotion. Null when none. Already in `discountCents` /
   * `totalCents`.
   */
  appliedOrderPromotion: QuotationAppliedOrderPromotionDto | null;
  customerNotes: string | null;
  /**
   * WU2 (T2.3) — activated wire contract. `ivaBreakdown[]` contains
   * ONLY the classifications actually represented by snapshot-
   * complete lines (zero-amount buckets included when zero-tax
   * lines are present; the array does NOT always return all five
   * buckets). It is `[]` whenever any line lacks a complete tax
   * snapshot — never a fabricated aggregate zero, never a partial
   * breakdown. Ships in the SAME deployable unit as the T2.2
   * snapshot producer pipeline; the legacy `taxRate` / informational
   * `taxCents` response fields are removed with it (they never
   * participated in line, subtotal, discount, or grand totals).
   */
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuotationIvaBreakdownEntryDto)
  ivaBreakdown!: QuotationIvaBreakdownEntryDto[];
  vetoedPromotionIds: string[];
  optedInManualPromotionIds: string[];
  /**
   * WU4 — Customer identity snapshot (id + name + email) on the wire.
   * Mirrors `SaleDetailResponseDto.customer` so the FE can render the
   * PDF preview / customer chip without a separate `/customers/:id`
   * roundtrip. Null when the quotation has no customer assigned.
   * The email is required for the `send()` flow (a missing email is
   * rejected with 422 `QUOTATION_CUSTOMER_HAS_NO_EMAIL`).
   */
  customer: {
    id: string;
    firstName: string;
    lastName: string | null;
    email: string | null;
  } | null;
  /**
   * Seller identity snapshot (id + display name) on the wire. Mirrors
   * `customer` so the FE can render the Vendedor chip / PDF header
   * without a separate `/users/:id` roundtrip. The name falls back to
   * the raw `sellerUserId` when the user record is missing, so this is
   * effectively always populated — kept nullable for forward-compat.
   */
  seller: { id: string; name: string } | null;
  /**
   * quotation-sale-conversion / T1 (S7) — the POS DRAFT sale this
   * quotation became (`status === 'CONVERTED_TO_SALE'`). Null on every
   * other quotation, and on a converted quotation whose draft sale was
   * later discarded (it can then be converted again).
   */
  saleId: string | null;
  /**
   * Status of the linked sale (`saleId`), so the FE picks the right read
   * route: `DRAFT` → POS draft routes (`/sales/drafts`, owner cashier
   * only); `CONFIRMED` / `CANCELED` → `GET /sales/:id`. Null when there is
   * no link or the sale no longer exists.
   */
  saleStatus: QuotationLinkedSaleStatus | null;
  /** When the conversion happened. Null unless converted. */
  convertedAt: Date | null;
  /**
   * audit-fixes COT-16 — when the quotation was sent (`send`); a conversion
   * of a never-sent quotation stamps it with `convertedAt`. Null while never
   * sent, and on SENT / CANCELLED quotations sent before this field existed.
   */
  sentAt: Date | null;
  /**
   * audit D16 / D18 — notices of the evaluation THIS request ran (every
   * DRAFT mutation and the DRAFT detail read). `[]` on list rows and on
   * non-DRAFT quotations (never re-evaluated).
   */
  promotionNotices?: QuotationPromotionNoticeDto[];
  /**
   * audit COT-14 — `GET /quotations/:id` only: true when opening the DRAFT
   * re-evaluated it and its prices / promotions changed (and were saved),
   * e.g. a promotion ended or was rescheduled. Absent on other routes.
   */
  pricingRefreshed?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Pagination envelope around the list endpoint response. Mirrors
 * `sale-list-response.dto.ts` so the FE can reuse the same pagination
 * helper. `pagination.total` is the row count BEFORE
 * `limit`/`skip` apply; `data.length` is the page size.
 */
/** move-sale / T2 (M2) — + MOVED (the sale was moved to another branch). */
export type QuotationLinkedSaleStatus =
  | 'DRAFT'
  | 'CONFIRMED'
  | 'CANCELED'
  | 'MOVED';

export interface QuotationListResponseDto {
  data: QuotationResponseDto[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
