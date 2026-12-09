/**
 * PosEvaluatePromotionsUseCase — POS promotion engine.
 *
 * Pure application service. Loads candidate promotions through
 * IPromotionRepository (one query, eager include), then performs
 * in-memory:
 *   - effective status / date-window / dayOfWeek / customerScope
 *     eligibility;
 *   - per-line PRODUCT_DISCOUNT best-wins on `effectiveUnitPriceCents`,
 *     using the resolved `appliedGlobalPriceListId` (C1 fix);
 *   - per-sale ORDER_DISCOUNT best-wins on the post-line-discount
 *     subtotal;
 *   - MANUAL opt-in consideration and veto exclusion;
 *   - `availableManualPromotions[]` for the seller's opt-in UI.
 *
 * The engine does NOT call any database beyond the single
 * `findAll` — caller is responsible for batch-resolving distinct
 * `appliedPriceListId` -> `globalPriceListId` and stuffing the
 * result into each `PosEvalLine.appliedGlobalPriceListId` before
 * calling `evaluate`.
 *
 * CATEGORIES/BRANDS spec scenarios are DEFERRED — `PRODUCT_DISCOUNT`
 * is restricted to `appliesTo='PRODUCTS'` in this slice.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { scaledLineCents } from '../../products/domain/bulk-line';
import { ConfigService } from '@nestjs/config';
import { PROMOTION_REPOSITORY } from '../domain/promotion.repository';
import type { IPromotionRepository } from '../domain/promotion.repository';
import { Promotion, type DayOfWeek } from '../domain/promotion.entity';
import type {
  IPosEvaluatePromotionsUseCase,
  PosEvalInput,
  PosEvalLine,
  PosEvalLineResult,
  PosEvalOrderResult,
  PosEvalResult,
  PosEvalManualCandidate,
  PosEvalCappedPromotion,
  PromotionCapacityDemand,
} from './ports/pos-evaluate-promotions.port';

/**
 * audit-fixes D18 — how many partial-vs-exclusion capacity decisions are
 * explored as a branch (each branch re-runs the selection). Beyond it the
 * remaining overruns fall back to the pca-2b1 exclusion. A cart rarely has
 * more than one or two capped promotions over their capacity at once.
 */
const MAX_CAPACITY_BRANCH_DEPTH = 4;

// ============================================================
// Pure helpers — exported only for testing (W3 clamp invariant)
// ============================================================

/**
 * W3: clamp the percent to the [1, 99] range the entity accepts.
 * Used for BOTH the best-wins comparison value AND the emitted
 * `discountValue`, so the value used for ranking is the value that
 * will actually be applied — the invariant the spec demands.
 */
export function clampPercentageToSafeRange(percent: number): number {
  if (!Number.isFinite(percent)) return 1;
  return Math.min(Math.max(Math.trunc(percent), 1), 99);
}

/**
 * bulk-selling / T2 (S3, S8) — a by-weight line (`quantityScale` 1000):
 * grams with a price per kg / l.
 */
function isScaledLine(line: Pick<PosEvalLine, 'quantityScale'>): boolean {
  return (line.quantityScale ?? 1) !== 1;
}

/**
 * bulk-selling / T2 (S3) — whole-line amount of `unitCents` on this line:
 * `unit × qty`, or round(unit × g / 1000) half-up on a by-weight line.
 */
export function lineAmountCents(
  line: Pick<PosEvalLine, 'quantity' | 'quantityScale'>,
  unitCents: number,
): number {
  return scaledLineCents(unitCents, line.quantity, line.quantityScale);
}

/**
 * bulk-selling / T2 (S8) — units a line counts for promotion capacity and
 * order units: its quantity, or ONE for a by-weight line (grams are not
 * units; such a line is never partially capped).
 */
function capacityUnitsOf(
  line: Pick<PosEvalLine, 'quantity' | 'quantityScale'>,
): number {
  return isScaledLine(line) ? 1 : line.quantity;
}

/**
 * order-promo-base-net-of-manual (S2) — whole-line cents of a seller's
 * manual discount, read only on `hasManualDiscount` lines and clamped to
 * `[0, line gross]` so a malformed input never inflates or flips the base.
 */
function manualLineDiscountCents(line: PosEvalLine): number {
  if (!line.hasManualDiscount) return 0;
  const cents = line.manualDiscountCents ?? 0;
  if (!Number.isFinite(cents) || cents <= 0) return 0;
  return Math.min(cents, lineAmountCents(line, line.effectiveUnitPriceCents));
}

/**
 * WU1 — Pure helper for BUY_X_GET_Y reward computation (design.md Decision 2;
 * spec.md:60-91,102-106). Per-line (Q2): a single line must have
 * `quantity >= buyQuantity` to trigger; the engine gates on that BEFORE
 * calling this helper. Reward groups are repeatable (Q3): `floor(qty / (N+M))`,
 * with the M discounted get-units per group being the cheapest pre-promo
 * effective unit-price units of the line. When the line carries a single
 * `effectiveUnitPriceCents` (the common case), the per-line saving equals
 * `floor(qty / (N+M)) * M * Math.round((unitPrice * getDiscountPercent) / 100)`
 * — Q8 rounding convention. Returns ZERO reward whenever `qty < N+M` (Q9).
 *
 * Co-located in the use-case module so the engine and its unit tests import
 * the same symbol; the helper is pure (no DI, no I/O) and side-effect free.
 *
 * The reward rides the existing `amount` discount path — `R = lineDiscountCents`
 * is stored on the winning line as the whole-line cents reward; see
 * Decision 1 + Decision 6 for how both readers (previewTotals + receipt
 * mapper) render this as NET under a column-derived discriminator.
 */
export function computeBuyXGetYReward(input: {
  quantity: number;
  effectiveUnitPriceCents: number;
  /** N — units the customer must buy to qualify for the get-units. */
  buyQuantity: number;
  /** M — units the customer receives at a discount per reward group. */
  getQuantity: number;
  /** 0..100 — discount applied to the M get-units (per-unit, not line-total). */
  getDiscountPercent: number;
}): {
  rewardGroups: number;
  discountedUnitCount: number;
  perUnitRewardCents: number;
  lineDiscountCents: number;
} {
  const groupSize = input.buyQuantity + input.getQuantity;
  const rewardGroups = Math.floor(input.quantity / groupSize);
  const discountedUnitCount = rewardGroups * input.getQuantity;
  const perUnitRewardCents = Math.round(
    (input.effectiveUnitPriceCents * input.getDiscountPercent) / 100,
  );
  return {
    rewardGroups,
    discountedUnitCount,
    perUnitRewardCents,
    lineDiscountCents: discountedUnitCount * perUnitRewardCents,
  };
}

/**
 * WU2 — Pure helper for ADVANCED reward computation (design.md
 * Decision 2; spec.md:60-91,102-106). Mirrors `computeBuyXGetYReward`
 * but for the ADVANCED shape: the BUY-side match is AGGREGATED across
 * the whole cart (D1 — `totalBuyMatchedQty` is the sum of all matching
 * line quantities), and the reward can be split across MULTIPLE
 * GET-side lines.
 *
 * Reward groups (D2): `floor(totalBuyMatchedQty / buyQuantity)` —
 * each group discounts `getQuantity` GET units at `getDiscountPercent`
 * of the line's own `effectiveUnitPriceCents`.
 *
 * Multi-GET-line allocation: deterministic lowest-`itemId` ascending
 * (spec.md resolution). The helper sorts the candidate lines by
 * `itemId` asc and walks them in that order until the reward pool is
 * drained. A single line never receives more units than its own
 * `quantity` (the unit-pool cap mirrors the receipt mapper invariant).
 *
 * The helper is pure (no DI, no I/O) and side-effect free.
 *
 * Returns:
 *   - `rewardGroupCount` = `floor(totalBuyMatchedQty / buyQuantity)`.
 *     Zero when BUY is unsatisfied → empty `rewards[]`.
 *   - `rewards[]` — one entry per GET line that received at least one
 *     discounted unit. Sorted by `itemId` asc. Each entry:
 *       `{ itemId, discountedUnitCount, perUnitRewardCents,
 *          lineDiscountCents }`.
 *     `perUnitRewardCents` is the per-unit reward on THAT line (uses
 *     the line's own `effectiveUnitPriceCents` so different GET lines
 *     with different effective prices carry their own per-unit reward
 *     cents).
 *   - `lineDiscountCents = discountedUnitCount * perUnitRewardCents`.
 */
export function computeAdvancedReward(input: {
  totalBuyMatchedQty: number;
  buyQuantity: number;
  getQuantity: number;
  /** 0..100 — discount applied to the M get-units per reward group. */
  getDiscountPercent: number;
  /**
   * Candidate GET-side lines (already filtered to lines that match a
   * GET-side target item). Allocation walks them sorted by `itemId`
   * ascending. Each line contributes `quantity` units to the pool.
   */
  getCandidateLines: ReadonlyArray<{
    itemId: string;
    effectiveUnitPriceCents: number;
    quantity: number;
  }>;
}): {
  rewardGroupCount: number;
  rewards: Array<{
    itemId: string;
    discountedUnitCount: number;
    perUnitRewardCents: number;
    lineDiscountCents: number;
  }>;
} {
  const rewardGroupCount = Math.floor(
    input.totalBuyMatchedQty / input.buyQuantity,
  );
  if (rewardGroupCount === 0) {
    return { rewardGroupCount: 0, rewards: [] };
  }

  const totalDiscountedUnits = rewardGroupCount * input.getQuantity;

  // Deterministic lowest-itemId asc — see design.md "Open Questions
  // resolved" and the spec resolution note.
  const sortedCandidates = [...input.getCandidateLines].sort((a, b) =>
    a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0,
  );

  const rewards: Array<{
    itemId: string;
    discountedUnitCount: number;
    perUnitRewardCents: number;
    lineDiscountCents: number;
  }> = [];

  let remaining = totalDiscountedUnits;
  for (const line of sortedCandidates) {
    if (remaining <= 0) break;
    const take = Math.min(line.quantity, remaining);
    if (take <= 0) continue;
    const perUnitRewardCents = Math.round(
      (line.effectiveUnitPriceCents * input.getDiscountPercent) / 100,
    );
    const lineDiscountCents = take * perUnitRewardCents;
    rewards.push({
      itemId: line.itemId,
      discountedUnitCount: take,
      perUnitRewardCents,
      lineDiscountCents,
    });
    remaining -= take;
  }

  return { rewardGroupCount, rewards };
}

