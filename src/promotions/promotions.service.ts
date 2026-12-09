/**
 * PromotionsService - Application layer (Use Cases).
 *
 * Orchestrates domain logic and infrastructure for the Promotion aggregate.
 * Handles: Promotion CRUD + manual end operation.
 */
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Promotion } from './domain/promotion.entity';
import { assertBotEligibilitySupported } from './domain/bot-eligibility';
import {
  normalizePromotionDateRange,
  startOfBusinessDay,
  endOfBusinessDay,
} from './domain/promotion-date-range';
import type {
  IPromotionRepository,
  PromotionFindAllQuery,
} from './domain/promotion.repository';
import { PROMOTION_REPOSITORY } from './domain/promotion.repository';
import { CreatePromotionDto } from './dto/create-promotion.dto';
import {
  CustomerScopeEnum,
  DayOfWeekEnum,
  DiscountTypeEnum,
  PromotionMethodEnum,
  PromotionTargetTypeEnum,
  PromotionTypeEnum,
} from './dto/create-promotion.dto';
import { UpdatePromotionDto } from './dto/update-promotion.dto';
import { PromotionQueryDto } from './dto/promotion-query.dto';
import {
  BatchDeleteValidationError,
  EntityNotFoundError,
  InvalidArgumentError,
} from '../shared/domain/domain-error';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type {
  CreatePromotionParams,
  CustomerScope,
  DayOfWeek,
  DiscountType,
  PromotionMethod,
  PromotionTargetItemData,
  PromotionTargetType,
  PromotionType,
  TargetSide,
} from './domain/promotion.entity';
import {
  BatchDeletableService,
  ValidationResult,
} from '../shared/batch-delete/batch-delete.types';

/**
 * bulk-selling L4 — spreads `{ presentationId }` only for a pack target, so a
 * whole-product / entity target keeps its exact previous shape.
 */
function presentationKey(presentationId: string | null | undefined): {
  presentationId?: string;
} {
  return presentationId ? { presentationId } : {};
}

@Injectable()
export class PromotionsService extends BatchDeletableService {
  /**
   * Business timezone for promotion date-range normalization.
   *
   * Configured via the `PROMOTIONS_BUSINESS_TIMEZONE` env var. Default
   * `America/Mexico_City` matches the production tenant location; the
   * variable exists so a tenant in a different zone can shift the
   * window without code changes. The helper validates the zone is a
   * known IANA name at first use, so a typo fails loudly at boot.
   */
  private readonly businessTimezone: string;

  constructor(
    @Inject(PROMOTION_REPOSITORY)
    private readonly repo: IPromotionRepository,
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    configService: ConfigService,
  ) {
    super();
    this.businessTimezone = configService.get<string>(
      'PROMOTIONS_BUSINESS_TIMEZONE',
      'America/Mexico_City',
    );
  }

  // ==================== Create ====================

  async create(dto: CreatePromotionDto) {
    if (dto.botEligible) {
      assertBotEligibilitySupported({ ...dto, priceLists: dto.priceListIds });
    }
    // ── Validate type cannot be changed (already enforced by entity, but guard early) ──

    // ── Validate referenced target IDs ──
    const targetItems = await this.resolveTargetItems(dto);

    // ── Validate customers (only for SPECIFIC scope) ──
    const customers = await this.resolveCustomers(dto);

    // ── Validate price lists ──
    const priceLists = await this.resolvePriceLists(dto);

    // ── Normalize date range to business-day boundaries in the
    //    configured timezone. The frontend serializes date-only picks
    //    as UTC-midnight; storing that instant verbatim makes the
    //    effective-status comparison drift by the business-tz offset
    //    (see `promotion-date-range.ts` for the full contract). ──
    const normalizedDates = normalizePromotionDateRange(
      {
        startDate: dto.startDate ? new Date(dto.startDate) : null,
        endDate: dto.endDate ? new Date(dto.endDate) : null,
      },
      this.businessTimezone,
    );

    // ── Build domain entity (entity validates type-specific rules) ──
    const promotion = Promotion.create({
      id: crypto.randomUUID(),
      title: dto.title,
      type: dto.type as PromotionType,
      method: dto.method as PromotionMethod,
      botEligible: dto.botEligible ?? false,
      startDate: normalizedDates.startDate,
      endDate: normalizedDates.endDate,
      customerScope: dto.customerScope as CustomerScope,
      discountType: dto.discountType as DiscountType,
      discountValue: dto.discountValue ?? null,
      minPurchaseAmountCents: dto.minPurchaseAmountCents ?? null,
      appliesTo: dto.appliesTo as PromotionTargetType,
      buyQuantity: dto.buyQuantity ?? null,
      getQuantity: dto.getQuantity ?? null,
      getDiscountPercent: dto.getDiscountPercent ?? null,
      buyTargetType: dto.buyTargetType as PromotionTargetType,
      getTargetType: dto.getTargetType as PromotionTargetType,
      // Optional capacity: omitted/null = unlimited for every type.
      maxProductUnits: dto.maxProductUnits ?? null,
    });

    // ── Attach relations ──
    promotion.targetItems = targetItems;
    this.assertBuyXGetYTargeted(
      promotion.type,
      promotion.appliesTo,
      promotion.targetItems,
    );
    await this.assertPresentationTargets(promotion.type, promotion.targetItems);
    await this.assertNoBulkBuyXGetYTargets(
      promotion.type,
      promotion.targetItems,
    );
    this.assertAdvancedSideTargets(promotion.type, {
      buyTargetType: promotion.buyTargetType,
      getTargetType: promotion.getTargetType,
      targetItems: promotion.targetItems,
    });
    promotion.customers = customers;
    promotion.priceLists = priceLists;
    promotion.daysOfWeek = (dto.daysOfWeek ?? []).map((day) => ({
      id: crypto.randomUUID(),
      day: day as DayOfWeek,
    }));

    // Same public shape as update/find; response sanitizes private keys.
    const saved = await this.repo.save(promotion);
    const response = saved.toResponse();
    await this.enrichVariantTargetItems([response]);
    await this.enrichPresentationTargetItems([response]);
    return response;
  }

