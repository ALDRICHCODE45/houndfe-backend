/**
 * PrismaQuotationRepository — Infrastructure adapter for IQuotationRepository.
 *
 * Mirrors the PrismaSaleRepository's upsert pattern: write the root row
 * via `upsert`, delete-then-createMany for the items + promotion junction
 * rows so the in-memory aggregate is the single source of truth. Reload
 * via `findById` after write so the returned entity carries the canonical
 * DB-side `createdAt` / `updatedAt` timestamps.
 *
 * All reads/writes are scoped to the current tenant via
 * `TenantPrismaService`. Cross-tenant access returns `null` / empty arrays
 * (HTTP layer translates to 404).
 */
import { Injectable } from '@nestjs/common';
import { bulkLineSnapshot } from '../../products/domain/bulk-line';
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import {
  QuotationAlreadyConvertedError,
  QuotationNotDraftError,
} from '../domain/quotation.errors';
import {
  Quotation,
  type QuotationCancelReason,
  type QuotationStatus,
} from '../domain/quotation.entity';
import type {
  IQuotationRepository,
  QuotationFindAllQuery,
  QuotationFindAllResult,
} from '../domain/quotation.repository';
import type { QuotationIvaRateClassification } from '../domain/quotation-tax.types';
import { quotationFolioSearchSuffix } from '../domain/quotation-folio';
import { allocateQuotationFolio } from './quotation-folio.allocator';

const QUOTATION_INCLUDE = {
  items: true,
  promotionVetoes: { select: { promotionId: true } },
  promotionOptIns: { select: { promotionId: true } },
  // audit-fixes D16 — the applied ORDER promotion (0..1 row).
  appliedOrderPromotion: true,
} satisfies Prisma.QuotationInclude;

type QuotationWithRelations = Prisma.QuotationGetPayload<{
  include: typeof QUOTATION_INCLUDE;
}>;

@Injectable()
export class PrismaQuotationRepository implements IQuotationRepository {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  private requireTenantId(): string {
    const tenantId = this.tenantPrisma.getTenantId();
    if (!tenantId) {
      throw new BusinessRuleViolationError(
        'TENANT_CONTEXT_REQUIRED',
        'TENANT_CONTEXT_REQUIRED',
      );
    }
    return tenantId;
  }