/**
 * Tier returned by `matchTargetTier` — encodes BOTH "did the target
 * hit this line?" AND "which specificity won?" in a single value, so
 * the engine never needs a second predicate pass.
 *
 *   - 'VARIANT'  : a VARIANTS-typed target hit the line's variantId.
 *   - 'PRODUCT'  : no VARIANTS hit, but a PRODUCTS-typed target hit
 *                  the line's productId (back-compat: a PRODUCTS
 *                  promo on product P1 still matches EVERY variant
 *                  of P1).
 *   - 'CATEGORY' : no VARIANTS/PRODUCTS hit, but a CATEGORIES-typed
 *                  target hit the line's resolved categoryId. Null
 *                  categoryId is a structural no-match.
 *   - 'BRAND'    : no VARIANTS/PRODUCTS hit, but a BRANDS-typed
 *                  target hit the line's resolved brandId. Null
 *                  brandId is a structural no-match. BRAND and
 *                  CATEGORY are EQUAL-broadness peers (both ordinal
 *                  1 in the pre-pass; best-wins tiebreaks).
 *   - null       : no target hit the line on the requested side.
 */
export type LineMatchTier = 'VARIANT' | 'PRODUCT' | 'CATEGORY' | 'BRAND' | null;

/**
 * Side filter for `matchTargetTier`. Used by the ADVANCED pass to
 * isolate BUY-side vs GET-side target lists on the same promotion.
 * DEFAULT is the legacy single-side matcher that PRODUCT_DISCOUNT
 * and BUY_X_GET_Y rely on — every existing call site defaults to it
 * (no behavior change).
 *
 *   - 'DEFAULT' : match only targets whose `side === 'DEFAULT'`.
 *   - 'BUY'     : match only targets whose `side === 'BUY'`.
 *   - 'GET'     : match only targets whose `side === 'GET'`.
 */
export type TargetSide = 'DEFAULT' | 'BUY' | 'GET';

/**
 * Match predicate — pure, exported for both testability AND future
 * reuse (online/cart engine `evaluate-cart-promotions.use-case.ts`).
 *
 * Specificity rule: VARIANTS > PRODUCTS > {CATEGORY, BRAND}. Branch
 * order encodes fallthrough — VARIANT first, then PRODUCT, then the
 * two peer tiers (CATEGORY before BRAND; the order between them is
 * arbitrary because they're equal-broadness peers — best-wins
 * resolves the peer tie at the per-line precedence pre-pass in
 * `pickBestPerLine`). Null guards mirror `variantId != null` so an
 * unset/unresolved categoryId/brandId never silently matches.
 *
 * WU1 (advanced-promotion-type): the helper now takes a `side`
 * parameter. `side='DEFAULT'` is the unchanged legacy contract; the
 * ADVANCED pass threads `'BUY'` / `'GET'` to isolate the per-side
 * target list of an ADVANCED promotion (the engine sees both BUY and
 * GET items in `promo.targetItems`, separated by `targetItem.side`).
 */
export function matchTargetTier(
  targetItems: ReadonlyArray<{
    side: string;
    targetType: string;
    targetId: string;
    /** bulk-selling L4 — a pack target matches only that presentation. */
    presentationId?: string | null;
  }>,
  line: {
    productId: string;
    variantId: string | null;
    categoryId?: string | null;
    brandId?: string | null;
    /** bulk-selling L4 — set on presentation (pack) lines only. */
    presentationId?: string | null;
  },
  side: TargetSide = 'DEFAULT',
): LineMatchTier {
  // VARIANTS first — strict === null on variantId so an unset variant
  // never matches (defensive: structural guarantee).
  if (
    line.variantId != null &&
    targetItems.some(
      (ti) =>
        ti.side === side &&
        ti.targetType === 'VARIANTS' &&
        ti.targetId === line.variantId,
    )
  ) {
    return 'VARIANT';
  }
  // bulk-selling L4 (9b-b) — a PRODUCTS target with a `presentationId` (a
  // pack) matches ONLY lines of that presentation: never a by-weight / amount
  // line, another pack or a plain line of the product. Same PRODUCT tier.
  if (
    targetItems.some(
      (ti) =>
        ti.side === side &&
        ti.targetType === 'PRODUCTS' &&
        ti.targetId === line.productId &&
        (ti.presentationId == null ||
          ti.presentationId === (line.presentationId ?? null)),
    )
  ) {
    return 'PRODUCT';
  }
  // CATEGORIES — null guard on line.categoryId so an unset/unresolved
  // category (product with null categoryId OR id omitted from the
  // resolver map) never silently matches. CATEGORIES comes before
  // BRANDS by convention; both are tier-1 peers so the helper's
  // branch order doesn't affect correctness — the engine's ordinal
  // pre-pass resolves the peer tie by best-wins.
  if (
    line.categoryId != null &&
    targetItems.some(
      (ti) =>
        ti.side === side &&
        ti.targetType === 'CATEGORIES' &&
        ti.targetId === line.categoryId,
    )
  ) {
    return 'CATEGORY';
  }
  // BRANDS — null guard on line.brandId, symmetric with CATEGORIES.
  if (
    line.brandId != null &&
    targetItems.some(
      (ti) =>
        ti.side === side &&
        ti.targetType === 'BRANDS' &&
        ti.targetId === line.brandId,
    )
  ) {
    return 'BRAND';
  }
  return null;
}

/**
 * pca-2a — pure helper for deterministic benefited-product-unit demand.
 *
 * Consumes the FINAL winners (after the PRODUCT_DISCOUNT/BXGY/ADVANCED
 * per-line replacement passes and the final ORDER_DISCOUNT winner) and
 * returns one `{ promotionId, units }` per selected promotion, sorted by
 * `promotionId` ascending with a locale-independent `<`/`>` compare:
 *
 *   - per-unit result          → full quantity of the discounted line;
 *   - BUY_X_GET_Y/ADVANCED     → `discountedUnitCount` (rewarded GET units);
 *   - ORDER_DISCOUNT           → every item unit in the benefited order.
 *
 * All results are aggregated once per `promotionId` (summed when the same id
 * appears through several results). Zero-unit entries are omitted. Preview
 * metadata only — no counter writes or reservations.
 *
 * Assumption: `itemId` is unique per cart line (the POS engine keys line
 * results by `itemId`), so a per-unit result resolves to exactly one line.
 * A result whose `itemId` is not on the cart is defensively skipped.
 */
export function computePromotionCapacityDemands(
  lines: ReadonlyArray<PosEvalLine>,
  lineResults: ReadonlyArray<PosEvalLineResult>,
  orderResult: PosEvalOrderResult | null,
): PromotionCapacityDemand[] {
  const unitsByPromotionId = new Map<string, number>();
  const add = (promotionId: string, units: number): void => {
    unitsByPromotionId.set(
      promotionId,
      (unitsByPromotionId.get(promotionId) ?? 0) + units,
    );
  };

  for (const result of lineResults) {
    if (
      result.kind === 'buy-x-get-y' ||
      result.kind === 'advanced' ||
      result.kind === 'capped'
    ) {
      // Rewarded GET units only — never the BUY units that unlocked them.
      // audit-fixes D18 — a capped discount counts only its discounted units.
      add(result.promotionId, result.discountedUnitCount);
      continue;
    }
    // Per-unit PRODUCT_DISCOUNT result: the whole discounted line quantity.
    const line = lines.find((l) => l.itemId === result.itemId);
    if (line) add(result.promotionId, capacityUnitsOf(line));
  }

  if (orderResult !== null) {
    const orderUnits = lines.reduce(
      (sum, line) => sum + capacityUnitsOf(line),
      0,
    );
    add(orderResult.promotionId, orderUnits);
  }

  return [...unitsByPromotionId.entries()]
    .filter(([, units]) => units > 0)
    .sort(([a], [b]) => {
      if (a === b) return 0;
      return a < b ? -1 : 1;
    })
    .map(([promotionId, units]) => ({ promotionId, units }));
}

/**
 * pca-2b1 — locale-independent ascending string compare. Deliberately NOT
 * `String.prototype.localeCompare`: the emitted exclusion list must order
 * identically on every host / locale.
 */
function comparePromotionIdsAsc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function matchesPriceList(promo: Promotion, line: PosEvalLine): boolean {
  return (
    promo.priceLists.length === 0 ||
    (line.appliedGlobalPriceListId != null &&
      promo.priceLists.some(
        (list) => list.globalPriceListId === line.appliedGlobalPriceListId,
      ))
  );
}

// ============================================================
// Use case
// ============================================================

interface PerLineCandidate {
  promotion: Promotion;
  /** Customer discount in cents as it would apply to `effectiveUnitPriceCents`. */
  discountCents: number;
  /** Specificity tier reported by `matchTargetTier` — drives precedence pre-pass. */
  tier: 'VARIANT' | 'PRODUCT' | 'CATEGORY' | 'BRAND';
}

/** pca-2b1 — one pass: the selection plus remaining-capacity lookup (`null` = unlimited). */
interface EvaluationPassOutcome {
  result: PosEvalResult;
  remainingProductUnitsById: Map<string, number | null>;
}

/**
 * audit-fixes D18 — the capacity decisions of one evaluation: promotions
 * left out entirely (pca-2b1) and promotions applied only up to their
 * remaining units (`promotionId → remaining units`).
 */
interface CapacityPlan {
  excluded: ReadonlySet<string>;
  partial: ReadonlyMap<string, number>;
}

@Injectable()
export class PosEvaluatePromotionsUseCase implements IPosEvaluatePromotionsUseCase {
  private readonly businessWeekday: Intl.DateTimeFormat;

  constructor(
    @Inject(PROMOTION_REPOSITORY)
    private readonly promotionRepository: IPromotionRepository,
    @Optional() configService: ConfigService = new ConfigService(),
  ) {
    this.businessWeekday = new Intl.DateTimeFormat('en-US', {
      timeZone: configService.get<string>(
        'PROMOTIONS_BUSINESS_TIMEZONE',
        'America/Mexico_City',
      ),
      weekday: 'long',
    });
  }