  // ==================== FindAll ====================

  async findAll(query: PromotionQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const repoQuery: PromotionFindAllQuery = {
      page,
      limit,
      type: query.type,
      status: query.status,
      method: query.method,
      customerScope: query.customerScope,
      search: query.search,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
    };

    const { data, total } = await this.repo.findAll(repoQuery);
    const now = new Date();

    const responses = data.map((p) => p.toResponse(now));
    await this.enrichVariantTargetItems(responses);
    await this.enrichPresentationTargetItems(responses);

    return {
      data: responses,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // ==================== FindOne ====================

  async findOne(id: string) {
    const promotion = await this.repo.findById(id);
    if (!promotion) throw new EntityNotFoundError('Promotion', id);
    const response = promotion.toResponse();
    await this.enrichVariantTargetItems([response]);
    await this.enrichPresentationTargetItems([response]);
    return response;
  }

  // ==================== Update ====================

  async update(id: string, dto: UpdatePromotionDto) {
    const existing = await this.repo.findById(id);
    if (!existing) throw new EntityNotFoundError('Promotion', id);

    // Type cannot be changed after creation
    if (Object.hasOwn(dto, 'type')) {
      throw new InvalidArgumentError(
        'Cannot change promotion type after creation',
        'INVALID_FIELD_CHANGE',
      );
    }

    // Build merged scalar payload and force full re-validation through entity.create()
    const mergedForValidation = this.buildMergedValidationParams(existing, dto);
    Promotion.create(mergedForValidation);

    const targetInput = this.buildTargetResolutionInput(existing, dto);
    const targetItems = await this.resolveTargetItems(targetInput);
    this.assertBuyXGetYTargeted(
      existing.type,
      mergedForValidation.appliesTo ?? null,
      targetItems,
    );
    // bulk-selling L4 — a pack already targeted may stay after archiving.
    await this.assertPresentationTargets(
      existing.type,
      targetItems,
      new Set(
        existing.targetItems
          .map((item) => item.presentationId)
          .filter((id): id is string => id !== undefined),
      ),
    );
    await this.assertNoBulkBuyXGetYTargets(existing.type, targetItems);

    existing.botEligible = mergedForValidation.botEligible ?? false;
    existing.title = mergedForValidation.title;
    existing.startDate = mergedForValidation.startDate ?? null;
    existing.endDate = mergedForValidation.endDate ?? null;
    existing.customerScope = mergedForValidation.customerScope ?? 'ALL';
    existing.discountType = mergedForValidation.discountType ?? null;
    existing.discountValue = mergedForValidation.discountValue ?? null;
    existing.minPurchaseAmountCents =
      mergedForValidation.minPurchaseAmountCents ?? null;
    existing.appliesTo = mergedForValidation.appliesTo ?? null;
    existing.buyQuantity = mergedForValidation.buyQuantity ?? null;
    existing.getQuantity = mergedForValidation.getQuantity ?? null;
    existing.getDiscountPercent =
      mergedForValidation.getDiscountPercent ?? null;
    existing.buyTargetType = mergedForValidation.buyTargetType ?? null;
    existing.getTargetType = mergedForValidation.getTargetType ?? null;
    // Cap: undefined preserves, null removes, a number replaces; the
    // mutator re-validates against persisted consumed and never touches it.
    existing.updateMaxProductUnits(mergedForValidation.maxProductUnits ?? null);
    existing.targetItems = targetItems;
    this.assertAdvancedSideTargets(existing.type, {
      buyTargetType: existing.buyTargetType,
      getTargetType: existing.getTargetType,
      targetItems: existing.targetItems,
    });

    if (dto.customerIds !== undefined) {
      existing.customers = await this.resolveCustomers({
        ...targetInput,
        customerIds: dto.customerIds,
      });
    }
    if (dto.priceListIds !== undefined) {
      existing.priceLists = await this.resolvePriceLists({
        ...targetInput,
        priceListIds: dto.priceListIds,
      });
    }
    if (dto.daysOfWeek !== undefined) {
      existing.daysOfWeek = (dto.daysOfWeek ?? []).map((day) => ({
        id: crypto.randomUUID(),
        day: day as DayOfWeek,
      }));
    }

    // Recompute the persisted `status` from the (possibly new) date window.
    // Honours `manuallyEnded` as a permanent override, so a manually-ended
    // promotion stays ENDED across title-only edits, and a promotion whose
    // dates just moved back inside the window flips ACTIVE again.
    existing.recomputeStatus();

    existing.updatedAt = new Date();
    const saved = await this.repo.save(existing);
    const response = saved.toResponse();
    await this.enrichPresentationTargetItems([response]);
    return response;
  }

  // ==================== Remove ====================

  async remove(id: string): Promise<void> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new EntityNotFoundError('Promotion', id);
    await this.repo.delete(id);
  }

  // ==================== EndPromotion ====================

  async endPromotion(id: string) {
    const promotion = await this.repo.findById(id);
    if (!promotion) throw new EntityNotFoundError('Promotion', id);

    // call entity.end() to compute the endDate
    promotion.end();

    await this.repo.updateStatus(id, 'ENDED', promotion.endDate);

    // Re-fetch to return fresh data
    const updated = await this.repo.findById(id);
    if (!updated) throw new EntityNotFoundError('Promotion', id);
    return updated.toResponse();
  }

  async activatePromotion(id: string) {
    const promotion = await this.repo.findById(id);
    if (!promotion) throw new EntityNotFoundError('Promotion', id);

    const changed = promotion.activate();
    if (changed) {
      await this.repo.updateStatus(
        id,
        promotion.status,
        promotion.endDate,
        promotion.manuallyEnded,
      );
    }

    const updated = await this.repo.findById(id);
    if (!updated) throw new EntityNotFoundError('Promotion', id);
    return updated.toResponse();
  }

  // ============================================================
  // batchActivate — inline batch-status endpoint.
  //
  // Mirrors `batchEnd()` contract: same pre-flight tenant check,
  // same all-or-nothing transaction, same error contract
  // (BATCH_DELETE_NOT_FOUND → 404 with offendingIds + reason).
  // `activate()` is idempotent — calling it on a non-manually-ended
  // promotion is a no-op.
  // ============================================================
  async batchActivate(ids: string[]): Promise<{ activated: number }> {
    if (ids.length === 0) return { activated: 0 };

    const tenantClient = this.tenantPrisma.getClient();
    const existing = await tenantClient.promotion.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const existingIds = new Set(existing.map((row) => row.id));
    const missingIds = ids.filter((id) => !existingIds.has(id));
    if (missingIds.length > 0) {
      throw new BatchDeleteValidationError(
        missingIds,
        `Promotion(s) not found in this tenant: ${missingIds.join(', ')}`,
        'BATCH_DELETE_NOT_FOUND',
      );
    }

    return this.tenantPrisma.runInTransaction(async () => {
      let activated = 0;
      for (const id of ids) {
        const promotion = await this.repo.findById(id);
        if (!promotion) throw new EntityNotFoundError('Promotion', id);
        const changed = promotion.activate();
        if (changed) {
          await this.repo.updateStatus(
            id,
            promotion.status,
            promotion.endDate,
            promotion.manuallyEnded,
          );
          activated++;
        }
      }
      return { activated };
    });
  }

  // ============================================================
  // batchEnd — inline batch-status endpoint.
  //
  // Mirrors the batchActivate contract: same pre-flight, same
  // all-or-nothing transaction. `entity.end()` is idempotent.
  // ============================================================
  async batchEnd(ids: string[]): Promise<{ ended: number }> {
    if (ids.length === 0) {
      return { ended: 0 };
    }

    // ── Pre-flight: tenant ownership for the whole batch ──
    const tenantClient = this.tenantPrisma.getClient();
    const existing = await tenantClient.promotion.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const existingIds = new Set(existing.map((row) => row.id));
    const missingIds = ids.filter((id) => !existingIds.has(id));
    if (missingIds.length > 0) {
      throw new BatchDeleteValidationError(
        missingIds,
        `Promotion(s) not found in this tenant: ${missingIds.join(', ')}`,
        'BATCH_DELETE_NOT_FOUND',
      );
    }

    // ── Apply: per-id flip inside the ambient CLS tx ──
    return this.tenantPrisma.runInTransaction(async () => {
      let ended = 0;
      for (const id of ids) {
        const promotion = await this.repo.findById(id);
        if (!promotion) {
          // Race-condition guard: a writer removed the row between
          // our pre-flight and the per-id flip. Surface as a 404.
          throw new EntityNotFoundError('Promotion', id);
        }
        // `entity.end()` is idempotent — calling it on an
        // already-ended promotion is a no-op (it preserves the
        // existing endDate and returns immediately).
        promotion.end();
        await this.repo.updateStatus(id, 'ENDED', promotion.endDate);
        ended++;
      }
      return { ended };
    });
  }

  // ==================== BatchDeletableService ====================

  /**
   * Pre-flight validation for batch deletion.
   *
   * Two checks, BOTH must pass for the orchestrator to proceed:
   *   1. Tenant ownership — every supplied id resolves to a promotion
   *      row that lives in the current tenant (tenant-scoped Prisma
   *      client via `tenantPrisma.getClient()`). Cross-tenant IDs
   *      surface as missing rows.
   *   2. Sale-reference guard — neither `SaleItem.promotionId` nor
   *      `SalePromotionApplied.promotionId` references ANY id in the
   *      batch. Even ONE reference blocks the whole batch (R12 —
   *      all-or-nothing).
   *
   * Returns `{ valid: false, offendingIds, code, reason }` on any
   * failure. The orchestrator maps that into a
   * `BatchDeleteValidationError` → 409 with offendingIds + reason
   * serialized into the response body.
   */
  async validateForBatchDeletion(ids: string[]): Promise<ValidationResult> {
    if (ids.length === 0) {
      return { valid: true };
    }
    const tenantClient = this.tenantPrisma.getClient();

    // 1. Resolve which ids actually live in this tenant. tenantId is
    //    auto-applied by the tenant middleware (see tenant-prisma.factory);
    //    we only need to project the id column.
    const existing = await tenantClient.promotion.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const existingIds = new Set(existing.map((row) => row.id));
    const missingIds = ids.filter((id) => !existingIds.has(id));

    // 2. Sale-reference guard: any row in either table referencing
    //    an id in the batch blocks the whole batch.
    const [saleItemHits, appliedHits] = await Promise.all([
      tenantClient.saleItem.findMany({
        where: { promotionId: { in: ids } },
        select: { promotionId: true },
      }),
      tenantClient.salePromotionApplied.findMany({
        where: { promotionId: { in: ids } },
        select: { promotionId: true },
      }),
    ]);

    const offending = new Set<string>();
    for (const hit of saleItemHits) {
      if (hit.promotionId !== null) offending.add(hit.promotionId);
    }
    for (const hit of appliedHits) {
      if (hit.promotionId !== null) offending.add(hit.promotionId);
    }
    for (const id of missingIds) offending.add(id);

    if (offending.size === 0) {
      return { valid: true };
    }

    const offendingList = [...offending];
    // Prioritise the FK-referenced code over the not-found code so
    // a caller that happens to send a mix of both still gets the
    // actionable error.
    const hasSaleRef = offendingList.some((id) => !missingIds.includes(id));
    const code = hasSaleRef
      ? 'PROMOTION_REFERENCED_BY_SALE'
      : 'BATCH_DELETE_NOT_FOUND';
    const reason = hasSaleRef
      ? `Promotion(s) referenced by existing sale records cannot be deleted: ${offendingList.join(', ')}`
      : `Promotion(s) not found in this tenant: ${offendingList.join(', ')}`;

    return {
      valid: false,
      offendingIds: offendingList,
      code,
      reason,
    };
  }

  /**
   * Hard-delete the supplied promotion ids inside the current ambient
   * CLS transaction. Caller MUST have already passed
   * `validateForBatchDeletion` — this method does no FK / tenant
   * validation of its own (it just runs `deleteMany` and returns the
   * Prisma row count).
   */
  async executeInTransaction(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return this.repo.deleteMany(ids);
  }

  // ==================== Private Helpers ====================

  /**
   * Read-model enrichment: stamp variant context onto VARIANTS
   * targetItems across one or more promotion response objects.
   *
   * `PromotionTargetItem.targetId` has NO FK to Variant/Product
   * (schema.prisma) — so a Prisma `include` cannot bring the parent
   * product. We do a SEPARATE, tenant-scoped batch lookup instead:
   * collect every distinct VARIANTS targetId across the whole page
   * into a single `variant.findMany` (one `IN (...)`, no N+1), build a
   * lookup map, then mutate each VARIANTS item in place, adding the
   * response-only fields `productId`, `variantName`, `productName`.
   *
   * Enrichment is keyed by `targetType === 'VARIANTS'` (any side —
   * DEFAULT/BUY/GET). Non-VARIANTS items are left untouched. A
   * targetId not present in the lookup (e.g. the variant was deleted
   * but the promotion still references it) is skipped silently — the
   * new fields stay absent and nothing throws.
   */
  private async enrichVariantTargetItems(
    responses: Array<Record<string, unknown>>,
  ): Promise<void> {
    type MutableTargetItem = PromotionTargetItemData & {
      productId?: string;
      variantName?: string;
      productName?: string;
    };

    // Collect all VARIANTS items across every response, and the set of
    // distinct variant ids to look up in one shot.
    const variantItems: MutableTargetItem[] = [];
    const variantIds = new Set<string>();

    for (const response of responses) {
      const items = response.targetItems as MutableTargetItem[] | undefined;
      if (!items?.length) continue;
      for (const item of items) {
        if (item.targetType === 'VARIANTS') {
          variantItems.push(item);
          variantIds.add(item.targetId);
        }
      }
    }

    if (variantIds.size === 0) return;

    const tenantClient = this.tenantPrisma.getClient();
    const variants = await tenantClient.variant.findMany({
      where: { id: { in: [...variantIds] } },
      select: {
        id: true,
        productId: true,
        name: true,
        product: { select: { name: true } },
      },
    });

    const byId = new Map<
      string,
      { productId: string; variantName: string; productName: string }
    >();
    for (const v of variants) {
      byId.set(v.id, {
        productId: v.productId,
        variantName: v.name,
        productName: v.product?.name ?? '',
      });
    }

    for (const item of variantItems) {
      const ctx = byId.get(item.targetId);
      if (!ctx) continue; // deleted variant still referenced — skip silently
      item.productId = ctx.productId;
      item.variantName = ctx.variantName;
      item.productName = ctx.productName;
    }
  }

  /**
   * Resolve target items from DTO.
   * - For DEFAULT side: uses dto.targetItems
   * - For BUY side: uses dto.buyTargetItems (ADVANCED)
   * - For GET side: uses dto.getTargetItems (ADVANCED)
   * Also validates that referenced IDs exist in the corresponding tables.
   */
  private async resolveTargetItems(
    dto: CreatePromotionDto,
  ): Promise<PromotionTargetItemData[]> {
    const result: PromotionTargetItemData[] = [];
    const uniqueKeys = new Set<string>();

    const pushUnique = (item: PromotionTargetItemData): void => {
      const key = `${item.side}:${item.targetType}:${item.targetId}:${
        item.presentationId ?? ''
      }`;
      if (uniqueKeys.has(key)) {
        throw new InvalidArgumentError(
          `Duplicate target mapping for ${item.side}/${item.targetType}/${item.targetId}`,
          'duplicate_target',
        );
      }
      uniqueKeys.add(key);
      result.push(item);
    };

    // DEFAULT targets (PRODUCT_DISCOUNT, BUY_X_GET_Y)
    if (dto.targetItems?.length) {
      await this.validateTargetIds(dto.targetItems);
      for (const item of dto.targetItems) {
        pushUnique({
          id: crypto.randomUUID(),
          side: 'DEFAULT' as TargetSide,
          targetType: item.targetType as PromotionTargetType,
          targetId: item.targetId,
          ...presentationKey(item.presentationId),
        });
      }
    }

    // BUY targets (ADVANCED)
    if (dto.buyTargetItems?.length) {
      const buyType = dto.buyTargetType as PromotionTargetType;
      if (buyType) {
        const items = dto.buyTargetItems.map((i) => ({
          targetType: buyType,
          targetId: i.targetId,
        }));
        await this.validateTargetIds(items);
        for (const item of dto.buyTargetItems) {
          pushUnique({
            id: crypto.randomUUID(),
            side: 'BUY' as TargetSide,
            targetType: buyType,
            targetId: item.targetId,
            ...presentationKey(item.presentationId),
          });
        }
      }
    }

    // GET targets (ADVANCED)
    if (dto.getTargetItems?.length) {
      const getType = dto.getTargetType as PromotionTargetType;
      if (getType) {
        const items = dto.getTargetItems.map((i) => ({
          targetType: getType,
          targetId: i.targetId,
        }));
        await this.validateTargetIds(items);
        for (const item of dto.getTargetItems) {
          pushUnique({
            id: crypto.randomUUID(),
            side: 'GET' as TargetSide,
            targetType: getType,
            targetId: item.targetId,
            ...presentationKey(item.presentationId),
          });
        }
      }
    }

    return result;
  }

  private buildMergedValidationParams(
    existing: Promotion,
    dto: UpdatePromotionDto,
  ): CreatePromotionParams {
    // ── Date normalization ──
    //
    // update() can change startDate/endDate, clear them with null, or
    // leave them untouched (omitted). For each branch we must
    // produce the exact value the entity will persist:
    //
    //   1. dto.startDate is omitted → keep `existing.startDate` as-is
    //      (it's already a stored business-day boundary — do NOT
    //      re-normalize it or DST rounding could shift it).
    //   2. dto.startDate === null → explicit null (clear the bound).
    //   3. dto.startDate is a string → re-normalize the new pick.
    //
    // Same three-way branch for endDate. The timezone comes from the
    // same business-tz source as create().
    const tz = this.businessTimezone;
    const mergedStartDate =
      dto.startDate === undefined
        ? existing.startDate
        : dto.startDate === null
          ? null
          : startOfBusinessDay(new Date(dto.startDate), tz);
    const mergedEndDate =
      dto.endDate === undefined
        ? existing.endDate
        : dto.endDate === null
          ? null
          : endOfBusinessDay(new Date(dto.endDate), tz);

    return {
      id: existing.id,
      title: dto.title ?? existing.title,
      type: existing.type,
      method: existing.method,
      botEligible: dto.botEligible ?? existing.botEligible,
      priceLists:
        dto.priceListIds === undefined
          ? existing.priceLists
          : (dto.priceListIds ?? []).map((globalPriceListId) => ({
              id: '',
              globalPriceListId,
            })),
      daysOfWeek:
        dto.daysOfWeek === undefined
          ? existing.daysOfWeek
          : (dto.daysOfWeek ?? []).map((day) => ({ id: '', day })),
      startDate: mergedStartDate,
      endDate: mergedEndDate,
      customerScope: (dto.customerScope ??
        existing.customerScope) as CustomerScope,
      discountType: (dto.discountType ?? existing.discountType) as DiscountType,
      discountValue:
        dto.discountValue !== undefined
          ? dto.discountValue
          : existing.discountValue,
      minPurchaseAmountCents:
        dto.minPurchaseAmountCents !== undefined
          ? dto.minPurchaseAmountCents
          : existing.minPurchaseAmountCents,
      appliesTo:
        dto.appliesTo !== undefined
          ? (dto.appliesTo as PromotionTargetType)
          : existing.appliesTo,
      buyQuantity:
        dto.buyQuantity !== undefined ? dto.buyQuantity : existing.buyQuantity,
      getQuantity:
        dto.getQuantity !== undefined ? dto.getQuantity : existing.getQuantity,
      getDiscountPercent:
        dto.getDiscountPercent !== undefined
          ? dto.getDiscountPercent
          : existing.getDiscountPercent,
      buyTargetType:
        dto.buyTargetType !== undefined
          ? (dto.buyTargetType as PromotionTargetType)
          : existing.buyTargetType,
      getTargetType:
        dto.getTargetType !== undefined
          ? (dto.getTargetType as PromotionTargetType)
          : existing.getTargetType,
      // Capacity: undefined preserves the current cap, null removes it,
      // a number replaces it; persisted consumed is always revalidated.
      maxProductUnits:
        dto.maxProductUnits !== undefined
          ? dto.maxProductUnits
          : existing.maxProductUnits,
      consumedProductUnits: existing.consumedProductUnits,
    };
  }

  private buildTargetResolutionInput(
    existing: Promotion,
    dto: UpdatePromotionDto,
  ): CreatePromotionDto {
    return {
      title: existing.title,
      type: existing.type as PromotionTypeEnum,
      method: existing.method as PromotionMethodEnum,
      appliesTo:
        dto.appliesTo !== undefined
          ? dto.appliesTo
          : ((existing.appliesTo ?? undefined) as
              | PromotionTargetTypeEnum
              | undefined),
      buyTargetType:
        dto.buyTargetType !== undefined
          ? dto.buyTargetType
          : ((existing.buyTargetType ?? undefined) as
              | PromotionTargetTypeEnum
              | undefined),
      getTargetType:
        dto.getTargetType !== undefined
          ? dto.getTargetType
          : ((existing.getTargetType ?? undefined) as
              | PromotionTargetTypeEnum
              | undefined),
      targetItems:
        dto.targetItems !== undefined
          ? dto.targetItems
          : existing.targetItems
              .filter((item) => item.side === 'DEFAULT')
              .map((item) => ({
                targetType: item.targetType as PromotionTargetTypeEnum,
                targetId: item.targetId,
                ...presentationKey(item.presentationId),
              })),
      buyTargetItems:
        dto.buyTargetItems !== undefined
          ? dto.buyTargetItems
          : existing.targetItems
              .filter((item) => item.side === 'BUY')
              .map((item) => ({
                targetId: item.targetId,
                ...presentationKey(item.presentationId),
              })),
      getTargetItems:
        dto.getTargetItems !== undefined
          ? dto.getTargetItems
          : existing.targetItems
              .filter((item) => item.side === 'GET')
              .map((item) => ({
                targetId: item.targetId,
                ...presentationKey(item.presentationId),
              })),
      customerScope: existing.customerScope as CustomerScopeEnum,
      discountType: existing.discountType as DiscountTypeEnum | undefined,
      daysOfWeek: existing.daysOfWeek.map(
        (dayItem) => dayItem.day as DayOfWeekEnum,
      ),
    };
  }

  private assertBuyXGetYTargeted(
    type: Promotion['type'],
    appliesTo: PromotionTargetType | null,
    targetItems: PromotionTargetItemData[],
  ): void {
    if (type !== 'BUY_X_GET_Y') return;

    const hasDefaultTarget = targetItems.some(
      (item) => item.side === 'DEFAULT' && item.targetType === appliesTo,
    );
    if (!appliesTo || !hasDefaultTarget) {
      throw new InvalidArgumentError(
        'BUY_X_GET_Y promotions require appliesTo and at least one matching target item',
        'INVALID_TARGET',
      );
    }
  }

  /**
   * bulk-selling / T2 (S8) — «lleva X paga Y» cannot target a bulk product
   * (its quantities are grams): a PRODUCTS / VARIANTS target of a product
   * sold in bulk → 400 PROMOTION_BULK_NOT_SUPPORTED. Category / brand
   * targets stay valid; the engine skips by-weight lines for BUY_X_GET_Y.
   * L4 (owner 2026-12-09, 9b-b) — a PRODUCTS target WITH a `presentationId`
   * (a pack, counted as pieces) is allowed: only the targets that could be
   * met by weight / amount are refused.
   */
  private async assertNoBulkBuyXGetYTargets(
    type: Promotion['type'],
    targetItems: PromotionTargetItemData[],
  ): Promise<void> {
    if (type !== 'BUY_X_GET_Y') return;
    const productIds = targetItems
      .filter(
        (item) =>
          item.targetType === 'PRODUCTS' && item.presentationId === undefined,
      )
      .map((item) => item.targetId);
    const variantIds = targetItems
      .filter((item) => item.targetType === 'VARIANTS')
      .map((item) => item.targetId);
    if (productIds.length === 0 && variantIds.length === 0) return;
    // Tenant-scoped client (same as `validateTargetIds`).
    const db = this.tenantPrisma.getClient();
    const products =
      productIds.length > 0
        ? await db.product.findMany({
            where: { id: { in: [...new Set(productIds)] } },
            select: { id: true, soldInBulk: true },
          })
        : [];
    const variants =
      variantIds.length > 0
        ? await db.variant.findMany({
            where: { id: { in: [...new Set(variantIds)] } },
            select: { id: true, product: { select: { soldInBulk: true } } },
          })
        : [];
    const bulk =
      products.some((row) => row.soldInBulk === true) ||
      variants.some((row) => row.product?.soldInBulk === true);
    if (bulk) {
      throw new InvalidArgumentError(
        'BUY_X_GET_Y promotions cannot target products sold in bulk',
        'PROMOTION_BULK_NOT_SUPPORTED',
      );
    }
  }

  /**
   * bulk-selling L4 (owner 2026-12-09, 9b-b) — a pack target
   * (`presentationId`) is valid only on a BUY_X_GET_Y / ADVANCED promotion,
   * with target type PRODUCTS and `targetId` = the presentation's product,
   * for an active presentation of this branch (one already on the promotion
   * may stay after being archived). Anything else → 400
   * PROMOTION_PRESENTATION_TARGET_INVALID.
   */
  private async assertPresentationTargets(
    type: Promotion['type'],
    targetItems: PromotionTargetItemData[],
    keptPresentationIds: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const packs = targetItems.filter(
      (item): item is PromotionTargetItemData & { presentationId: string } =>
        item.presentationId !== undefined,
    );
    if (packs.length === 0) return;
    const invalid = (message: string): never => {
      throw new InvalidArgumentError(
        message,
        'PROMOTION_PRESENTATION_TARGET_INVALID',
      );
    };
    if (type !== 'BUY_X_GET_Y' && type !== 'ADVANCED') {
      invalid(
        'Only BUY_X_GET_Y and ADVANCED promotions can target a presentation',
      );
    }
    if (packs.some((item) => item.targetType !== 'PRODUCTS')) {
      invalid('A presentation target needs target type PRODUCTS');
    }
    // Tenant-scoped client (same as `validateTargetIds`).
    const rows = await this.tenantPrisma.getClient().bulkPresentation.findMany({
      where: { id: { in: [...new Set(packs.map((p) => p.presentationId))] } },
      select: { id: true, productId: true, archivedAt: true },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const item of packs) {
      const row = byId.get(item.presentationId);
      if (!row || row.productId !== item.targetId) {
        invalid(
          `Presentation '${item.presentationId}' is not a presentation of product '${item.targetId}'`,
        );
      }
      if (
        row!.archivedAt !== null &&
        !keptPresentationIds.has(item.presentationId)
      ) {
        invalid(`Presentation '${item.presentationId}' is archived`);
      }
    }
  }

  /**
   * bulk-selling L4 — read-model enrichment of pack targets: stamps
   * `presentationName`, `baseQuantity` and `productName` (response only, one
   * batch query). A missing row is skipped silently.
   */
  private async enrichPresentationTargetItems(
    responses: Array<Record<string, unknown>>,
  ): Promise<void> {
    type MutableTargetItem = PromotionTargetItemData & {
      presentationName?: string;
      baseQuantity?: number;
      productName?: string;
    };
    const items: MutableTargetItem[] = [];
    for (const response of responses) {
      const targets = response.targetItems as MutableTargetItem[] | undefined;
      for (const item of targets ?? []) {
        if (item.presentationId) items.push(item);
      }
    }
    if (items.length === 0) return;
    const rows = await this.tenantPrisma.getClient().bulkPresentation.findMany({
      where: { id: { in: [...new Set(items.map((i) => i.presentationId!))] } },
      select: {
        id: true,
        name: true,
        baseQuantity: true,
        product: { select: { name: true } },
      },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const item of items) {
      const row = byId.get(item.presentationId!);
      if (!row) continue;
      item.presentationName = row.name;
      item.baseQuantity = row.baseQuantity;
      item.productName = row.product?.name ?? '';
    }
  }

  private assertAdvancedSideTargets(
    type: Promotion['type'],
    params: {
      buyTargetType: PromotionTargetType | null;
      getTargetType: PromotionTargetType | null;
      targetItems: PromotionTargetItemData[];
    },
  ): void {
    if (type !== 'ADVANCED') return;

    if (params.buyTargetType) {
      const hasBuyTargets = params.targetItems.some(
        (item) =>
          item.side === 'BUY' && item.targetType === params.buyTargetType,
      );
      if (!hasBuyTargets) {
        throw new InvalidArgumentError(
          'ADVANCED promotions require buyTargetItems when buyTargetType is specified',
          'advanced_missing_targets',
        );
      }
    }

    if (params.getTargetType) {
      const hasGetTargets = params.targetItems.some(
        (item) =>
          item.side === 'GET' && item.targetType === params.getTargetType,
      );
      if (!hasGetTargets) {
        throw new InvalidArgumentError(
          'ADVANCED promotions require getTargetItems when getTargetType is specified',
          'advanced_missing_targets',
        );
      }
    }

    // WU8 (advanced-promotion-type, D7) — BUY-side and GET-side target
    // entities MUST be disjoint. The engine never receives a
    // same-entity ADVANCED promotion because it has no overlap/
    // partition logic. Reject at intake (create AND update) with
    // `advanced_overlapping_targets` so the wire guarantee holds by
    // construction. Disjoint is per-(targetType, targetId): the same
    // id on different targetTypes (PRODUCTS vs BRANDS) is fine; the
    // same id on the same targetType on both sides is not.
    //
    // bulk-selling L4 — two DIFFERENT packs of one product are disjoint; a
    // whole-product target overlaps every pack of that product.
    const buyItems = params.targetItems.filter((item) => item.side === 'BUY');
    for (const item of params.targetItems) {
      if (item.side === 'GET') {
        const overlaps = buyItems.some(
          (buy) =>
            buy.targetType === item.targetType &&
            buy.targetId === item.targetId &&
            (buy.presentationId === undefined ||
              item.presentationId === undefined ||
              buy.presentationId === item.presentationId),
        );
        if (overlaps) {
          throw new InvalidArgumentError(
            `ADVANCED promotions require disjoint BUY/GET target entities (${item.targetType} '${item.targetId}' appears on both sides)`,
            'advanced_overlapping_targets',
          );
        }
      }
    }
  }

  /**
   * Validate that all targetIds exist in their respective tables.
   * Throws InvalidArgumentError if any ID is not found.
   */
  private async validateTargetIds(
    items: Array<{ targetType: string; targetId: string }>,
  ): Promise<void> {
    const tenantClient = this.tenantPrisma.getClient();
    const byType: Record<string, string[]> = {};
    for (const item of items) {
      byType[item.targetType] = byType[item.targetType] ?? [];
      byType[item.targetType].push(item.targetId);
    }

    for (const [targetType, ids] of Object.entries(byType)) {
      const uniqueIds = [...new Set(ids)];
      let found: Array<{ id: string }>;

      switch (targetType) {
        case 'CATEGORIES':
          found = await this.prisma.category.findMany({
            where: { id: { in: uniqueIds } },
            select: { id: true },
          });
          break;
        case 'BRANDS':
          found = await this.prisma.brand.findMany({
            where: { id: { in: uniqueIds } },
            select: { id: true },
          });
          break;
        case 'PRODUCTS':
          found = await tenantClient.product.findMany({
            where: { id: { in: uniqueIds } },
            select: { id: true },
          });
          break;
        case 'VARIANTS':
          // Tenant-scoped — symmetric with the PRODUCTS branch. Variants
          // are tenant-scoped (`Variant.tenantId`, schema.prisma:~456), so
          // a cross-tenant variant id is filtered out by the tenant
          // middleware and surfaces here as a not-found row.
          found = await tenantClient.variant.findMany({
            where: { id: { in: uniqueIds } },
            select: { id: true },
          });
          break;
        default:
          found = [];
      }

      const foundIds = new Set(found.map((r) => r.id));
      const missing = uniqueIds.find((id) => !foundIds.has(id));
      if (missing) {
        const entityName =
          targetType === 'CATEGORIES'
            ? 'Category'
            : targetType === 'BRANDS'
              ? 'Brand'
              : targetType === 'VARIANTS'
                ? 'Variant'
                : 'Product';
        throw new InvalidArgumentError(
          `${entityName} with id '${missing}' not found`,
          'INVALID_TARGET',
        );
      }
    }
  }

  /**
   * Resolve customer associations.
   * If customerScope is SPECIFIC and customerIds are provided,
   * validates and builds the PromotionCustomer list.
   */
  private async resolveCustomers(
    dto: CreatePromotionDto,
  ): Promise<Array<{ id: string; customerId: string }>> {
    if (!dto.customerIds?.length) return [];

    const tenantClient = this.tenantPrisma.getClient();
    const uniqueIds = [...new Set(dto.customerIds)];
    const found = await tenantClient.customer.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true },
    });

    const foundIds = new Set(found.map((r) => r.id));
    const missing = uniqueIds.find((id) => !foundIds.has(id));
    if (missing) {
      throw new InvalidArgumentError(
        `Customer with id '${missing}' not found`,
        'INVALID_TARGET',
      );
    }

    return uniqueIds.map((customerId) => ({
      id: crypto.randomUUID(),
      customerId,
    }));
  }

  /**
   * Resolve price list associations.
   */
  private async resolvePriceLists(
    dto: CreatePromotionDto,
  ): Promise<Array<{ id: string; globalPriceListId: string }>> {
    if (!dto.priceListIds?.length) return [];

    const tenantClient = this.tenantPrisma.getClient();
    const uniqueIds = [...new Set(dto.priceListIds)];
    const found = await tenantClient.globalPriceList.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true },
    });

    const foundIds = new Set(found.map((r) => r.id));
    const missing = uniqueIds.find((id) => !foundIds.has(id));
    if (missing) {
      throw new InvalidArgumentError(
        `PriceList with id '${missing}' not found`,
        'INVALID_TARGET',
      );
    }

    return uniqueIds.map((globalPriceListId) => ({
      id: crypto.randomUUID(),
      globalPriceListId,
    }));
  }
}
