/**
 * QuotationsService — Application layer (Use Cases) for the Quotations
 * bounded context.
 *
 * WU3 — Items + promotions + price override + expiry + cancel + engine
 * widening (context='QUOTATION'). The recompute pipeline is now wired:
 *   clear (PROMO discounts) → reprice (non-sticky lines, via ProductsService)
 *   → eval (engine, context='QUOTATION') → apply (per-line discount).
 *
 * The dependency surface here:
 *   - `IQuotationRepository`                  — domain port (DI token).
 *   - `TenantPrismaService`                   — tenant-scoped Prisma client
 *                                              for catalog lookups
 *                                              (Customer, GlobalPriceList).
 *   - `ProductsService`                       — price-list resolution
 *                                              (`batchResolvePriceMap`,
 *                                              `getProductInfoForSale`)
 *                                              and `resolvePriceListGlobalIds`
 *                                              for the engine's C1 fix.
 *   - `IPosEvaluatePromotionsUseCase`         — engine port. The service
 *                                              passes `context: 'QUOTATION'`
 *                                              on every recompute (the only
 *                                              new write that sets the
 *                                              context explicitly).
 *
 * The recompute pipeline mirrors `SalesService.recomputePricingAndPromotions`
 * exactly (clear → reprice → eval → apply) — see sales.service.ts:484 for
 * the full design contract. The eval call passes `context: 'QUOTATION'`
 * (treated like the POS by the engine).
 *
 * audit-fixes D16 / COT-02 («Que las apliquen igual que la caja») — every
 * engine result is applied like the POS applies it: per-unit discounts,
 * BUY_X_GET_Y / ADVANCED whole-line rewards and the ORDER_DISCOUNT
 * snapshot; D18 / COT-13 — a promotion short of capacity applies to the
 * units left (whole-line `CAPPED_DISCOUNT`) with a notice.
 */
import {
  gramsForRequestedAmount,
  resolveLineQuantity,
} from '../../products/bulk/bulk-line-input';
import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { render } from '@react-email/components';

import { Quotation } from '../domain/quotation.entity';
import {
  type AssignCustomerInput,
  type CreateQuotationInput,
  type QuotationFindAllInput,
  type QuotationListResult,
  type SetPriceListInput,
  QUOTATION_REPOSITORY,
  IQuotationRepository,
} from '../domain/quotation.repository';
import {
  QuotationCustomerHasNoEmailError,
  QuotationHasNoItemsError,
  QuotationNotDraftError,
  QuotationNotFoundError,
  QuotationSellerNotFoundError,
} from '../domain/quotation.errors';
import {
  EntityNotFoundError,
  BusinessRuleViolationError,
} from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type {
  QuotationLinkedSaleStatus,
  QuotationResponseDto,
} from '../dto/quotation-response.dto';
import type { AssignSellerDto } from '../dto/assign-seller.dto';
import { ProductsService } from '../../products/products.service';
import type {
  IPosEvaluatePromotionsUseCase,
  PosEvalInput,
  PosEvalLineResult,
} from '../../promotions/application/ports/pos-evaluate-promotions.port';
import { POS_EVALUATE_PROMOTIONS_USE_CASE } from '../../promotions/application/ports/pos-evaluate-promotions.port';
import type { QuotationItem } from '../domain/quotation-item.entity';
import type { QuotationCancelReason } from '../domain/quotation.entity';
import {
  isQuotationIvaRateClassification,
  type QuotationIvaRateClassification,
} from '../domain/quotation-tax.types';
import {
  MAILER,
  type IMailer,
  type SendMailInput,
} from '../../notifications/email/mailer.port';
import {
  MANAGER_APPROVAL,
  type ManagerApprovalPort,
} from '../../pos-settings/application/manager-approval.port';
import {
  ApprovalReasonRequiredError,
  ApprovalRequiredError,
} from '../../pos-settings/domain/manager-approval.errors';
import {
  exceedsApprovalThreshold,
  reductionPercent,
} from '../../sales/approval/manual-price-approval';
import type { QuotationPromotionNoticeDto } from '../dto/quotation-response.dto';
import { resolveQuotationExpiry } from '../domain/quotation-expiry';
import { toQuotationPdfView } from '../domain/quotation-pdf-view';
import { PdfGenerationService } from '../../pdf-generation/pdf-generation.service';
import {
  assertCustomerNotMoved,
  lockCustomerNotMoved,
  type CustomerMovedLockClient,
} from '../../customers/domain/customer-moved.error';
import {
  QuotationEmail,
  type QuotationEmailProps,
} from '../../notifications/email/templates/quotation-email';

export interface AddQuotationItemInput {
  productId: string;
  variantId?: string | null;
  /**
   * bulk-selling / T2 (S9) — exactly one of `quantity` (units, grams of a
   * bulk product or packs), `quantityKg` or `amountCents` (bulk only).
   */
  quantity?: number;
  quantityKg?: string;
  amountCents?: number;
  /** bulk-selling / T2 (S5) — quote packs of a presentation. */
  presentationId?: string;
}

/**
 * WU2 (T2.2) — parent-product tax pair resolved through
 * `getProductInfoForSale`, consumed by the line snapshot pipeline.
 */
interface ProductTaxMetadata {
  ivaRate: QuotationIvaRateClassification;
  chargeProductTaxes: boolean;
}

export interface UpdateQuotationItemQuantityInput {
  quantity?: number;
  /** bulk-selling / T2 (S9) — by-weight lines only. */
  quantityKg?: string;
  amountCents?: number;
}

export interface OverrideQuotationItemPriceInput {
  unitPriceCents: number;
  /**
   * audit D17 / COT-07 — mandatory with `approval` when the new price lowers
   * the line more than the sucursal threshold (APPROVAL_REASON_REQUIRED).
   */
  reason?: string;
  /** audit D17 — `{ approverUserId, pin }` of the authorizing manager. */
  approval?: { approverUserId: string; pin: string };
}

export interface SetQuotationExpiryInput {
  expiresAt?: string | null;
}

export interface CancelQuotationInput {
  cancelReason: QuotationCancelReason;
}

/**
 * WU4 — Result envelope for the `send()` atomic flow. Mirrors the
 * spec scenario "Send succeeds — status flips to SENT": the response
 * payload is the wire shape with `effectiveStatus` updated, plus the
 * raw status code so the FE can route on a single typed field.
 */
export type SendQuotationResult = QuotationResponseDto & {
  id: string;
  status: 'SENT';
  effectiveStatus: 'SENT';
  /** Recipient address the email was sent to (null when `sendEmail=false`). */
  sentTo: string | null;
};

/**
 * audit D16 / D18 — non-persisted facts of ONE recompute, surfaced on the
 * response of the request that ran it (`promotionNotices`).
 */
interface RecomputeOutcome {
  notices: QuotationPromotionNoticeDto[];
}

const NO_OUTCOME: RecomputeOutcome = { notices: [] };

/**
 * audit-fixes D17 (W3b2) — one `quotation_manual_price_audits` row (mirrors
 * `sale_manual_price_audits`; `kind` is always PRICE_OVERRIDE here).
 */
type QuotationManualPriceAuditData = {
  tenantId: string;
  quotationId: string;
  quotationItemId: string;
  kind: 'PRICE_OVERRIDE';
  actorUserId: string;
  approverUserId: string | null;
  reason: string | null;
  beforeUnitPriceCents: number;
  afterUnitPriceCents: number;
  referencePriceCents: number | null;
  reductionPercent: number | null;
  thresholdPercent: number | null;
  approvalRequired: boolean;
};

@Injectable()
export class QuotationsService {
  constructor(
    @Inject(QUOTATION_REPOSITORY)
    private readonly quotationRepo: IQuotationRepository,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly productsService: ProductsService,
    @Inject(POS_EVALUATE_PROMOTIONS_USE_CASE)
    private readonly posEvaluatePromotions: IPosEvaluatePromotionsUseCase,
    /**
     * WU4 — outbound email port. Only consumed by `send()`. The
     * `MAILER` token resolves to `ResendMailer` (or the dev logger
     * fallback). The adapter THROWS on Resend failure so the atomic
     * flow can rollback the SENT transition on error.
     */
    @Inject(MAILER)
    private readonly mailer: IMailer,
    /**
     * WU4 — PDF rendering port. Only consumed by `send()` (and the
     * PDF preview route). `@Optional()` so the existing service tests
     * that don't import PdfGenerationModule keep passing without a
     * second provider; production wires the module so the dependency
     * is always present.
     */
    @Optional()
    private readonly pdfService?: PdfGenerationService,
    /**
     * audit D17 / COT-07 — manager approval port (pos-settings), the same
     * one the sales draft routes use. `@Optional()`: absent = no gate
     * (legacy constructors / unit tests).
     */
    @Optional()
    @Inject(MANAGER_APPROVAL)
    private readonly managerApproval?: ManagerApprovalPort,
  ) {}

  // ──────────────────────────────────────────────────────────────────
  // Use cases
  // ──────────────────────────────────────────────────────────────────