  async evaluate(input: PosEvalInput): Promise<PosEvalResult> {
    // 1. Load the ACTIVE candidate snapshot ONCE. Do NOT filter by method —
    //    MANUAL promos must be available for opt-in and for ranking when opted-in.
    //    Bot confirmation filters in the query so ineligible rows never
    //    consume the snapshot limit; the in-memory filter is defense in depth.
    const { data } = await this.promotionRepository.findAll({
      page: 1,
      limit: 500,
      status: 'ACTIVE',
      ...(input.botEligibleOnly ? { botEligible: true } : {}),
    });

    const loadedCandidates = input.botEligibleOnly
      ? data.filter((promotion) => promotion.botEligible)
      : data;

    // pca-2b1 + audit-fixes D18 — capacity resolution over the fixed
    // snapshot (see `resolveCapacityPlan`), then ONE final pass with the
    // manual-availability surface on the chosen plan.
    const plan = this.resolveCapacityPlan(
      input,
      loadedCandidates,
      { excluded: new Set<string>(), partial: new Map<string, number>() },
      0,
    );
    return this.runEvaluationPass(
      input,
      loadedCandidates,
      plan.excluded,
      plan.partial,
    ).result;
  }

  /**
   * pca-2b1 + audit-fixes D18 («Descuento parcial hasta el cupo, con
   * aviso») — deterministic capacity resolution. Each step re-runs the
   * whole selection from clean state with the plan so far and takes the
   * lowest overrunning promotion id:
   *
   *   - ORDER_DISCOUNT (whole order — no partial), nothing left, or the
   *     branch budget spent → excluded entirely (pca-2b1 fallback);
   *   - a LINE promotion with units left → BOTH outcomes are resolved
   *     recursively — applied to the remaining units only, or excluded so
   *     the next-best winners take its lines — and the one where the
   *     customer saves MORE wins (best-wins, like every other choice of the
   *     engine). A tie keeps the exclusion (the previous behavior, and no
   *     capacity is consumed for nothing).
   *
   * Termination: every step adds one promotion id to the plan (an id in
   * `partial` can no longer overrun: its demand is capped to what is left),
   * so the depth is bounded by the snapshot size and branching by
   * MAX_CAPACITY_BRANCH_DEPTH. Decision passes skip the manual surface.
   */
  private resolveCapacityPlan(
    input: PosEvalInput,
    loadedCandidates: ReadonlyArray<Promotion>,
    start: CapacityPlan,
    depth: number,
  ): CapacityPlan {
    let plan = start;
    for (;;) {
      const pass = this.runEvaluationPass(
        input,
        loadedCandidates,
        plan.excluded,
        plan.partial,
        false,
      );
      const overrunIds = this.findCapacityOverrunIds(pass);
      if (overrunIds.length === 0) return plan;

      const id = [...overrunIds].sort(comparePromotionIdsAsc)[0];
      const promo = loadedCandidates.find((p) => p.id === id);
      const remaining = pass.remainingProductUnitsById.get(id) ?? 0;
      const excludedPlan: CapacityPlan = {
        excluded: new Set([...plan.excluded, id]),
        partial: plan.partial,
      };
      if (
        !promo ||
        promo.type === 'ORDER_DISCOUNT' ||
        remaining <= 0 ||
        depth >= MAX_CAPACITY_BRANCH_DEPTH
      ) {
        plan = excludedPlan;
        continue;
      }

      const partialPlan = this.resolveCapacityPlan(
        input,
        loadedCandidates,
        {
          excluded: plan.excluded,
          partial: new Map([...plan.partial, [id, remaining]]),
        },
        depth + 1,
      );
      const fallbackPlan = this.resolveCapacityPlan(
        input,
        loadedCandidates,
        excludedPlan,
        depth + 1,
      );
      const saving = (candidate: CapacityPlan): number =>
        this.totalSavingCents(
          input,
          this.runEvaluationPass(
            input,
            loadedCandidates,
            candidate.excluded,
            candidate.partial,
            false,
          ).result,
        );
      return saving(partialPlan) > saving(fallbackPlan)
        ? partialPlan
        : fallbackPlan;
    }
  }

  /** audit-fixes D18 — what the customer saves with a result (lines + order). */
  private totalSavingCents(input: PosEvalInput, result: PosEvalResult): number {
    let total = result.order?.discountAmountCents ?? 0;
    for (const lineResult of result.lines) {
      const line = input.lines.find((l) => l.itemId === lineResult.itemId);
      if (!line) continue;
      total += this.existingLineResultTotalCents(line, lineResult);
    }
    return total;
  }

  /**
   * audit-fixes D18 — apply the partial plan to the final line winners:
   * a capped promotion's units are handed out to its lines in `itemId`
   * order up to the remaining capacity. A line that keeps every unit is left
   * untouched; a line that keeps some units becomes a `capped` result
   * (per-unit discount on part of the line) or a reward with fewer
   * discounted units; a line that keeps none loses the promotion. Returns
   * the «aviso» of every promotion actually cut (sorted by id).
   */
  private applyPartialCapacity(
    lines: ReadonlyArray<PosEvalLine>,
    lineResults: PosEvalLineResult[],
    partial: ReadonlyMap<string, number>,
    candidates: ReadonlyArray<Promotion>,
  ): PosEvalCappedPromotion[] {
    const notices: PosEvalCappedPromotion[] = [];
    const ids = [...partial.keys()].sort(comparePromotionIdsAsc);
    for (const promotionId of ids) {
      const remaining = partial.get(promotionId) ?? 0;
      const entries = lineResults
        .map((result, index) => ({ result, index }))
        .filter(({ result }) => result.promotionId === promotionId)
        .sort((a, b) =>
          comparePromotionIdsAsc(a.result.itemId, b.result.itemId),
        );
      const unitsOf = (result: PosEvalLineResult): number => {
        if (
          result.kind === 'buy-x-get-y' ||
          result.kind === 'advanced' ||
          result.kind === 'capped'
        ) {
          return result.discountedUnitCount;
        }
        const line = lines.find((l) => l.itemId === result.itemId);
        return line ? capacityUnitsOf(line) : 0;
      };
      const requested = entries.reduce(
        (sum, { result }) => sum + unitsOf(result),
        0,
      );
      if (requested <= remaining) continue;

      let left = remaining;
      const removed: number[] = [];
      for (const { result, index } of entries) {
        const units = unitsOf(result);
        const take = Math.min(units, left);
        left -= take;
        if (take === units) continue;
        const line = lines.find((l) => l.itemId === result.itemId);
        if (take === 0 || !line) {
          removed.push(index);
          continue;
        }
        if (result.kind === 'buy-x-get-y' || result.kind === 'advanced') {
          lineResults[index] = {
            ...result,
            discountedUnitCount: take,
            lineDiscountCents: take * result.perUnitRewardCents,
            cappedUnits: (result.cappedUnits ?? 0) + (units - take),
          };
          continue;
        }
        if (result.kind === 'capped') continue; // never produced before this step
        const perUnitDiscountCents = this.computeAppliedDiscountCents(
          line,
          result,
        );
        if (perUnitDiscountCents <= 0) {
          removed.push(index);
          continue;
        }
        lineResults[index] = {
          kind: 'capped',
          itemId: result.itemId,
          promotionId: result.promotionId,
          discountTitle: result.discountTitle,
          discountType: result.discountType,
          discountValue: result.discountValue,
          perUnitDiscountCents,
          discountedUnitCount: take,
          lineDiscountCents: take * perUnitDiscountCents,
          cappedUnits: line.quantity - take,
        };
      }
      for (const index of removed.sort((a, b) => b - a)) {
        lineResults.splice(index, 1);
      }
      notices.push({
        promotionId,
        title:
          candidates.find((p) => p.id === promotionId)?.title ?? promotionId,
        remainingUnits: remaining,
        requestedUnits: requested,
        appliedUnits: remaining - left,
      });
    }
    return notices;
  }