  /**
   * quotation-sale-conversion / T1 — tenant-qualified `FOR UPDATE` lock on
   * the root row, returning the COMMITTED lifecycle facts the write guards
   * need. Same lock the conversion takes, so a draft write and a conversion
   * of the same quotation are strictly serialized. Must run inside a
   * transaction (the lock lives until commit / rollback).
   */
  private async lockRoot(
    id: string,
    tenantId: string,
  ): Promise<{
    status: QuotationStatus;
    convertedSaleId: string | null;
  } | null> {
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{ status: QuotationStatus; convertedSaleId: string | null }>
    >`
      SELECT status::text AS status, "convertedSaleId"
      FROM quotations
      WHERE id = ${id} AND "tenantId" = ${tenantId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  // ============================================================
  // save — ONE transaction: lock the root, guard, write the root, replace
  // items + junctions. Joins an ambient transaction when present.
  // ============================================================
  async save(quotation: Quotation): Promise<Quotation> {
    // quotation-sale-conversion / T1 (verifier M2) — atomic. The root row
    // lock is held from the first statement until commit, and the
    // conversion takes the same lock before reading the quotation, so a
    // concurrent conversion sees either the full old or the full new
    // quotation (items, vetoes, opt-ins included), never a mix. A save that
    // loses the race to a conversion is rejected before ANY write.
    return this.tenantPrisma.runInTransaction(() => this.saveLocked(quotation));
  }

  private async saveLocked(quotation: Quotation): Promise<Quotation> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    // audit-decisions-r2 T9 / S14 — the root totals are the aggregate's
    // `recomputeTotals()` (the API's numbers), so the list min/max total
    // filter, the sort by total and global search read real totals.
    const totals = quotation.recomputeTotals();
    const rootData = {
      sellerUserId: quotation.sellerUserId,
      customerId: quotation.customerId,
      globalPriceListId: quotation.globalPriceListId,
      priceListExplicitlySet: quotation.priceListExplicitlySet,
      status: quotation.status,
      expiresAt: quotation.expiresAt,
      cancelReason: quotation.cancelReason,
      canceledAt: quotation.canceledAt,
      subtotalCents: totals.subtotalCents,
      discountCents: totals.discountCents,
      totalCents: totals.totalCents,
      manuallyEnded: quotation.manuallyEnded,
      customerNotes: quotation.customerNotes,
      taxRate: quotation.taxRate,
      // quotation-sale-conversion / T1 — the link is owned by the
      // conversion CAS; `save` only round-trips the loaded value.
      convertedSaleId: quotation.convertedSaleId,
      convertedAt: quotation.convertedAt,
      // audit-fixes COT-16 — stamped by `send()`, round-tripped otherwise.
      sentAt: quotation.sentAt,
    };

    const existing = await this.lockRoot(quotation.id, tenantId);
    // A row that already became a live sale is read-only for every
    // aggregate that is not itself the converted one (stale DRAFT read →
    // conversion → late save). Rejected under the lock, before any write.
    if (
      existing &&
      existing.status === 'CONVERTED_TO_SALE' &&
      existing.convertedSaleId !== null &&
      quotation.status !== 'CONVERTED_TO_SALE'
    ) {
      throw new QuotationNotDraftError('CONVERTED_TO_SALE');
    }

    if (!existing) {
      // global-search T1 (S5) — the folio is assigned HERE, once, at
      // creation (every quotation — DRAFT included — is findable by
      // folio; unlike sales there is no confirm step to defer to). The
      // counter increment runs in THIS transaction, so it is serialized per
      // tenant/month and rolled back together with a failed insert.
      // `createdAt` is pinned to the same instant so the folio month always
      // equals the row's UTC creation month (the backfill rule).
      //
      // audit D19 / COT-17 (owner: «el folio se asigna al guardar») — a row
      // is only ever created by an explicit user action: the first real
      // action of «Nueva cotización» (POST /quotations/drafts, sent by the
      // POS with the first product / customer — FE 2026-12-05) or «Pasar a
      // cotización» (POST /quotations/from-sale/:saleId). Opening the editor
      // no longer creates a draft, so allocating at creation IS «al guardar».
      const createdAt = new Date();
      const folio = await allocateQuotationFolio(prisma, tenantId, createdAt);
      // `tenantId` rides along explicitly so a row can never land in the
      // wrong tenant (the FK to Tenant rejects a bogus id).
      await prisma.quotation.create({
        data: {
          id: quotation.id,
          tenantId,
          folio,
          createdAt,
          ...rootData,
        } as Prisma.QuotationUncheckedCreateInput,
      });
    } else {
      // quotation-sale-conversion / T1 — the root write is a compare-and-
      // set: an aggregate that is NOT converted can never overwrite a row
      // that already became a live sale (stale DRAFT read → concurrent
      // conversion → late save). Under READ COMMITTED the UPDATE re-checks
      // the WHERE after waiting on the conversion's row lock, and it runs
      // BEFORE any item / junction write, so a rejected save leaves the
      // converted row untouched.
      const updated = await prisma.quotation.updateMany({
        where: {
          id: quotation.id,
          tenantId,
          ...(quotation.status === 'CONVERTED_TO_SALE'
            ? {}
            : {
                OR: [
                  { status: { not: 'CONVERTED_TO_SALE' } },
                  { convertedSaleId: null },
                ],
              }),
        },
        data: { ...rootData, updatedAt: new Date() },
      });
      if (updated.count !== 1) {
        throw new QuotationNotDraftError('CONVERTED_TO_SALE');
      }
    }

    // Delete-then-createMany for items (mirrors PrismaSaleRepository).
    if (quotation.items.length > 0) {
      await prisma.quotationItem.deleteMany({
        where: { quotationId: quotation.id },
      });
      await prisma.quotationItem.createMany({
        data: quotation.items.map((item) => ({
          id: item.id,
          quotationId: quotation.id,
          productId: item.productId,
          variantId: item.variantId,
          productName: item.productName,
          variantName: item.variantName,
          quantity: item.quantity,
          unitPriceCents: item.unitPriceCents,
          unitPriceCurrency: item.unitPriceCurrency,
          priceSource: item.priceSource,
          appliedPriceListId: item.appliedPriceListId,
          customPriceCents: item.customPriceCents,
          discountType: item.discountType,
          discountValue: item.discountValue,
          discountAmountCents: item.discountAmountCents,
          promotionId: item.promotionId,
          // audit-fixes D16 / D18 — whole-line reward state.
          rewardKind: item.rewardKind,
          rewardDiscountPercent: item.rewardDiscountPercent,
          rewardUnitCount: item.rewardUnitCount,
          cappedUnits: item.cappedUnits,
          // WU1 — round-trip the parent-product IVA snapshot verbatim.
          // Nulls stay nulls: historic (pre-migration) rows must never
          // gain a fabricated snapshot.
          taxableBaseCents: item.taxableBaseCents,
          ivaRateClassification: item.ivaRateClassification,
          chargeProductTaxesSnapshot: item.chargeProductTaxesSnapshot,
          // bulk-selling / T2 (S9) — scale / presentation / amount snapshot.
          ...item.bulkColumns,
          tenantId,
        })) as Prisma.QuotationItemCreateManyInput[],
      });
    } else {
      // Explicit empty clear — the entity's clearItems() path lands here.
      await prisma.quotationItem.deleteMany({
        where: { quotationId: quotation.id },
      });
    }

    // Delete-then-createMany for veto rows (mirrors SalePromotionVeto).
    await prisma.quotationPromotionVeto.deleteMany({
      where: { quotationId: quotation.id, tenantId },
    });
    if (quotation.vetoedPromotionIds.length > 0) {
      await prisma.quotationPromotionVeto.createMany({
        data: quotation.vetoedPromotionIds.map((promotionId) => ({
          quotationId: quotation.id,
          promotionId,
          tenantId,
        })),
      });
    }

    // Delete-then-createMany for opt-in rows (mirrors SalePromotionOptIn).
    // audit-fixes D16 — the applied ORDER promotion: upsert on the unique
    // quotationId when set, delete when cleared (mirrors the sale repo's
    // `sale_promotion_applied` write). tenantId is explicit: the model is
    // not in the tenant auto-scope allowlist.
    const order = quotation.appliedOrderPromotion;
    if (order) {
      const data = {
        promotionId: order.promotionId,
        discountType: order.discountType,
        discountValue: order.discountValue,
        discountAmountCents: order.discountAmountCents,
        discountTitle: order.discountTitle,
      };
      await prisma.quotationPromotionApplied.upsert({
        // verify D3 — tenant-qualified match (not in the auto-scope list).
        where: { quotationId: quotation.id, tenantId },
        create: { quotationId: quotation.id, tenantId, ...data },
        update: data,
      });
    } else {
      await prisma.quotationPromotionApplied.deleteMany({
        where: { quotationId: quotation.id, tenantId },
      });
    }

    await prisma.quotationPromotionOptIn.deleteMany({
      where: { quotationId: quotation.id, tenantId },
    });
    if (quotation.optedInManualPromotionIds.length > 0) {
      await prisma.quotationPromotionOptIn.createMany({
        data: quotation.optedInManualPromotionIds.map((promotionId) => ({
          quotationId: quotation.id,
          promotionId,
          tenantId,
        })),
      });
    }

    // Reload via findById so the returned entity carries the canonical
    // DB-side timestamps (createdAt / updatedAt) and any default values
    // that Postgres generated on insert.
    return (await this.findById(quotation.id))!;
  }

  // ============================================================
  // findById — full include, tenant-scoped
  // ============================================================
  async findById(id: string): Promise<Quotation | null> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    const data = await prisma.quotation.findFirst({
      where: { id, tenantId },
      include: QUOTATION_INCLUDE,
    });

    if (!data) return null;
    return this.toDomain(data);
  }

  // ============================================================
  // findAll — pagination + filters, tenant-scoped
  // ============================================================
  async findAll(query: QuotationFindAllQuery): Promise<QuotationFindAllResult> {
    const prisma = this.tenantPrisma.getClient();
    const { page, limit, sortBy = 'createdAt', sortOrder = 'desc' } = query;

    const skip = (page - 1) * limit;
    const where = this.buildWhere(query);

    const [rows, total] = await Promise.all([
      prisma.quotation.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
        include: QUOTATION_INCLUDE,
      }),
      prisma.quotation.count({ where }),
    ]);

    return {
      data: rows.map((r) => this.toDomain(r)),
      total,
    };
  }

  /**
   * Compose the `where` clause for findAll. Each filter is a single
   * clause; multiple clauses are AND-ed (mirrors the Sale repository's
   * `buildExtendedWhere`). A single clause is returned directly so the
   * generated SQL stays flat when there is only one filter.
   *
   * Semantics: OR inside each multi-value group (`status`, `customerId`,
   * `search` first/last name/folio), AND between groups. `expiresAt`/`totalCents`
   * ranges use `!== undefined` checks so a `0` bound (e.g. minTotalCents=0)
   * is honored.
   */
  private buildWhere(query: QuotationFindAllQuery): Prisma.QuotationWhereInput {
    const andClauses: Prisma.QuotationWhereInput[] = [];

    if (query.status?.length) {
      andClauses.push(this.effectiveStatusWhere(query.status, new Date()));
    }

    if (query.customerId?.length) {
      andClauses.push({ customerId: { in: query.customerId } });
    }

    const search = query.search?.trim();
    if (search) {
      // global-search T1 (S5) — the folio is searchable like the sale
      // folio in `listSales`: a purely numeric query matches the six-digit
      // sequence suffix (`45` → `…-000045`, never the year/month digits);
      // anything else is a case-insensitive `contains` (covers the exact
      // folio and prefixes such as `C-202612`).
      const folioSuffix = quotationFolioSearchSuffix(search);
      andClauses.push({
        OR: [
          {
            customer: { firstName: { contains: search, mode: 'insensitive' } },
          },
          { customer: { lastName: { contains: search, mode: 'insensitive' } } },
          folioSuffix
            ? { folio: { endsWith: `-${folioSuffix}` } }
            : { folio: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    if (query.createdFrom || query.createdTo) {
      const createdRange: Prisma.DateTimeFilter = {};
      if (query.createdFrom) {
        createdRange.gte = query.createdFrom;
      }
      if (query.createdTo) {
        createdRange.lte = query.createdTo;
      }
      andClauses.push({ createdAt: createdRange });
    }

    if (query.expiresFrom !== undefined || query.expiresTo !== undefined) {
      andClauses.push({
        expiresAt: {
          ...(query.expiresFrom !== undefined
            ? { gte: query.expiresFrom }
            : {}),
          ...(query.expiresTo !== undefined ? { lte: query.expiresTo } : {}),
        },
      });
    }

    if (
      query.minTotalCents !== undefined ||
      query.maxTotalCents !== undefined
    ) {
      andClauses.push({
        totalCents: {
          ...(query.minTotalCents !== undefined
            ? { gte: query.minTotalCents }
            : {}),
          ...(query.maxTotalCents !== undefined
            ? { lte: query.maxTotalCents }
            : {}),
        },
      });
    }

    return andClauses.length === 1 ? andClauses[0] : { AND: andClauses };
  }

  /**
   * audit COT-03 — the `status` filter matches the EFFECTIVE status the wire
   * shows (`Quotation.getEffectiveStatus`): a DRAFT / SENT row whose
   * `expiresAt` already passed is EXPIRED (it leaves the «Borradores» /
   * «Enviadas» tabs and appears under «Expiradas»). CANCELLED and
   * CONVERTED_TO_SALE are terminal and never lazily expire. OR between the
   * requested statuses.
   */
  private effectiveStatusWhere(
    statuses: ReadonlyArray<QuotationStatus>,
    now: Date,
  ): Prisma.QuotationWhereInput {
    const notExpired: Prisma.QuotationWhereInput = {
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    };
    const branches = [...new Set(statuses)].map(
      (status): Prisma.QuotationWhereInput => {
        if (status === 'EXPIRED') {
          return {
            OR: [
              { status: 'EXPIRED' },
              { status: { in: ['DRAFT', 'SENT'] }, expiresAt: { lte: now } },
            ],
          };
        }
        if (status === 'DRAFT' || status === 'SENT') {
          return { AND: [{ status }, notExpired] };
        }
        return { status };
      },
    );
    return branches.length === 1 ? branches[0] : { OR: branches };
  }

  // ============================================================
  // delete — hard delete with cascade
  // ============================================================
  async delete(id: string): Promise<void> {
    // quotation-sale-conversion / T1 (verifier M1) — the status rule is
    // enforced HERE, under the row lock, not only on the caller's earlier
    // unlocked read: a conversion (or send) that committed in between makes
    // the delete fail with the matching error and delete nothing.
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.tenantPrisma.getClient();
      const tenantId = this.requireTenantId();
      const row = await this.lockRoot(id, tenantId);
      // Idempotent: a missing (or cross-tenant) id does NOT throw.
      if (!row) return;
      if (row.status === 'CONVERTED_TO_SALE') {
        throw new QuotationAlreadyConvertedError(id, row.convertedSaleId);
      }
      if (row.status !== 'DRAFT' && row.status !== 'CANCELLED') {
        throw new BusinessRuleViolationError(
          `Quotation is in ${row.status} status; only DRAFT and CANCELLED can be deleted`,
          'QUOTATION_CANNOT_DELETE',
        );
      }
      // Belt and braces: the DELETE itself repeats the status condition.
      await prisma.quotation.deleteMany({
        where: { id, tenantId, status: { in: ['DRAFT', 'CANCELLED'] } },
      });
    });
  }

  // ============================================================
  // Mapper — Prisma row → domain entity
  // ============================================================
  private toDomain(data: QuotationWithRelations): Quotation {
    return Quotation.fromPersistence({
      id: data.id,
      sellerUserId: data.sellerUserId,
      customerId: data.customerId,
      globalPriceListId: data.globalPriceListId,
      priceListExplicitlySet: data.priceListExplicitlySet,
      status: data.status as QuotationStatus,
      expiresAt: data.expiresAt,
      cancelReason: data.cancelReason as QuotationCancelReason | null,
      canceledAt: data.canceledAt,
      // move-user-customer / T10 — read-only (written by the customer move).
      cancelNote: data.cancelNote ?? null,
      // T9 / S14 — the stored root totals are not mapped: the aggregate
      // derives them from the lines (`Quotation.recomputeTotals`).
      manuallyEnded: data.manuallyEnded,
      customerNotes: data.customerNotes,
      taxRate: data.taxRate,
      convertedSaleId: data.convertedSaleId,
      convertedAt: data.convertedAt,
      sentAt: data.sentAt ?? null,
      folio: data.folio,
      items: data.items.map((item) => ({
        id: item.id,
        quotationId: item.quotationId,
        productId: item.productId,
        variantId: item.variantId,
        productName: item.productName,
        variantName: item.variantName,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        unitPriceCurrency: item.unitPriceCurrency,
        priceSource:
          (item.priceSource as 'PRICE_LIST' | 'CUSTOM' | null) ?? 'PRICE_LIST',
        appliedPriceListId: item.appliedPriceListId,
        customPriceCents: item.customPriceCents,
        discountType: item.discountType as 'amount' | 'percentage' | null,
        discountValue: item.discountValue,
        discountAmountCents: item.discountAmountCents ?? 0,
        promotionId: item.promotionId,
        // WU1 — map the persisted IVA snapshot verbatim. Prisma
        // `IvaRate | null` → domain rate union, nulls preserved
        // exactly (historic rows stay incomplete by design).
        taxableBaseCents: item.taxableBaseCents,
        ivaRateClassification:
          item.ivaRateClassification as QuotationIvaRateClassification | null,
        chargeProductTaxesSnapshot: item.chargeProductTaxesSnapshot,
        // audit-fixes D16 / D18 — whole-line reward state.
        rewardKind: item.rewardKind as
          | 'BUY_X_GET_Y'
          | 'ADVANCED'
          | 'CAPPED_DISCOUNT'
          | null,
        rewardDiscountPercent: item.rewardDiscountPercent,
        rewardUnitCount: item.rewardUnitCount,
        cappedUnits: item.cappedUnits,
        // bulk-selling / T2 (S9) — scale / presentation / amount snapshot.
        ...bulkLineSnapshot(item),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
      vetoedPromotionIds: data.promotionVetoes.map((v) => v.promotionId),
      optedInManualPromotionIds: data.promotionOptIns.map((o) => o.promotionId),
      appliedOrderPromotion: data.appliedOrderPromotion
        ? {
            promotionId: data.appliedOrderPromotion.promotionId,
            discountType: data.appliedOrderPromotion.discountType as
              | 'amount'
              | 'percentage'
              | null,
            discountValue: data.appliedOrderPromotion.discountValue,
            discountAmountCents: data.appliedOrderPromotion.discountAmountCents,
            discountTitle: data.appliedOrderPromotion.discountTitle,
          }
        : null,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    });
  }
}