  /**
   * Open a new DRAFT quotation.
   *
   * When `input.customerId` is provided the service:
   *   1. Verifies the customer exists in the current tenant
   *      (else `EntityNotFoundError` → 404).
   *   2. Auto-seeds `globalPriceListId` from `customer.globalPriceListId`
   *      UNLESS the caller passed an explicit `input.globalPriceListId`
   *      (cashier's explicit choice — `priceListExplicitlySet` flips to
   *      true so a future `assignCustomer` does NOT re-seed).
   *
   * The recompute step is intentionally skipped — an empty draft has
   * no items, so there is nothing to reprice or re-evaluate.
   */
  async openDraft(
    sellerUserId: string,
    input: CreateQuotationInput = {},
  ): Promise<QuotationResponseDto> {
    let seededCustomerId: string | null = null;
    let seededPriceListId: string | null = null;
    let priceListExplicitlySet = false;

    if (input.customerId) {
      const customer = await this.findCustomerOrFail(input.customerId);
      seededCustomerId = customer.id;
      // Cashier-explicit override wins. The assignCustomer path follows
      // the same rule (entity-side `priceListExplicitlySet` guard).
      if (input.globalPriceListId) {
        seededPriceListId = input.globalPriceListId;
        priceListExplicitlySet = true;
      } else {
        seededPriceListId = customer.globalPriceListId ?? null;
        priceListExplicitlySet = false;
      }
    } else if (input.globalPriceListId) {
      // Customerless draft with an explicit list binding.
      seededPriceListId = input.globalPriceListId;
      priceListExplicitlySet = true;
    }

    const draft = Quotation.create({
      id: randomUUID(),
      sellerUserId,
      customerId: seededCustomerId ?? null,
      globalPriceListId: seededPriceListId ?? null,
    });

    if (priceListExplicitlySet && seededPriceListId !== null) {
      // Mark the cashier's explicit choice on the freshly-built entity
      // — `Quotation.create()` defaults `priceListExplicitlySet=false`.
      draft.setGlobalPriceList(seededPriceListId, true);
    }

    const persisted = seededCustomerId
      ? await this.saveAssigningCustomer(draft, seededCustomerId)
      : await this.quotationRepo.save(draft);
    return this.toResponse(persisted);
  }

  /**
   * Add an item to a DRAFT quotation.
   *
   * Order of operations:
   *   1. Load the draft (404 if absent in the current tenant).
   *   2. Verify the status is DRAFT (409 if not).
   *   3. Resolve product info via `ProductsService.getProductInfoForSale`
   *      (default PUBLICO price + product/variant names). The catalog
   *      lookup is the same path the POS uses for sales — shareable
   *      validation: sellInPos, hasVariants check, etc.
   *   4. Add the item to the entity (stacks when same productId +
   *      variantId already exists). priceSource = 'PRICE_LIST' so the
   *      recompute can re-resolve against the bound price list.
   *   5. Recompute (engine with context='QUOTATION').
   *   6. Persist + return the response.
   *
   * NO stock check — the spec requirement "Stock Checks Bypassed" is
   * enforced by an explicit absence of the `checkStockAvailability` call
   * the Sale equivalent uses. A quotation is a pricing promise, not a
   * stock reservation.
   */
  async addItem(
    id: string,
    input: AddQuotationItemInput,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    // bulk-selling / T2 (S5, S9) — a presentation line quotes packs.
    const presentation = input.presentationId
      ? await this.productsService.getPresentationForSale(
          input.productId,
          input.variantId,
          input.presentationId,
          draft.globalPriceListId,
        )
      : null;
    const productInfo = await this.productsService.getProductInfoForSale(
      input.productId,
      presentation ? presentation.variantId : (input.variantId ?? null),
    );
    // audit-fixes PRODUCTOS-08 — an archived product takes no new line.
    if (productInfo.archived === true) {
      throw new BusinessRuleViolationError(
        `Product ${input.productId} is archived`,
        'PRODUCT_ARCHIVED',
      );
    }

    // bulk-selling / T2 (S4, S9) — units, grams, an amount (grams settled at
    // the line price after the recompute) or packs.
    const soldInBulk = productInfo.soldInBulk === true;
    const resolved = resolveLineQuantity(
      input,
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

    // WU2 (T2.2) — seed the request-local metadata cache with the
    // addItem lookup so the recompute's resnapshot step reuses THIS
    // result for the freshly added line instead of querying the
    // catalog a second time.
    const taxMetadataCache = new Map<string, ProductTaxMetadata>();
    taxMetadataCache.set(
      this.taxMetadataKey(productInfo.productId, productInfo.variantId),
      {
        ivaRate: productInfo.ivaRate,
        chargeProductTaxes: productInfo.chargeProductTaxes,
      },
    );

    const itemId = randomUUID();
    draft.addItem({
      id: itemId,
      quotationId: draft.id,
      productId: productInfo.productId,
      variantId: productInfo.variantId,
      productName: productInfo.productName,
      variantName: productInfo.variantName,
      quantity,
      unitPriceCents: presentation
        ? presentation.priceCents
        : productInfo.unitPriceCents,
      unitPriceCurrency: 'MXN',
      ...bulkColumns,
      priceSource: 'PRICE_LIST',
      // WU2 (T2.2) — the newly created line carries the parent
      // product's classification pair BEFORE it enters recompute (the
      // recompute then re-derives the taxable base after promotions).
      // Stacks onto an existing line keep that line's identity; its
      // snapshot is refreshed by the repricing flow.
      ivaRateClassification: productInfo.ivaRate,
      chargeProductTaxesSnapshot: productInfo.chargeProductTaxes,
    });

    return this.recomputeSaveAndRespond(draft, taxMetadataCache, itemId);
  }

  /**
   * Update the quantity of an existing item in a DRAFT quotation.
   *
   * `quantity = 0` is rejected by the entity's `updateItemQuantity`
   * (it throws `InvalidArgumentError` because the entity's invariant
   * forbids qty < 1). The spec scenario "Quantity zero is rejected with
   * 400" maps to a `BusinessRuleViolationError` whose code is
   * `InvalidArgumentError` — the existing 400 mapping via the
   * DomainExceptionFilter applies.
   */
  async updateItemQuantity(
    id: string,
    itemId: string,
    input: UpdateQuotationItemQuantityInput,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    // bulk-selling / T2 (S9) — units, grams, an amount or packs.
    const item = draft.items.find((i) => i.id === itemId);
    if (!item) {
      // The entity raises its own not-found error.
      draft.updateItemQuantity(itemId, input.quantity ?? 1);
      return this.recomputeSaveAndRespond(draft);
    }
    const resolved = resolveLineQuantity(
      input,
      item.isPresentationLine()
        ? 'packs'
        : item.isScaledLine()
          ? 'bulk'
          : 'units',
    );
    const quantity =
      resolved.kind === 'amount'
        ? gramsForRequestedAmount(
            resolved.amountCents,
            item.grossUnitPriceCents,
          )
        : resolved.quantity;
    draft.updateItemQuantity(itemId, quantity);
    if (item.isScaledLine()) {
      item.setRequestedAmount(
        resolved.kind === 'amount' ? resolved.amountCents : null,
      );
    }
    return this.recomputeSaveAndRespond(draft, undefined, itemId);
  }

  /**
   * Remove an item from a DRAFT quotation. Triggers a recompute so the
   * remaining items re-evaluate against the new state.
   */
  async removeItem(id: string, itemId: string): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    draft.removeItem(itemId);
    return this.recomputeSaveAndRespond(draft);
  }

  /**
   * Override the unit price of an item in a DRAFT quotation.
   *
   * Sets `priceSource = 'CUSTOM'` so subsequent recomputes skip the
   * line (it's "sticky" — the cashier's override wins). The override
   * also clears any prior per-line discount fields on the item so the
   * recompute re-applies an eligible AUTO promo on the NEW baseline
   * (matches Sale's `overrideItemPrice` contract).
   */
  async overrideItemPrice(
    id: string,
    itemId: string,
    input: OverrideQuotationItemPriceInput,
    actorUserId?: string,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    // audit D17 / COT-07 — authorize at quoting time, BEFORE any mutation.
    const audit = await this.gateManualPrice(
      draft,
      itemId,
      input,
      actorUserId ?? null,
    );

    draft.overrideItemPrice(itemId, {
      priceCents: input.unitPriceCents,
      priceSource: 'CUSTOM',
      appliedPriceListId: null,
      customPriceCents: input.unitPriceCents,
    });

    if (audit === null) return this.recomputeSaveAndRespond(draft);
    // audit-fixes D17 (W3b2) — the price and its audit row commit together.
    const outcome = await this.recomputePricingAndPromotions(draft);
    const persisted = await this.tenantPrisma.runInTransaction(async () => {
      const saved = await this.quotationRepo.save(draft);
      await this.tenantPrisma
        .getClient()
        .quotationManualPriceAudit.create({ data: audit });
      return saved;
    });
    return this.toResponse(persisted, null, undefined, outcome);
  }

  /**
   * Opt in a MANUAL promotion. Rejects AUTOMATIC promotions with
   * PROMOTION_IS_NOT_MANUAL — for AUTOMATIC promos use the veto
   * endpoints (DELETE /promotions/:promoId/veto to apply,
   * POST /promotions/:promoId/veto to remove).
   */
  async applyManualPromotion(
    id: string,
    promotionId: string,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    // Guard: only MANUAL promotions can be applied through this endpoint.
    // AUTOMATIC promotions are engine-evaluated; the cashier controls them
    // via veto/opt-in, not via manual opt-in.
    await this.assertPromotionIsManual(promotionId);

    draft.optInManualPromotion(promotionId);
    return this.recomputeSaveAndRespond(draft);
  }

  /**
   * Remove a MANUAL opt-in. Idempotent — removing an id that is not
   * currently opted-in is a safe no-op. The recompute runs so any
   * per-line discount sourced from the now-removed opt-in is cleared.
   */
  async removeManualPromotion(
    id: string,
    promotionId: string,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    draft.optOutManualPromotion(promotionId);
    return this.recomputeSaveAndRespond(draft);
  }

  /**
   * Remove an auto-applied AUTOMATIC promotion from a DRAFT quotation
   * (veto). The veto persists across recomputes (the entity's
   * `addVetoedPromotion` is idempotent and cross-clears the opt-in set
   * if the same id was previously opted-in).
   */
  async vetoPromotion(
    id: string,
    promotionId: string,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    draft.addVetoedPromotion(promotionId);
    return this.recomputeSaveAndRespond(draft);
  }