  private runEvaluationPass(
    input: PosEvalInput,
    loadedCandidates: ReadonlyArray<Promotion>,
    capacityExcludedPromotionIds: ReadonlySet<string>,
    /** audit-fixes D18 — promotions applied up to their remaining units. */
    partialCapacity: ReadonlyMap<string, number>,
    /**
     * pca-2b2 — internal mode. `false` makes this a nested availability
     * simulation: both manual surface loops iterate an empty pool, so no
     * nested pass can launch another simulation (recursion impossible).
     */
    computeManualAvailability = true,
  ): EvaluationPassOutcome {
    // Excluded promotions leave every pass as a whole — never partially applied.
    const candidates = loadedCandidates.filter(
      (promo) => !capacityExcludedPromotionIds.has(promo.id),
    );
    const remainingProductUnitsById = new Map<string, number | null>();
    for (const promo of candidates) {
      remainingProductUnitsById.set(promo.id, promo.remainingProductUnits);
    }

    // 2. Pre-promo subtotal (pre-ANY-promo: pre-engine-line-discount AND
    //    pre-order). Used by ORDER_DISCOUNT eligibility
    //    (minPurchaseAmountCents).
    //    order-promo-base-net-of-manual (S2): a seller's manual line
    //    discount is NOT a promotion — it lowers the price the customer
    //    pays (like a custom price), so the minimum is checked net of it.
    const prePromoSubtotalCents = input.lines.reduce(
      (sum, line) =>
        sum +
        lineAmountCents(line, line.effectiveUnitPriceCents) -
        manualLineDiscountCents(line),
      0,
    );

    // 3. Per-line best-wins on PRODUCT_DISCOUNT.
    const lineResults: PosEvalLineResult[] = [];
    for (const line of input.lines) {
      const winner = this.pickBestPerLine(line, candidates, input);
      if (winner) {
        lineResults.push(this.toLineResult(line.itemId, winner));
      }
    }

    // 3b. WU3 — Per-line BUY_X_GET_Y pass with cross-type TOTAL-saving
    //     best-wins (design.md Decision 3; spec.md:21-37,60-96).
    //
    //     Runs AFTER the per-line PRODUCT_DISCOUNT loop and BEFORE the
    //     order-subtotal machinery below, so the postLineSubtotalCents
    //     fed to `pickBestOrderPromo` already reflects the BXGY saving.
    //
    //     The comparator (Q5 REVISED) compares REAL per-line TOTAL
    //     savings — NOT per-unit:
    //       pdTotalCents   = existingPd.linePerUnit * line.quantity
    //       bxgyTotalCents = bxgyWinner.lineDiscountCents
    //       bxgy wins IFF bxgyTotalCents > pdTotalCents
    //              OR (bxgyTotalCents === pdTotalCents && bxgyWinner.id < existingPd.promotionId)
    //
    //     When BXGY wins, the existing per-unit result is REPLACED by
    //     a discriminated `kind:'buy-x-get-y'` result carrying the
    //     whole-line reward `R = lineDiscountCents`. No stacking: a
    //     line carries at most ONE applied result.
    this.evaluateBuyXGetYPass(input.lines, candidates, input, lineResults);

    // 3c. WU4 — Per-line ADVANCED pass (design.md Decisions 1+4+5;
    //     spec.md:41-47,72-100,137-149,188-214). Cross-line:
    //     aggregated BUY-side counting (D1) across the whole draft,
    //     per-line reward applied to the matching GET-side lines.
    //     Slots AFTER the per-line BXGY pass (so BXGY targets that
    //     might also be ADVANCED BUY-side still resolve consistently)
    //     and BEFORE the ORDER_DISCOUNT pass (so the post-line
    //     subtotal reflects the ADVANCED saving).
    //
    //     The comparator extends the BXGY 2-way cross-type rule to a
    //     3-way max on `lineTotalSavingCents`:
    //       pdTotalCents      = existingPd.per-unit * line.quantity
    //       bxgyTotalCents    = existingBXGY.lineDiscountCents
    //       advancedTotalCents = advancedWinner.lineDiscountCents
    //       Advanced wins IFF advancedTotalCents > max(pd, bxgy)
    //              OR (tie && advancedId < max.id).
    //
    //     When ADVANCED wins, the existing line result (PD or BXGY)
    //     is REPLACED by a discriminated `kind:'advanced'` result
    //     carrying the whole-line reward R. No stacking: one result
    //     per line.
    this.evaluateAdvancedPass(input.lines, candidates, input, lineResults);

    // 3d. audit-fixes D18 — a promotion of the partial plan keeps only the
    //     units its capacity has left (before the ORDER pass, so the order
    //     base is net of the capped saving).
    const cappedPromotions = this.applyPartialCapacity(
      input.lines,
      lineResults,
      partialCapacity,
      candidates,
    );

    // 4. Sale-level ORDER_DISCOUNT best-wins.
    //    Subtotal after EVERY per-line discount: the engine-applied
    //    promotion discounts AND (order-promo-base-net-of-manual, S2) the
    //    seller's manual line discounts. The two never overlap — engine
    //    line passes skip `hasManualDiscount` lines.
    //    T2 — WHOLE-line cents: per-unit results (PRODUCT_DISCOUNT) are
    //    multiplied by quantity; BXGY / ADVANCED already carry the
    //    whole-line reward. (`computeAppliedDiscountCents` alone is
    //    per-unit for PRODUCT_DISCOUNT and under-netted qty > 1 lines.)
    const lineDiscountByItemId = new Map<string, number>();
    for (const result of lineResults) {
      const line = input.lines.find((l) => l.itemId === result.itemId);
      if (!line) continue;
      lineDiscountByItemId.set(
        result.itemId,
        this.existingLineResultTotalCents(line, result),
      );
    }
    const postLineSubtotalCents = input.lines.reduce(
      (sum, line) =>
        sum +
        lineAmountCents(line, line.effectiveUnitPriceCents) -
        (lineDiscountByItemId.get(line.itemId) ?? 0) -
        manualLineDiscountCents(line),
      0,
    );

    const orderResult = this.pickBestOrderPromo(
      candidates,
      input,
      prePromoSubtotalCents,
      postLineSubtotalCents,
    );

    // pca-2b2 — manual-surface inputs. Nested availability passes receive an
    // empty pool (they must never compute the manual surface again). The
    // opt-in retention list reads the FIXED loaded snapshot, not the
    // capacity-filtered `candidates`, so a capacity-excluded opt-in is not
    // pruned as "orphaned".
    const manualCandidates: ReadonlyArray<Promotion> = computeManualAvailability
      ? candidates
      : [];
    const targetableCandidates: ReadonlyArray<Promotion> =
      computeManualAvailability ? loadedCandidates : [];

    // 5. availableManualPromotions — every eligible MANUAL promo the
    //    seller could opt-in to (not opted-in, not vetoed).
    //
    //    WU6 (buy-x-get-y — design.md Decision 7, spec.md:108-130):
    //    the wire type now includes BUY_X_GET_Y. The candidate is
    //    emitted when the BXGY has at least one matching line in the
    //    cart (same `matchTargetTier` predicate the per-line gate uses)
    //    — a MANUAL BXGY with no matching line is degenerate (no line
    //    can carry the reward) and is silently filtered out.
    //
    //    WUB (frontend follow-up): each candidate now also carries
    //    `eligible`, `buyQuantity`, `getQuantity`, `unitsNeeded` —
    //    the frontend uses these to render an honest hint
    //    ("2x1 · requiere 2 unidades") and to block a no-op apply.
    //    For ORDER_DISCOUNT and PRODUCT_DISCOUNT the eligibility bit is
    //    always true (they give something when surfaced) and the buy/get
    //    fields are null. For BXGY the math is:
    //      groupSize   = buyQuantity + getQuantity
    //      maxMatchQty = max(line.quantity) over matching lines
    //      eligible    = maxMatchQty >= groupSize
    //      unitsNeeded = eligible ? 0 : (groupSize - maxMatchQty) // >=1
    const availableManualPromotions: PosEvalManualCandidate[] = [];
    for (const promo of manualCandidates) {
      if (promo.method !== 'MANUAL') continue;
      if (!this.passesPromotionWideGates(promo, input)) continue;
      if (!this.isSupportedEngineType(promo)) continue;
      if (input.vetoedPromotionIds.includes(promo.id)) continue;
      if (input.optedInManualPromotionIds.includes(promo.id)) continue;

      // ORDER_DISCOUNT: sale-level, always surfaced (the sale exists).
      // PRODUCT_DISCOUNT / BUY_X_GET_Y: only surfaced when at least one
      // line matches the target — the same matcher the per-line gate
      // uses, so the candidate never references a target the engine
      // can't apply to. Branded as 'BUY_X_GET_Y' on the wire.
      let wireType: PosEvalManualCandidate['type'];
      if (promo.type === 'ORDER_DISCOUNT') {
        wireType = 'ORDER_DISCOUNT';
      } else if (promo.type === 'BUY_X_GET_Y') {
        wireType = 'BUY_X_GET_Y';
      } else if (promo.type === 'PRODUCT_DISCOUNT') {
        wireType = 'PRODUCT_DISCOUNT';
      } else {
        continue; // unsupported
      }

      // Eligibility payload (WUB). ORDER_DISCOUNT and PRODUCT_DISCOUNT
      // always give something when surfaced → eligible=true,
      // buy/get=null, unitsNeeded=0. For BXGY we still surface the
      // candidate (so the frontend can render an honest hint) and we
      // compute the derived fields below — same `matchTargetTier`
      // predicate the per-line gate uses.
      let eligible: boolean;
      let buyQuantity: number | null;
      let getQuantity: number | null;
      let unitsNeeded: number;
      if (wireType === 'ORDER_DISCOUNT' || wireType === 'PRODUCT_DISCOUNT') {
        eligible = true;
        buyQuantity = null;
        getQuantity = null;
        unitsNeeded = 0;
      } else {
        // BUY_X_GET_Y
        const buyQ = promo.buyQuantity ?? 0;
        const getQ = promo.getQuantity ?? 0;
        const groupSize = buyQ + getQ;
        // Max matching line quantity — 0 if no line matches (degenerate;
        // we still surface with eligible=false).
        let maxMatchQty = 0;
        for (const line of input.lines) {
          if (matchTargetTier(promo.targetItems, line) === null) continue;
          // bulk-selling / T2 (S8) — grams never count toward «lleva X».
          if (isScaledLine(line)) continue;
          if (line.quantity > maxMatchQty) maxMatchQty = line.quantity;
        }
        eligible = maxMatchQty >= groupSize;
        unitsNeeded = eligible ? 0 : groupSize - maxMatchQty;
        buyQuantity = buyQ;
        getQuantity = getQ;
      }

      if (wireType !== 'ORDER_DISCOUNT') {
        const hasMatchingLine = input.lines.some(
          (line) => matchTargetTier(promo.targetItems, line) !== null,
        );
        if (!hasMatchingLine) continue;
      }

      // pca-2b2 — capacity-correct manual availability. A capped MANUAL
      // candidate is hidden ONLY when its EXACT selected-winner demand —
      // simulated opted-in on this same fixed snapshot / exclusion set —
      // exceeds its remaining units. The full matching footprint is NOT the
      // demand: the simulation lets stronger competitors keep the lines they
      // win, so a candidate that loses some matching lines still reports its
      // true demand. Zero selected demand preserves prior availability;
      // exact fit and unlimited candidates stay visible.
      //
      // audit-fixes D18 — a LINE candidate with units left applies partially
      // (up to the cap), so it stays offered; only ORDER_DISCOUNT (no
      // partial) and an exhausted capacity keep the demand check.
      const remainingProductUnits = promo.remainingProductUnits;
      if (
        remainingProductUnits !== null &&
        (remainingProductUnits <= 0 || promo.type === 'ORDER_DISCOUNT')
      ) {
        const selectedDemand = this.computeManualCandidateSelectedDemand(
          promo.id,
          input,
          loadedCandidates,
          capacityExcludedPromotionIds,
          partialCapacity,
        );
        if (selectedDemand > remainingProductUnits) continue;
      }

      availableManualPromotions.push({
        id: promo.id,
        title: promo.title,
        type: wireType,
        // The filter above already pinned `promo.method === 'MANUAL'`, so
        // this is a constant — exposed on the wire (b84aab7) so the
        // frontend can confirm the candidate is MANUAL before offering
        // opt-in. The Promotion.method enum also has AUTOMATIC, but that
        // branch never reaches this mapper.
        method: 'MANUAL',
        // WUB — eligibility hint (see block comment above for semantics).
        eligible,
        buyQuantity,
        getQuantity,
        unitsNeeded,
      });
    }

    // 5b. targetableManualPromotionIds — the subset of
    //     `optedInManualPromotionIds` that still has at least one matching
    //     TARGET line in the current cart (i.e. is NOT orphaned). Consumed
    //     by `SalesService.recomputePromotions` to prune opted-in MANUAL
    //     promos whose target was removed (the resurrection-bug
    //     self-healer — Layer B of the Work Unit 7 fix).
    //
    //     Rule per id (matches the engine's other MANUAL-only paths):
    //     - MANUAL only (AUTOMATIC opt-in is not a thing).
    //     - Not in the veto set (veto wins for symmetry with the line +
    //       order best-wins branches; same corrupt-draft self-heal).
    //     - ORDER_DISCOUNT: ALWAYS included (sale-level; the sale
    //       still exists, only the cart contents change). This
    //       intentionally leaves ORDER_DISCOUNT opt-ins "indefinitely
    //       targetable" — even an empty cart retains the opt-in so the
    //       seller can re-add items later and have the order discount
    //       apply without re-opting-in.
    //     - PRODUCT_DISCOUNT (appliesTo ∈ {PRODUCTS, VARIANTS,
    //       CATEGORIES, BRANDS} — same gate as the line-ranker):
    //       included IFF at least one line in the cart matches
    //       `promo.targetItems`. The per-line price-list gate,
    //       `hasManualDiscount`, and best-wins loss are ALL
    //       "temporarily ineligible" — the target is still in the
    //       cart, so the opt-in is RETAINED.
    //     - BUY_X_GET_Y (WU6 — spec.md:108-130, design.md Decision 7):
    //       symmetric to PRODUCT_DISCOUNT — included IFF at least one
    //       line in the cart matches `promo.targetItems` (same
    //       `matchTargetTier` predicate the per-line BXGY gate uses).
    //       qty < buyQuantity, hasManualDiscount, and best-wins loss
    //       are all "temporarily ineligible" — the target is still in
    //       the cart, so the opt-in is RETAINED across recomputes.
    //
    //     Promotion-wide gates (status / daysOfWeek / customerScope /
    //     supported engine type) are intentionally NOT applied here.
    //     Rationale: those gates describe the PROMO's validity, not
    //     the cart's shape. A paused / scheduled / customer-scope-
    //     blocked promo is "not eligible right now" but its opt-in
    //     should still be retained so a future state change re-enables
    //     it without forcing the seller to re-opt-in. The cross-clear
    //     invariant (vetoed ids are dropped by the `vetoedPromotionIds`
    //     branch above) keeps the corrupt-state guard.
    const targetableManualPromotionIds: string[] = [];
    for (const promo of targetableCandidates) {
      if (promo.method !== 'MANUAL') continue;
      if (!input.optedInManualPromotionIds.includes(promo.id)) continue;
      if (input.vetoedPromotionIds.includes(promo.id)) continue;
      // Supported engine type: BUY_X_GET_Y / CATEGORIES / BRANDS / etc.
      // are deferred (see `isSupportedEngineType`). The opt-in for an
      // unsupported promo is a degenerate case (the engine will never
      // apply it), but we still retain it — that's the same
      // "temporarily ineligible" semantics as daysOfWeek / customerScope
      // and keeps the surface symmetric.
      if (!this.isSupportedEngineType(promo)) continue;

      if (promo.type === 'ORDER_DISCOUNT') {
        // Sale-level: always targetable as long as the sale exists.
        targetableManualPromotionIds.push(promo.id);
        continue;
      }
      // PRODUCT_DISCOUNT (appliesTo ∈ {PRODUCTS, VARIANTS,
      // CATEGORIES, BRANDS} — gated by `isSupportedEngineType` above)
      // OR BUY_X_GET_Y (WU6 — same matchTargetTier predicate).
      // At least one line in the cart must match the target.
      if (
        (promo.type === 'PRODUCT_DISCOUNT' || promo.type === 'BUY_X_GET_Y') &&
        this.isSupportedEngineType(promo)
      ) {
        // Self-heal semantics: any tier non-null counts as "still has a
        // matching line". Precedence does NOT prune opt-ins — retention
        // is about target presence, not about which promo wins.
        const hasMatchingLine = input.lines.some(
          (line) => matchTargetTier(promo.targetItems, line) !== null,
        );
        if (hasMatchingLine) {
          targetableManualPromotionIds.push(promo.id);
        }
      }
    }

    return {
      result: {
        lines: lineResults,
        order: orderResult,
        availableManualPromotions,
        targetableManualPromotionIds,
        // pca-2a — demand preview derived from the FINAL winners. Pure
        // computation; no counter write or reservation happens here.
        promotionCapacityDemands: computePromotionCapacityDemands(
          input.lines,
          lineResults,
          orderResult,
        ),
        // pca-2b1 — accumulated excluded ids; empty on the first clean pass.
        capacityExcludedPromotionIds: [...capacityExcludedPromotionIds].sort(
          comparePromotionIdsAsc,
        ),
        capacityExcludedPromotions: [...capacityExcludedPromotionIds]
          .sort(comparePromotionIdsAsc)
          .map((promotionId) => {
            const promo = loadedCandidates.find((p) => p.id === promotionId);
            return {
              promotionId,
              title: promo?.title ?? promotionId,
              // verify D3 — an over-consumed counter never reads negative.
              remainingUnits:
                promo && promo.remainingProductUnits !== null
                  ? Math.max(0, promo.remainingProductUnits)
                  : null,
            };
          }),
        // audit-fixes D18 — the «aviso» of every promotion applied partially.
        cappedPromotions,
      },
      remainingProductUnitsById,
    };
  }

  /**
   * pca-2b1 — selected promotions whose demand exceeds remaining capacity.
   * Unlimited (`null`) never overruns; an exact fit is allowed.
   */
  private findCapacityOverrunIds(pass: EvaluationPassOutcome): string[] {
    const overrunIds: string[] = [];
    for (const demand of pass.result.promotionCapacityDemands) {
      const remaining = pass.remainingProductUnitsById.get(demand.promotionId);
      if (remaining == null) continue;
      if (demand.units > remaining) overrunIds.push(demand.promotionId);
    }
    return overrunIds;
  }

  /**
   * pca-2b2 — exact SELECTED-winner demand for a not-yet-opted MANUAL
   * candidate, measured by simulating it as opted-in on the same fixed
   * snapshot / exclusion set the current pass is using.
   *
   * The nested pass disables manual-availability computation
   * (`computeManualAvailability=false`), so its manual surface loops iterate
   * an empty pool and can never launch another simulation — recursion is
   * impossible by construction.
   *
   * Returns `0` when the simulated candidate wins no winner (a stronger
   * competitor takes every matching line); callers treat that as "no demand"
   * and never hide on it. The full matching footprint is deliberately NOT
   * used: it over-counts lines a stronger auto promotion actually wins.
   */
  private computeManualCandidateSelectedDemand(
    promotionId: string,
    input: PosEvalInput,
    loadedCandidates: ReadonlyArray<Promotion>,
    capacityExcludedPromotionIds: ReadonlySet<string>,
    partialCapacity: ReadonlyMap<string, number>,
  ): number {
    const nestedPass = this.runEvaluationPass(
      {
        ...input,
        optedInManualPromotionIds: [
          ...input.optedInManualPromotionIds,
          promotionId,
        ],
      },
      loadedCandidates,
      capacityExcludedPromotionIds,
      partialCapacity,
      false,
    );
    const demand = nestedPass.result.promotionCapacityDemands.find(
      (entry) => entry.promotionId === promotionId,
    );
    return demand?.units ?? 0;
  }

  // ============================================================
  // Eligibility — promotion-wide gates (no line-specific info)
  // ============================================================

  private passesPromotionWideGates(
    promo: Promotion,
    input: PosEvalInput,
  ): boolean {
    if (this.isSupportedEngineType(promo) === false) return false;

    // 1. Effective status — defense-in-depth vs the DB `status:'ACTIVE'` filter.
    if (promo.getEffectiveStatus(input.now) !== 'ACTIVE') return false;

    // 2. daysOfWeek — empty opens the gate.
    if (promo.daysOfWeek.length > 0) {
      const today = this.businessWeekday
        .format(input.now)
        .toUpperCase() as DayOfWeek;
      const allowed = promo.daysOfWeek.some((d) => d.day === today);
      if (!allowed) return false;
    }

    // 3. customerScope
    const customerId = input.customerId;
    if (
      promo.customerScope === 'REGISTERED_ONLY' &&
      (customerId == null || input.treatCustomerAsUnregistered)
    ) {
      return false; // silent skip — no exception
    }
    if (promo.customerScope === 'SPECIFIC') {
      if (customerId == null) return false; // silent skip
      const allowed = promo.customers.some((c) => c.customerId === customerId);
      if (!allowed) return false;
    }

    return true;
  }

  private isSupportedEngineType(promo: Promotion): boolean {
    // First slice (Unit 2): PRODUCT_DISCOUNT (PRODUCTS only) + ORDER_DISCOUNT.
    //
    // W4: PRODUCT_DISCOUNT with appliesTo='VARIANTS' is now supported too.
    // Both PRODUCTS and VARIANTS ride the same `matchTargetTier` helper,
    // which encodes the VARIANT-wins-over-PRODUCTS precedence.
    //
    // W2: PRODUCT_DISCOUNT with appliesTo ∈ {CATEGORIES, BRANDS} is
    // now supported as well. The matcher (`matchTargetTier`)
    // branches out into CATEGORIES/BRANDS lines that compare the
    // line's resolved categoryId/brandId against the DEFAULT-side
    // targetItems. The per-line precedence pre-pass in
    // `pickBestPerLine` keeps BRAND/CATEGORY candidates only when no
    // VARIANT/PRODUCT candidate hits the same line (ordinal ladder:
    // V=3, P=2, B=1, C=1).
    //
    // WU3 (buy-x-get-y — design.md Decision 4): BUY_X_GET_Y is now
    // admitted for `appliesTo ∈ {PRODUCTS, VARIANTS, CATEGORIES,
    // BRANDS}` — the same four tier types the matcher supports. The
    // Q1 targeting-required contract is enforced upstream by
    // `promotions.service.assertBuyXGetYTargeted` (out of this
    // slice — WU5); the gate here only checks TYPE membership, not
    // presence-of-target. An BXGY that somehow reaches the gate
    // without a target silently fails to match any line and emits
    // no per-line result — degenerate but never crashes.
    //
    // WU4 (advanced-promotion-type — design.md Decisions 1+2+4):
    // ADVANCED is admitted when `buyTargetType` and `getTargetType`
    // each resolve to one of the four supported tier types
    // {PRODUCTS, VARIANTS, CATEGORIES, BRANDS}. null targets or
    // unsupported values silently skip the candidate (spec.md:52-55).
    // The buy/get disjoint check (D7) lives in promotions.service
    // intake (Slice 3 / WU8) — the engine is free of overlap logic
    // by construction.
    if (promo.type === 'ORDER_DISCOUNT') return true;
    if (
      promo.type === 'PRODUCT_DISCOUNT' &&
      (promo.appliesTo === 'PRODUCTS' ||
        promo.appliesTo === 'VARIANTS' ||
        promo.appliesTo === 'CATEGORIES' ||
        promo.appliesTo === 'BRANDS')
    ) {
      return true;
    }
    if (
      promo.type === 'BUY_X_GET_Y' &&
      (promo.appliesTo === 'PRODUCTS' ||
        promo.appliesTo === 'VARIANTS' ||
        promo.appliesTo === 'CATEGORIES' ||
        promo.appliesTo === 'BRANDS')
    ) {
      return true;
    }
    if (
      promo.type === 'ADVANCED' &&
      (promo.buyTargetType === 'PRODUCTS' ||
        promo.buyTargetType === 'VARIANTS' ||
        promo.buyTargetType === 'CATEGORIES' ||
        promo.buyTargetType === 'BRANDS') &&
      (promo.getTargetType === 'PRODUCTS' ||
        promo.getTargetType === 'VARIANTS' ||
        promo.getTargetType === 'CATEGORIES' ||
        promo.getTargetType === 'BRANDS')
    ) {
      return true;
    }
    return false;
  }