  /**
   * Re-opt a previously vetoed promotion (reactivation). The entity's
   * `optInManualPromotion` cross-clears the veto set when the same id
   * was previously vetoed — but this method is for AUTOMATIC promos
   * (which are opt-out by default). We therefore explicitly remove the
   * id from the veto set so the engine re-evaluates the AUTO line.
   */
  async optInPromotion(
    id: string,
    promotionId: string,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    draft.removeVetoedPromotion(promotionId);
    return this.recomputeSaveAndRespond(draft);
  }

  /**
   * Set or clear the expiry date on a DRAFT quotation. `null` clears
   * the expiry (the quotation never auto-transitions to EXPIRED).
   * The lazy EXPIRED transition happens on read via
   * `getEffectiveStatus` — `setExpiry` does NOT mutate the persisted
   * status.
   */
  async setExpiry(
    id: string,
    input: SetQuotationExpiryInput,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    // audit COT-04 — a date-only value is the END of that day in the
    // sucursal time zone; a full ISO instant is kept as sent.
    draft.setExpiry(
      input.expiresAt === null || input.expiresAt === undefined
        ? null
        : resolveQuotationExpiry(input.expiresAt),
    );
    const persisted = await this.quotationRepo.save(draft);
    return this.toResponse(persisted);
  }

  /**
   * Cancel a draft/sent/expired quotation. Idempotent: cancelling an
   * already-CANCELLED quotation returns the persisted instance unchanged
   * (the entity's `cancel` is idempotent on its own internal state; the
   * service short-circuits the read for spec compliance).
   */
  async cancel(
    id: string,
    input: CancelQuotationInput,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }

    // Idempotent: same `cancel` returns the same instance (entity-level
    // invariant). The persisted row is unchanged on a re-cancel.
    const cancelled = draft.cancel(input.cancelReason);
    const persisted = await this.quotationRepo.save(cancelled);
    return this.toResponse(persisted);
  }

  /**
   * Set or clear customer-facing notes on a DRAFT quotation.
   * Max 280 characters — enforced by the entity.
   */
  async setNotes(
    id: string,
    notes: string | null,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    draft.setNotes(notes);
    const persisted = await this.quotationRepo.save(draft);
    return this.toResponse(persisted);
  }

  /**
   * Override the tax rate for a DRAFT quotation. Rate must be between
   * 0 (exento) and 1 (e.g. 0.16 for 16%). taxCents is recomputed
   * automatically in toResponse().
   */
  async setTaxRate(id: string, rate: number): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    // WU2 (T2.4) — the deprecated PATCH adapter persists ONLY the legacy
    // root column through the explicit compatibility mutation; it does
    // NOT touch the per-line snapshot pipeline, `ivaBreakdown[]`, or the
    // PDF aggregate input.
    draft.setDeprecatedTaxRate(rate);
    const persisted = await this.quotationRepo.save(draft);
    return this.toResponse(persisted);
  }

  /**
   * Hard-delete a quotation. Only DRAFT and CANCELLED quotations are
   * deletable — SENT and EXPIRED are permanent audit records (they were
   * already communicated to the customer).
   */
  async remove(id: string): Promise<void> {
    const quotation = await this.quotationRepo.findById(id);
    if (!quotation) {
      throw new QuotationNotFoundError(id);
    }
    if (
      quotation.status === 'SENT' ||
      quotation.status === 'EXPIRED' ||
      // quotation-sale-conversion / T1 — a converted quotation is the
      // permanent source record of its sale.
      quotation.status === 'CONVERTED_TO_SALE'
    ) {
      throw new BusinessRuleViolationError(
        `Quotation is in ${quotation.status} status; only DRAFT and CANCELLED can be deleted`,
        'QUOTATION_CANNOT_DELETE',
      );
    }
    await this.quotationRepo.delete(id);
  }

  /**
   * Assign a customer to an existing DRAFT quotation.
   *
   * Order of operations:
   *   1. Load the draft (404 if absent in the current tenant).
   *   2. Verify the status is DRAFT (409 if not).
   *   3. Verify the customer exists (404 if absent).
   *   4. Seed `globalPriceListId` from the customer's default unless
   *      the cashier has already set one explicitly.
   *   5. Recompute (the price-list switch may re-tier existing items).
   *   6. Persist + return the response.
   */
  async assignCustomer(
    id: string,
    input: AssignCustomerInput,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    const customer = await this.findCustomerOrFail(input.customerId);

    // Auto-seed the price list — only when the cashier has NOT already
    // explicitly chosen one. The entity's `assignCustomer` enforces the
    // same invariant on the write side; the service-side pre-read here
    // is informational so we don't read the customer list twice.
    if (!draft.priceListExplicitlySet && customer.globalPriceListId) {
      draft.setGlobalPriceList(customer.globalPriceListId, false);
    }
    draft.assignCustomer(customer.id, draft.globalPriceListId);

    return this.recomputeSaveAndRespond(
      draft,
      undefined,
      undefined,
      customer.id,
    );
  }

  /**
   * Assign a different seller user to an existing DRAFT quotation.
   *
   * The seller (the person who brought in the client) may differ from
   * the authenticated user who created/sends the quotation. Mirrors the
   * sales `assignSeller` contract:
   *
   *   1. Load the draft (404 if absent in the current tenant).
   *   2. Verify the seller user exists in the tenant (404 if absent).
   *   3. Mutate the entity (`assignSeller` enforces the DRAFT-only rule).
   *   4. Persist + return the response (carries `seller: { id, name }`).
   *
   * The DRAFT-only guard lives on the entity (`assignSeller` →
   * `ensureDraft`), so a non-DRAFT quotation throws
   * `QuotationNotDraftError` → 409 before any write happens.
   */
  async assignSeller(
    id: string,
    dto: AssignSellerDto,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }

    const seller = await this.tenantPrisma
      .getClient()
      .user.findUnique({ where: { id: dto.sellerUserId } });
    if (!seller) {
      throw new QuotationSellerNotFoundError();
    }

    draft.assignSeller(dto.sellerUserId);
    const persisted = await this.quotationRepo.save(draft);
    return this.toResponse(persisted);
  }

  /**
   * Override the draft's price list.
   *
   * The unknown-list rejection is enforced here (returns
   * `BusinessRuleViolationError` → 400 — mirrors `PRICE_LIST_NOT_FOUND`);
   * on rejection we do NOT mutate the draft, so the cashier can correct
   * the payload without losing prior state.
   */
  async setPriceList(
    id: string,
    input: SetPriceListInput,
  ): Promise<QuotationResponseDto> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      throw new BusinessRuleViolationError(
        `Quotation is in ${draft.status} status; mutation is not allowed`,
        'QUOTATION_NOT_DRAFT',
      );
    }

    if (
      input.globalPriceListId !== undefined &&
      input.globalPriceListId !== null
    ) {
      // Catalog existence check — mirrors sale.setSalePriceList but the
      // code label is `PRICE_LIST_NOT_FOUND` so the DomainExceptionFilter
      // maps to HTTP 400.
      const prisma = this.tenantPrisma.getClient();
      const exists = await prisma.globalPriceList.findUnique({
        where: { id: input.globalPriceListId },
        select: { id: true },
      });
      if (!exists) {
        throw new BusinessRuleViolationError(
          'PRICE_LIST_NOT_FOUND',
          'PRICE_LIST_NOT_FOUND',
        );
      }
    }

    draft.setGlobalPriceList(input.globalPriceListId ?? null, true);

    return this.recomputeSaveAndRespond(draft);
  }

  /**
   * Single-quotation read with the lazy EXPIRED transition.
   *
   * The transition is applied by the domain's `getEffectiveStatus`
   * (entity-level, idempotent across N reads). The wire shape keeps
   * both `status` (persisted) AND `effectiveStatus` (lazy-resolved)
   * so the FE can render the badge without re-computing.
   *
   * WU4 — also loads the assigned customer's `{id, name, email}` so
   * the PDF preview / send flow can stamp the customer's identity
   * on the rendered document without a second DB roundtrip. Null when
   * the quotation has no customer assigned.
   *
   * Tenant scoping: the repository's `findById` is tenant-scoped; a
   * cross-tenant id returns `null` which we translate to 404.
   */
  async findOne(id: string): Promise<QuotationResponseDto> {
    const loaded = await this.quotationRepo.findById(id);
    if (!loaded) {
      throw new QuotationNotFoundError(id);
    }
    const { quotation, outcome, refreshed } =
      await this.refreshDraftOnRead(loaded);
    const customer = await this.loadCustomerForWire(quotation.customerId);
    return {
      ...(await this.toResponse(quotation, customer, undefined, outcome)),
      pricingRefreshed: refreshed,
    };
  }

  /**
   * audit COT-14 — an open (effective DRAFT) quotation is re-evaluated on
   * read: a promotion that ended / was rescheduled / ran out, or a price-list
   * change, is reflected the moment the draft is opened, not only after the
   * next edit. When the recompute changes the draft it is persisted
   * (self-heal) so the list, the PDF and the conversion read the same
   * numbers. SENT / EXPIRED / CANCELLED / CONVERTED quotations are a frozen
   * price promise and are never recomputed.
   *
   * A concurrent conversion / send that commits first makes the save fail
   * with QUOTATION_NOT_DRAFT: the committed row is answered unchanged.
   */
  private async refreshDraftOnRead(loaded: Quotation): Promise<{
    quotation: Quotation;
    outcome: RecomputeOutcome;
    refreshed: boolean;
  }> {
    if (loaded.status !== 'DRAFT' || loaded.getEffectiveStatus() !== 'DRAFT') {
      return { quotation: loaded, outcome: NO_OUTCOME, refreshed: false };
    }
    const before = this.pricingFingerprint(loaded);
    const outcome = await this.recomputePricingAndPromotions(loaded);
    if (this.pricingFingerprint(loaded) === before) {
      return { quotation: loaded, outcome, refreshed: false };
    }
    try {
      const persisted = await this.quotationRepo.save(loaded);
      return { quotation: persisted, outcome, refreshed: true };
    } catch (error) {
      if (!(error instanceof QuotationNotDraftError)) throw error;
      const committed = await this.quotationRepo.findById(loaded.id);
      if (!committed) throw new QuotationNotFoundError(loaded.id);
      return { quotation: committed, outcome: NO_OUTCOME, refreshed: false };
    }
  }

  /** Every persisted pricing fact of a draft (COT-14 change detection). */
  private pricingFingerprint(quotation: Quotation): string {
    return JSON.stringify({
      items: quotation.items.map((item) => [
        item.id,
        item.quantity,
        item.unitPriceCents,
        item.priceSource,
        item.appliedPriceListId,
        item.discountType,
        item.discountValue,
        item.discountAmountCents,
        item.promotionId,
        item.rewardKind,
        item.rewardDiscountPercent,
        item.rewardUnitCount,
        item.cappedUnits,
        item.taxableBaseCents,
        item.ivaRateClassification,
        item.chargeProductTaxesSnapshot,
      ]),
      order: quotation.appliedOrderPromotion,
      optIns: quotation.optedInManualPromotionIds,
    });
  }

  /**
   * Paginated list with optional filters.
   *
   * The repository handles the SQL pagination + filters
   * (status / customerId / date range + sort). The service then walks
   * every row and surfaces the lazy `effectiveStatus` on each. SENT
   * drafts whose `expiresAt` is in the past collapse to EXPIRED on
   * the wire — and (audit COT-03) the `status` filter matches that same
   * EFFECTIVE status, so «Expiradas» lists them and «Borradores» /
   * «Enviadas» no longer do.
   */
  async findAll(input: QuotationFindAllInput): Promise<QuotationListResult> {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(100, Math.max(1, input.limit ?? 20));

    const { data, total } = await this.quotationRepo.findAll({
      page,
      limit,
      status: input.status,
      customerId: input.customerId,
      search: input.search,
      createdFrom: input.createdFrom,
      createdTo: input.createdTo,
      expiresFrom: input.expiresFrom,
      expiresTo: input.expiresTo,
      minTotalCents: input.minTotalCents,
      maxTotalCents: input.maxTotalCents,
      sortBy: input.sortBy ?? 'createdAt',
      sortOrder: input.sortOrder ?? 'desc',
    });

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    // WU4 — batch-load each row's customer (or null) so the list
    // surface mirrors the single-quotation detail. The set is
    // typically small (one customer per quotation by design) so the
    // batch `findMany` is cheap; if the same customer shows up on N
    // rows the map dedupes them implicitly via the cache.
    const customerCache = new Map<
      string,
      {
        id: string;
        firstName: string;
        lastName: string | null;
        email: string | null;
      } | null
    >();
    const loadCustomerCached = async (customerId: string | null) => {
      if (!customerId) return null;
      if (customerCache.has(customerId)) {
        return customerCache.get(customerId) ?? null;
      }
      const customer = await this.loadCustomerForWire(customerId);
      customerCache.set(customerId, customer);
      return customer;
    };

    // "Ver venta" — one batched, tenant-scoped read of every linked sale's
    // status for the page (no per-row query).
    const saleStatuses = await this.loadLinkedSaleStatuses(
      data.map((d) => d.convertedSaleId),
    );

    const enriched = await Promise.all(
      data.map(async (d) =>
        this.toResponse(
          d,
          await loadCustomerCached(d.customerId),
          saleStatuses,
        ),
      ),
    );

    return {
      data: enriched,
      pagination: { page, limit, total, totalPages },
    };
  }

  /**
   * WU4 — Send a quotation (atomic PDF render + email + SENT transition).
   *
   * This is the ONLY gate to `SENT` status (per spec scenario "Send
   * is the only gate to SENT"). The flow is:
   *
   *   1. Load the DRAFT quotation (404 if missing in tenant).
   *   2. Validate `status === 'DRAFT'` — otherwise 409.
   *   3. Validate `items.length >= 1` — otherwise 422
   *      `QUOTATION_HAS_NO_ITEMS`.
   *   4. If `sendEmail === true`: validate the customer has an email —
   *      otherwise 422 `QUOTATION_CUSTOMER_HAS_NO_EMAIL`.
   *   5. Render the PDF to a Buffer (in-memory).
   *   6. If `sendEmail === true`: render the React Email HTML and call
   *      `MAILER.send({ to, subject, html, attachments })`.
   *   7. ONLY if every step above succeeds: call `quotation.send()`
   *      → status='SENT', then `repo.save(sent)`.
   *
   * On Resend failure (the mailer throws) the flow aborts BEFORE the
   * SENT transition — the persisted quotation stays DRAFT and the
   * caller sees a `ServiceUnavailableException` (502).
   *
   * Why we render the PDF BEFORE the SENT flip:
   *   - Symmetric to the spec data flow (design.md §send-and-pdf):
   *     render → mailer → SENT. The renderer can throw (yoga-layout
   *     blowup, missing font) and we want the entity to stay DRAFT.
   *   - The alternative — flip to SENT first, then send the email —
   *     would leave a SENT quotation whose PDF was never delivered,
   *     contradicting the spec's atomicity requirement.
   *
   * Why we keep `sendEmail=false` as a valid call path:
   *   - Future FE workflows might want a "finalize" path that doesn't
   *     trigger an outbound email (e.g. a sales rep who delivers the
   *     PDF in person). The status transition is identical; only the
   *     mailer call is skipped.
   *
   * @returns `{ id, status: 'SENT', effectiveStatus: 'SENT', sentTo }`
   */
  async send(
    id: string,
    sendEmail: boolean = true,
  ): Promise<SendQuotationResult> {
    const draft = await this.quotationRepo.findById(id);
    if (!draft) {
      throw new QuotationNotFoundError(id);
    }
    if (draft.status !== 'DRAFT') {
      // The domain `QuotationNotDraftError` is the canonical carrier
      // for the 409 contract — mapped to HTTP 409 by the
      // DomainExceptionFilter (`BusinessRuleViolationError` → 409).
      throw new QuotationNotDraftError(draft.status);
    }
    if (draft.items.length === 0) {
      throw new QuotationHasNoItemsError(id);
    }

    // audit COT-14 — the customer receives today's prices / promotions:
    // re-evaluate before rendering (the SENT save below persists it).
    await this.recomputePricingAndPromotions(draft);

    // Load the assigned customer — we need name + email for the
    // email body + recipient list. Resolved AFTER the status guard
    // so an unrenderable draft doesn't pay the customer roundtrip.
    const customer = await this.loadCustomerForWire(draft.customerId);

    if (sendEmail) {
      if (!customer || !customer.email) {
        throw new QuotationCustomerHasNoEmailError(id);
      }
    }

    if (!this.pdfService) {
      // Defense-in-depth — the module imports PdfGenerationModule so
      // this branch is unreachable in production. A misconfigured test
      // graph that forgets to wire the service gets a clean 500.
      throw new ServiceUnavailableException('PDF_GENERATION_UNAVAILABLE');
    }

    // Build the wire DTO once — both the PDF renderer and the email
    // template consume the same view (customer snapshot, totals,
    // items). Building it here keeps the contract honest: a single
    // snapshot drives both downstream calls.
    const draftResponse = draft.toResponse();
    const wireDto: import('../dto/quotation-response.dto').QuotationResponseDto =
      {
        ...draftResponse,
        customer,
        effectiveStatus: draft.getEffectiveStatus(),
      } as import('../dto/quotation-response.dto').QuotationResponseDto;

    // Step 5: render the PDF in-memory. Failure here surfaces as a
    // 500 (InternalServerErrorException inside PdfGenerationService).
    // The entity is NOT yet touched, so the status stays DRAFT.
    // audit-fixes D16 / D18 — reward lines split into exact printable lines.
    const pdfBuffer = await this.pdfService.renderQuotationPdfToBuffer(
      toQuotationPdfView(wireDto),
      'quotation-a4',
    );

    // Step 6: send the email (if requested). The mailer THROWS on
    // Resend failure — we wrap the throw in a 502-mappable
    // ServiceUnavailableException so the FE can branch on the
    // HTTP status code without parsing the upstream error string.
    // quotation-sale-conversion / T1 — the checks above ran on an
    // unlocked read and the PDF render takes time: a conversion (or a
    // cancel) may have committed meanwhile. Re-read the committed status
    // right before the outbound email so a converted quotation never
    // reaches the customer's inbox. The SENT write below is additionally
    // guarded by the repository CAS (a converted row rejects the save).
    const current = await this.quotationRepo.findById(id);
    if (!current) {
      throw new QuotationNotFoundError(id);
    }
    if (current.status !== 'DRAFT') {
      throw new QuotationNotDraftError(current.status);
    }

    let sentTo: string | null = null;
    if (sendEmail && customer?.email) {
      try {
        const mailInput = await this.buildQuotationMailInput({
          customer,
          draftResponse: wireDto,
          pdfBuffer,
        });
        await this.mailer.send(mailInput);
        sentTo = customer.email;
      } catch (err) {
        // The persisted quotation is still DRAFT — we never
        // reached the SENT flip below. Surface a 502 with the
        // upstream error message so the FE can prompt the
        // cashier to retry.
        throw new ServiceUnavailableException(
          `QUOTATION_EMAIL_SEND_FAILED: ${(err as Error).message}`,
        );
      }
    }

    // Step 7: flip to SENT and persist. The atomicity guarantee
    // lives here: the email has already been delivered (or skipped)
    // before this transition, so a failure above keeps the entity
    // in DRAFT.
    const sent = draft.send();
    const persisted = await this.quotationRepo.save(sent);

    // audit COT-05 — the full quotation (the FE replaces its cached copy
    // with this answer) plus the recipient.
    return {
      ...(await this.toResponse(persisted, customer)),
      id: persisted.id,
      status: 'SENT',
      effectiveStatus: 'SENT',
      sentTo,
    };
  }

  /**
   * WU4 — Compose the `SendMailInput` for the quotation email. Side-
   * effect-free so the unit tests can pin the subject + attachment
   * shape without booting the renderer or the mailer.
   *
   * Subject: `Cotización #XXXX — [Business Name]` (short id, uppercased
   * for inbox readability — full UUID is in the body).
   *
   * Attachment: the rendered PDF as `application/pdf` base64, named
   * `cotizacion-{shortId}.pdf` so the recipient downloads a stable,
   * recognizable filename.
   *
   * Readability: `quotationDate` is localized here (the template
   * contract says the service owns localization) and `sellerName` is
   * resolved from the user record — the wire DTO only carries the
   * seller's UUID, never a display name.
   */
  private async buildQuotationMailInput(args: {
    customer: {
      id: string;
      firstName: string;
      lastName: string | null;
      email: string | null;
    };
    draftResponse: QuotationResponseDto;
    pdfBuffer: Buffer;
  }): Promise<SendMailInput> {
    const { customer, draftResponse, pdfBuffer } = args;
    const shortId = draftResponse.id.slice(0, 8).toUpperCase();
    const fullName = [customer.firstName, customer.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();

    // Resolve the seller's display name — the response DTO only has
    // the user UUID. Fall back to the UUID (previous behavior) when
    // the user record is missing, so the email never breaks.
    const sellerName = await this.loadSellerNameForWire(
      draftResponse.sellerUserId,
    );

    const emailProps: QuotationEmailProps = {
      businessName: 'HoundFe',
      quotationId: draftResponse.id,
      quotationDate: formatEmailDate(draftResponse.createdAt),
      itemCount: draftResponse.items.length,
      totalFormatted: formatCurrency(draftResponse.totalCents),
      expiresAtIso: draftResponse.expiresAt
        ? draftResponse.expiresAt instanceof Date
          ? draftResponse.expiresAt.toISOString()
          : new Date(draftResponse.expiresAt).toISOString()
        : null,
      customerName: fullName || null,
      sellerName,
    };

    return {
      to: customer.email ? [customer.email] : [],
      subject: `Cotización #${shortId} — HoundFe`,
      html: await render(QuotationEmail(emailProps)),
      attachments: [
        {
          filename: `cotizacion-${shortId}.pdf`,
          content: pdfBuffer.toString('base64'),
          contentType: 'application/pdf',
        },
      ],
    };
  }

  /**
   * quotation-sale-conversion / T1 — run the standard DRAFT recompute
   * (reprice → promotions → per-line IVA snapshot) on a quotation built
   * from a POS draft sale, BEFORE it is persisted. Exactly the pipeline
   * every draft mutation uses, so the converted quotation is
   * indistinguishable from one assembled through the item endpoints.
   */
  async recomputeConvertedDraft(draft: Quotation): Promise<void> {
    if (draft.status !== 'DRAFT') {
      throw new QuotationNotDraftError(draft.status);
    }
    await this.recomputePricingAndPromotions(draft);
  }

  /**
   * quotation-sale-conversion / T1 — public wire mapping (customer +
   * seller enrichment, lazy `effectiveStatus`) for the conversion
   * service, identical to `findOne`'s response shape.
   */
  async toWireResponse(quotation: Quotation): Promise<QuotationResponseDto> {
    const customer = await this.loadCustomerForWire(quotation.customerId);
    return this.toResponse(quotation, customer);
  }

  // ──────────────────────────────────────────────────────────────────
  // Internal — recompute pipeline (clear → reprice → eval → apply)
  // ──────────────────────────────────────────────────────────────────

  /**
   * WU3 — Promotion engine recompute. Pipeline mirrors the Sale
   * equivalent (`sales.service.ts:484`) with the engine context set to
   * `'QUOTATION'`:
   *
   *   1. Clear PROMO-sourced discounts on items. Manual free-form
   *      discounts are flagged by `promotionId === null` and PRESERVED
   *      by the `removeDiscount()` skip — same rule Sale uses.
   *   2. Reprice non-sticky lines tier-aware via
   *      `ProductsService.batchResolvePriceMap`. Lines with
   *      `priceSource === 'CUSTOM'` are SKIPPED (sticky). Lines whose
   *      effective list has no usable price (no row, or a price ≤ 0 in
   *      a non-default list) are quoted from the default (PUBLICO)
   *      list, tier-aware (`repriceFromDefaultList`).
   *   3. Build `PosEvalInput` from the REPRICED item state. Pass
   *      `context: 'QUOTATION'` so the engine sees the new forward-
   *      looking discriminant.
   *   4. Call the engine (`posEvaluatePromotions.evaluate(input)`).
   *   5. Apply each per-line engine result like the POS (audit D16):
   *      per-unit → `item.applyDiscount`; BXGY / ADVANCED / capped (D18)
   *      → whole-line `item.applyReward`; the ORDER winner → the
   *      quotation's `appliedOrderPromotion`.
   *
   * Idempotency: called twice in a row with no mutations between
   * yields byte-identical items, totals, and applied state. The
   * clear/reprice/apply loop is convergent on every line because the
   * input to the engine is rebuilt from the entity's current state
   * AND the entity's discount fields are CLEARED before the engine
   * reads them.
   */
  private async recomputePricingAndPromotions(
    draft: Quotation,
    // WU2 correction — a FRESH dedup cache per recompute invocation:
    // mutations without an addItem-seeded map still deduplicate their
    // own lookups, and nothing is shared across separate mutations.
    taxMetadataCache: Map<string, ProductTaxMetadata> = new Map<
      string,
      ProductTaxMetadata
    >(),
  ): Promise<RecomputeOutcome> {
    // (1) Clear prior PROMO-sourced discounts. Manual free-form
    //     discounts (promotionId === null) are skipped.
    for (const item of draft.items) {
      if (item.promotionId != null) {
        item.removeDiscount();
      }
    }

    // (2) Reprice non-sticky lines (PRICE_LIST source) via the
    //     ProductsService batch resolver. CUSTOM lines are sticky and
    //     are SKIPPED — the cashier's override wins.
    const repricedItems = await this.repriceNonStickyLines(draft);

    // (2b) WU2 (T2.2) — re-snapshot the classification pair of every
    //      line that actually received a resolved price. The line is
    //      being repriced, not just re-taxed, so the pair is read from
    //      the CURRENT parent product (request-local dedup cache makes
    //      this one lookup per distinct (productId, variantId)).
    for (const item of repricedItems) {
      const metadata = await this.getProductTaxMetadata(
        item.productId,
        item.variantId,
        taxMetadataCache,
      );
      if (!metadata) continue;
      item.snapshotTaxClassification(
        metadata.ivaRate,
        metadata.chargeProductTaxes,
      );
    }

    // (3) Build the engine input + (4) call the engine.
    const result = await this.evaluatePromotions(draft);

    // (5) Apply each per-line result exactly like the POS (audit D16):
    //     per-unit → `applyDiscount`; BXGY / ADVANCED / capped (D18) →
    //     whole-line `applyReward`.
    for (const lineResult of result.lines) {
      const item = draft.items.find((i) => i.id === lineResult.itemId);
      if (!item) continue;
      this.applyLineResultToItem(item, lineResult);
    }

    // (5b) audit D16 — the sale-level ORDER_DISCOUNT, like the POS
    //      `sale.setAppliedOrderPromotion` (computed by the engine on the
    //      subtotal net of every line discount).
    if (result.order) {
      draft.setAppliedOrderPromotion({
        promotionId: result.order.promotionId,
        discountType: result.order.discountType,
        discountValue: result.order.discountValue,
        discountAmountCents: result.order.discountAmountCents,
        discountTitle: result.order.discountTitle,
      });
    } else {
      draft.clearAppliedOrderPromotion();
    }

    // (6) Self-heal: prune opted-in MANUAL promos whose target is gone
    //     (mirrors Sale's sales.service.ts:621 Layer B fix).
    const targetableSet = new Set(result.targetableManualPromotionIds);
    const currentOptIns = draft.optedInManualPromotionIds;
    for (const promotionId of currentOptIns) {
      if (!targetableSet.has(promotionId)) {
        draft.optOutManualPromotion(promotionId);
      }
    }

    // (7) WU2 (T2.2) — after promotions settle, re-derive the taxable
    //     base for EVERY line carrying a non-null classification pair
    //     (PRICE_LIST and sticky CUSTOM alike) from its final
    //     post-discount inclusive amount. Legacy rows with a null pair
    //     are left untouched (no fabricated base). audit D16 — the base
    //     follows the line's NET amount minus its share of the ORDER
    //     promotion.
    draft.recomputeTaxableBases();

    // (8) audit D18 — promotions limited by their capacity.
    return { notices: this.buildPromotionNotices(result) };
  }

  /**
   * audit D18 (COT-13) — «con aviso»: every promotion the engine limited by
   * its remaining capacity in THIS evaluation:
   *   - `PROMOTION_CAPACITY_PARTIAL`: applied to the units left
   *     (`appliedUnits` of `requestedUnits`; `discountCents` = the saving
   *     actually quoted);
   *   - `PROMOTION_CAPACITY_INSUFFICIENT`: left out (nothing left, an
   *     ORDER_DISCOUNT over its capacity, or a better fallback won).
   * audit D16 — `PROMOTION_NOT_QUOTABLE` is no longer emitted: BUY_X_GET_Y,
   * ADVANCED and ORDER_DISCOUNT now apply on the quotation like the POS.
   */
  private buildPromotionNotices(
    result: Awaited<ReturnType<IPosEvaluatePromotionsUseCase['evaluate']>>,
  ): QuotationPromotionNoticeDto[] {
    const notices: QuotationPromotionNoticeDto[] = [];
    for (const capped of result.cappedPromotions ?? []) {
      const lines = result.lines.filter(
        (line) => line.promotionId === capped.promotionId,
      );
      const first = lines[0];
      const kind: QuotationPromotionNoticeDto['kind'] =
        first?.kind === 'buy-x-get-y'
          ? 'BUY_X_GET_Y'
          : first?.kind === 'advanced'
            ? 'ADVANCED'
            : 'PRODUCT_DISCOUNT';
      const discountCents = lines.reduce((sum, line) => {
        if (
          line.kind === 'buy-x-get-y' ||
          line.kind === 'advanced' ||
          line.kind === 'capped'
        ) {
          return sum + line.lineDiscountCents;
        }
        return sum;
      }, 0);
      notices.push({
        code: 'PROMOTION_CAPACITY_PARTIAL',
        promotionId: capped.promotionId,
        title: capped.title,
        kind,
        discountCents,
        remainingUnits: capped.remainingUnits,
        requestedUnits: capped.requestedUnits,
        appliedUnits: capped.appliedUnits,
      });
    }
    for (const excluded of result.capacityExcludedPromotions ?? []) {
      notices.push({
        code: 'PROMOTION_CAPACITY_INSUFFICIENT',
        promotionId: excluded.promotionId,
        title: excluded.title,
        kind: null,
        discountCents: null,
        remainingUnits:
          excluded.remainingUnits === null
            ? null
            : Math.max(0, excluded.remainingUnits),
        requestedUnits: null,
        appliedUnits: null,
      });
    }
    return notices;
  }

  /** Recompute → save → wire, carrying the recompute's notices. */
  private async recomputeSaveAndRespond(
    draft: Quotation,
    taxMetadataCache?: Map<string, ProductTaxMetadata>,
    /** bulk-selling / T2 — the line whose amount (if any) is settled. */
    settleItemId?: string,
    /** move-user-customer / T7 — the customer being assigned (see below). */
    assignedCustomerId?: string,
  ): Promise<QuotationResponseDto> {
    let outcome = await this.recomputePricingAndPromotions(
      draft,
      taxMetadataCache,
    );
    // bulk-selling / T2 (S4, S9) — an amount line keeps floor(amount × 1000
    // / price per kg) grams at its current pre-discount price (≤ 3 rounds).
    for (let round = 0; settleItemId && round < 3; round += 1) {
      const line = draft.items.find(
        (i) => i.id === settleItemId && i.requestedAmountCents !== null,
      );
      if (!line) break;
      const grams = gramsForRequestedAmount(
        line.requestedAmountCents!,
        line.grossUnitPriceCents,
      );
      if (grams === line.quantity) break;
      draft.updateItemQuantity(line.id, grams);
      outcome = await this.recomputePricingAndPromotions(
        draft,
        taxMetadataCache,
      );
    }
    const persisted = assignedCustomerId
      ? await this.saveAssigningCustomer(draft, assignedCustomerId)
      : await this.quotationRepo.save(draft);
    return this.toResponse(persisted, null, undefined, outcome);
  }

  /**
   * move-user-customer / T7 (doc 80 §4.4) — the save of a quotation that
   * gets `customerId` (create / assign), in ONE transaction: first the
   * customer row `FOR KEY SHARE` with the CUSTOMER_MOVED re-check (a move
   * holds it FOR UPDATE until it commits, so one committed meanwhile is
   * seen), then the save (root FOR UPDATE). Customer before quotation, the
   * same order the customer move takes (customer → its quotations).
   */
  private saveAssigningCustomer(
    draft: Quotation,
    customerId: string,
  ): Promise<Quotation> {
    return this.tenantPrisma.runInTransaction(async () => {
      await lockCustomerNotMoved(
        this.tenantPrisma.getClient() as unknown as CustomerMovedLockClient,
        customerId,
        this.tenantPrisma.getTenantId(),
      );
      return this.quotationRepo.save(draft);
    });
  }

  /**
   * audit D17 / COT-07 (owner: «Autorizarlo al cotizar, con el PIN del
   * gerente.») — the same gate the POS manual price uses
   * (pos-manager-approval S2): reference = the line's CURRENT tier price in
   * the quotation's list (default PUBLICO list when none / unpriced); a new
   * unit price lowering it MORE than the sucursal threshold needs `reason`
   * (checked first, so a missing reason never burns a PIN attempt) and
   * `approval { approverUserId, pin }`, verified by the pos-settings port
   * (membership + validate:PriceOverride + PIN lockout). Within the
   * threshold, without threshold, a price increase, or a line nothing can
   * price: no gate; an `approval` sent anyway is ignored.
   *
   * Audit trail (W3b2): every manual price change returns ONE row for
   * `quotation_manual_price_audits` (mirrors `sale_manual_price_audits`:
   * approver only when the approval was required; `reason` when sent), which
   * the caller commits in the same transaction as the price. No row when
   * the port is not wired (legacy constructors) or there is no actor.
   */
  private async gateManualPrice(
    draft: Quotation,
    itemId: string,
    input: OverrideQuotationItemPriceInput,
    actorUserId: string | null,
  ): Promise<QuotationManualPriceAuditData | null> {
    if (!this.managerApproval) return null;
    const item = draft.items.find((i) => i.id === itemId);
    if (!item) return null; // the entity raises QUOTATION_ITEM_NOT_FOUND next.
    const tenantId = this.tenantPrisma.getTenantId();
    if (!tenantId) return null;
    const thresholdPercent =
      await this.managerApproval.thresholdPercent(tenantId);
    const reference = await this.resolveApprovalReferencePrice(draft, item);
    const percent =
      reference !== null
        ? reductionPercent(reference, input.unitPriceCents)
        : null;
    const approvalRequired =
      thresholdPercent !== null &&
      reference !== null &&
      exceedsApprovalThreshold(
        reference,
        input.unitPriceCents,
        thresholdPercent,
      );
    const reason = input.reason?.trim() ? input.reason.trim() : null;
    let approverUserId: string | null = null;
    if (approvalRequired) {
      if (!input.approval) {
        throw new ApprovalRequiredError({
          requestedReductionPercent: percent!,
          thresholdPercent,
          referencePriceCents: reference,
          kind: 'PRICE_OVERRIDE',
          itemId,
          itemIds: [itemId],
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
    if (!actorUserId) return null;
    return {
      tenantId,
      quotationId: draft.id,
      quotationItemId: itemId,
      kind: 'PRICE_OVERRIDE',
      actorUserId,
      approverUserId,
      reason,
      beforeUnitPriceCents: item.unitPriceCents,
      afterUnitPriceCents: input.unitPriceCents,
      referencePriceCents: reference,
      reductionPercent: percent,
      thresholdPercent,
      approvalRequired,
    };
  }

  /**
   * audit D17 — reference price of a quotation line for the approval gate:
   * its tier price (current quantity) in the quotation list, else the
   * default (PUBLICO) list; null when nothing prices it (never gated).
   */
  private async resolveApprovalReferencePrice(
    draft: Quotation,
    item: QuotationItem,
  ): Promise<number | null> {
    // bulk-selling / T2 (S5) — a presentation line: its price per pack.
    if (item.isPresentationLine()) {
      if (item.presentationId === null) return null;
      const prices = await this.productsService.presentationPrices(
        [{ productId: item.productId, presentationId: item.presentationId }],
        draft.globalPriceListId,
      );
      const cents = prices.get(item.presentationId);
      return cents !== undefined && cents > 0 ? cents : null;
    }
    const defaultListId = await this.resolveDefaultGlobalPriceListId();
    const lists = [
      ...new Set(
        [draft.globalPriceListId, defaultListId].filter(
          (id): id is string => id !== null,
        ),
      ),
    ];
    for (const listId of lists) {
      const prices = await this.productsService.batchResolvePriceMap([
        {
          productId: item.productId,
          variantId: item.variantId,
          priceListId: listId,
          globalPriceListId: listId,
          quantity: item.quantity,
        },
      ]);
      const cents = prices
        .get(`${item.productId}::${item.variantId ?? ''}::${listId}`)
        ?.get(item.quantity);
      if (cents !== undefined && cents > 0) return cents;
    }
    return null;
  }

  /**
   * WU3 — Tier-aware repricing loop on non-sticky lines. Mirrors
   * `SalesService.repriceNonStickyLines` (sales.service.ts:674) but
   * for the quotation aggregate.
   *
   * A line is "sticky" (SKIPPED) iff `priceSource === 'CUSTOM'`. The
   * engine's `applyDiscount` path operates on the post-reprice
   * `unitPriceCents` so the manual-free-form discount shape is
   * preserved (the Sale equivalent also has a `hasManualDiscount` gate
   * — quotations don't carry manual free-form discounts in this slice,
   * so the gate is omitted).
   */
  private async repriceNonStickyLines(
    draft: Quotation,
  ): Promise<QuotationItem[]> {
    const nonStickyInputs: Array<{
      productId: string;
      variantId: string | null;
      priceListId: string;
      quantity: number;
      globalPriceListId?: string;
    }> = [];

    const effectiveGlobalListId =
      draft.globalPriceListId ?? (await this.resolveDefaultGlobalPriceListId());

    // bulk-selling / T2 (S5) — presentation lines: price per pack.
    const presentationRepriced = await this.repricePresentationLines(draft);

    for (const item of draft.items) {
      if (item.priceSource === 'CUSTOM') continue;
      if (item.isPresentationLine()) continue;
      const effectiveListId = item.appliedPriceListId ?? effectiveGlobalListId;
      if (effectiveListId === null) continue;
      nonStickyInputs.push({
        productId: item.productId,
        variantId: item.variantId,
        priceListId: effectiveListId,
        quantity: item.quantity,
        globalPriceListId:
          effectiveListId === effectiveGlobalListId &&
          effectiveGlobalListId !== null
            ? effectiveGlobalListId
            : undefined,
      });
    }

    if (nonStickyInputs.length === 0) return presentationRepriced;

    const tierMap =
      await this.productsService.batchResolvePriceMap(nonStickyInputs);

    // WU2 (T2.2) — lines that actually received a resolved price; the
    // resnapshot step (recompute 2b) runs the metadata refresh only
    // for these.
    const repricedItems: QuotationItem[] = [...presentationRepriced];
    const unpriced: QuotationItem[] = [];
    for (const item of draft.items) {
      if (item.priceSource === 'CUSTOM') continue;
      if (item.isPresentationLine()) continue;
      const effectiveListId = item.appliedPriceListId ?? effectiveGlobalListId;
      if (effectiveListId === null) continue;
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
        priceSource: 'PRICE_LIST',
        appliedPriceListId: item.appliedPriceListId,
      });
      repricedItems.push(item);
    }
    repricedItems.push(
      ...(await this.repriceFromDefaultList(
        draft,
        unpriced,
        effectiveGlobalListId,
      )),
    );
    return repricedItems;
  }

  /**
   * bulk-selling / T2 (S5) — non-CUSTOM presentation lines take the current
   * price per pack of their presentation; no query without such lines.
   * L4 (9b-a) — computed packs follow the quotation's list; fixed stay fixed.
   */
  private async repricePresentationLines(
    draft: Quotation,
  ): Promise<QuotationItem[]> {
    const lines = draft.items.filter(
      (item) =>
        item.isPresentationLine() &&
        item.presentationId !== null &&
        item.priceSource !== 'CUSTOM',
    );
    if (lines.length === 0) return [];
    const prices = await this.productsService.presentationPrices(
      lines.map((item) => ({
        productId: item.productId,
        presentationId: item.presentationId!,
      })),
      draft.globalPriceListId,
    );
    const repriced: QuotationItem[] = [];
    for (const item of lines) {
      const cents = prices.get(item.presentationId!);
      if (cents === undefined) continue;
      item.reprice({
        priceCents: cents,
        priceSource: 'PRICE_LIST',
        appliedPriceListId: null,
      });
      repriced.push(item);
    }
    return repriced;
  }

  /**
   * pos-sale-ux-fixes / S3 — mirrors `SalesService.repriceFromDefaultList`.
   * Lines whose effective list has no usable price (no row, or a price ≤ 0
   * in a non-default list, which `batchResolvePriceMap` omits) are quoted
   * from the default (PUBLICO) list, tier-aware, instead of keeping the
   * price an older list left on them (conversion to a sale would freeze
   * that stale price as a custom price). One extra batch call, and only
   * when such a line exists. A line the default list cannot price either
   * keeps its current price (previous behaviour). Returns the repriced
   * lines so the caller re-snapshots their tax classification.
   */
  private async repriceFromDefaultList(
    draft: Quotation,
    unpriced: QuotationItem[],
    effectiveGlobalListId: string | null,
  ): Promise<QuotationItem[]> {
    if (unpriced.length === 0) return [];
    // With no quotation list the effective list already IS the default one.
    const defaultListId =
      draft.globalPriceListId === null
        ? effectiveGlobalListId
        : await this.resolveDefaultGlobalPriceListId();
    if (defaultListId === null) return [];
    // A line already resolved against the default list has nothing to fall
    // back to.
    const items = unpriced.filter(
      (item) =>
        (item.appliedPriceListId ?? effectiveGlobalListId) !== defaultListId,
    );
    if (items.length === 0) return [];
    const prices = await this.productsService.batchResolvePriceMap(
      items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        priceListId: defaultListId,
        globalPriceListId: defaultListId,
        quantity: item.quantity,
      })),
    );
    const repriced: QuotationItem[] = [];
    for (const item of items) {
      const cents = prices
        .get(`${item.productId}::${item.variantId ?? ''}::${defaultListId}`)
        ?.get(item.quantity);
      if (cents === undefined) continue;
      item.reprice({
        priceCents: cents,
        priceSource: 'PRICE_LIST',
        appliedPriceListId: item.appliedPriceListId,
      });
      repriced.push(item);
    }
    return repriced;
  }

  /**
   * WU2 (T2.2) — resolve the parent-product tax pair, deduplicated by
   * `(productId, variantId)` within one recompute via the per-invocation
   * request-local cache. `addItem` seeds the cache with its own lookup
   * so the freshly added line is never queried twice. Returns `null`
   * when the catalog payload is unusable (defensive against mock/stale
   * callers) so the line keeps its previous snapshot state instead of
   * being reset to garbage.
   */
  private async getProductTaxMetadata(
    productId: string,
    variantId: string | null,
    cache: Map<string, ProductTaxMetadata>,
  ): Promise<ProductTaxMetadata | null> {
    const key = this.taxMetadataKey(productId, variantId);
    const cached = cache.get(key);
    if (cached) return cached;

    const info = await this.productsService.getProductInfoForSale(
      productId,
      variantId,
    );
    if (
      !info ||
      !isQuotationIvaRateClassification(info.ivaRate) ||
      typeof info.chargeProductTaxes !== 'boolean'
    ) {
      return null;
    }
    const metadata: ProductTaxMetadata = {
      ivaRate: info.ivaRate,
      chargeProductTaxes: info.chargeProductTaxes,
    };
    cache.set(key, metadata);
    return metadata;
  }

  /** Cache key for the request-local product-tax metadata map (WU2). */
  private taxMetadataKey(productId: string, variantId: string | null): string {
    return `${productId}::${variantId ?? ''}`;
  }

  /**
   * Returns the id of the default GlobalPriceList (isDefault=true).
   * Mirrors `SalesService.resolveDefaultGlobalPriceListId`. When no
   * default exists, the caller falls back to a null list (the batch
   * resolver omits null-list entries from the map).
   */
  private async resolveDefaultGlobalPriceListId(): Promise<string | null> {
    const prisma = this.tenantPrisma.getClient();
    const row = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /**
   * Non-mutating engine call: builds the `PosEvalInput` from the draft
   * state and runs the engine. Mirrors
   * `SalesService.evaluatePromotionsForSale` (sales.service.ts:638) but
   * wires the C1 price-list resolution + the category/brand resolver
   * for the engine's `matchTargetTier` PRE-pass.
   *
   * WU3 — passes `context: 'QUOTATION'` on the wire. The engine treats
   * both contexts identically in this slice.
   */
  private async evaluatePromotions(draft: Quotation) {
    const input = await this.buildPosEvalInput(draft);
    return this.posEvaluatePromotions.evaluate(input);
  }

  /**
   * Build `PosEvalInput` from the current draft state. The
   * `effectiveUnitPriceCents` is the post-reprice `unitPriceCents`
   * (no prePriceBXGY column on quotations — the round-trip is a
   * direct read; the engine's per-unit `applyDiscount` rewrites
   * `unitPriceCents` to the NET price).
   *
   * The `categoryId` / `brandId` fields are batch-resolved once per
   * recompute via `ProductsService.resolveProductCategoryBrandIds` —
   * same pattern as Sale.
   */
  private async buildPosEvalInput(draft: Quotation): Promise<PosEvalInput> {
    const distinctPriceListIds = [
      ...new Set(
        draft.items
          .map((item) => item.appliedPriceListId)
          .filter((id): id is string => id != null && id !== ''),
      ),
    ];
    const priceListGlobalIdMap =
      distinctPriceListIds.length > 0
        ? await this.productsService.resolvePriceListGlobalIds(
            distinctPriceListIds,
          )
        : new Map<string, string>();

    const distinctProductIds = [
      ...new Set(
        draft.items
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
      customerId: draft.customerId,
      lines: draft.items.map((item) => {
        const resolved = productCategoryBrandMap.get(item.productId);
        return {
          itemId: item.id,
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          // bulk-selling / T2 (S8) — grams priced per kg on by-weight lines.
          quantityScale: item.quantityScale,
          // bulk-selling L4 — pack lines match pack (presentation) targets.
          presentationId: item.presentationId,
          effectiveUnitPriceCents: item.unitPriceCents,
          appliedPriceListId: item.appliedPriceListId,
          appliedGlobalPriceListId:
            item.appliedPriceListId != null
              ? (priceListGlobalIdMap.get(item.appliedPriceListId) ?? null)
              : null,
          categoryId: resolved?.categoryId ?? null,
          brandId: resolved?.brandId ?? null,
          hasManualDiscount: false, // quotations don't carry manual free-form discounts in this slice
        };
      }),
      vetoedPromotionIds: draft.vetoedPromotionIds,
      optedInManualPromotionIds: draft.optedInManualPromotionIds,
      context: 'QUOTATION',
    };
  }

  /**
   * WU3 + audit D16 / D18 — per-line result applier, routed on the
   * engine's discriminated union exactly like `SalesService`:
   * per-unit → `applyDiscount`; BUY_X_GET_Y / ADVANCED / capped →
   * whole-line `applyReward`.
   */
  private applyLineResultToItem(
    item: QuotationItem,
    lineResult: PosEvalLineResult,
  ): void {
    if (lineResult.kind === 'buy-x-get-y' || lineResult.kind === 'advanced') {
      // audit D16 — the whole-line reward, exactly like the POS
      // (`SaleItem.applyBuyXGetYReward`): unit price stays full.
      item.applyReward({
        kind: lineResult.kind === 'advanced' ? 'ADVANCED' : 'BUY_X_GET_Y',
        lineDiscountCents: lineResult.lineDiscountCents,
        perUnitRewardCents: lineResult.perUnitRewardCents,
        discountedUnitCount: lineResult.discountedUnitCount,
        discountPercent: lineResult.getDiscountPercent,
        cappedUnits: lineResult.cappedUnits ?? null,
        discountTitle: lineResult.discountTitle,
        promotionId: lineResult.promotionId,
      });
      return;
    }
    if (lineResult.kind === 'capped') {
      // audit D18 — the discount on the units the capacity still covers.
      item.applyReward({
        kind: 'CAPPED_DISCOUNT',
        lineDiscountCents: lineResult.lineDiscountCents,
        perUnitRewardCents: lineResult.perUnitDiscountCents,
        discountedUnitCount: lineResult.discountedUnitCount,
        discountPercent:
          lineResult.discountType === 'percentage'
            ? lineResult.discountValue
            : null,
        cappedUnits: lineResult.cappedUnits,
        discountTitle: lineResult.discountTitle,
        promotionId: lineResult.promotionId,
      });
      return;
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

  // ──────────────────────────────────────────────────────────────────
  // Internal — helpers
  // ──────────────────────────────────────────────────────────────────

  /**
   * Catalog-side guard for `assignCustomer` and `openDraft({customerId})`.
   * We only need two columns (`id`, `globalPriceListId`); reading them
   * directly avoids forcing a `CustomersService` dependency into the
   * service module just for one lookup. The throw maps to 404 via
   * `EntityNotFoundError`.
   */
  private async findCustomerOrFail(
    customerId: string,
  ): Promise<{ id: string; globalPriceListId: string | null }> {
    const prisma = this.tenantPrisma.getClient();
    const row = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, globalPriceListId: true, movedToTenantId: true },
    });
    if (!row) {
      throw new EntityNotFoundError('Customer', customerId);
    }
    // move-user-customer / T7 (doc 80 §4.4) — a customer moved to another
    // sucursal cannot be put on a quotation: 409 CUSTOMER_MOVED. Early
    // answer; the save re-checks under the row lock (saveAssigningCustomer).
    if (row.movedToTenantId)
      await assertCustomerNotMoved(
        prisma,
        customerId,
        this.tenantPrisma.getTenantId(),
      );
    return {
      id: row.id,
      globalPriceListId: row.globalPriceListId ?? null,
    };
  }

  /**
   * Assert the promotion exists and has `method: 'MANUAL'`. Throws
   * `BusinessRuleViolationError` with code `PROMOTION_IS_NOT_MANUAL`
   * when the caller tries to manually opt-in an AUTOMATIC promotion —
   * AUTOMATIC promos are controlled via veto/opt-in endpoints.
   */
  private async assertPromotionIsManual(promotionId: string): Promise<void> {
    const prisma = this.tenantPrisma.getClient();
    const promo = await prisma.promotion.findUnique({
      where: { id: promotionId },
      select: { id: true, method: true },
    });
    if (!promo) {
      throw new EntityNotFoundError('Promotion', promotionId);
    }
    if (promo.method !== 'MANUAL') {
      throw new BusinessRuleViolationError(
        `Promotion ${promotionId} is method=${promo.method}, not MANUAL. Use veto/opt-in endpoints for AUTOMATIC promotions.`,
        'PROMOTION_IS_NOT_MANUAL',
      );
    }
  }

  /**
   * Domain → wire shape. Enriches the entity's own `toResponse()` with
   * the lazy `effectiveStatus` so callers don't have to recompute. The
   * entity carries the persisted status verbatim; the lazy field is a
   * pure view-only addition.
   *
   * WU4 — also threads the customer snapshot through. The repository
   * returns the entity without the customer row (to keep the
   * `findById` aggregate lean), so the service does a single
   * `findUnique` per read here. The PDF preview + send flow consume
   * `customer.email` directly from the wire shape.
   *
   * Assign-seller — resolves the seller's display name via
   * `loadSellerNameForWire` (fallback: the raw UUID) and surfaces
   * `seller: { id, name }` on the wire. Like the per-row customer
   * lookup, this is one `findUnique` per `toResponse` call — the
   * `findAll` path maps rows in a `Promise.all`, consistent with the
   * existing per-row customer enrichment.
   */
  private async toResponse(
    draft: Quotation,
    customer: {
      id: string;
      firstName: string;
      lastName: string | null;
      email: string | null;
    } | null = null,
    /** Pre-loaded linked-sale statuses (list path); loaded on demand otherwise. */
    saleStatuses?: ReadonlyMap<string, QuotationLinkedSaleStatus>,
    /** audit D16 / D18 — notices of the recompute this request ran. */
    outcome: RecomputeOutcome = NO_OUTCOME,
  ): Promise<QuotationResponseDto> {
    const wire = draft.toResponse();
    await this.resolvePromotionTitles(wire);
    const sellerName = await this.loadSellerNameForWire(draft.sellerUserId);
    const saleId = draft.convertedSaleId;
    const statuses =
      saleStatuses ?? (await this.loadLinkedSaleStatuses([saleId]));
    return {
      ...wire,
      effectiveStatus: draft.getEffectiveStatus(),
      customer,
      seller: { id: draft.sellerUserId, name: sellerName },
      saleStatus: saleId ? (statuses.get(saleId) ?? null) : null,
      promotionNotices: outcome.notices,
    } as QuotationResponseDto;
  }

  /**
   * audit COT-06 — the line's promotion title is not persisted, so a
   * reloaded quotation used to show the promotion UUID as the card title.
   * Resolve every missing title in ONE tenant-scoped query (only when a
   * title is missing); a deleted promotion keeps the id fallback.
   */
  private async resolvePromotionTitles(
    wire: ReturnType<Quotation['toResponse']>,
  ): Promise<void> {
    const missing = new Set<string>();
    for (const item of wire.items) {
      if (item.promotionId && !item.discountTitle)
        missing.add(item.promotionId);
    }
    for (const promo of wire.appliedPromotions) {
      if (promo.title === promo.promotionId) missing.add(promo.promotionId);
    }
    if (missing.size === 0) return;
    const rows = (await this.tenantPrisma.getClient().promotion.findMany({
      where: { id: { in: [...missing] } },
      select: { id: true, title: true },
    })) as Array<{ id: string; title: string }>;
    const titles = new Map(rows.map((row) => [row.id, row.title]));
    for (const item of wire.items) {
      if (item.promotionId && !item.discountTitle) {
        item.discountTitle = titles.get(item.promotionId) ?? null;
      }
    }
    for (const promo of wire.appliedPromotions) {
      if (promo.title === promo.promotionId) {
        promo.title = titles.get(promo.promotionId) ?? promo.title;
      }
    }
  }

  /**
   * "Ver venta" — status of the linked sales, in ONE tenant-scoped query.
   * Ids without a row (sale deleted) are absent from the map. No query
   * when nothing is linked.
   */
  private async loadLinkedSaleStatuses(
    saleIds: ReadonlyArray<string | null>,
  ): Promise<Map<string, QuotationLinkedSaleStatus>> {
    const ids = [...new Set(saleIds.filter((id): id is string => id !== null))];
    if (ids.length === 0) return new Map();
    const rows = await this.tenantPrisma.getClient().sale.findMany({
      where: { id: { in: ids }, tenantId: this.tenantPrisma.getTenantId() },
      select: { id: true, status: true },
    });
    return new Map(
      rows.map((row) => [row.id, row.status as QuotationLinkedSaleStatus]),
    );
  }

  /**
   * WU4 — Lookup helper for the wire `customer` field. Returns null
   * when the quotation has no customer assigned. Returns the snapshot
   * `{ id, firstName, lastName, email }` when assigned — the email
   * rides along so the PDF preview / send flow can stamp the
   * recipient address on the rendered document.
   *
   * The wire surface uses `firstName` + `lastName` (the Customer
   * schema splits them, no `name` column). Consumers that need a
   * single display name compose `${firstName} ${lastName}` at the
   * presentation boundary (PDF template + email template).
   *
   * Reads from the same tenant-scoped Prisma client the rest of the
   * service uses, so the cross-tenant guard is implicit.
   */
  private async loadCustomerForWire(customerId: string | null): Promise<{
    id: string;
    firstName: string;
    lastName: string | null;
    email: string | null;
  } | null> {
    if (!customerId) return null;
    const prisma = this.tenantPrisma.getClient();
    const row = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    if (!row) return null;
    return {
      id: row.id,
      firstName: row.firstName,
      lastName: row.lastName ?? null,
      email: row.email ?? null,
    };
  }

  /**
   * Resolve a seller user's display name for the quotation email.
   *
   * The quotation DTO carries only `sellerUserId`; the email template
   * renders a human-readable name. Reads the tenant-scoped `user`
   * table by id and returns `name` when found, falling back to the
   * raw id so an email never renders an empty Vendedor row.
   */
  private async loadSellerNameForWire(sellerUserId: string): Promise<string> {
    const prisma = this.tenantPrisma.getClient();
    const row = await prisma.user.findUnique({
      where: { id: sellerUserId },
      select: { name: true },
    });
    return row?.name ?? sellerUserId;
  }
}

/**
 * Format cents as a fixed-decimal currency string (`$X.XX`). Mirrors
 * the helper in the PDF templates — duplicated here (not shared via
 * the PDF module) because the email body and the PDF render are two
 * independent consumers; hoisting would require a shared "utils"
 * module that neither context currently owns. If a third consumer
 * appears the helpers should converge.
 */
function formatCurrency(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents) / 100;
  return `${sign}$${abs.toFixed(2)}`;
}

/**
 * Format a quotation timestamp as a readable Spanish date-time
 * (`DD/MM/YYYY, HH:MM`). The email template contract says the service
 * owns localization, so we never send a raw ISO string to the inbox.
 *
 * Uses `Intl.DateTimeFormat('es-MX')` (same locale as the receipt
 * header and sibling email templates) and falls back to the raw ISO
 * input if the value cannot be parsed.
 */
function formatEmailDate(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? value : '';
  }
  try {
    return new Intl.DateTimeFormat('es-MX', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().replace('T', ' ').slice(0, 16);
  }
}