  // ============================================================
  // Per-line best-wins
  // ============================================================

  private pickBestPerLine(
    line: PosEvalLine,
    candidates: ReadonlyArray<Promotion>,
    input: PosEvalInput,
  ): PerLineCandidate | null {
    // Manual free-form discount wins — auto promo skips this line.
    if (line.hasManualDiscount) return null;

    const eligible: PerLineCandidate[] = [];

    for (const promo of candidates) {
      // MANUAL only considered when opted-in. ALSO skip MANUAL ids that
      // appear in the veto set — legacy corrupt drafts persisted before
      // the entity cross-clear (sale.entity.ts#addVetoedPromotion /
      // optInManualPromotion) may carry the same id in BOTH sets.
      // The veto wins (safe default): such drafts self-heal on the
      // next recompute instead of re-applying a promo the seller
      // already dismissed.
      if (promo.method === 'MANUAL') {
        if (!input.optedInManualPromotionIds.includes(promo.id)) continue;
        if (input.vetoedPromotionIds.includes(promo.id)) continue;
      } else {
        // AUTOMATIC — exclude vetoed ids.
        if (input.vetoedPromotionIds.includes(promo.id)) continue;
      }

      if (!this.passesPromotionWideGates(promo, input)) continue;

      // PRODUCT_DISCOUNT with appliesTo ∈ {PRODUCTS, VARIANTS}. The
      // helper returns the specificity tier (or null when no hit).
      if (promo.type !== 'PRODUCT_DISCOUNT') continue;

      const tier = matchTargetTier(promo.targetItems, line);
      if (tier === null) continue;

      // Price-list gate — match against resolved global id (C1).
      if (promo.priceLists.length > 0) {
        const globalId = line.appliedGlobalPriceListId;
        if (globalId == null) continue;
        const allowed = promo.priceLists.some(
          (pl) => pl.globalPriceListId === globalId,
        );
        if (!allowed) continue;
      }

      const baseline = line.effectiveUnitPriceCents;
      const discountCents = this.computeLineDiscountCents(promo, baseline);
      // Ranking value === applicable value. W3 invariant: the value
      // the entity will apply is the value we rank with.
      if (discountCents <= 0) continue;

      eligible.push({ promotion: promo, discountCents, tier });
    }

    if (eligible.length === 0) return null;

    // ── Per-line precedence pre-pass (ordinal specificity ladder) ──
    // Keep only candidates at the MAX ordinal present on this line,
    // then best-wins (max discount, ties→lowest id). Ordinals:
    //
    //   VARIANT  = 3   (most specific)
    //   PRODUCT  = 2
    //   BRAND    = 1   (peer of CATEGORY — EQUAL-broadness)
    //   CATEGORY = 1   (peer of BRAND   — EQUAL-broadness)
    //
    // Zero-regression argument: for VARIANT/PRODUCT-only inputs the
    // max is 3 iff any VARIANT exists (keeps only VARIANT candidates
    // — identical to the old `hasVariantTier` branch), else 2 (keeps
    // all PRODUCT candidates — identical to the old `else` branch).
    // BRAND and CATEGORY share ordinal 1, so when neither VARIANT nor
    // PRODUCT hits the line both survive and compete on best-wins —
    // no BRAND-over-CATEGORY hierarchy.
    const TIER_ORDINAL: Record<
      'VARIANT' | 'PRODUCT' | 'BRAND' | 'CATEGORY',
      number
    > = {
      VARIANT: 3,
      PRODUCT: 2,
      BRAND: 1,
      CATEGORY: 1,
    };
    const maxOrdinal = eligible.reduce(
      (m, c) => Math.max(m, TIER_ORDINAL[c.tier]),
      0,
    );
    const survivors = eligible.filter(
      (c) => TIER_ORDINAL[c.tier] === maxOrdinal,
    );

    return this.pickBestByMaxDiscountThenLowestId(survivors);
  }

  private computeLineDiscountCents(promo: Promotion, baseline: number): number {
    if (promo.discountType == null || promo.discountValue == null) return 0;
    if (baseline <= 0) return 0;

    if (promo.discountType === 'PERCENTAGE') {
      const safePercent = clampPercentageToSafeRange(promo.discountValue);
      return Math.round((baseline * safePercent) / 100);
    }
    // FIXED
    if (!Number.isInteger(promo.discountValue) || promo.discountValue <= 0) {
      return 0;
    }
    return Math.min(promo.discountValue, baseline);
  }

  private pickBestByMaxDiscountThenLowestId(
    candidates: ReadonlyArray<PerLineCandidate>,
  ): PerLineCandidate | null {
    let best: PerLineCandidate | null = null;
    for (const c of candidates) {
      if (
        best === null ||
        c.discountCents > best.discountCents ||
        (c.discountCents === best.discountCents &&
          c.promotion.id < best.promotion.id)
      ) {
        best = c;
      }
    }
    return best;
  }

  private toLineResult(
    itemId: string,
    winner: PerLineCandidate,
  ): PosEvalLineResult {
    const promo = winner.promotion;
    if (promo.discountType === 'PERCENTAGE') {
      return {
        itemId,
        promotionId: promo.id,
        discountType: 'percentage',
        discountValue: clampPercentageToSafeRange(promo.discountValue ?? 1),
        discountTitle: promo.title,
      };
    }
    return {
      itemId,
      promotionId: promo.id,
      discountType: 'amount',
      discountValue: promo.discountValue ?? 0,
      discountTitle: promo.title,
    };
  }

  // ============================================================
  // Per-sale (ORDER_DISCOUNT) best-wins
  // ============================================================

  private pickBestOrderPromo(
    candidates: ReadonlyArray<Promotion>,
    input: PosEvalInput,
    prePromoSubtotalCents: number,
    postLineSubtotalCents: number,
  ): PosEvalOrderResult | null {
    const eligible: Array<{
      promotion: Promotion;
      discountCents: number;
    }> = [];

    for (const promo of candidates) {
      if (promo.type !== 'ORDER_DISCOUNT') continue;

      // Symmetric to pickBestPerLine: MANUAL only when opted-in, and
      // ALSO skip MANUAL ids in the veto set so legacy corrupt drafts
      // (same id opted-in AND vetoed) self-heal on the next recompute.
      if (promo.method === 'MANUAL') {
        if (!input.optedInManualPromotionIds.includes(promo.id)) continue;
        if (input.vetoedPromotionIds.includes(promo.id)) continue;
      } else {
        if (input.vetoedPromotionIds.includes(promo.id)) continue;
      }

      if (!this.passesPromotionWideGates(promo, input)) continue;

      // A sale-level discount requires every cart line on an allowed list.
      if (!input.lines.every((line) => matchesPriceList(promo, line))) continue;

      // minPurchaseAmountCents gate — against the draft's pre-promo subtotal.
      if (promo.minPurchaseAmountCents != null) {
        if (prePromoSubtotalCents < promo.minPurchaseAmountCents) continue;
      }

      const subtotal = postLineSubtotalCents;
      if (subtotal <= 0) continue;

      const discountCents = this.computeOrderDiscountCents(promo, subtotal);
      if (discountCents <= 0) continue;

      eligible.push({ promotion: promo, discountCents });
    }

    if (eligible.length === 0) return null;
    const winner = this.pickBestByMaxDiscountThenLowestIdForOrder(eligible);

    return {
      promotionId: winner.promotion.id,
      discountType:
        winner.promotion.discountType === 'PERCENTAGE'
          ? 'percentage'
          : 'amount',
      discountValue:
        winner.promotion.discountType === 'PERCENTAGE'
          ? clampPercentageToSafeRange(winner.promotion.discountValue ?? 1)
          : (winner.promotion.discountValue ?? 0),
      discountTitle: winner.promotion.title,
      discountAmountCents: winner.discountCents,
    };
  }

  private computeOrderDiscountCents(
    promo: Promotion,
    postLineSubtotalCents: number,
  ): number {
    if (promo.discountType == null || promo.discountValue == null) return 0;

    if (promo.discountType === 'PERCENTAGE') {
      const safePercent = clampPercentageToSafeRange(promo.discountValue);
      return Math.round((postLineSubtotalCents * safePercent) / 100);
    }
    // FIXED — cannot exceed the remaining subtotal.
    if (!Number.isInteger(promo.discountValue) || promo.discountValue <= 0) {
      return 0;
    }
    return Math.min(promo.discountValue, postLineSubtotalCents);
  }

  private pickBestByMaxDiscountThenLowestIdForOrder(
    candidates: ReadonlyArray<{ promotion: Promotion; discountCents: number }>,
  ): { promotion: Promotion; discountCents: number } {
    let best: { promotion: Promotion; discountCents: number } | null = null;
    for (const c of candidates) {
      if (
        best === null ||
        c.discountCents > best.discountCents ||
        (c.discountCents === best.discountCents &&
          c.promotion.id < best.promotion.id)
      ) {
        best = c;
      }
    }
    // Non-null because the caller checks `length > 0` first.
    return best as { promotion: Promotion; discountCents: number };
  }

  // ============================================================
  // Per-line BUY_X_GET_Y pass (WU3 — design.md Decision 3; spec.md:21-37,60-96)
  // ============================================================

  /**
   * Per-line BUY_X_GET_Y pass with cross-type TOTAL-saving best-wins.
   *
   * For each line already considered by the per-line PRODUCT_DISCOUNT
   * pass, evaluate every eligible BXGY promotion. If a BXGY candidate
   * beats the existing PD line result by TOTAL saving (per-line
   * cents, NOT per-unit), the line result is REPLACED by a
   * discriminated `kind:'buy-x-get-y'` result carrying the
   * whole-line reward `R`. Otherwise the existing per-unit PD result
   * stays in place — no stacking, exactly one applied result per line.
   *
   * Invariants:
   *   - `hasManualDiscount` short-circuit (mirrors `pickBestPerLine :419`)
   *     — AUTOMATIC BXGY skips a line with a seller free-form discount.
   *   - MANUAL gating symmetric to `pickBestPerLine (:431-437)`:
   *     MANUAL only when opted-in; both MANUAL opted-in AND vetoed
   *     self-heal on next recompute (veto wins).
   *   - `passesPromotionWideGates` — date window, daysOfWeek,
   *     customerScope, supported engine type.
   *   - `matchTargetTier != null` — BXGY targets the line's resolved
   *     productId/variantId/categoryId/brandId (same matcher as PD).
   *   - Price-list gate — `line.appliedGlobalPriceListId` must be in
   *     `promo.priceLists` when the promo is restricted (C1 fix).
   *   - `lineDiscountCents > 0` — the helper yields 0 reward when
   *     `qty < N+M` (Q9); the engine silently skips such lines.
   *
   * Mutates `lineResults` in place (replaces by itemId on BXGY win).
   */
  private evaluateBuyXGetYPass(
    lines: ReadonlyArray<PosEvalLine>,
    candidates: ReadonlyArray<Promotion>,
    input: PosEvalInput,
    lineResults: PosEvalLineResult[],
  ): void {
    for (const line of lines) {
      // Manual free-form discount wins — AUTO BXGY skips this line
      // (mirrors `pickBestPerLine` short-circuit at use-case.ts:419).
      if (line.hasManualDiscount) continue;
      // bulk-selling / T2 (S8) — «lleva X paga Y» never applies by weight.
      if (isScaledLine(line)) continue;

      // Locate the existing PD result for this line (if any) so the
      // comparator can subtract its per-line TOTAL saving.
      const existingIndex = lineResults.findIndex(
        (r) => r.itemId === line.itemId,
      );
      const existingPd =
        existingIndex >= 0 && lineResults[existingIndex].kind !== 'buy-x-get-y'
          ? lineResults[existingIndex]
          : null;

      // Find the best BXGY candidate for this line (if any). Mirrors
      // `pickBestPerLine` gating: MANUAL opt-in, veto, promotion-wide
      // gates, target match, price-list gate, helper yield > 0.
      const bxgyWinner = this.pickBestBuyXGetYPerLine(line, candidates, input);
      if (!bxgyWinner) continue;

      // Cross-type TOTAL-saving comparator (Q5 REVISED). The PD side
      // is multiplied by line.quantity to get the line-total PD
      // saving — `computeAppliedDiscountCents` returns per-unit by
      // design (it mirrors what `applyDiscount` consumes).
      const pdPerUnitCents = existingPd
        ? this.computeAppliedDiscountCents(line, existingPd)
        : 0;
      const pdTotalCents = pdPerUnitCents * line.quantity; // BXGY lines are never scaled
      const bxgyTotalCents = bxgyWinner.lineDiscountCents;

      const bxgyWins =
        bxgyTotalCents > pdTotalCents ||
        (bxgyTotalCents === pdTotalCents &&
          (existingPd === null
            ? true
            : bxgyWinner.promotion.id < existingPd.promotionId));

      if (!bxgyWins) continue;

      // Replace the existing per-unit PD result (if any) with the
      // discriminated BXGY result. No stacking — one result per line.
      const bxgyResult: PosEvalLineResult = {
        kind: 'buy-x-get-y',
        itemId: line.itemId,
        promotionId: bxgyWinner.promotion.id,
        discountTitle: bxgyWinner.promotion.title,
        lineDiscountCents: bxgyWinner.lineDiscountCents,
        perUnitRewardCents: bxgyWinner.perUnitRewardCents,
        discountedUnitCount: bxgyWinner.discountedUnitCount,
        getDiscountPercent: bxgyWinner.getDiscountPercent,
      };
      if (existingIndex >= 0) {
        lineResults[existingIndex] = bxgyResult;
      } else {
        lineResults.push(bxgyResult);
      }
    }
  }

  /**
   * Per-line BUY_X_GET_Y candidate collector + best-wins. Mirrors
   * `pickBestPerLine` for the gating layers (MANUAL opt-in / veto,
   * promotion-wide gates, target match, price-list gate) but ranks
   * candidates by the helper's LINE-TOTAL reward `R` instead of
   * per-unit. Ties resolve to lowest `promotion.id` — symmetric with
   * the per-unit best-wins branch.
   *
   * Returns `null` when:
   *   - `line.hasManualDiscount` is true (mirrors use-case.ts:419).
   *   - No BXGY candidate passes the gates.
   *   - The helper yields `lineDiscountCents === 0` for every eligible
   *     candidate (qty < N+M for all of them — Q9 silent skip).
   */
  private pickBestBuyXGetYPerLine(
    line: PosEvalLine,
    candidates: ReadonlyArray<Promotion>,
    input: PosEvalInput,
  ): {
    promotion: Promotion;
    lineDiscountCents: number;
    perUnitRewardCents: number;
    discountedUnitCount: number;
    getDiscountPercent: number;
  } | null {
    if (line.hasManualDiscount) return null;

    type BxgyCandidate = {
      promotion: Promotion;
      lineDiscountCents: number;
      perUnitRewardCents: number;
      discountedUnitCount: number;
      getDiscountPercent: number;
    };

    const eligible: BxgyCandidate[] = [];
    for (const promo of candidates) {
      if (promo.type !== 'BUY_X_GET_Y') continue;

      // MANUAL opt-in / veto gating — symmetric with pickBestPerLine.
      if (promo.method === 'MANUAL') {
        if (!input.optedInManualPromotionIds.includes(promo.id)) continue;
        if (input.vetoedPromotionIds.includes(promo.id)) continue;
      } else {
        if (input.vetoedPromotionIds.includes(promo.id)) continue;
      }

      if (!this.passesPromotionWideGates(promo, input)) continue;

      // BXGY requires a valid target tier on the line (Q1).
      const tier = matchTargetTier(promo.targetItems, line);
      if (tier === null) continue;

      // Price-list gate (C1 fix) — same membership predicate as PD.
      if (promo.priceLists.length > 0) {
        const globalId = line.appliedGlobalPriceListId;
        if (globalId == null) continue;
        const allowed = promo.priceLists.some(
          (pl) => pl.globalPriceListId === globalId,
        );
        if (!allowed) continue;
      }

      // Engine pre-gate on `qty >= buyQuantity` (spec.md:60-67). The
      // helper itself also handles qty < N+M → zero reward (Q9), but
      // the engine pre-gate avoids the helper call for the common
      // below-threshold case AND aligns the eligibility with spec
      // scenario :64-67.
      if (
        promo.buyQuantity == null ||
        promo.getQuantity == null ||
        promo.getDiscountPercent == null
      ) {
        continue;
      }
      if (line.quantity < promo.buyQuantity) continue;

      const reward = computeBuyXGetYReward({
        quantity: line.quantity,
        effectiveUnitPriceCents: line.effectiveUnitPriceCents,
        buyQuantity: promo.buyQuantity,
        getQuantity: promo.getQuantity,
        getDiscountPercent: promo.getDiscountPercent,
      });
      if (reward.lineDiscountCents <= 0) continue;

      eligible.push({
        promotion: promo,
        lineDiscountCents: reward.lineDiscountCents,
        perUnitRewardCents: reward.perUnitRewardCents,
        discountedUnitCount: reward.discountedUnitCount,
        // Narrowed non-null by the pre-gate above (promo.getDiscountPercent != null).
        getDiscountPercent: promo.getDiscountPercent,
      });
    }

    if (eligible.length === 0) return null;

    // Per-line best-wins: max line-total saving, ties → lowest id.
    let best: BxgyCandidate | null = null;
    for (const c of eligible) {
      if (
        best === null ||
        c.lineDiscountCents > best.lineDiscountCents ||
        (c.lineDiscountCents === best.lineDiscountCents &&
          c.promotion.id < best.promotion.id)
      ) {
        best = c;
      }
    }
    return best;
  }

  /**
   * WU4 — Per-line ADVANCED pass with cross-type TOTAL-saving best-wins.
   *
   * The first cross-line pass: BUY-side matches are aggregated across
   * the whole draft (D1), reward groups = floor(totalBuyMatchedQty /
   * buyQuantity) (D2), and the resulting reward units are allocated
   * across GET-side candidate lines sorted by `itemId` asc (spec
   * resolution — deterministic allocation; cheapest-first deferred).
   *
   * For each GET-side line that receives reward units, the existing
   * line result (PD or BXGY) is REPLACED by a discriminated
   * `kind:'advanced'` result carrying the per-line reward `R =
   * lineDiscountCents`. The comparator extends the BXGY 2-way rule
   * to a 3-way cross-type max on `lineTotalSavingCents`:
   *
   *   pdTotalCents      = existingPd.per-unit * line.quantity
   *   bxgyTotalCents    = existingBXGY.lineDiscountCents
   *   advancedTotalCents = advancedWinner.lineDiscountCents
   *
   * ADVANCED wins IFF advancedTotalCents > max(pdTotalCents, bxgyTotalCents)
   *   OR (tie && advancedId < best-existing-id).
   *
   * Invariants:
   *   - AUTOMATIC only: MANUAL ADVANCED is silently skipped (D6) — the
   *     gate at `isSupportedEngineType` admits only AUTOMATIC by
   *     construction (MANUAL ADVANCED is never considered). The
   *     manual surface / availableManualPromotions is NOT extended.
   *   - `hasManualDiscount` short-circuit: AUTO ADVANCED skips a line
   *     with a seller free-form discount — mirrors `pickBestPerLine`.
   *   - BUY side must aggregate >= buyQuantity to trigger any reward
   *     (D2); otherwise no result.
   *   - At least one GET-side line must exist (D4 degenerate-cart
   *     rule, S4 spec scenario) — otherwise no result.
   *   - Intake rejects same-entity BUY/GET (D7) — engine sees only
   *     disjoint target lists, so no cart line matches both sides.
   *     The engine itself ALSO enforces a BUY/GET partition (a line
   *     is BUY-side or GET-side, never both) to close the cross-
   *     entity overlap case the intake check cannot see — see the
   *     `buyMatchedItemIds` set inside this method.
   *
   * Mutates `lineResults` in place (replaces by itemId on ADVANCED win).
   */
  private evaluateAdvancedPass(
    lines: ReadonlyArray<PosEvalLine>,
    candidates: ReadonlyArray<Promotion>,
    input: PosEvalInput,
    lineResults: PosEvalLineResult[],
  ): void {
    for (const promo of candidates) {
      if (promo.type !== 'ADVANCED') continue;
      // D6 — AUTOMATIC only. MANUAL ADVANCED is silently skipped
      // (no manual surface for ADVANCED in this slice). The gate
      // below also filters MANUAL via veto list (symmetric with the
      // other branches), but the explicit check pins D6 semantics.
      if (promo.method !== 'AUTOMATIC') continue;
      // Veto set (symmetric with the other per-line branches): AUTO
      // ADVANCED is excluded when the seller vetoed this promo id.
      if (input.vetoedPromotionIds.includes(promo.id)) continue;
      // Promotion-wide gates — date window, daysOfWeek, customerScope,
      // supported engine type (null target types rejected).
      // Spec.md:43-55 — null or unsupported buy/get target types
      // silently skip the candidate.
      if (!this.passesPromotionWideGates(promo, input)) continue;
      // Price-list eligibility is checked separately on both BUY and GET lines.
      if (
        promo.buyQuantity == null ||
        promo.getQuantity == null ||
        promo.getDiscountPercent == null
      ) {
        continue;
      }

      // D1 — aggregated BUY-side quantity across the draft.
      // We also track WHICH lines contributed to the BUY aggregate so
      // the engine can partition them out of the GET candidate pool —
      // see the D7 cross-entity guard below.
      let totalBuyMatchedQty = 0;
      const buyMatchedItemIds = new Set<string>();
      for (const line of lines) {
        if (line.hasManualDiscount) continue;
        // bulk-selling / T2 (S8) — quantity-based rewards skip by-weight lines.
        if (isScaledLine(line)) continue;
        if (!matchesPriceList(promo, line)) continue;
        if (matchTargetTier(promo.targetItems, line, 'BUY') === null) continue;
        totalBuyMatchedQty += line.quantity;
        buyMatchedItemIds.add(line.itemId);
      }

      // D2 — per-group reward repeatability.
      const rewardGroupCount = Math.floor(
        totalBuyMatchedQty / promo.buyQuantity,
      );
      if (rewardGroupCount === 0) continue;

      // S4 — degenerate-cart guard. If no line matches a GET-side
      // target, the helper has nothing to allocate. Skip.
      //
      // D7 cross-entity guard (4R-review) — the BUY-side aggregation
      // above captures a SET of BUY-matching line ids; a cart line that
      // already satisfied the BUY side MUST NOT also be a GET candidate
      // (partition: a line is BUY-side OR GET-side, never both). Without
      // this, a cross-entity overlap like BUY=PRODUCTS:P +
      // GET=CATEGORIES:C with P ∈ C would double-benefit the same line
      // (counted in `totalBuyMatchedQty` AND rewarded on the GET pool).
      // The intake-side `assertAdvancedSideTargets` disjoint check
      // (promotions.service.ts:642) only catches EXACT same-(targetType,
      // targetId) overlap; this engine-level partition closes the
      // cross-entity case that the intake check cannot see. Lines that
      // do NOT match BUY are free GET candidates (they neither paid for
      // the reward nor received it from another source).
      const getCandidateLines: Array<{
        itemId: string;
        effectiveUnitPriceCents: number;
        quantity: number;
      }> = [];
      for (const line of lines) {
        if (line.hasManualDiscount) continue;
        if (isScaledLine(line)) continue;
        if (!matchesPriceList(promo, line)) continue;
        if (matchTargetTier(promo.targetItems, line, 'GET') === null) continue;
        // D7 partition: BUY-side lines cannot also be GET-side.
        if (buyMatchedItemIds.has(line.itemId)) continue;
        getCandidateLines.push({
          itemId: line.itemId,
          effectiveUnitPriceCents: line.effectiveUnitPriceCents,
          quantity: line.quantity,
        });
      }
      if (getCandidateLines.length === 0) continue;

      // Pure helper (mirrors computeBuyXGetYReward but multi-GET-line).
      const { rewards } = computeAdvancedReward({
        totalBuyMatchedQty,
        buyQuantity: promo.buyQuantity,
        getQuantity: promo.getQuantity,
        getDiscountPercent: promo.getDiscountPercent,
        getCandidateLines,
      });

      // Apply each reward to its line via the 3-way cross-type
      // comparator. Replaces the existing PD / BXGY result on win.
      for (const reward of rewards) {
        // D3 / 4R-review — zero-saving ADVANCED rewards are skipped. The
        // BXGY collector at use-case.ts:1177 already has this guard
        // (`if (reward.lineDiscountCents <= 0) continue`); mirror it on
        // the ADVANCED loop. Without this skip, a sub-cent per-unit GET
        // reward (e.g. 1c unit at 1% → perUnit=0, line=0) emits a 0-
        // saving `kind:'advanced'` result. The comparator sees 0 > 0
        // false, then the tie+lower-id path lets it WIN (replacing any
        // prior null/equal result), and the downstream sales.service
        // routing calls `applyBuyXGetYReward` with R=0 → throws
        // `BXGY_REWARD_INVALID` and 500's the POS add-item.
        if (reward.lineDiscountCents <= 0) continue;
        const targetLine = lines.find((l) => l.itemId === reward.itemId);
        if (!targetLine) continue;

        const existingIndex = lineResults.findIndex(
          (r) => r.itemId === reward.itemId,
        );
        const existing = existingIndex >= 0 ? lineResults[existingIndex] : null;
        const existingTotal = this.existingLineResultTotalCents(
          targetLine,
          existing,
        );

        // Cross-type 3-way comparator. ADVANCED wins iff its line-total
        // saving > the best existing line-total saving, OR a tie
        // resolved by lowest promotionId.
        const advancedWins =
          reward.lineDiscountCents > existingTotal ||
          (reward.lineDiscountCents === existingTotal &&
            (existing === null
              ? true
              : promo.id < (existing as { promotionId: string }).promotionId));

        if (!advancedWins) continue;

        const advancedResult: PosEvalLineResult = {
          kind: 'advanced',
          itemId: reward.itemId,
          promotionId: promo.id,
          discountTitle: promo.title,
          lineDiscountCents: reward.lineDiscountCents,
          perUnitRewardCents: reward.perUnitRewardCents,
          discountedUnitCount: reward.discountedUnitCount,
          getDiscountPercent: promo.getDiscountPercent,
        };

        if (existingIndex >= 0) {
          lineResults[existingIndex] = advancedResult;
        } else {
          lineResults.push(advancedResult);
        }
      }
    }
  }

  /**
   * WU4 helper — return the line-total saving cents for the existing
   * line result, used by the ADVANCED 3-way comparator. Mirrors the
   * shape `pickBestBuyXGetYPerLine` produces for the existing PD
   * result (per-unit × qty) and `computeAppliedDiscountCents`
   * already produces for the BXGY shape (whole-line). Falls back to
   * `existingTotal = 0` when no prior result is present.
   */
  private existingLineResultTotalCents(
    line: PosEvalLine,
    existing: PosEvalLineResult | null,
  ): number {
    if (existing === null) return 0;
    if (
      existing.kind === 'buy-x-get-y' ||
      existing.kind === 'advanced' ||
      existing.kind === 'capped'
    ) {
      // Whole-line reward — no multiplication needed.
      return existing.lineDiscountCents;
    }
    // Per-unit PD result. bulk-selling / T2 — scaled on by-weight lines.
    return (
      lineAmountCents(line, line.effectiveUnitPriceCents) -
      lineAmountCents(
        line,
        line.effectiveUnitPriceCents -
          this.computeAppliedDiscountCents(line, existing),
      )
    );
  }

  /**
   * Compute the discount the entity-side `applyDiscount` would produce
   * given the emitted result: PER-UNIT for PRODUCT_DISCOUNT, whole-line
   * for BXGY / ADVANCED. Callers needing whole-line cents (e.g. the
   * ORDER_DISCOUNT post-line subtotal) go through
   * `existingLineResultTotalCents`, which multiplies the per-unit case
   * by quantity. Matches the math used in `pickBestPerLine`.
   *
   * WU3 (buy-x-get-y) — discriminated `PosEvalLineResult`: when the
   * winning result is BXGY (kind === 'buy-x-get-y'), the LINE-TOTAL
   * reward `R = lineDiscountCents` is returned verbatim. The BXGY
   * path bypasses `SaleItem.applyDiscount` entirely (its 1..99%
   * clamp and the `baseline − discount >= 1` invariant are NOT on
   * the BXGY path), so we MUST return the whole-line number here
   * (NOT per-unit × qty) — design.md Decision 1 + Decision 3.
   */
  private computeAppliedDiscountCents(
    line: PosEvalLine,
    result: PosEvalLineResult,
  ): number {
    if (
      result.kind === 'buy-x-get-y' ||
      result.kind === 'advanced' ||
      result.kind === 'capped'
    ) {
      // BXGY / ADVANCED: `lineDiscountCents` IS the per-line total reward R.
      // audit-fixes D18 — a capped discount too (only its discounted units).
      // Both discriminated shapes share the same line-total reward
      // shape (design.md Decision 1 + WU2). The wire `rewardKind`
      // discriminator ('buy_x_get_y' vs 'advanced') is added in
      // Slice 2 (WU5) — this engine stage is shape-agnostic.
      return result.lineDiscountCents;
    }
    if (result.discountType === 'percentage') {
      // Same clamp + Math.round as the ranking path.
      const percent = clampPercentageToSafeRange(result.discountValue);
      return Math.round((line.effectiveUnitPriceCents * percent) / 100);
    }
    // FIXED amount — capped at baseline.
    return Math.min(result.discountValue, line.effectiveUnitPriceCents);
  }
}
