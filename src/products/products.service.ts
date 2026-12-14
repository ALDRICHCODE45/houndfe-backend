/**
 * ProductsService - Application layer (Use Cases).
 *
 * Orchestrates domain logic and infrastructure for the Product aggregate.
 * Handles: Product CRUD, Variants, Lots, PriceLists, TierPrices, Images.
 */
import { Inject, Injectable } from '@nestjs/common';
import { Product } from './domain/product.entity';
import type { IProductRepository } from './domain/product.repository';
import type { QuotationIvaRateClassification } from '../quotations/domain/quotation-tax.types';
import { PRODUCT_REPOSITORY } from './domain/product.repository';
import { FilesService } from '../files/files.service';
import { SatCatalogService } from '../sat-catalog/sat-catalog.service';
import { productSearchTerms } from './domain/product-search-terms';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import {
  ListProductsQueryDto,
  type ProductArchivedFilter,
} from './dto/list-products-query.dto';
import { CreateVariantDto, UpdateVariantDto } from './dto/variant.dto';
import { CreateLotDto, UpdateLotDto } from './dto/lot.dto';
import { UpdatePriceListDto } from './dto/price-list.dto';
import { CreateImageDto } from './dto/image.dto';
import {
  BulkUpsertVariantPricesDto,
  UpsertVariantPriceDto,
} from './dto/variant-price.dto';
import {
  EntityNotFoundError,
  EntityAlreadyExistsError,
  BusinessRuleViolationError,
  InvalidArgumentError,
} from '../shared/domain/domain-error';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { lockCatalogLifecycle } from '../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';
import { barcodeLockKey, barcodeTwins } from './barcode/barcode-format';
import type { StockChange } from '../inventory/domain/stock-journal.types';
import { ProductStockJournal } from './infrastructure/product-stock-journal';
import {
  bulkFields,
  quantityDisplays,
  withQuantityDisplays,
  type BulkFields,
} from './bulk/bulk-display';
import {
  loadPresentationViews,
  toPresentationView,
  type PresentationView,
} from './bulk/bulk-presentation-reads';
import {
  displayUnitFor,
  isBulkUnit,
  type BulkDisplayUnit,
} from './domain/bulk-quantity';
import { presentationNotFound, unprocessable } from './bulk/bulk-http-errors';
import {
  backorderStockFields,
  loadReservedStock,
  reservedBreakdown,
  type ReservedBreakdown,
  type ReservedStockIndex,
} from '../inventory/infrastructure/backorder-reserved-stock';
import { ProductHasActiveBackordersError } from './domain/product-has-active-backorders.error';
import { VariantHasBackordersError } from './domain/variant-has-backorders.error';
import {
  assertNoDirectQuantityEdit,
  LotHasStockError,
  StockTrackingHasStockError,
} from './domain/product-stock.errors';
import type { IvaRateValue } from './domain/value-objects/iva-rate.value-object';
import type { IepsRateValue } from './domain/value-objects/ieps-rate.value-object';
import type { PurchaseCostModeValue } from './domain/value-objects/purchase-cost.value-object';
import {
  computeNetPriceMargin,
  priceTaxMultiplier,
} from './domain/price-margin';
import {
  ProductInUseError,
  productInUseCodeFromFkMeta,
} from './domain/product-in-use.error';
import type { ProductType, UnitOfMeasure } from './domain/product.entity';
import {
  assertAxisPermutation,
  composeVariantName,
  findCombinationCollision,
  legacyOptionInput,
  normalizeAxisNames,
  PRODUCT_AXES_REQUIRE_VARIANTS,
  resolveNewAxisValues,
  resolveVariantAxisValues,
  VARIANT_AXIS_VALUE_MISSING,
  variantCombinationKey,
  VariantCombinationDuplicateError,
  type ResolvedAxisValue,
  type VariantAxis,
  type VariantOptionInput,
} from './domain/variant-axes';
import {
  Prisma,
  ProductType as PrismaProductType,
  UnitOfMeasure as PrismaUnitOfMeasure,
  IvaRate as PrismaIvaRate,
  IepsRate as PrismaIepsRate,
  PurchaseCostMode as PrismaPurchaseCostMode,
  CatalogPublishMode,
  CatalogStockPresentation,
} from '@prisma/client';

const POS_CATALOG_INCLUDE = Prisma.validator<Prisma.ProductInclude>()({
  category: { select: { id: true, name: true } },
  brand: { select: { id: true, name: true } },
  images: {
    orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
    take: 5,
    where: { variantId: null },
  },
  priceLists: {
    where: { globalPriceList: { isDefault: true } },
    include: {
      globalPriceList: { select: { name: true, isDefault: true } },
    },
    take: 1,
  },
  variants: {
    include: {
      images: {
        orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
        take: 5,
      },
      variantPrices: {
        where: { priceList: { globalPriceList: { isDefault: true } } },
        include: {
          priceList: {
            select: {
              globalPriceList: {
                select: { name: true, isDefault: true },
              },
            },
          },
        },
        take: 1,
      },
    },
  },
  // bulk-read-gaps (FE report 3) — active presentations, so a cashier with
  // read:Sale (no read:Product) can sell packs.
  bulkPresentations: {
    where: { archivedAt: null },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  },
});

/**
 * multi-axis-variants (S6) — a variant's values with their axis, so the
 * response can list `options: [{axis, value}]` in axis order.
 */
const VARIANT_OPTION_VALUES_SELECT = {
  select: {
    value: true,
    axis: { select: { name: true, position: true } },
  },
} as const;

type VariantOptionValueRow = {
  value: string;
  axis: { name: string; position: number };
};

/** S6 — `[{axis, value}]` in axis order (`[]` for a product without axes). */
function variantOptions(
  rows: readonly VariantOptionValueRow[] | null | undefined,
): Array<{ axis: string; value: string }> {
  return [...(rows ?? [])]
    .sort((left, right) => left.axis.position - right.axis.position)
    .map((row) => ({ axis: row.axis.name, value: row.value }));
}

/**
 * linked-products / T8 (S7, doc 75 §3.3) — the variant's `variantLinkKey` in
 * its own branch from the detail's `linkRows` include; null when unlinked,
 * when its group has <= 1 member (reads as unlinked), or when the row was
 * read without the relation.
 */
function variantLinkKeyOf(variant: unknown): string | null {
  const rows = (
    variant as {
      linkRows?: Array<{
        variantLinkKey: string;
        member?: { group?: { _count?: { members?: number } } } | null;
      }>;
    }
  ).linkRows;
  const link = rows?.[0];
  if (!link) return null;
  const members = link.member?.group?._count?.members ?? 0;
  return members > 1 ? link.variantLinkKey : null;
}

/**
 * S6 — response shape of a variant row: internal multi-axis columns out,
 * `options` in (additive).
 */
function presentVariant<T extends object>(
  variant: T,
): Omit<T, 'combinationKey' | 'optionValues'> & {
  options: Array<{ axis: string; value: string }>;
} {
  const copy = { ...variant } as T & {
    combinationKey?: unknown;
    optionValues?: VariantOptionValueRow[] | null;
  };
  const rows = copy.optionValues;
  delete copy.combinationKey;
  delete copy.optionValues;
  return { ...copy, options: variantOptions(rows) };
}

/**
 * S3 — the unique (productId, combinationKey) index is the race-safe
 * backstop of the in-transaction check: map its violation to the 409.
 */
function rethrowCombinationConflict(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002' &&
    JSON.stringify(error.meta?.target ?? '').includes('combinationKey')
  ) {
    throw new VariantCombinationDuplicateError();
  }
  throw error;
}

type PosCatalogProduct = Prisma.ProductGetPayload<{
  include: typeof POS_CATALOG_INCLUDE;
}>;
type PosCatalogVariant = PosCatalogProduct['variants'][number];
type PosCatalogPriceList = PosCatalogProduct['priceLists'][number];
type PosCatalogVariantPrice = PosCatalogVariant['variantPrices'][number];

/**
 * pos-sale-ux-fixes / S3 — non-PUBLICO list rows are created at 0 when the
 * product has no price in that list yet, so a resolved price ≤ 0 from a
 * NON-default list means "no price in this list": the resolver omits it and
 * the caller applies its default (PUBLICO) fallback. The default list itself
 * is the fallback, so its value is returned as-is (even 0).
 */
function isMissingListPrice(
  resolvedCents: number,
  isDefaultList: boolean | undefined,
): boolean {
  return resolvedCents <= 0 && isDefaultList !== true;
}

/**
 * audit-fixes PRODUCTOS-08 — `GET /products?archived=` → WHERE clause.
 * Default (`exclude`) hides archived products; `include` = no filter.
 */
function productArchivedWhere(
  archived: ProductArchivedFilter | undefined,
): Prisma.ProductWhereInput | undefined {
  if (archived === 'include') return undefined;
  if (archived === 'only') return { archivedAt: { not: null } };
  return { archivedAt: null };
}

@Injectable()
export class ProductsService {
  constructor(
    @Inject(PRODUCT_REPOSITORY)
    private readonly productRepo: IProductRepository,
    private readonly prisma: PrismaService,
    private readonly filesService: FilesService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly satCatalog: SatCatalogService,
    private readonly stockJournal: ProductStockJournal,
  ) {}

  // ==================== Product CRUD ====================

  async create(dto: CreateProductDto) {
    const tenantId = this.tenantPrisma.getTenantId();
    const supportedCatalogPriceListIds = (
      dto.supportedCatalogPriceListIds ?? []
    ).map((id) => id.toLowerCase());
    if (
      new Set(supportedCatalogPriceListIds).size !==
      supportedCatalogPriceListIds.length
    ) {
      throw new InvalidArgumentError('Catalog price list selection is invalid');
    }

    // ── Pre-validation: context checks before touching DB ──

    const hasVariants = dto.hasVariants ?? false;
    const useLotsAndExpirations = dto.useLotsAndExpirations ?? false;

    if (dto.variants?.length && !hasVariants) {
      throw new InvalidArgumentError(
        'variants: Cannot provide variants when hasVariants is false',
      );
    }

    if (dto.lots?.length && (!useLotsAndExpirations || hasVariants)) {
      throw new InvalidArgumentError(
        'lots: Lots require useLotsAndExpirations=true and hasVariants=false',
      );
    }

    // ── Pre-validation: intra-batch SKU/barcode uniqueness ──

    const skuSet = new Set<string>();
    const barcodeSet = new Set<string>();

    // A code and its UPC-A ↔ EAN-13 twin count as the same code; both are
    // computed from the trimmed value (what is stored).
    const barcodeKeys = (raw: string) => {
      const code = raw.trim();
      return [code, ...barcodeTwins(code)];
    };

    if (dto.sku) skuSet.add(dto.sku.trim().toUpperCase());
    if (dto.barcode)
      barcodeKeys(dto.barcode).forEach((key) => barcodeSet.add(key));

    if (dto.variants?.length) {
      for (let i = 0; i < dto.variants.length; i++) {
        const v = dto.variants[i];
        if (v.sku) {
          const upper = v.sku.trim().toUpperCase();
          if (skuSet.has(upper)) {
            throw new InvalidArgumentError(
              `variants[${i}].sku: Duplicate SKU "${v.sku}" within the same request`,
            );
          }
          skuSet.add(upper);
        }
        if (v.barcode) {
          const keys = barcodeKeys(v.barcode);
          if (keys.some((key) => barcodeSet.has(key))) {
            throw new InvalidArgumentError(
              `variants[${i}].barcode: Duplicate barcode "${v.barcode}" within the same request`,
            );
          }
          keys.forEach((key) => barcodeSet.add(key));
        }
      }
    }

    // ── Pre-validation: inline images — first isMain wins ──

    if (dto.images?.length) {
      let mainFound = false;
      for (let i = 0; i < dto.images.length; i++) {
        if (dto.images[i].isMain) {
          if (mainFound) dto.images[i].isMain = false;
          else mainFound = true;
        }
      }
    }

    // ── Pre-validation: duplicate priceListId ──

    if (dto.priceLists?.length) {
      const plIds = new Set<string>();
      for (let i = 0; i < dto.priceLists.length; i++) {
        if (plIds.has(dto.priceLists[i].priceListId)) {
          throw new InvalidArgumentError(
            `priceLists[${i}].priceListId: Duplicate priceListId "${dto.priceLists[i].priceListId}" within the same request`,
          );
        }
        plIds.add(dto.priceLists[i].priceListId);
      }
    }

    // ── Pre-validation: DB uniqueness for product-level SKU ──
    //    (barcodes: inside the transaction, under their advisory locks — see
    //    assertCreateBarcodesFree)

    if (dto.sku) {
      const taken = await this.productRepo.isSkuTaken(dto.sku);
      if (taken) throw new EntityAlreadyExistsError('SKU', dto.sku);
    }

    // ── Pre-validation: DB uniqueness for variant SKUs ──

    if (dto.variants?.length) {
      for (let i = 0; i < dto.variants.length; i++) {
        const v = dto.variants[i];
        if (v.sku) {
          const taken = await this.productRepo.isSkuTaken(v.sku);
          if (taken) {
            throw new InvalidArgumentError(
              `variants[${i}].sku: SKU "${v.sku}" already exists`,
            );
          }
        }
      }
    }

    // ── Pre-validation: axes (S1) ──

    const axisNames = normalizeAxisNames(
      (dto.axes ?? []).map((axis) => axis.name),
    );
    if (axisNames.length && !hasVariants) {
      throw new InvalidArgumentError(
        'axes: Cannot provide axes when hasVariants is false',
        PRODUCT_AXES_REQUIRE_VARIANTS,
      );
    }
    const draftAxes: VariantAxis[] = axisNames.map((name) => ({
      id: crypto.randomUUID(),
      name,
    }));

    // ── Pre-validation: variant values (S2, S3) or names (no axes) ──

    const inlineAxisValues: ResolvedAxisValue[][] = [];
    if (dto.variants?.length) {
      const combinations = new Set<string>();
      for (let i = 0; i < dto.variants.length; i++) {
        const v = dto.variants[i];
        const values = this.resolveNewVariantAxisValues(
          draftAxes,
          v,
          `variants[${i}]`,
        );
        inlineAxisValues.push(values);
        if (values.length) {
          const key = variantCombinationKey(values.map((x) => x.value));
          if (combinations.has(key)) {
            throw new VariantCombinationDuplicateError(
              composeVariantName(values.map((x) => x.value)),
            );
          }
          combinations.add(key);
          continue;
        }
        try {
          this.resolveVariantName(v.name, v.option, v.value);
        } catch {
          throw new InvalidArgumentError(
            `variants[${i}]: name is required when option/value are not both provided`,
          );
        }
      }
    }

    // ── Pre-validation: tier prices ──

    if (dto.priceLists?.length) {
      for (let i = 0; i < dto.priceLists.length; i++) {
        const pl = dto.priceLists[i];
        if (pl.tierPrices?.length) {
          try {
            this.validateTierPrices(pl.tierPrices);
          } catch (e) {
            throw new InvalidArgumentError(
              `priceLists[${i}].tierPrices: ${(e as Error).message}`,
            );
          }
        }
      }
    }

    // ── Pre-validation: lot number uniqueness within batch ──

    if (dto.lots?.length) {
      const lotNumbers = new Set<string>();
      for (let i = 0; i < dto.lots.length; i++) {
        const trimmed = dto.lots[i].lotNumber.trim();
        if (lotNumbers.has(trimmed)) {
          throw new InvalidArgumentError(
            `lots[${i}].lotNumber: Duplicate lot number "${trimmed}" within the same request`,
          );
        }
        lotNumbers.add(trimmed);
      }
    }

    // ── Pre-validation: SERVICE rejection of inventory fields (R1) ──
    //
    // The Product entity forces useStock=false / sku=null / barcode=null /
    // brandId=null silently when type=SERVICE, but the user-facing rule
    // is: NEVER accept those fields with type=SERVICE. Returning 400 with
    // a clear message beats silently dropping data — see spec R1.
    if (dto.type === 'SERVICE') {
      if (dto.sku !== undefined && dto.sku !== null) {
        throw new InvalidArgumentError(
          'sku: SERVICE products cannot have a SKU',
        );
      }
      if (dto.barcode !== undefined && dto.barcode !== null) {
        throw new InvalidArgumentError(
          'barcode: SERVICE products cannot have a barcode',
        );
      }
      if (dto.brandId !== undefined && dto.brandId !== null) {
        throw new InvalidArgumentError(
          'brandId: SERVICE products cannot have a brand',
        );
      }
      if (dto.lots?.length) {
        throw new InvalidArgumentError(
          'lots: SERVICE products cannot have lots',
        );
      }
      if (dto.useLotsAndExpirations === true) {
        throw new InvalidArgumentError(
          'useLotsAndExpirations: SERVICE products cannot enable lots',
        );
      }
    }

    // ── Build domain entity ──

    // ── SAT catalog validation (Slice D): create has no prior value, so any
    //    non-empty satKey must exist in the SAT catalog. Empty/absent is
    //    accepted (stores null) — see spec "Strict SAT Key Validation".
    if (dto.satKey) await this.satCatalog.assertExists(dto.satKey);

    const product = Product.create({
      id: crypto.randomUUID(),
      name: dto.name,
      location: dto.location,
      description: dto.description,
      type: (dto.type as ProductType) ?? undefined,
      sku: dto.sku,
      barcode: dto.barcode,
      unit: (dto.unit as UnitOfMeasure) ?? undefined,
      satKey: dto.satKey,
      categoryId: dto.categoryId,
      brandId: dto.brandId,
      sellInPos: dto.sellInPos,
      includeInOnlineCatalog: dto.includeInOnlineCatalog,
      requiresPrescription: dto.requiresPrescription,
      chargeProductTaxes: dto.chargeProductTaxes,
      ivaRate: dto.ivaRate as IvaRateValue | undefined,
      iepsRate: dto.iepsRate as IepsRateValue | undefined,
      purchaseCostMode: dto.purchaseCost?.mode as
        | PurchaseCostModeValue
        | undefined,
      purchaseCostValue: dto.purchaseCost?.valueCents,
      useStock: dto.useStock,
      useLotsAndExpirations: dto.useLotsAndExpirations,
      quantity: dto.quantity,
      minQuantity: dto.minQuantity,
      hasVariants: dto.hasVariants,
      hidePriceInOnlineCatalog: dto.hidePriceInOnlineCatalog,
      onlineStockPresentation: dto.onlineStockPresentation,
      onlineStockPresentationCustomQty: dto.onlineStockPresentationCustomQty,
      supportedCatalogPriceListIds,
    });

    // ── Atomic transaction: create product + all sub-resources ──

    const productId = product.id;
    const p = product.toPersistence();

    const created = this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await this.assertCreateBarcodesFree(dto);
      // Initial stock is journaled (INITIAL) once every bucket row exists.
      const initialStock: StockChange[] = [];
      if (supportedCatalogPriceListIds.length) {
        const bindings = await tx.tenantCatalogPriceList.findMany({
          where: {
            tenantId,
            globalPriceListId: { in: supportedCatalogPriceListIds },
          },
          select: { globalPriceListId: true },
        });
        const boundIds = new Set(
          bindings.map(({ globalPriceListId }) =>
            globalPriceListId.toLowerCase(),
          ),
        );
        if (supportedCatalogPriceListIds.some((id) => !boundIds.has(id))) {
          throw new InvalidArgumentError(
            'Catalog price list selection is invalid',
          );
        }
      }

      // 1. Create product
      await tx.product.create({
        data: {
          id: p.id,
          name: p.name,
          location: p.location,
          description: p.description,
          type: p.type as PrismaProductType,
          sku: p.sku,
          barcode: p.barcode,
          unit: p.unit as PrismaUnitOfMeasure,
          satKey: p.satKey,
          categoryId: p.categoryId,
          brandId: p.brandId,
          sellInPos: p.sellInPos,
          includeInOnlineCatalog: p.includeInOnlineCatalog,
          requiresPrescription: p.requiresPrescription,
          chargeProductTaxes: p.chargeProductTaxes,
          ivaRate: p.ivaRate as PrismaIvaRate,
          iepsRate: p.iepsRate as PrismaIepsRate,
          purchaseCostMode: p.purchaseCostMode as PrismaPurchaseCostMode,
          purchaseNetCostCents: p.purchaseNetCostCents,
          purchaseGrossCostCents: p.purchaseGrossCostCents,
          useStock: p.useStock,
          useLotsAndExpirations: p.useLotsAndExpirations,
          quantity: 0,
          minQuantity: p.minQuantity,
          hasVariants: p.hasVariants,
          hidePriceInOnlineCatalog: p.hidePriceInOnlineCatalog,
          onlineStockPresentation: p.onlineStockPresentation,
          onlineStockPresentationCustomQty: p.onlineStockPresentationCustomQty,
          tenantId,
        } as Prisma.ProductUncheckedCreateInput,
      });
      if (p.quantity > 0) {
        initialStock.push({
          bucket: { kind: 'PRODUCT_UNTRACKED', productId },
          delta: p.quantity,
        });
      }

      // 1b. multi-axis-variants (S1) — ordered axes; position = index.
      if (draftAxes.length) {
        await tx.productAxis.createMany({
          data: draftAxes.map((axis, position) => ({
            id: axis.id,
            productId,
            tenantId,
            name: axis.name,
            position,
          })),
        });
      }

      // 2. Create default price lists for all global price lists
      const globalLists = await tx.globalPriceList.findMany({
        select: { id: true, isDefault: true },
      });

      if (globalLists.length) {
        await tx.priceList.createMany({
          data: globalLists.map((globalList) => ({
            productId,
            globalPriceListId: globalList.id,
            priceCents: globalList.isDefault ? (dto.priceCents ?? 0) : 0,
            tenantId,
          })) as Prisma.PriceListCreateManyInput[],
        });
      }

      // 3. Create inline variants (if provided)
      if (dto.variants?.length) {
        const priceLists = await tx.priceList.findMany({
          where: { productId },
          select: { id: true },
        });

        for (const [index, variantDto] of dto.variants.entries()) {
          const createdVariant = await tx.variant.create({
            data: {
              productId,
              ...this.variantIdentityData(
                inlineAxisValues[index] ?? [],
                variantDto,
                tenantId,
              ),
              sku: variantDto.sku?.trim().toUpperCase() || null,
              barcode: variantDto.barcode?.trim() || null,
              quantity: 0,
              minQuantity: this.normalizeVariantMinQuantity(
                product.useStock,
                variantDto.minQuantity,
              ),
              purchaseNetCostCents: variantDto.purchaseNetCostCents ?? null,
              // F1.WU4d2 — inline variants start in full inheritance.
              catalogPublishMode: CatalogPublishMode.INHERIT,
              onlineStockPresentation: null,
              onlineStockPresentationCustomQty: null,
              tenantId,
            } as Prisma.VariantUncheckedCreateInput,
          });

          if ((variantDto.quantity ?? 0) > 0) {
            initialStock.push({
              bucket: {
                kind: 'VARIANT',
                productId,
                variantId: createdVariant.id,
              },
              delta: variantDto.quantity as number,
            });
          }

          // Create variant price entries for each product price list
          if (priceLists.length) {
            await tx.variantPrice.createMany({
              data: priceLists.map((pl) => ({
                variantId: createdVariant.id,
                priceListId: pl.id,
                priceCents: 0,
                tenantId,
              })) as Prisma.VariantPriceCreateManyInput[],
            });
          }
        }
      }

      // 4. Create inline lots (if provided)
      if (dto.lots?.length) {
        const lotIds = dto.lots.map(() => crypto.randomUUID());
        await tx.lot.createMany({
          data: dto.lots.map((lotDto, index) => ({
            id: lotIds[index],
            productId,
            lotNumber: lotDto.lotNumber.trim(),
            quantity: 0,
            manufactureDate: lotDto.manufactureDate
              ? new Date(lotDto.manufactureDate)
              : null,
            expirationDate: new Date(lotDto.expirationDate),
            tenantId,
          })) as Prisma.LotCreateManyInput[],
        });
        dto.lots.forEach((lotDto, index) => {
          if ((lotDto.quantity ?? 0) > 0) {
            initialStock.push({
              bucket: { kind: 'LOT', productId, lotId: lotIds[index] },
              delta: lotDto.quantity as number,
            });
          }
        });
      }

      await this.stockJournal.recordInitial(productId, initialStock);

      // 5. Apply inline price list overrides (if provided)
      if (dto.priceLists?.length) {
        // Validate that all referenced global price lists exist
        const globalPlIds = dto.priceLists.map((pl) => pl.priceListId);
        const existingGlobals = await tx.globalPriceList.findMany({
          where: { id: { in: globalPlIds } },
          select: { id: true },
        });
        const existingGlobalIds = new Set(existingGlobals.map((g) => g.id));

        for (let i = 0; i < dto.priceLists.length; i++) {
          if (!existingGlobalIds.has(dto.priceLists[i].priceListId)) {
            throw new InvalidArgumentError(
              `priceLists[${i}].priceListId: Global price list "${dto.priceLists[i].priceListId}" not found`,
            );
          }
        }

        // Apply price overrides to the product's price lists
        for (const plDto of dto.priceLists) {
          const priceList = await tx.priceList.findFirst({
            where: { productId, globalPriceListId: plDto.priceListId },
          });

          if (priceList) {
            await tx.priceList.update({
              where: { id: priceList.id },
              data: {
                priceCents: plDto.priceCents,
                ...(plDto.tierPrices !== undefined
                  ? {
                      tierPrices: {
                        deleteMany: {},
                        create: (plDto.tierPrices ?? []).map((t) => ({
                          minQuantity: t.minQuantity,
                          priceCents: t.priceCents,
                          tenantId,
                        })) as Prisma.TierPriceUncheckedCreateWithoutPriceListInput[],
                      },
                    }
                  : {}),
              },
            });
          }
        }
      }

      // 6. Create inline images (if provided)
      if (dto.images?.length) {
        await tx.productImage.createMany({
          data: dto.images.map((imgDto, index) => ({
            productId,
            url: imgDto.url,
            isMain: imgDto.isMain ?? false,
            sortOrder: imgDto.sortOrder ?? index,
            tenantId,
          })) as Prisma.ProductImageCreateManyInput[],
        });
      }

      // 7. ServiceDetail (R4) — only when type=SERVICE. Upsert
      //    semantics: if a row already exists for this productId, update
      //    its capacity/notes; otherwise create a new one. The
      //    `productId @unique` constraint makes upsert trivial. All
      //    fields are nullable so the row is always valid even when the
      //    DTO omits serviceDetail entirely. ServiceDetail is tenant-
      //    scoped transitively through its parent Product.
      if (product.type === 'SERVICE') {
        await tx.serviceDetail.upsert({
          where: { productId },
          create: {
            productId,
            capacity: dto.serviceDetail?.capacity ?? null,
            notes: dto.serviceDetail?.notes ?? null,
          },
          update: {
            capacity: dto.serviceDetail?.capacity ?? null,
            notes: dto.serviceDetail?.notes ?? null,
          },
        });
      }

      if (supportedCatalogPriceListIds.length) {
        await tx.productCatalogPriceList.createMany({
          data: supportedCatalogPriceListIds.map((globalPriceListId) => ({
            tenantId,
            productId,
            globalPriceListId,
          })),
        });
      }
    });
    // S3 — a lost race on the unique combination index is the same 409.
    await created.catch(rethrowCombinationConflict);

    return this.buildFullResponse(productId);
  }

  /**
   * multi-axis-variants (S2) — the values of a NEW variant on every axis of
   * its product, in axis order; `[]` for a product without axes (name-only,
   * as before). `options` win; without them the legacy `option`/`value`
   * map to one axis (S6). A product without axes rejects any option as an
   * unknown axis.
   */
  private resolveNewVariantAxisValues(
    axes: readonly VariantAxis[],
    dto: {
      options?: VariantOptionInput[];
      option?: string | null;
      value?: string | null;
    },
    label?: string,
  ): ResolvedAxisValue[] {
    if (!axes.length) {
      if (dto.options?.length) {
        resolveVariantAxisValues([], dto.options, { label });
      }
      return [];
    }
    return resolveVariantAxisValues(
      axes,
      dto.options ?? legacyOptionInput(axes, dto.option, dto.value),
      { label },
    );
  }

  /**
   * Name/option/value columns of a new variant: composed from its axis
   * values (S4, S6 — option/value mirror the first axis) plus the nested
   * option values and combination key, or the legacy name-only shape when
   * the product has no axes.
   */
  private variantIdentityData(
    values: readonly ResolvedAxisValue[],
    dto: {
      name?: string | null;
      option?: string | null;
      value?: string | null;
    },
    tenantId: string,
  ) {
    if (!values.length) {
      return {
        name: this.resolveVariantName(dto.name, dto.option, dto.value),
        option: dto.option?.trim() || null,
        value: dto.value?.trim() || null,
      };
    }
    return {
      ...this.variantAxisColumns(values),
      optionValues: {
        create: values.map((entry) => ({
          axisId: entry.axisId,
          value: entry.value,
          tenantId,
        })),
      },
    };
  }

  /** S3/S4/S6 — the scalar columns derived from a variant's axis values. */
  private variantAxisColumns(values: readonly ResolvedAxisValue[]) {
    const plain = values.map((entry) => entry.value);
    return {
      name: composeVariantName(plain),
      option: values[0].axis,
      value: values[0].value,
      combinationKey: variantCombinationKey(plain),
    };
  }

  /** S3 — 409 when a sibling variant already has this combination. */
  private async assertCombinationFree(
    productId: string,
    values: readonly ResolvedAxisValue[],
    exceptVariantId?: string,
  ): Promise<void> {
    const plain = values.map((entry) => entry.value);
    const clash = await this.tenantPrisma.getClient().variant.findFirst({
      where: {
        productId,
        tenantId: this.tenantPrisma.getTenantId(),
        combinationKey: variantCombinationKey(plain),
        ...(exceptVariantId ? { id: { not: exceptVariantId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new VariantCombinationDuplicateError(composeVariantName(plain));
    }
  }

  /** Product axes in position order (S1). */
  private async loadProductAxes(productId: string): Promise<VariantAxis[]> {
    return this.tenantPrisma.getClient().productAxis.findMany({
      where: { productId, tenantId: this.tenantPrisma.getTenantId() },
      orderBy: { position: 'asc' },
      select: { id: true, name: true },
    });
  }

  /**
   * Create: the product and inline variant barcodes are claimed first thing
   * in the transaction (the shared advisory lock + twin-aware owner check of
   * isBarcodeTaken; a new product has no row to lock before it, and create
   * takes no catalog lifecycle lock — see barcode-ownership.ts for why this
   * create-specific order is deadlock-free). SKU conflicts are checked
   * before the transaction, so they win over barcode conflicts. Locks are
   * taken in lock-key order so two creates never deadlock; the error is the
   * first conflict in request order, with the historical contract: 409
   * `Barcode "…" already exists` (product), 400 `variants[i].barcode: …`.
   */
  private async assertCreateBarcodesFree(dto: CreateProductDto) {
    const tenantId = this.tenantPrisma.getTenantId();
    const claims = [
      ...(dto.barcode ? [{ raw: dto.barcode, index: -1 }] : []),
      ...(dto.variants ?? []).flatMap((v, index) =>
        v.barcode ? [{ raw: v.barcode, index }] : [],
      ),
    ].map((claim) => ({
      ...claim,
      lockKey: barcodeLockKey(tenantId, claim.raw.trim()),
    }));
    const byLockKey = (
      left: { lockKey: string },
      right: { lockKey: string },
    ) =>
      left.lockKey < right.lockKey ? -1 : left.lockKey > right.lockKey ? 1 : 0;
    const taken = new Set<number>();
    for (const claim of [...claims].sort(byLockKey)) {
      if (await this.productRepo.isBarcodeTaken(claim.raw)) {
        taken.add(claim.index);
      }
    }
    const first = claims.find((claim) => taken.has(claim.index));
    if (!first) return;
    if (first.index < 0)
      throw new EntityAlreadyExistsError('Barcode', first.raw);
    throw new InvalidArgumentError(
      `variants[${first.index}].barcode: Barcode "${first.raw}" already exists`,
    );
  }

  async findAll(query: ListProductsQueryDto = {} as ListProductsQueryDto) {
    const tenantClient = this.tenantPrisma.getClient();

    // Search term: trim + ignore empty/whitespace-only.
    // Case-insensitive matching is enforced at the DB level via Prisma's
    // `mode: 'insensitive'`, which maps to `ILIKE` on PostgreSQL.
    //
    // Alias resolution: `search` is the canonical term; `q` is a legacy
    // alias accepted for backward compatibility with the frontend POS
    // screen (see `ListProductsQueryDto`). `search` wins when both are
    // present, otherwise `q` is used. Empty / whitespace-only resolves to
    // no-filter, same as a missing value.
    const rawSearchTerm =
      typeof query.search === 'string' && query.search.length > 0
        ? query.search
        : typeof query.q === 'string'
          ? query.q
          : '';
    // audit-fixes-backend / PRODUCTOS-11 — word search: every word must
    // match (any order) the name, SKU, barcode or brand of the product, or
    // the name, SKU or barcode of one of its variants.
    const where = this.productWordSearchWhere(rawSearchTerm);

    // R8 — `?type=PRODUCT|SERVICE` filter. Combined with the search
    // term via AND (filter narrows; search matches). The DTO already
    // validates the enum; here we forward to Prisma's `where.type`.
    // audit-fixes PRODUCTOS-08 — archived products are hidden unless
    // `?archived=include` (everyone) or `?archived=only` (archived only).
    // The archived predicate is a sibling key of the search / type WHERE
    // (implicit AND), so their shapes are unchanged.
    const archivedWhere = productArchivedWhere(query.archived);
    const finalWhere: Prisma.ProductWhereInput | undefined = (() => {
      const base: Prisma.ProductWhereInput | undefined = (() => {
        if (where && query.type) return { AND: [where, { type: query.type }] };
        if (where) return where;
        if (query.type) return { type: query.type };
        return undefined;
      })();
      if (!archivedWhere) return base;
      return { ...(base ?? {}), ...archivedWhere };
    })();

    // Pagination is opt-in: applied only when EITHER `page` or `limit` is
    // supplied. Each field falls back to a sensible default (page=1,
    // limit=20) so callers can specify just `?limit=5` or just `?page=2`.
    // Direct callers (`findAll()` from tests or internal code) preserve
    // the legacy "return everything" behavior because both fields are
    // undefined → no skip/take sent to Prisma.
    const DEFAULT_PAGE = 1;
    const DEFAULT_LIMIT = 20;
    const hasPagination =
      typeof query.page === 'number' || typeof query.limit === 'number';
    const page = query.page ?? DEFAULT_PAGE;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const skip = hasPagination ? (page - 1) * limit : undefined;
    const take = hasPagination ? limit : undefined;

    const products = await tenantClient.product.findMany({
      ...(finalWhere !== undefined ? { where: finalWhere } : {}),
      orderBy: { createdAt: 'desc' },
      include: {
        category: { select: { id: true, name: true } },
        brand: { select: { id: true, name: true } },
        _count: { select: { variants: true } },
        variants: { select: { quantity: true } },
        priceLists: {
          where: { globalPriceList: { isDefault: true } },
          select: { priceCents: true },
          take: 1,
        },
        serviceDetail: true,
        // F1.WU4c4 — unfiltered allowlist load so the list response can
        // report exact supported IDs and the narrowed all-public flag.
        catalogPriceLists: { select: { globalPriceListId: true } },
        // linked-products / T2 (S6, doc 75 §3.2) — the group's member count
        // for `linkedBranchCount`, loaded with the page (no per-row query).
        // The relation goes through the composite (tenantId, productId) FK,
        // so only this branch's own member rows are read.
        linkMember: {
          select: {
            group: { select: { _count: { select: { members: true } } } },
          },
        },
      },
      ...(skip !== undefined ? { skip } : {}),
      ...(take !== undefined ? { take } : {}),
    });

    // restock-backorder / T5b — ONE grouped read for the whole page.
    const reserved = await loadReservedStock(
      this.tenantPrisma,
      products.map((product) => product.id),
    );

    return products.map((product) => {
      const baseResponse = Product.fromPersistence({
        id: product.id,
        name: product.name,
        location: product.location,
        description: product.description,
        type: product.type,
        sku: product.sku,
        barcode: product.barcode,
        unit: product.unit,
        satKey: product.satKey,
        categoryId: product.categoryId,
        brandId: product.brandId,
        sellInPos: product.sellInPos,
        includeInOnlineCatalog: product.includeInOnlineCatalog,
        requiresPrescription: product.requiresPrescription,
        chargeProductTaxes: product.chargeProductTaxes,
        ivaRate: product.ivaRate,
        iepsRate: product.iepsRate,
        purchaseCostMode: product.purchaseCostMode,
        purchaseNetCostCents: product.purchaseNetCostCents,
        purchaseGrossCostCents: product.purchaseGrossCostCents,
        useStock: product.useStock,
        useLotsAndExpirations: product.useLotsAndExpirations,
        quantity: product.quantity,
        minQuantity: product.minQuantity,
        hasVariants: product.hasVariants,
        hidePriceInOnlineCatalog: product.hidePriceInOnlineCatalog,
        onlineStockPresentation: product.onlineStockPresentation,
        onlineStockPresentationCustomQty:
          product.onlineStockPresentationCustomQty,
        // F1.WU4c4 — `?? []` keeps legacy fixtures without the relation
        // compiling to the all-public (empty IDs) response shape.
        supportedCatalogPriceListIds: (product.catalogPriceLists ?? []).map(
          (entry) => entry.globalPriceListId,
        ),
        serviceDetail: product.serviceDetail
          ? {
              id: product.serviceDetail.id,
              productId: product.serviceDetail.productId,
              capacity: product.serviceDetail.capacity,
              notes: product.serviceDetail.notes,
            }
          : null,
        createdAt: product.createdAt,
        updatedAt: product.updatedAt,
      }).toResponse();

      const publicoPriceCents = product.priceLists?.[0]?.priceCents ?? 0;
      // bulk-selling / T1 (S6) — flags + `*Display` strings (additive).
      const bulk = bulkFields(product);
      // linked-products / T2 — OTHER branches of the group; a group left
      // with one member reads as unlinked.
      const groupMembers = product.linkMember?.group._count.members ?? 0;
      const responseWithPublicPrice = {
        ...baseResponse,
        ...bulk,
        linkedBranchCount: groupMembers > 1 ? groupMembers - 1 : 0,
        // audit-fixes PRODUCTOS-08.
        archivedAt: product.archivedAt?.toISOString() ?? null,
        archivedBy: product.archivedBy ?? null,
        category: product.category ?? null,
        brand: product.brand ?? null,
        priceCents: publicoPriceCents,
        priceDecimal: publicoPriceCents / 100,
      };

      if (!responseWithPublicPrice.hasVariants) {
        return withQuantityDisplays(
          {
            ...responseWithPublicPrice,
            ...backorderStockFields(
              product.quantity,
              reservedBreakdown(reserved, product.id),
            ),
          },
          bulk.quantityScale,
        );
      }

      const variantStockTotal = product.variants.reduce(
        (total, variant) => total + variant.quantity,
        0,
      );

      return withQuantityDisplays(
        {
          ...responseWithPublicPrice,
          variantStockTotal,
          variantCount: product._count.variants,
          // A variant product's own row holds no stock: the aggregate of its
          // variants (the same figure as `variantStockTotal`).
          ...backorderStockFields(
            variantStockTotal,
            reservedBreakdown(reserved, product.id),
          ),
        },
        bulk.quantityScale,
      );
    });
  }

  async findOne(id: string) {
    // linked-products / T8 (S7, doc 75 §3.3) — only the detail carries
    // `variantLinkKey` on its variants.
    return this.buildFullResponse(id, { variantLinkKeys: true });
  }

  async update(id: string, dto: UpdateProductDto) {
    assertNoDirectQuantityEdit(dto, 'product');
    const replacesCatalogAllowlist =
      dto.supportedCatalogPriceListIds !== undefined;
    let supportedCatalogPriceListIds: string[] | undefined;
    if (replacesCatalogAllowlist) {
      const requested = (dto as { supportedCatalogPriceListIds?: unknown })
        .supportedCatalogPriceListIds;
      const requestedValues = Array.isArray(requested)
        ? (requested as unknown[])
        : null;
      if (
        !requestedValues ||
        requestedValues.some((value) => typeof value !== 'string')
      ) {
        throw new InvalidArgumentError(
          'Catalog price list selection is invalid',
        );
      }
      supportedCatalogPriceListIds = requestedValues.map((value) =>
        (value as string).toLowerCase(),
      );
      if (
        new Set(supportedCatalogPriceListIds).size !==
        supportedCatalogPriceListIds.length
      ) {
        throw new InvalidArgumentError(
          'Catalog price list selection is invalid',
        );
      }
    }

    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      await lockCatalogLifecycle(tx, 'shared');
      const tenants = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "tenants" WHERE "id" = ${tenantId} FOR SHARE
      `);
      if (tenants.length !== 1) throw new EntityNotFoundError('Product', id);
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${id} FOR UPDATE
      `);
      if (products.length !== 1) throw new EntityNotFoundError('Product', id);
      return this.updateCoordinated(
        id,
        dto,
        replacesCatalogAllowlist,
        supportedCatalogPriceListIds,
      );
    });
  }

  /**
   * bulk-selling / T1 (S1) — a bulk product stays KILOGRAMO / LITRO and a
   * PRODUCT: changing its unit to another one or turning it into a service
   * answers 422 BULK_PRODUCT_UNIT_LOCKED (convert it back to units first,
   * POST /products/:id/bulk). Reads the flag only when the PATCH touches them.
   */
  private async assertBulkUnitKept(
    id: string,
    dto: UpdateProductDto,
  ): Promise<void> {
    const leavesUnit = dto.unit !== undefined && !isBulkUnit(dto.unit);
    const becomesService = dto.type === 'SERVICE';
    if (!leavesUnit && !becomesService) return;
    const row = await this.tenantPrisma.getClient().product.findFirst({
      where: { id, tenantId: this.tenantPrisma.getTenantId() },
      select: { soldInBulk: true },
    });
    if (row?.soldInBulk) {
      throw new BusinessRuleViolationError(
        'A product sold in bulk must stay a KILOGRAMO / LITRO product; convert it back to units first',
        'BULK_PRODUCT_UNIT_LOCKED',
      );
    }
  }

  /** Requires the outer lifecycle/Tenant/Product gates and ambient transaction. */
  private async updateCoordinated(
    id: string,
    dto: UpdateProductDto,
    replacesCatalogAllowlist: boolean,
    supportedCatalogPriceListIds: string[] | undefined,
  ) {
    const product = await this.productRepo.findById(id);
    if (!product) throw new EntityNotFoundError('Product', id);
    await this.assertBulkUnitKept(id, dto);

    if (supportedCatalogPriceListIds?.length) {
      const tenantId = this.tenantPrisma.getTenantId();
      const bindings = await this.tenantPrisma
        .getClient()
        .tenantCatalogPriceList.findMany({
          where: {
            tenantId,
            globalPriceListId: { in: supportedCatalogPriceListIds },
          },
          select: { globalPriceListId: true },
        });
      const boundIds = new Set(
        bindings.map(({ globalPriceListId }) => globalPriceListId),
      );
      if (supportedCatalogPriceListIds.some((value) => !boundIds.has(value))) {
        throw new InvalidArgumentError(
          'Catalog price list selection is invalid',
        );
      }
    }

    // F1.WU4b2 — merged-state online stock-presentation validation. The
    // DTO validates explicit pairs; an omitted mode defers to this
    // service-level check on the MERGED (stored + incoming) state. It
    // runs here, immediately after loading the product and BEFORE any
    // aggregate mutation, so a rejected PATCH leaves the in-memory
    // aggregate untouched and never reaches the durable
    // productRepo.save write.
    const incomingMode = dto.onlineStockPresentation;
    const incomingQty = dto.onlineStockPresentationCustomQty;
    const effectiveMode =
      incomingMode !== undefined
        ? incomingMode
        : product.onlineStockPresentation;
    let effectiveQty: number | null;
    if (incomingQty !== undefined) {
      effectiveQty = incomingQty;
    } else if (
      incomingMode !== undefined &&
      incomingMode !== CatalogStockPresentation.CUSTOM_QUANTITY
    ) {
      // Switching away from CUSTOM_QUANTITY without naming a quantity
      // deterministically clears the stale stored value (design §6
      // cross-field rules) so the valid DTO request succeeds instead of
      // leaking the old quantity into the new mode.
      effectiveQty = null;
    } else {
      effectiveQty = product.onlineStockPresentationCustomQty;
    }
    if (effectiveMode === CatalogStockPresentation.CUSTOM_QUANTITY) {
      if (
        effectiveQty === null ||
        !Number.isInteger(effectiveQty) ||
        effectiveQty < 0
      ) {
        throw new InvalidArgumentError(
          'onlineStockPresentationCustomQty: the merged state is CUSTOM_QUANTITY and requires a non-null integer >= 0',
        );
      }
    } else if (effectiveQty !== null) {
      throw new InvalidArgumentError(
        'onlineStockPresentationCustomQty: the merged state is not CUSTOM_QUANTITY and cannot carry a custom quantity',
      );
    }

    const previousUseStock = product.useStock;
    const previousType = product.type;

    // L8 — tracking cannot be switched off while units remain: the stock
    // would silently disappear from the journal's view. A PRODUCT→SERVICE
    // conversion keeps its own PRODUCT_TYPE_CHANGE_BLOCKED guard below.
    if (
      dto.useStock === false &&
      previousUseStock &&
      !(previousType === 'PRODUCT' && dto.type === 'SERVICE')
    ) {
      await this.assertNoStockToUntrack(id, product.quantity);
    }

    // R5 — Type-change protection. Block PRODUCT→SERVICE when stock or
    // active lots remain. SERVICE→PRODUCT is always allowed; the
    // SERVICE_FORCED_DEFAULTS get restored at the entity factory. The
    // active-lots count is queried ONLY when the user is actually
    // attempting a PRODUCT→SERVICE change — otherwise it's a wasted DB
    // roundtrip on every other patch.
    if (dto.type !== undefined && dto.type !== previousType) {
      if (previousType === 'PRODUCT' && dto.type === 'SERVICE') {
        const activeLotCount = await this.tenantPrisma
          .getClient()
          .lot.count({ where: { productId: id, quantity: { gt: 0 } } });
        Product.assertTypeChangeAllowed(product, dto.type, activeLotCount);
        // The guard above leaves nothing to remove; journal defensively so a
        // conversion can never drop stock without a REMOVAL movement (S8).
        await this.stockJournal.removeProductStock(
          id,
          'PRODUCT_CONVERTED_TO_SERVICE',
        );
        // R1: SERVICE normalization also applies on the update path.
        // Force-clear inventory fields the moment we commit the change.
        product.sku = null;
        product.barcode = null;
        product.brandId = null;
        const { PurchaseCost } =
          await import('./domain/value-objects/purchase-cost.value-object');
        product.purchaseCost = PurchaseCost.create(
          'NET',
          0,
          product.ivaRate.multiplier,
          product.iepsRate.multiplier,
        );
        product.useStock = false;
        product.useLotsAndExpirations = false;
        product.quantity = 0;
        product.minQuantity = 0;
      } else if (previousType === 'SERVICE' && dto.type === 'PRODUCT') {
        // Restore PRODUCT defaults. The user will add stock/lots in
        // a follow-up call. We do not auto-populate stock; the entity
        // already has useStock/quantity=0/minQuantity=0 from the
        // SERVICE_FORCED_DEFAULTS.
        product.useStock = dto.useStock ?? true;
        product.useLotsAndExpirations = dto.useLotsAndExpirations ?? false;
        product.minQuantity = dto.minQuantity ?? 0;
        if (dto.brandId !== undefined) product.brandId = dto.brandId || null;
      }
    }

    // SKU uniqueness check — exclude this product only
    if (dto.sku !== undefined && dto.sku !== null) {
      const taken = await this.productRepo.isSkuTaken(dto.sku, {
        productId: id,
      });
      if (taken) throw new EntityAlreadyExistsError('SKU', dto.sku);
      product.sku = dto.sku.trim().toUpperCase() || null;
    }

    // Barcode uniqueness check — exclude this product only
    if (dto.barcode !== undefined && dto.barcode !== null) {
      const taken = await this.productRepo.isBarcodeTaken(dto.barcode, {
        productId: id,
      });
      if (taken) throw new EntityAlreadyExistsError('Barcode', dto.barcode);
      product.barcode = dto.barcode.trim() || null;
    }

    if (dto.name !== undefined) product.updateName(dto.name);
    if (dto.location !== undefined)
      product.location = dto.location?.trim() || null;
    if (dto.description !== undefined)
      product.description = dto.description?.trim() || null;
    if (dto.type !== undefined) product.type = dto.type as ProductType;
    if (dto.unit !== undefined) product.unit = dto.unit as UnitOfMeasure;
    if (dto.satKey !== undefined) {
      const next = dto.satKey || null;
      // Change-detection: validate against the SAT catalog ONLY when the
      // inbound value differs from the persisted one. Legacy keys that
      // pre-date the catalog are preserved on no-op edits, and other-field
      // updates never block — see spec "Validate-Only-On-Change".
      if (next !== null && next !== product.satKey) {
        await this.satCatalog.assertExists(next);
      }
      product.satKey = next;
    }
    if (dto.categoryId !== undefined)
      product.categoryId = dto.categoryId || null;
    if (dto.brandId !== undefined) product.brandId = dto.brandId || null;
    if (dto.sellInPos !== undefined) product.sellInPos = dto.sellInPos;
    if (dto.includeInOnlineCatalog !== undefined)
      product.includeInOnlineCatalog = dto.includeInOnlineCatalog;
    if (dto.requiresPrescription !== undefined)
      product.requiresPrescription = dto.requiresPrescription;
    if (dto.chargeProductTaxes !== undefined)
      product.chargeProductTaxes = dto.chargeProductTaxes;
    if (dto.useStock !== undefined) product.useStock = dto.useStock;
    if (dto.useLotsAndExpirations !== undefined)
      product.useLotsAndExpirations = dto.useLotsAndExpirations;
    if (dto.minQuantity !== undefined) product.minQuantity = dto.minQuantity;
    if (dto.hasVariants !== undefined) {
      // Enabling variants zeroes the parent's own stock: journal it first (S8).
      if (dto.hasVariants && !product.hasVariants) {
        await this.assertNoActiveProductBackorders(id);
        await this.stockJournal.removeProductStock(id, 'FIRST_VARIANT_ZEROING');
      }
      product.hasVariants = dto.hasVariants;
    }

    // Scalar catalog fields — omitted fields preserve stored state.
    // Merged-state validation above already ran before any mutation.
    if (dto.hidePriceInOnlineCatalog !== undefined)
      product.hidePriceInOnlineCatalog = dto.hidePriceInOnlineCatalog;
    if (dto.onlineStockPresentation !== undefined)
      product.onlineStockPresentation = dto.onlineStockPresentation;
    if (dto.onlineStockPresentationCustomQty !== undefined)
      product.onlineStockPresentationCustomQty =
        dto.onlineStockPresentationCustomQty;
    else if (
      incomingMode !== undefined &&
      incomingMode !== CatalogStockPresentation.CUSTOM_QUANTITY
    )
      product.onlineStockPresentationCustomQty = null;
    if (replacesCatalogAllowlist) {
      product.supportedCatalogPriceListIds = supportedCatalogPriceListIds ?? [];
    }

    product.normalizeStockConfiguration();

    // Taxes — recalculate purchase cost if taxes or cost changed
    if (dto.ivaRate !== undefined) {
      const { IvaRate } =
        await import('./domain/value-objects/iva-rate.value-object');
      product.ivaRate = IvaRate.create(dto.ivaRate);
    }
    if (dto.iepsRate !== undefined) {
      const { IepsRate } =
        await import('./domain/value-objects/ieps-rate.value-object');
      product.iepsRate = IepsRate.create(dto.iepsRate);
    }
    if (dto.purchaseCost) {
      const { PurchaseCost } =
        await import('./domain/value-objects/purchase-cost.value-object');
      product.purchaseCost = PurchaseCost.create(
        dto.purchaseCost.mode,
        dto.purchaseCost.valueCents,
        product.ivaRate.multiplier,
        product.iepsRate.multiplier,
      );
    }

    // Resolve the default after lifecycle coordination on the ambient client.
    let defaultGlobalListId: string | null = null;
    if (dto.priceCents !== undefined) {
      const defaultGlobalList = await this.tenantPrisma
        .getClient()
        .globalPriceList.findFirst({
          where: { isDefault: true },
          select: { id: true },
        });
      defaultGlobalListId = defaultGlobalList?.id ?? null;
    }

    // Edit-path re-arm gate: the rearm is meaningful only when
    // `minQuantity` is part of this edit (quantity is no longer editable). Without this
    // gate a `name`-only edit would still hit the rearm SELECT and
    // call `rearm`, which is wasteful (and would rearm on a non-stock
    // change in some edge cases).
    const rearmEligible = dto.minQuantity !== undefined;

    product.updatedAt = new Date();

    // This tail joins the operation's ambient transaction, as repository.save
    // also does. Its completion is not a commit; the outer callback still owns
    // response enrichment and any caller-owned ambient transaction remains open.
    await this.tenantPrisma.runInTransaction(async () => {
      if (dto.hasVariants === false) {
        const tx = this.tenantPrisma.getClient();
        const tenantId = this.tenantPrisma.getTenantId();
        const variantCount = await tx.variant.count({
          where: { tenantId, productId: id },
        });
        if (variantCount > 0) {
          throw new BusinessRuleViolationError(
            'Cannot disable variants while the Product still has Variants',
            'PRODUCT_HAS_VARIANTS',
            { productId: id, variantCount },
          );
        }
        // multi-axis-variants T2 — axes exist only with hasVariants.
        await tx.productAxis.deleteMany({ where: { tenantId, productId: id } });
      }

      // 1. priceList write — re-routed through the tx client so it
      //    joins the wrap.
      if (dto.priceCents !== undefined && defaultGlobalListId) {
        await this.tenantPrisma.getClient().priceList.updateMany({
          where: {
            productId: id,
            globalPriceListId: defaultGlobalListId,
          },
          data: { priceCents: dto.priceCents },
        });
      }

      // 2. Save the product (already uses getClient() internally).
      await this.productRepo.save(product);

      // 3. useStock true→false cascade: zero out variant minQuantity.
      //    Also re-routed through getClient() to join the same tx.
      if (dto.useStock === false && previousUseStock !== false) {
        await this.tenantPrisma.getClient().variant.updateMany({
          where: { productId: id },
          data: { minQuantity: 0 },
        });
      }

      // 4. Edit-path re-arm (gated on qty/min presence). The
      //    repository re-reads the RESULTING pair inside the tx
      //    and decides STRICT > with the useStock gate.
      if (rearmEligible) {
        await this.productRepo.rearmAlertAfterEdit({
          productId: id,
          variantId: null,
        });
      }

      // 5. ServiceDetail (R4) — sync the 1:1 row with the post-update
      //    state. Three cases:
      //    a) final type=SERVICE & dto.serviceDetail present → upsert
      //    b) final type=SERVICE & dto.serviceDetail absent → no-op
      //       (existing row is kept; users clear it explicitly)
      //    c) final type=PRODUCT (was SERVICE or always PRODUCT) →
      //       delete the row to keep the relation consistent.
      if (product.type === 'SERVICE') {
        if (dto.serviceDetail !== undefined) {
          await this.tenantPrisma.getClient().serviceDetail.upsert({
            where: { productId: id },
            create: {
              productId: id,
              capacity: dto.serviceDetail?.capacity ?? null,
              notes: dto.serviceDetail?.notes ?? null,
            },
            update: {
              capacity: dto.serviceDetail?.capacity ?? null,
              notes: dto.serviceDetail?.notes ?? null,
            },
          });
        }
      } else {
        // Final type=PRODUCT → clear the row if it exists. Catches
        // both "SERVICE→PRODUCT" type changes and the edge case where
        // a PRODUCT row somehow had a stale service_detail (data fix).
        await this.tenantPrisma
          .getClient()
          .serviceDetail.deleteMany({ where: { productId: id } });
      }
    });

    return this.buildFullResponse(id);
  }

  /**
   * audit-fixes PRODUCTOS-08 — «Archivar» (always allowed, also with sales):
   * hidden from the POS catalog, the store and the default list; history is
   * untouched. Idempotent: an archived product keeps its first
   * `archivedAt` / `archivedBy`. 200 with the detail.
   */
  async archive(id: string, userId: string) {
    const product = await this.productRepo.findById(id);
    if (!product) throw new EntityNotFoundError('Product', id);
    await this.tenantPrisma.getClient().product.updateMany({
      where: { id, archivedAt: null },
      data: { archivedAt: new Date(), archivedBy: userId },
    });
    return this.buildFullResponse(id);
  }

  /** audit-fixes PRODUCTOS-08 — back to the catalogs; restoring an active
   *  product is a no-op. */
  async restore(id: string) {
    const product = await this.productRepo.findById(id);
    if (!product) throw new EntityNotFoundError('Product', id);
    await this.tenantPrisma.getClient().product.updateMany({
      where: { id, archivedAt: { not: null } },
      data: { archivedAt: null, archivedBy: null },
    });
    return this.buildFullResponse(id);
  }

  async remove(id: string): Promise<void> {
    const product = await this.productRepo.findById(id);
    if (!product) throw new EntityNotFoundError('Product', id);
    try {
      await this.tenantPrisma.runInTransaction(async () => {
        // PRODUCTOS-08 — refuse before journaling anything.
        await this.assertProductNotReferenced(id);
        // Stock leaves through REMOVAL movements; the journal outlives the rows.
        await this.stockJournal.removeProductStock(id, 'PRODUCT_DELETED');
        await this.productRepo.delete(id);
      });
    } catch (error) {
      // A reference created after the probe still trips the RESTRICT FK.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        throw new ProductInUseError(productInUseCodeFromFkMeta(error.meta));
      }
      throw error;
    }
  }

  /**
   * PRODUCTOS-08 — the RESTRICT relations that keep a product row alive
   * (sale/quotation/order lines, backorders, editorial state). One bounded
   * existence probe per relation, tenant-scoped; sales are reported first.
   */
  private async assertProductNotReferenced(productId: string): Promise<void> {
    const tx = this.tenantPrisma.getClient();
    const where = { tenantId: this.tenantPrisma.getTenantId(), productId };
    const [sale, quotation, order, backorder, editorial] = await Promise.all([
      tx.saleItem.findFirst({ where, select: { id: true } }),
      tx.quotationItem.findFirst({ where, select: { id: true } }),
      tx.orderItem.findFirst({ where, select: { id: true } }),
      tx.backorder.findFirst({ where, select: { id: true } }),
      tx.catalogEditorialState.findFirst({
        where,
        select: { productId: true },
      }),
    ]);
    if (sale) throw new ProductInUseError('PRODUCT_HAS_SALES');
    if (quotation) throw new ProductInUseError('PRODUCT_HAS_QUOTATIONS');
    if (order) throw new ProductInUseError('PRODUCT_HAS_ORDERS');
    if (backorder) throw new ProductInUseError('PRODUCT_HAS_BACKORDERS');
    if (editorial) throw new ProductInUseError('PRODUCT_HAS_EDITORIAL_CONTENT');
  }

  // ==================== Variants ====================

  async addVariant(productId: string, dto: CreateVariantDto) {
    const tenantId = this.tenantPrisma.getTenantId();
    const added = this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await lockCatalogLifecycle(tx, 'shared');
      // Serialize membership changes with qualified editorial Product readers.
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
            AND "id" = ${productId} FOR UPDATE
        `);
      if (products.length !== 1) {
        throw new EntityNotFoundError('Product', productId);
      }
      const product = await this.productRepo.findById(productId);
      if (!product) throw new EntityNotFoundError('Product', productId);

      await this.assertNoActiveProductBackorders(productId);

      // multi-axis-variants (S2/S3) — validated under the product lock,
      // before any write.
      const axes = await this.loadProductAxes(productId);
      const axisValues = this.resolveNewVariantAxisValues(axes, dto);
      if (axisValues.length) {
        await this.assertCombinationFree(productId, axisValues);
      }

      if (dto.sku) {
        const taken = await this.productRepo.isSkuTaken(dto.sku);
        if (taken) throw new EntityAlreadyExistsError('SKU', dto.sku);
      }
      if (dto.barcode) {
        const taken = await this.productRepo.isBarcodeTaken(dto.barcode);
        if (taken) throw new EntityAlreadyExistsError('Barcode', dto.barcode);
      }
      const createdVariant = await tx.variant.create({
        data: {
          productId,
          ...this.variantIdentityData(axisValues, dto, tenantId),
          sku: dto.sku?.trim().toUpperCase() || null,
          barcode: dto.barcode?.trim() || null,
          quantity: 0,
          minQuantity: this.normalizeVariantMinQuantity(
            product.useStock,
            dto.minQuantity,
          ),
          purchaseNetCostCents: dto.purchaseNetCostCents ?? null,
          // F1.WU4d2 — variants always start in full inheritance.
          catalogPublishMode: CatalogPublishMode.INHERIT,
          onlineStockPresentation: null,
          onlineStockPresentationCustomQty: null,
          tenantId,
        } as Prisma.VariantUncheckedCreateInput,
        include: { optionValues: VARIANT_OPTION_VALUES_SELECT },
      });

      const priceLists = await tx.priceList.findMany({
        where: { productId },
        select: { id: true },
      });

      if (priceLists.length) {
        await tx.variantPrice.createMany({
          data: priceLists.map((pl) => ({
            variantId: createdVariant.id,
            priceListId: pl.id,
            priceCents: 0,
            tenantId,
          })) as Prisma.VariantPriceCreateManyInput[],
        });
      }

      if (!product.hasVariants) {
        // The parent's own stock (lots + untracked) is zeroed: journal it first.
        await this.stockJournal.removeProductStock(
          productId,
          'FIRST_VARIANT_ZEROING',
        );
        await tx.product.update({
          where: { id: productId },
          data: {
            hasVariants: true,
            useLotsAndExpirations: false,
            quantity: 0,
            minQuantity: 0,
          },
        });
      }

      let storedVariant = createdVariant;
      if ((dto.quantity ?? 0) > 0) {
        await this.stockJournal.recordInitial(productId, [
          {
            bucket: {
              kind: 'VARIANT',
              productId,
              variantId: createdVariant.id,
            },
            delta: dto.quantity as number,
          },
        ]);
        storedVariant = await tx.variant.findFirstOrThrow({
          where: { id: createdVariant.id, tenantId },
          include: { optionValues: VARIANT_OPTION_VALUES_SELECT },
        });
      }

      return presentVariant(this.enrichVariantCostResponse(storedVariant));
    });
    // S3 — a lost race on the unique combination index is the same 409.
    return added.catch(rethrowCombinationConflict);
  }

  async getVariants(productId: string) {
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    // F1.WU4d2 — tenant-scoped read (design §6.1).
    const [variants, reserved] = await Promise.all([
      this.tenantPrisma.getClient().variant.findMany({
        where: { productId, tenantId: this.tenantPrisma.getTenantId() },
        include: {
          images: true,
          optionValues: VARIANT_OPTION_VALUES_SELECT,
          variantPrices: {
            orderBy: { priceList: { globalPriceList: { name: 'asc' } } },
            include: {
              priceList: {
                select: {
                  globalPriceList: { select: { name: true } },
                  id: true,
                },
              },
              tierPrices: { orderBy: { minQuantity: 'asc' } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      // restock-backorder / T5b — one grouped read for every variant.
      loadReservedStock(this.tenantPrisma, [productId]),
    ]);
    // bulk-selling / T1 (S6) — variants inherit the product's scale.
    const bulk = await this.loadBulkFields(productId, product.unit);

    return variants.map((variant) =>
      this.enrichVariantResponse(
        variant,
        product,
        reservedBreakdown(reserved, productId, variant.id),
        bulk,
      ),
    );
  }

  /**
   * bulk-selling / T1 (S6) — the bulk flags of one product (not part of the
   * domain entity). A product without the row reads as an integer product.
   */
  private async loadBulkFields(
    productId: string,
    unit: string,
  ): Promise<BulkFields> {
    const row = await this.tenantPrisma.getClient().product.findFirst({
      where: { id: productId, tenantId: this.tenantPrisma.getTenantId() },
      select: { soldInBulk: true, quantityScale: true },
    });
    return bulkFields({ ...(row ?? {}), unit });
  }

  async updateVariant(
    productId: string,
    variantId: string,
    dto: UpdateVariantDto,
  ) {
    assertNoDirectQuantityEdit(dto, 'variant');
    const tenantId = this.tenantPrisma.getTenantId();
    const updated = this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await lockCatalogLifecycle(tx, 'shared');
      // Cooperate with editorial and membership writers; join an ambient tx.
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
            AND "id" = ${productId} FOR UPDATE
        `);
      if (products.length !== 1) {
        throw new EntityNotFoundError('Variant', variantId);
      }
      // Observe and validate fresh state only after the qualified parent gate.
      const variant = await tx.variant.findFirst({
        where: {
          id: variantId,
          productId,
          tenantId,
        },
        include: {
          product: {
            select: {
              useStock: true,
              axes: {
                orderBy: { position: 'asc' },
                select: { id: true, name: true },
              },
            },
          },
          optionValues: { select: { axisId: true, value: true } },
        },
      });
      if (!variant) throw new EntityNotFoundError('Variant', variantId);

      // F1.WU4d2 — merged-state gate runs BEFORE any mutation/write.
      const incomingMode = dto.onlineStockPresentation;
      const incomingQty = dto.onlineStockPresentationCustomQty;
      const effectiveMode =
        incomingMode !== undefined
          ? incomingMode
          : (variant.onlineStockPresentation ?? null);
      let effectiveQty: number | null;
      if (incomingQty !== undefined) {
        effectiveQty = incomingQty;
      } else if (
        incomingMode !== undefined &&
        incomingMode !== CatalogStockPresentation.CUSTOM_QUANTITY
      ) {
        effectiveQty = null;
      } else {
        effectiveQty = variant.onlineStockPresentationCustomQty ?? null;
      }
      this.assertMergedOnlineStockState(effectiveMode, effectiveQty);

      // multi-axis-variants (S2-S4) — `options` entries replace the values
      // of their axes (legacy `value` maps to one axis, S6); the merged set
      // must stay complete and unique. `null` = values untouched.
      const axes: VariantAxis[] = variant.product?.axes ?? [];
      let axisValues: ResolvedAxisValue[] | null = null;
      if (axes.length) {
        const input =
          dto.options ?? legacyOptionInput(axes, dto.option, dto.value);
        if (dto.options !== undefined || input.length) {
          axisValues = resolveVariantAxisValues(axes, input, {
            current: new Map(
              (variant.optionValues ?? []).map((row) => [
                row.axisId,
                row.value,
              ]),
            ),
          });
          await this.assertCombinationFree(productId, axisValues, variantId);
        }
      } else if (dto.options?.length) {
        resolveVariantAxisValues([], dto.options);
      }

      // Exclude only THIS variant — must still reject sibling variants and parent product
      if (dto.sku !== undefined && dto.sku !== null) {
        const taken = await this.productRepo.isSkuTaken(dto.sku, {
          variantId,
        });
        if (taken) throw new EntityAlreadyExistsError('SKU', dto.sku);
      }
      if (dto.barcode !== undefined && dto.barcode !== null) {
        const taken = await this.productRepo.isBarcodeTaken(dto.barcode, {
          variantId,
        });
        if (taken) throw new EntityAlreadyExistsError('Barcode', dto.barcode);
      }

      const variantUsesStock = variant.product?.useStock ?? true;

      // Edit-path re-arm gate: a name/sku/barcode/purchaseNetCostCents
      // edit does not change the resulting `(quantity, minQuantity)`
      // pair and MUST NOT trigger a rearm call (waste, and would
      // touch the alert state machine on a non-stock edit).
      const rearmEligible = dto.minQuantity !== undefined;

      const updatedVariant = await tx.variant.update({
        where: {
          id: variantId,
          productId,
          tenantId,
        },
        data: {
          // With axes the name/option/value derive from the values (S4/S6);
          // a client-sent name is ignored, as it is today with option+value.
          ...(axisValues
            ? {
                ...this.variantAxisColumns(axisValues),
                optionValues: {
                  upsert: axisValues.map((entry) => ({
                    where: {
                      variantId_axisId: { variantId, axisId: entry.axisId },
                    },
                    create: {
                      axisId: entry.axisId,
                      value: entry.value,
                      tenantId,
                    },
                    update: { value: entry.value },
                  })),
                },
              }
            : {}),
          ...(!axes.length &&
          (dto.name !== undefined ||
            dto.option !== undefined ||
            dto.value !== undefined)
            ? {
                name: this.resolveVariantName(
                  dto.name ?? variant.name,
                  dto.option !== undefined ? dto.option : variant.option,
                  dto.value !== undefined ? dto.value : variant.value,
                ),
              }
            : {}),
          ...(!axes.length && dto.option !== undefined
            ? { option: dto.option?.trim() || null }
            : {}),
          ...(!axes.length && dto.value !== undefined
            ? { value: dto.value?.trim() || null }
            : {}),
          ...(dto.sku !== undefined
            ? { sku: dto.sku?.trim().toUpperCase() || null }
            : {}),
          ...(dto.barcode !== undefined
            ? { barcode: dto.barcode?.trim() || null }
            : {}),
          ...(variantUsesStock
            ? dto.minQuantity !== undefined
              ? { minQuantity: dto.minQuantity }
              : {}
            : { minQuantity: 0 }),
          ...(dto.purchaseNetCostCents !== undefined
            ? { purchaseNetCostCents: dto.purchaseNetCostCents }
            : {}),
          // F1.WU4d2 — persist the catalog DTO fields; a switch away
          // from CUSTOM_QUANTITY clears the stale stored quantity.
          ...(dto.catalogPublishMode !== undefined
            ? { catalogPublishMode: dto.catalogPublishMode }
            : {}),
          ...(dto.onlineStockPresentation !== undefined
            ? { onlineStockPresentation: dto.onlineStockPresentation }
            : {}),
          ...(dto.onlineStockPresentationCustomQty !== undefined
            ? {
                onlineStockPresentationCustomQty:
                  dto.onlineStockPresentationCustomQty,
              }
            : incomingMode !== undefined &&
                incomingMode !== CatalogStockPresentation.CUSTOM_QUANTITY
              ? { onlineStockPresentationCustomQty: null }
              : {}),
        },
        include: { optionValues: VARIANT_OPTION_VALUES_SELECT },
      });

      if (rearmEligible) {
        await this.productRepo.rearmAlertAfterEdit({
          productId,
          variantId,
        });
      }

      return presentVariant(this.enrichVariantCostResponse(updatedVariant));
    });
    // S3 — a lost race on the unique combination index is the same 409.
    return updated.catch(rethrowCombinationConflict);
  }

  async removeVariant(productId: string, variantId: string) {
    const tenantId = this.tenantPrisma.getTenantId();
    await this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      // Lifecycle precedes the qualified Product membership gate.
      await lockCatalogLifecycle(tx, 'shared');
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `);
      if (products.length !== 1) {
        throw new EntityNotFoundError('Variant', variantId);
      }
      const variant = await tx.variant.findFirst({
        where: { id: variantId, productId, tenantId },
      });
      if (!variant) throw new EntityNotFoundError('Variant', variantId);

      // restock-backorder T8(b): a backorder in ANY status keeps its variant as
      // history (FK RESTRICT). Refuse with a domain 409 before writing anything.
      // The product row is locked above and the bot schedule locks it FOR SHARE
      // before inserting, so no backorder can appear between this check and the delete.
      await this.assertNoVariantBackorders(tenantId, variantId);

      await this.stockJournal.removeVariantStock(
        productId,
        variantId,
        'VARIANT_DELETED',
      );
      await tx.variant.delete({
        where: { id: variantId, productId, tenantId },
      });
      const remaining = await tx.variant.count({
        where: { productId, tenantId },
      });
      if (remaining === 0) {
        await tx.product.update({
          where: { id: productId, tenantId },
          data: { hasVariants: false },
        });
        // multi-axis-variants T2 (T1 verify L4) — axes exist only with
        // hasVariants (create rule): a product back to no variants drops
        // them, so re-enabling variants starts from a clean, axis-less state.
        await tx.productAxis.deleteMany({ where: { productId, tenantId } });
      }
    });
  }

  // ==================== Axes (multi-axis-variants T2, S5) ====================

  /**
   * S5 — adds an axis at the last position. Every existing variant must get
   * exactly one value; the product must have variants enabled (axes exist
   * only with `hasVariants`, as on create). Adding the FIRST axis to a
   * name-only product turns each value into the variant's name and
   * `option`/`value` (S4/S6), so the values must then be unique (409).
   */
  async addAxis(
    productId: string,
    dto: { name: string; values?: Array<{ variantId: string; value: string }> },
  ) {
    const tenantId = this.tenantPrisma.getTenantId();
    const run = this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const product = await this.lockProductForAxisEdit(productId);
      if (!product.hasVariants) {
        throw new InvalidArgumentError(
          'axes: Cannot add axes when hasVariants is false',
          PRODUCT_AXES_REQUIRE_VARIANTS,
        );
      }
      const axes = await this.loadProductAxes(productId);
      const name = normalizeAxisNames([
        ...axes.map((axis) => axis.name),
        dto.name,
      ])[axes.length];
      const variants = await tx.variant.findMany({
        where: { productId, tenantId },
        select: { id: true },
      });
      const values = resolveNewAxisValues(
        name,
        variants.map((variant) => variant.id),
        dto.values ?? [],
      );
      const axis = await tx.productAxis.create({
        data: { productId, tenantId, name, position: axes.length },
        select: { id: true },
      });
      if (values.size) {
        await tx.variantOptionValue.createMany({
          data: [...values].map(([variantId, value]) => ({
            variantId,
            axisId: axis.id,
            tenantId,
            value,
          })),
        });
      }
      await this.recomposeAxisVariants(productId);
    });
    await run.catch(rethrowCombinationConflict);
    return this.buildFullResponse(productId);
  }

  /**
   * S5 — renames an axis (S1 rules). Composed names do not contain axis
   * names, but `option` mirrors the first axis name (S6), so every variant
   * is recomposed.
   */
  async renameAxis(productId: string, axisId: string, dto: { name: string }) {
    const tenantId = this.tenantPrisma.getTenantId();
    const run = this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await this.lockProductForAxisEdit(productId);
      const axes = await this.loadProductAxes(productId);
      const index = axes.findIndex((axis) => axis.id === axisId);
      if (index < 0) throw new EntityNotFoundError('ProductAxis', axisId);
      const name = normalizeAxisNames(
        axes.map((axis) => (axis.id === axisId ? dto.name : axis.name)),
      )[index];
      await tx.productAxis.update({
        where: { id: axisId, productId, tenantId },
        data: { name },
      });
      await this.recomposeAxisVariants(productId);
    });
    await run.catch(rethrowCombinationConflict);
    return this.buildFullResponse(productId);
  }

  /**
   * S5 — sets the axis order (a full permutation of the product's axes) and
   * recomposes names, combination keys and `option`/`value` (new first axis).
   */
  async reorderAxes(productId: string, dto: { axisIds: string[] }) {
    const tenantId = this.tenantPrisma.getTenantId();
    const run = this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await this.lockProductForAxisEdit(productId);
      const axes = await this.loadProductAxes(productId);
      assertAxisPermutation(
        axes.map((axis) => axis.id),
        dto.axisIds,
      );
      for (const [position, id] of dto.axisIds.entries()) {
        await tx.productAxis.update({
          where: { id, productId, tenantId },
          data: { position },
        });
      }
      await this.recomposeAxisVariants(productId);
    });
    await run.catch(rethrowCombinationConflict);
    return this.buildFullResponse(productId);
  }

  /**
   * S5 — removes an axis and its values only if the remaining combinations
   * stay unique (409 VARIANT_COMBINATION_DUPLICATE naming the collision; the
   * transaction rolls back). Removing the LAST axis returns the product to
   * name-only variants: names keep their composed text, `option`/`value` and
   * `combinationKey` become null (no combination rule without axes).
   */
  async removeAxis(productId: string, axisId: string) {
    const tenantId = this.tenantPrisma.getTenantId();
    const run = this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await this.lockProductForAxisEdit(productId);
      const axes = await this.loadProductAxes(productId);
      if (!axes.some((axis) => axis.id === axisId)) {
        throw new EntityNotFoundError('ProductAxis', axisId);
      }
      // Cascades to the variants' values on this axis.
      await tx.productAxis.delete({
        where: { id: axisId, productId, tenantId },
      });
      await this.recomposeAxisVariants(productId);
    });
    await run.catch(rethrowCombinationConflict);
    return this.buildFullResponse(productId);
  }

  /**
   * Axis edits take the same locks as the variant writes: the catalog
   * lifecycle gate (shared), then the product row FOR UPDATE, which
   * serializes them with addVariant / updateVariant / removeVariant.
   */
  private async lockProductForAxisEdit(
    productId: string,
  ): Promise<{ id: string; hasVariants: boolean }> {
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    await lockCatalogLifecycle(tx, 'shared');
    const rows = await tx.$queryRaw<{ id: string; hasVariants: boolean }[]>(
      Prisma.sql`
        SELECT "id", "hasVariants" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `,
    );
    if (rows.length !== 1) throw new EntityNotFoundError('Product', productId);
    return rows[0];
  }

  /**
   * S3/S4/S6 after an axis edit — compacts axis positions to 0..n-1, then
   * rewrites every variant's name, `option`/`value` (first axis) and
   * `combinationKey` from its stored values in axis order. Throws 409 when
   * two variants would share a combination. Keys are cleared first so a
   * permutation (A/B ↔ B/A) never trips the non-deferrable unique index
   * mid-update. Only Variant rows change: sale/quotation/PO/stock snapshots
   * are separate copies.
   */
  private async recomposeAxisVariants(productId: string): Promise<void> {
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const axes = await tx.productAxis.findMany({
      where: { productId, tenantId },
      orderBy: { position: 'asc' },
      select: { id: true, name: true, position: true },
    });
    for (const [position, axis] of axes.entries()) {
      if (axis.position !== position) {
        await tx.productAxis.update({
          where: { id: axis.id, tenantId },
          data: { position },
        });
      }
    }
    if (!axes.length) {
      await tx.variant.updateMany({
        where: { productId, tenantId },
        data: { option: null, value: null, combinationKey: null },
      });
      return;
    }
    const variants = await tx.variant.findMany({
      where: { productId, tenantId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        optionValues: { select: { axisId: true, value: true } },
      },
    });
    const resolved = variants.map((variant) => {
      const byAxis = new Map(
        variant.optionValues.map((row) => [row.axisId, row.value]),
      );
      const values: ResolvedAxisValue[] = axes.map((axis) => {
        const value = byAxis.get(axis.id);
        if (value === undefined) {
          throw new InvalidArgumentError(
            `the variant "${variant.name}" has no value for the axis "${axis.name}"`,
            VARIANT_AXIS_VALUE_MISSING,
          );
        }
        return { axisId: axis.id, axis: axis.name, value };
      });
      return { id: variant.id, name: variant.name, values };
    });
    const collision = findCombinationCollision(
      resolved.map((entry) => ({
        name: entry.name,
        values: entry.values.map((x) => x.value),
      })),
    );
    if (collision) {
      throw new VariantCombinationDuplicateError(
        collision.combination,
        `La combinación "${collision.combination}" quedaría repetida en las variantes ${collision.names
          .map((name) => `"${name}"`)
          .join(', ')}`,
      );
    }
    await tx.variant.updateMany({
      where: { productId, tenantId },
      data: { combinationKey: null },
    });
    for (const entry of resolved) {
      await tx.variant.update({
        where: { id: entry.id, productId, tenantId },
        data: this.variantAxisColumns(entry.values),
      });
    }
  }

  async getVariantPrices(
    productId: string,
    variantId: string,
    scope?: {
      client: ReturnType<TenantPrismaService['getClient']>;
      tenantId: string;
    },
  ) {
    const { product, variant } = await this.ensureProductAndVariant(
      productId,
      variantId,
    );

    const query = {
      where: {
        variantId: variant.id,
        ...(scope ? { tenantId: scope.tenantId } : {}),
      },
      include: {
        priceList: {
          select: { id: true, globalPriceList: { select: { name: true } } },
        },
        tierPrices: { orderBy: { minQuantity: 'asc' } },
      },
      orderBy: { priceList: { globalPriceList: { name: 'asc' } } },
    } as const;
    const prices = scope
      ? await scope.client.variantPrice.findMany(query)
      : await this.prisma.variantPrice.findMany(query);

    return prices.map((price) =>
      this.enrichVariantPriceResponse(
        price,
        product,
        variant.purchaseNetCostCents,
      ),
    );
  }

  async upsertVariantPrice(
    productId: string,
    variantId: string,
    priceListId: string,
    dto: UpsertVariantPriceDto,
  ) {
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      // Ambient callers must own lifecycle before any earlier row locks.
      await lockCatalogLifecycle(tx, 'shared');
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `);
      if (products.length !== 1)
        throw new EntityNotFoundError('Product', productId);
      const { product, variant } = await this.ensureProductAndVariant(
        productId,
        variantId,
      );
      await this.ensurePriceList(productId, priceListId, {
        client: tx,
        tenantId,
      });
      if (dto.tierPrices?.length) this.validateTierPrices(dto.tierPrices);
      const variantPrice = await tx.variantPrice.upsert({
        where: {
          tenantId_variantId_priceListId: {
            tenantId,
            variantId: variant.id,
            priceListId,
          },
        },
        update: { priceCents: dto.priceCents },
        create: {
          variantId: variant.id,
          priceListId,
          priceCents: dto.priceCents,
          tenantId,
        } as Prisma.VariantPriceUncheckedCreateInput,
      });

      if (dto.tierPrices !== undefined) {
        await tx.variantTierPrice.deleteMany({
          where: { variantPriceId: variantPrice.id, tenantId },
        });

        if (dto.tierPrices.length) {
          await tx.variantTierPrice.createMany({
            data: dto.tierPrices.map((tier) => ({
              variantPriceId: variantPrice.id,
              minQuantity: tier.minQuantity,
              priceCents: tier.priceCents,
              tenantId,
            })) as Prisma.VariantTierPriceCreateManyInput[],
          });
        }
      }

      const updated = await tx.variantPrice.findUnique({
        where: {
          tenantId_variantId_priceListId: {
            tenantId,
            variantId: variant.id,
            priceListId,
          },
        },
        include: {
          priceList: {
            select: { id: true, globalPriceList: { select: { name: true } } },
          },
          tierPrices: { orderBy: { minQuantity: 'asc' } },
        },
      });

      if (!updated) {
        throw new EntityNotFoundError(
          'VariantPrice',
          `${variantId}:${priceListId}`,
        );
      }
      return this.enrichVariantPriceResponse(
        updated,
        product,
        variant.purchaseNetCostCents,
      );
    });
  }

  async bulkUpsertVariantPrices(
    productId: string,
    variantId: string,
    dto: BulkUpsertVariantPricesDto,
  ) {
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await lockCatalogLifecycle(tx, 'shared');
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `);
      if (products.length !== 1)
        throw new EntityNotFoundError('Product', productId);
      const { variant } = await this.ensureProductAndVariant(
        productId,
        variantId,
      );

      const requestedPriceListIds = dto.prices.map((p) => p.priceListId);
      const uniquePriceListIds = [...new Set(requestedPriceListIds)];

      const priceLists = await tx.priceList.findMany({
        where: { id: { in: uniquePriceListIds }, tenantId },
        select: { id: true, productId: true },
      });

      if (priceLists.length !== uniquePriceListIds.length) {
        const existingIds = new Set(priceLists.map((pl) => pl.id));
        const missing = uniquePriceListIds.find((id) => !existingIds.has(id));
        throw new EntityNotFoundError('PriceList', missing ?? 'unknown');
      }

      const mismatch = priceLists.find((pl) => pl.productId !== productId);
      if (mismatch) {
        throw new BusinessRuleViolationError(
          'Price list does not belong to the product',
          'PRICE_LIST_PRODUCT_MISMATCH',
        );
      }

      for (const price of dto.prices) {
        if (price.tierPrices?.length) {
          this.validateTierPrices(price.tierPrices);
        }
      }

      for (const item of dto.prices) {
        const variantPrice = await tx.variantPrice.upsert({
          where: {
            tenantId_variantId_priceListId: {
              tenantId,
              variantId: variant.id,
              priceListId: item.priceListId,
            },
          },
          update: { priceCents: item.priceCents },
          create: {
            variantId: variant.id,
            priceListId: item.priceListId,
            priceCents: item.priceCents,
            tenantId,
          } as Prisma.VariantPriceUncheckedCreateInput,
        });

        if (item.tierPrices !== undefined) {
          await tx.variantTierPrice.deleteMany({
            where: { variantPriceId: variantPrice.id, tenantId },
          });

          if (item.tierPrices.length) {
            await tx.variantTierPrice.createMany({
              data: item.tierPrices.map((tier) => ({
                variantPriceId: variantPrice.id,
                minQuantity: tier.minQuantity,
                priceCents: tier.priceCents,
                tenantId,
              })) as Prisma.VariantTierPriceCreateManyInput[],
            });
          }
        }
      }
      return this.getVariantPrices(productId, variantId, {
        client: tx,
        tenantId,
      });
    });
  }

  async removeVariantPrice(
    productId: string,
    variantId: string,
    priceListId: string,
  ): Promise<void> {
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      // Ambient callers must own lifecycle before any earlier row locks.
      await lockCatalogLifecycle(tx, 'shared');
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `);
      if (products.length !== 1)
        throw new EntityNotFoundError('Product', productId);
      const { variant } = await this.ensureProductAndVariant(
        productId,
        variantId,
      );
      const priceList = await this.ensurePriceList(productId, priceListId, {
        client: tx,
        tenantId,
      });
      if (priceList.globalPriceList.isDefault) {
        throw new BusinessRuleViolationError(
          'Cannot delete the default PUBLICO price list',
          'DEFAULT_PRICE_LIST_PROTECTED',
        );
      }
      const variantPrice = await tx.variantPrice.findUnique({
        where: {
          tenantId_variantId_priceListId: {
            tenantId,
            variantId: variant.id,
            priceListId,
          },
        },
        select: { id: true },
      });
      if (!variantPrice) {
        throw new EntityNotFoundError(
          'VariantPrice',
          `${variantId}:${priceListId}`,
        );
      }
      await tx.variantPrice.delete({
        where: {
          id: variantPrice.id,
          tenantId,
          variantId: variant.id,
          priceListId,
        },
      });
    });
  }

  // ==================== Lots ====================

  async addLot(productId: string, dto: CreateLotDto) {
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `);
      if (products.length !== 1) {
        throw new EntityNotFoundError('Product', productId);
      }
      const product = await this.productRepo.findById(productId);
      if (!product) throw new EntityNotFoundError('Product', productId);

      // R2 — SERVICE products cannot have lots. Returns 400 to the
      // client before the business-rule gate runs.
      if (product.type === 'SERVICE') {
        throw new BusinessRuleViolationError(
          'Lots are not allowed on service products',
          'LOTS_NOT_ALLOWED_ON_SERVICE',
        );
      }

      if (!product.useLotsAndExpirations) {
        throw new BusinessRuleViolationError(
          'Product does not use lots and expirations',
          'LOTS_NOT_ENABLED',
        );
      }

      if (product.hasVariants) {
        throw new BusinessRuleViolationError(
          'Products with variants cannot have lots',
          'PRODUCT_HAS_VARIANTS',
        );
      }

      // Check unique lot number per product
      const existing = await tx.lot.findFirst({
        where: { productId, tenantId, lotNumber: dto.lotNumber.trim() },
        select: { id: true },
      });
      if (existing) {
        throw new EntityAlreadyExistsError('Lot', dto.lotNumber);
      }

      // The lot starts empty; its initial stock is an INITIAL movement that
      // also raises Product.quantity (quantity >= sum(lots)).
      const lot = await tx.lot.create({
        data: {
          productId,
          lotNumber: dto.lotNumber.trim(),
          quantity: 0,
          manufactureDate: dto.manufactureDate
            ? new Date(dto.manufactureDate)
            : null,
          expirationDate: new Date(dto.expirationDate),
          tenantId,
        } as Prisma.LotUncheckedCreateInput,
      });
      if ((dto.quantity ?? 0) <= 0) return lot;
      await this.stockJournal.recordInitial(productId, [
        {
          bucket: { kind: 'LOT', productId, lotId: lot.id },
          delta: dto.quantity as number,
        },
      ]);
      return tx.lot.findFirstOrThrow({ where: { id: lot.id, tenantId } });
    });
  }

  async getLots(productId: string) {
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    return this.tenantPrisma.getClient().lot.findMany({
      where: { productId, tenantId: this.tenantPrisma.getTenantId() },
      orderBy: { expirationDate: 'asc' },
    });
  }

  async updateLot(productId: string, lotId: string, dto: UpdateLotDto) {
    assertNoDirectQuantityEdit(dto, 'lot');
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const lot = await tx.lot.findFirst({
        where: { id: lotId, productId, tenantId },
        select: { id: true },
      });
      if (!lot) throw new EntityNotFoundError('Lot', lotId);

      return tx.lot.update({
        where: { id: lotId, tenantId },
        data: {
          ...(dto.manufactureDate !== undefined
            ? {
                manufactureDate: dto.manufactureDate
                  ? new Date(dto.manufactureDate)
                  : null,
              }
            : {}),
          ...(dto.expirationDate !== undefined
            ? { expirationDate: new Date(dto.expirationDate) }
            : {}),
        },
      });
    });
  }

  async removeLot(productId: string, lotId: string) {
    const tenantId = this.tenantPrisma.getTenantId();
    await this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      // Product first (journal lock order), then the lot, so a concurrent
      // sale or adjustment settles before the stock check below.
      await tx.$queryRaw(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `);
      const lot = await tx.lot.findFirst({
        where: { id: lotId, productId, tenantId },
        select: { id: true, quantity: true },
      });
      if (!lot) throw new EntityNotFoundError('Lot', lotId);
      if (lot.quantity > 0) throw new LotHasStockError(lotId, lot.quantity);
      await tx.lot.delete({ where: { id: lotId, tenantId } });
    });
  }

  // ==================== Price Lists ====================

  async getPriceLists(productId: string) {
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    const lists = await this.prisma.priceList.findMany({
      where: { productId },
      include: {
        tierPrices: { orderBy: { minQuantity: 'asc' } },
        globalPriceList: { select: { name: true } },
      },
      orderBy: { globalPriceList: { name: 'asc' } },
    });

    return lists.map((pl) => this.enrichPriceListResponse(pl, product));
  }

  async updatePriceList(
    productId: string,
    priceListId: string,
    dto: UpdatePriceListDto,
  ) {
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      // Ambient callers must already own lifecycle before any earlier row locks.
      await lockCatalogLifecycle(tx, 'shared');
      const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
          AND "id" = ${productId} FOR UPDATE
      `);
      if (products.length !== 1)
        throw new EntityNotFoundError('Product', productId);
      const product = await this.productRepo.findById(productId);
      if (!product) throw new EntityNotFoundError('Product', productId);

      const priceList = await tx.priceList.findFirst({
        where: { id: priceListId, productId, tenantId },
      });
      if (!priceList) throw new EntityNotFoundError('PriceList', priceListId);

      // Validate tier prices if provided
      if (dto.tierPrices?.length) {
        this.validateTierPrices(dto.tierPrices);
      }

      // Update price and replace tiers if provided
      const updated = await tx.priceList.update({
        where: { id: priceListId, productId, tenantId },
        data: {
          ...(dto.priceCents !== undefined
            ? { priceCents: dto.priceCents }
            : {}),
          ...(dto.tierPrices !== undefined
            ? {
                tierPrices: {
                  deleteMany: {},
                  create: dto.tierPrices.map((t) => ({
                    minQuantity: t.minQuantity,
                    priceCents: t.priceCents,
                    tenantId,
                  })) as Prisma.TierPriceUncheckedCreateWithoutPriceListInput[],
                },
              }
            : {}),
        },
        include: {
          tierPrices: { orderBy: { minQuantity: 'asc' } },
          globalPriceList: { select: { name: true } },
        },
      });

      return this.enrichPriceListResponse(updated, product);
    });
  }

  // ==================== Images ====================

  async addImage(productId: string, dto: CreateImageDto) {
    const tenantId = this.tenantPrisma.getTenantId();
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    if (dto.variantId) {
      // F1.WU4d2b — tenant-scoped variant ownership check.
      const variant = await this.tenantPrisma.getClient().variant.findFirst({
        where: {
          id: dto.variantId,
          productId,
          tenantId: this.tenantPrisma.getTenantId(),
        },
        select: { id: true },
      });

      if (!variant) {
        throw new BusinessRuleViolationError(
          'Variant does not belong to the product',
          'VARIANT_PRODUCT_MISMATCH',
        );
      }
    }

    // If setting as main, unset existing main image
    if (dto.isMain) {
      await this.prisma.productImage.updateMany({
        where: { productId, isMain: true, variantId: dto.variantId ?? null },
        data: { isMain: false },
      });
    }

    try {
      return await this.prisma.productImage.create({
        data: {
          productId,
          variantId: dto.variantId ?? null,
          url: dto.url,
          isMain: dto.isMain ?? false,
          sortOrder: dto.sortOrder ?? 0,
          tenantId,
        } as Prisma.ProductImageUncheckedCreateInput,
      });
    } catch (error) {
      if (this.isMainImageUniqueConstraintError(error)) {
        throw new BusinessRuleViolationError(
          'Only one main image is allowed per product or variant scope',
          'MAIN_IMAGE_CONFLICT',
        );
      }

      throw error;
    }
  }

  async getImages(productId: string) {
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    return this.prisma.productImage.findMany({
      where: { productId },
      orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
    });
  }

  async setMainImage(productId: string, imageId: string) {
    const image = await this.prisma.productImage.findFirst({
      where: { id: imageId, productId },
    });
    if (!image) throw new EntityNotFoundError('ProductImage', imageId);

    // Unset all main images for the same scope (product or variant)
    await this.prisma.productImage.updateMany({
      where: { productId, isMain: true, variantId: image.variantId },
      data: { isMain: false },
    });

    try {
      return await this.prisma.productImage.update({
        where: { id: imageId },
        data: { isMain: true },
      });
    } catch (error) {
      if (this.isMainImageUniqueConstraintError(error)) {
        throw new BusinessRuleViolationError(
          'Only one main image is allowed per product or variant scope',
          'MAIN_IMAGE_CONFLICT',
        );
      }

      throw error;
    }
  }

  async removeImage(productId: string, imageId: string) {
    const image = await this.prisma.productImage.findFirst({
      where: { id: imageId, productId },
    });
    if (!image) throw new EntityNotFoundError('ProductImage', imageId);

    // Delete the ProductImage record
    await this.prisma.productImage.delete({ where: { id: imageId } });

    // Delete associated FileObject if fileId exists
    if (image.fileId) {
      await this.filesService.delete(image.fileId);
    }
  }

  /**
   * Upload product image via multipart file (R6: S15, S16)
   */
  async uploadProductImage(
    productId: string,
    file: Express.Multer.File,
    uploadedBy: string,
  ) {
    const tenantId = this.tenantPrisma.getTenantId();
    // Verify product exists
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    // Upload file to storage and register in files module
    const fileObject = await this.filesService.uploadAndRegister({
      buffer: file.buffer,
      mimeType: file.mimetype,
      originalName: file.originalname,
      ownerType: 'Product',
      ownerId: productId,
      uploadedBy,
    });

    // Get current max sortOrder
    const maxSortImage = await this.prisma.productImage.findFirst({
      where: { productId, variantId: null },
      orderBy: { sortOrder: 'desc' },
      select: { sortOrder: true },
    });

    const nextSortOrder = maxSortImage ? maxSortImage.sortOrder + 1 : 0;

    // Create ProductImage record linked to FileObject
    const productImage = await this.prisma.productImage.create({
      data: {
        productId,
        fileId: fileObject.id,
        url: fileObject.url,
        isMain: false,
        sortOrder: nextSortOrder,
        tenantId,
      } as Prisma.ProductImageUncheckedCreateInput,
    });

    return {
      id: productImage.id,
      fileId: productImage.fileId,
      url: productImage.url,
      isMain: productImage.isMain,
      sortOrder: productImage.sortOrder,
    };
  }

  /**
   * Upload variant image via multipart file (R7: S18, S19)
   */
  async uploadVariantImage(
    productId: string,
    variantId: string,
    file: Express.Multer.File,
    uploadedBy: string,
  ) {
    const tenantId = this.tenantPrisma.getTenantId();
    // Verify product exists
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    // Verify variant exists and belongs to product (tenant-scoped, F1.WU4d2b)
    const variant = await this.tenantPrisma.getClient().variant.findFirst({
      where: {
        id: variantId,
        productId,
        tenantId: this.tenantPrisma.getTenantId(),
      },
    });
    if (!variant) {
      throw new EntityNotFoundError('Variant', variantId);
    }

    // Upload file to storage and register in files module
    const fileObject = await this.filesService.uploadAndRegister({
      buffer: file.buffer,
      mimeType: file.mimetype,
      originalName: file.originalname,
      ownerType: 'ProductVariant',
      ownerId: variantId,
      uploadedBy,
    });

    // Get current max sortOrder for this variant
    const maxSortImage = await this.prisma.productImage.findFirst({
      where: { productId, variantId },
      orderBy: { sortOrder: 'desc' },
      select: { sortOrder: true },
    });

    const nextSortOrder = maxSortImage ? maxSortImage.sortOrder + 1 : 0;

    // Create ProductImage record linked to FileObject
    const productImage = await this.prisma.productImage.create({
      data: {
        productId,
        variantId,
        fileId: fileObject.id,
        url: fileObject.url,
        isMain: false,
        sortOrder: nextSortOrder,
        tenantId,
      } as Prisma.ProductImageUncheckedCreateInput,
    });

    return {
      id: productImage.id,
      fileId: productImage.fileId,
      url: productImage.url,
      isMain: productImage.isMain,
      sortOrder: productImage.sortOrder,
      variantId: productImage.variantId,
    };
  }

  // ==================== Helpers ====================

  /**
   * restock-backorder / L8 L13 — a product with a WAITING or RESERVED
   * product-level backorder (`variantId` null) cannot get its first variant: the
   * backorder would be stranded. Caller holds the product row lock inside the
   * ambient transaction. The bot schedule locks that row FOR SHARE before it
   * validates and inserts (T8 a), so a concurrent schedule is ordered against
   * this check: it either commits first (and is counted here) or runs after the
   * conversion (and answers VARIANT_REQUIRED).
   */
  private async assertNoActiveProductBackorders(
    productId: string,
  ): Promise<void> {
    const active = await this.tenantPrisma.getClient().backorder.count({
      where: {
        tenantId: this.tenantPrisma.getTenantId(),
        productId,
        variantId: null,
        status: { in: ['WAITING', 'RESERVED'] },
      },
    });
    if (active > 0) throw new ProductHasActiveBackordersError();
  }

  /** T8(b): any backorder (every status) of the variant blocks its deletion. */
  private async assertNoVariantBackorders(
    tenantId: string,
    variantId: string,
  ): Promise<void> {
    const count = await this.tenantPrisma.getClient().backorder.count({
      where: { tenantId, variantId },
    });
    if (count > 0) throw new VariantHasBackordersError();
  }

  /** Product plus variant units; the product row is already locked by the caller. */
  private async assertNoStockToUntrack(
    productId: string,
    productQuantity: number,
  ): Promise<void> {
    const variants = await this.tenantPrisma.getClient().variant.aggregate({
      where: { tenantId: this.tenantPrisma.getTenantId(), productId },
      _sum: { quantity: true },
    });
    const quantity = productQuantity + (variants._sum.quantity ?? 0);
    if (quantity > 0) throw new StockTrackingHasStockError(productId, quantity);
  }

  private resolveVariantName(
    fallbackName?: string | null,
    option?: string | null,
    value?: string | null,
  ): string {
    const normalizedOption = option?.trim();
    const normalizedValue = value?.trim();

    if (normalizedOption && normalizedValue) {
      return normalizedValue;
    }

    if (fallbackName?.trim()) {
      return fallbackName.trim();
    }

    throw new InvalidArgumentError(
      'Variant name is required when option/value are not both provided',
    );
  }

  private async ensureProductAndVariant(productId: string, variantId: string) {
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    // F1.WU4d2b — tenant-scoped read; the productId check is kept
    // outside the predicate so cross-product ids keep the existing
    // VARIANT_PRODUCT_MISMATCH contract (only cross-tenant collapses
    // into the not-found path).
    const variant = await this.tenantPrisma.getClient().variant.findFirst({
      where: {
        id: variantId,
        tenantId: this.tenantPrisma.getTenantId(),
      },
      select: { id: true, productId: true, purchaseNetCostCents: true },
    });
    if (!variant) throw new EntityNotFoundError('Variant', variantId);

    if (variant.productId !== productId) {
      throw new BusinessRuleViolationError(
        'Variant does not belong to the product',
        'VARIANT_PRODUCT_MISMATCH',
      );
    }

    return { product, variant };
  }

  private async ensurePriceList(
    productId: string,
    priceListId: string,
    scope?: {
      client: ReturnType<TenantPrismaService['getClient']>;
      tenantId: string;
    },
  ) {
    const query = {
      // Keep ownership outside the predicate to retain same-tenant mismatch errors.
      where: {
        id: priceListId,
        ...(scope ? { tenantId: scope.tenantId } : {}),
      },
      select: {
        id: true,
        productId: true,
        globalPriceList: { select: { isDefault: true } },
      },
    } as const;
    const priceList = scope
      ? await scope.client.priceList.findUnique(query)
      : await this.prisma.priceList.findUnique(query);
    if (!priceList) throw new EntityNotFoundError('PriceList', priceListId);

    if (priceList.productId !== productId) {
      throw new BusinessRuleViolationError(
        'Price list does not belong to the product',
        'PRICE_LIST_PRODUCT_MISMATCH',
      );
    }

    return priceList;
  }

  private enrichVariantPriceResponse(
    variantPrice: {
      id: string;
      variantId: string;
      priceListId: string;
      priceCents: number;
      priceList:
        | { id: string; globalPriceList: { name: string } }
        | { globalPriceList: { name: string } };
      tierPrices: Array<{
        id: string;
        minQuantity: number;
        priceCents: number;
      }>;
    },
    product: Product,
    variantPurchaseNetCostCents: number | null,
  ) {
    const netCostCents =
      variantPurchaseNetCostCents ?? product.purchaseCost.netCents;
    // D7 + S6 — margins are computed on the price WITHOUT IVA nor IEPS.
    const taxMultiplier = priceTaxMultiplier(product);

    return {
      id: variantPrice.id,
      variantId: variantPrice.variantId,
      priceListId: variantPrice.priceListId,
      priceListName: variantPrice.priceList.globalPriceList.name,
      priceCents: variantPrice.priceCents,
      priceDecimal: variantPrice.priceCents / 100,
      margin: computeNetPriceMargin(
        variantPrice.priceCents,
        netCostCents,
        taxMultiplier,
      ),
      tierPrices: variantPrice.tierPrices.map((tier) => ({
        ...tier,
        priceDecimal: tier.priceCents / 100,
        margin: computeNetPriceMargin(
          tier.priceCents,
          netCostCents,
          taxMultiplier,
        ),
      })),
    };
  }

  private enrichVariantResponse(
    variant: {
      id: string;
      productId: string;
      name: string;
      sku: string | null;
      barcode: string | null;
      quantity: number;
      minQuantity?: number;
      purchaseNetCostCents?: number | null;
      createdAt: Date;
      updatedAt: Date;
      images: unknown[];
      variantPrices: Array<{
        id: string;
        variantId: string;
        priceListId: string;
        priceCents: number;
        priceList:
          | { id: string; globalPriceList: { name: string } }
          | { globalPriceList: { name: string } };
        tierPrices: Array<{
          id: string;
          minQuantity: number;
          priceCents: number;
        }>;
      }>;
      option?: string | null;
      value?: string | null;
      combinationKey?: string | null;
      optionValues?: VariantOptionValueRow[];
      catalogPublishMode?: CatalogPublishMode;
      onlineStockPresentation?: CatalogStockPresentation | null;
      onlineStockPresentationCustomQty?: number | null;
    },
    product: Product,
    // reserved-stock / T1 — backorder count alone, or the full breakdown.
    reservedForBackorders: number | ReservedBreakdown = 0,
    // bulk-selling / T1 (S6) — the product's scale (variants inherit it).
    bulk: BulkFields = bulkFields({ unit: product.unit }),
  ) {
    const stock = backorderStockFields(variant.quantity, reservedForBackorders);
    const minQuantity = variant.minQuantity ?? 0;
    return {
      // multi-axis-variants (S6) — adds `options` in axis order.
      ...presentVariant(this.enrichVariantCostResponse(variant)),
      // restock-backorder / T5b — `availableToSell` is the variant `quantity`.
      ...stock,
      minQuantity,
      quantityScale: bulk.quantityScale,
      displayUnit: bulk.displayUnit,
      ...quantityDisplays(
        { ...stock, quantity: variant.quantity, minQuantity },
        bulk.quantityScale,
      ),
      // F1.WU4d2 — authenticated reads carry the persisted catalog
      // scalars; the defaults only normalize rows predating the columns.
      catalogPublishMode:
        variant.catalogPublishMode ?? CatalogPublishMode.INHERIT,
      onlineStockPresentation: variant.onlineStockPresentation ?? null,
      onlineStockPresentationCustomQty:
        variant.onlineStockPresentationCustomQty ?? null,
      variantPrices: variant.variantPrices.map((vp) =>
        this.enrichVariantPriceResponse(
          vp,
          product,
          variant.purchaseNetCostCents ?? null,
        ),
      ),
    };
  }

  private normalizeVariantMinQuantity(
    useStock: boolean,
    minQuantity?: number,
  ): number {
    if (!useStock) return 0;
    return minQuantity ?? 0;
  }

  /**
   * F1.WU4d2 — merged-state cross-field rule (design §6.2):
   * CUSTOM_QUANTITY requires a non-null integer >= 0 (0 valid);
   * any other mode — including null inheritance — cannot carry a qty.
   */
  private assertMergedOnlineStockState(
    mode: CatalogStockPresentation | null,
    qty: number | null,
  ): void {
    if (mode === CatalogStockPresentation.CUSTOM_QUANTITY) {
      if (qty === null || !Number.isInteger(qty) || qty < 0) {
        throw new InvalidArgumentError(
          'onlineStockPresentationCustomQty: the merged state is CUSTOM_QUANTITY and requires a non-null integer >= 0',
        );
      }
    } else if (qty !== null) {
      throw new InvalidArgumentError(
        'onlineStockPresentationCustomQty: the merged state is not CUSTOM_QUANTITY and cannot carry a custom quantity',
      );
    }
  }

  private enrichVariantCostResponse<T extends object>(
    variant: T,
  ): T & {
    purchaseNetCostCents: number | null;
    purchaseNetCostDecimal: number | null;
  } {
    const purchaseNetCostCents =
      (variant as { purchaseNetCostCents?: number | null })
        .purchaseNetCostCents ?? null;

    return {
      ...variant,
      purchaseNetCostCents,
      purchaseNetCostDecimal:
        purchaseNetCostCents === null ? null : purchaseNetCostCents / 100,
    } as T & {
      purchaseNetCostCents: number | null;
      purchaseNetCostDecimal: number | null;
    };
  }

  private validateTierPrices(
    tiers: Array<{ minQuantity: number; priceCents: number }>,
  ): void {
    const thresholds = tiers.map((t) => t.minQuantity);
    const seen = new Set<number>();

    // Check integer, >= 0, ascending and unique (strict)
    for (let i = 0; i < thresholds.length; i++) {
      if (!Number.isInteger(thresholds[i])) {
        throw new InvalidArgumentError(
          'Tier quantity thresholds must be integers >= 0',
        );
      }
      if (thresholds[i] < 0) {
        throw new InvalidArgumentError('Tier quantity thresholds must be >= 0');
      }
      if (seen.has(thresholds[i])) {
        throw new BusinessRuleViolationError(
          `Tier thresholds must be unique. Duplicate value: ${thresholds[i]}`,
          'INVALID_TIER_SEQUENCE',
        );
      }
      seen.add(thresholds[i]);
      if (i > 0 && thresholds[i] <= thresholds[i - 1]) {
        throw new BusinessRuleViolationError(
          `Tier thresholds must be strictly ascending and unique: ${thresholds[i - 1]} -> ${thresholds[i]}`,
          'INVALID_TIER_SEQUENCE',
        );
      }
    }
  }

  private enrichPriceListResponse(
    priceList: {
      id: string;
      productId: string;
      globalPriceList: { name: string };
      priceCents: number;
      tierPrices: Array<{
        id: string;
        minQuantity: number;
        priceCents: number;
      }>;
    },
    product: Product,
  ) {
    const netCostCents = product.purchaseCost.netCents;
    // D7 + S6 — margins are computed on the price WITHOUT IVA nor IEPS.
    const taxMultiplier = priceTaxMultiplier(product);

    return {
      ...priceList,
      name: priceList.globalPriceList.name,
      priceDecimal: priceList.priceCents / 100,
      margin: computeNetPriceMargin(
        priceList.priceCents,
        netCostCents,
        taxMultiplier,
      ),
      tierPrices: priceList.tierPrices.map((t) => ({
        ...t,
        priceDecimal: t.priceCents / 100,
        margin: computeNetPriceMargin(
          t.priceCents,
          netCostCents,
          taxMultiplier,
        ),
      })),
    };
  }

  private isMainImageUniqueConstraintError(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }

  private async buildFullResponse(
    productId: string,
    options: { variantLinkKeys?: boolean } = {},
  ) {
    const product = await this.productRepo.findById(productId);
    if (!product) throw new EntityNotFoundError('Product', productId);

    const tenantClient = this.tenantPrisma.getClient();
    const withLinkKeys = options.variantLinkKeys === true;

    const [relations, priceLists, variants, images, lots, reserved, satKey] =
      await Promise.all([
        tenantClient.product.findUnique({
          where: { id: productId },
          select: {
            category: { select: { id: true, name: true } },
            brand: { select: { id: true, name: true } },
            // audit-fixes PRODUCTOS-08.
            archivedAt: true,
            archivedBy: true,
            // bulk-selling / T1 (S6).
            soldInBulk: true,
            quantityScale: true,
            // multi-axis-variants (S1, S6).
            axes: {
              orderBy: { position: 'asc' },
              select: { id: true, name: true, position: true },
            },
          },
        }),
        tenantClient.priceList.findMany({
          where: { productId },
          include: {
            tierPrices: { orderBy: { minQuantity: 'asc' } },
            globalPriceList: { select: { name: true, isDefault: true } },
          },
          orderBy: { globalPriceList: { name: 'asc' } },
        }),
        product.hasVariants
          ? tenantClient.variant.findMany({
              where: { productId },
              include: {
                images: true,
                optionValues: VARIANT_OPTION_VALUES_SELECT,
                variantPrices: {
                  orderBy: { priceList: { globalPriceList: { name: 'asc' } } },
                  include: {
                    priceList: {
                      select: {
                        id: true,
                        globalPriceList: { select: { name: true } },
                      },
                    },
                    tierPrices: { orderBy: { minQuantity: 'asc' } },
                  },
                },
                // linked-products / T8 (S7) — the variant's link key in THIS
                // branch (explicit tenant filter) and its group size, in the
                // same query (no read per variant).
                // Other detail reads (update, archive…) skip it (false).
                linkRows: withLinkKeys
                  ? {
                      where: { tenantId: this.tenantPrisma.getTenantId() },
                      select: {
                        variantLinkKey: true,
                        member: {
                          select: {
                            group: {
                              select: {
                                _count: { select: { members: true } },
                              },
                            },
                          },
                        },
                      },
                    }
                  : false,
              },
              orderBy: { createdAt: 'asc' },
            })
          : Promise.resolve([]),
        tenantClient.productImage.findMany({
          where: { productId, variantId: null },
          orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
        }),
        product.useLotsAndExpirations
          ? tenantClient.lot.findMany({
              where: { productId },
              orderBy: { expirationDate: 'asc' },
            })
          : Promise.resolve([]),
        // restock-backorder / T5b — one grouped read: product and its variants.
        loadReservedStock(this.tenantPrisma, [productId]),
        // audit-fixes-backend / PRODUCTOS-23 — the SAT label rides the
        // product read, so `read:Product` alone shows it.
        product.satKey
          ? this.satCatalog.findByKey(product.satKey)
          : Promise.resolve(null),
      ]);
    const variantStockTotal = (variants as { quantity: number }[]).reduce(
      (total, v) => total + v.quantity,
      0,
    );

    const publicoPriceCents =
      priceLists.find((pl) => pl.globalPriceList?.isDefault)?.priceCents ?? 0;
    // bulk-selling / T1 (S6) — flags, `*Display` strings and (bulk products
    // only) the active presentations.
    const bulk = bulkFields({
      soldInBulk: relations?.soldInBulk,
      quantityScale: relations?.quantityScale,
      unit: product.unit,
    });
    const presentations = bulk.soldInBulk
      ? await loadPresentationViews(this.tenantPrisma, productId)
      : [];

    return withQuantityDisplays(
      {
        ...product.toResponse(),
        ...bulk,
        // audit-fixes PRODUCTOS-08 — null while the product is active.
        archivedAt: relations?.archivedAt?.toISOString() ?? null,
        archivedBy: relations?.archivedBy ?? null,
        satKeyDescription: satKey?.description ?? null,
        category: relations?.category ?? null,
        brand: relations?.brand ?? null,
        // multi-axis-variants (S6) — ordered axes; `[]` for name-only variants.
        axes: relations?.axes ?? [],
        priceCents: publicoPriceCents,
        priceDecimal: publicoPriceCents / 100,
        priceLists: priceLists.map((pl) =>
          this.enrichPriceListResponse(pl, product),
        ),
        variants: variants.map((variant) => {
          const enriched = this.enrichVariantResponse(
            variant,
            product,
            reservedBreakdown(
              reserved,
              productId,
              (variant as { id: string }).id,
            ),
            bulk,
          );
          return withLinkKeys
            ? { ...enriched, variantLinkKey: variantLinkKeyOf(variant) }
            : enriched;
        }),
        images,
        lots: (lots as Array<{ quantity: number }>).map((lot) =>
          withQuantityDisplays(lot, bulk.quantityScale),
        ),
        presentations,
        ...(product.hasVariants
          ? {
              variantStockTotal,
              variantCount: variants.length,
            }
          : {}),
        // Product level: its own `quantity`, or (variant product, whose own row
        // holds no stock) the aggregate of its variants like `variantStockTotal`.
        ...backorderStockFields(
          product.hasVariants ? variantStockTotal : product.quantity,
          reservedBreakdown(reserved, productId),
        ),
      },
      bulk.quantityScale,
    );
  }

  // ==================== POS Catalog Search ====================

  /**
   * Search products for POS catalog endpoint.
   * Returns paginated POS-optimized product data.
   *
   * Filters (all built by `buildPosCatalogWhere`):
   * - sellInPos=true (always applied)
   * - q: search across product name, SKU, barcode + variant fields
   * - categoryId, brandId: optional filters
   * - inStock (pos-manager-approval / T4, S6): only lines with sellable stock
   *
   * `categoryCounts` (S6): the same WHERE without the selected category.
   *
   * @param dto - Search params with pagination
   * @returns Paginated POS catalog response
   */
  async searchForPOS(dto: {
    q?: string;
    limit?: number;
    offset?: number;
    categoryId?: string;
    brandId?: string;
    inStock?: boolean;
  }) {
    const limit = dto.limit ?? 25;
    const offset = dto.offset ?? 0;
    const inStock = dto.inStock === true;

    const where = this.buildPosCatalogWhere(dto);

    // Execute queries in parallel
    const tenantClient = this.tenantPrisma.getClient();

    const [products, total, categoryCounts] = await Promise.all([
      tenantClient.product.findMany({
        where,
        take: limit,
        skip: offset,
        include: {
          ...POS_CATALOG_INCLUDE,
        },
        orderBy: { name: 'asc' },
      }),
      tenantClient.product.count({ where }),
      this.countPosCatalogCategories(dto),
    ]);

    // restock-backorder / T5b — one grouped read for the whole page.
    const reserved = await loadReservedStock(
      this.tenantPrisma,
      products.map((product) => product.id),
    );

    // Map to POS catalog items
    const items = products.map((product) =>
      this.mapPosCatalogItem(
        inStock ? this.withInStockVariants(product) : product,
        reserved,
        dto.q,
      ),
    );

    return {
      items,
      total,
      limit,
      offset,
      categoryCounts,
    };
  }

  /**
   * The ONE product WHERE of the POS catalog search (items, total and — minus
   * the selected category — `categoryCounts`).
   *
   * pos-manager-approval / T4 (S6) — `inStock=true` uses the stock the catalog
   * shows per line: `quantity` of the product (no variants) or of a variant,
   * which is `stock.quantity` === `stock.availableToSell` (RESERVED backorder
   * units are already journaled out of it). Products with `useStock=false`
   * have no stock to run out of and stay listed.
   */
  private buildPosCatalogWhere(dto: {
    q?: string;
    categoryId?: string;
    brandId?: string;
    inStock?: boolean;
  }): Prisma.ProductWhereInput {
    const where: Prisma.ProductWhereInput = {
      sellInPos: true,
      // audit-fixes PRODUCTOS-08 — archived products leave the POS catalog.
      archivedAt: null,
    };

    // Search query: across product name, SKU, barcode, brand + variant
    // fields. audit-fixes-backend / PRODUCTOS-11 — by words: every word must
    // match (kept under AND with the stock filter when there are several).
    const and: Prisma.ProductWhereInput[] = [];
    const search = this.productWordSearchWhere(dto.q, { presentations: true });
    if (search?.OR) where.OR = search.OR;
    else if (search?.AND)
      and.push(...(search.AND as Prisma.ProductWhereInput[]));

    // Category filter
    if (dto.categoryId) {
      where.categoryId = dto.categoryId;
    }

    // Brand filter
    if (dto.brandId) {
      where.brandId = dto.brandId;
    }

    // Stock filter (kept under AND so it never collides with the search OR)
    if (dto.inStock === true) {
      and.push({
        OR: [
          { useStock: false },
          { useStock: true, hasVariants: false, quantity: { gt: 0 } },
          {
            useStock: true,
            hasVariants: true,
            variants: { some: { quantity: { gt: 0 } } },
          },
        ],
      });
    }
    if (and.length > 0) where.AND = and;

    return where;
  }

  /**
   * audit-fixes-backend / PRODUCTOS-11 (report §3.14) — the WHERE of a
   * product word search, shared by `GET /products` and the POS catalog.
   * Every term of `productSearchTerms` must match (case-insensitive
   * `contains`) the product name, SKU, barcode or brand name, or the name,
   * SKU or barcode of one of its variants. One term keeps the historical
   * `{ OR }` shape; several become `{ AND: [{ OR }, …] }`. No term → none.
   */
  private productWordSearchWhere(
    raw: string | null | undefined,
    options: { presentations?: boolean } = {},
  ): Prisma.ProductWhereInput | undefined {
    const terms = productSearchTerms(raw);
    if (terms.length === 0) return undefined;
    const fields = (term: string): Prisma.ProductWhereInput[] => {
      const ci = { contains: term, mode: 'insensitive' as const };
      return [
        { name: ci },
        { sku: ci },
        { barcode: ci },
        { brand: { name: ci } },
        {
          variants: {
            some: { OR: [{ name: ci }, { sku: ci }, { barcode: ci }] },
          },
        },
        // bulk-read-gaps (POS catalog only) — an ACTIVE presentation's SKU or
        // barcode, incl. the UPC-A ↔ EAN-13 twin of a scanned code.
        ...(options.presentations
          ? [
              {
                bulkPresentations: {
                  some: {
                    archivedAt: null,
                    OR: [
                      { sku: ci },
                      { barcode: ci },
                      { barcode: { in: barcodeTwins(term) } },
                    ],
                  },
                },
              },
            ]
          : []),
      ];
    };
    if (terms.length === 1) return { OR: fields(terms[0]) };
    return { AND: terms.map((term) => ({ OR: fields(term) })) };
  }

  /**
   * pos-manager-approval / T4 (S6) — matching products per category: ONE
   * grouped read (tenant-scoped by the tenant client) plus ONE name lookup of
   * the returned ids. Only count > 0, sorted by name; uncategorized products
   * are omitted (they cannot be selected as a `categoryId` filter).
   */
  private async countPosCatalogCategories(dto: {
    q?: string;
    brandId?: string;
    inStock?: boolean;
  }): Promise<Array<{ categoryId: string; name: string; count: number }>> {
    const tenantClient = this.tenantPrisma.getClient();
    // The selected category is deliberately NOT part of the counts WHERE.
    const where = this.buildPosCatalogWhere({
      q: dto.q,
      brandId: dto.brandId,
      inStock: dto.inStock,
    });
    const groups = await tenantClient.product.groupBy({
      by: ['categoryId'],
      where: { ...where, categoryId: { not: null } },
      _count: { _all: true },
    });

    const countById = new Map<string, number>();
    for (const group of groups) {
      if (group.categoryId && group._count._all > 0) {
        countById.set(group.categoryId, group._count._all);
      }
    }
    if (countById.size === 0) return [];

    const categories = await tenantClient.category.findMany({
      where: { id: { in: [...countById.keys()] } },
      select: { id: true, name: true },
    });

    return categories
      .map((category) => ({
        categoryId: category.id,
        name: category.name,
        count: countById.get(category.id) ?? 0,
      }))
      .filter((row) => row.count > 0)
      .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  /**
   * pos-manager-approval / T4 (S6) — with `inStock=true` a stock-tracked
   * variant product lists only its variants with stock (`quantity` > 0).
   */
  private withInStockVariants(product: PosCatalogProduct): PosCatalogProduct {
    if (!product.useStock || !product.hasVariants) return product;
    return {
      ...product,
      variants: product.variants.filter(
        (variant) => (variant.quantity ?? 0) > 0,
      ),
    };
  }

  /**
   * Get a single product by ID for POS detail view.
   * Reuses the same Prisma include and mapping as searchForPOS.
   */
  async findOneForPOS(productId: string) {
    const product = await this.tenantPrisma.getClient().product.findFirst({
      // audit-fixes PRODUCTOS-08 — archived products leave the POS catalog.
      where: { id: productId, sellInPos: true, archivedAt: null },
      include: POS_CATALOG_INCLUDE,
    });

    if (!product) return null;

    return this.mapPosCatalogItem(
      product,
      await loadReservedStock(this.tenantPrisma, [product.id]),
    );
  }

  /**
   * Map a Prisma product to POS catalog item format.
   * Handles variants, images, prices, and stock.
   */
  private mapPosCatalogItem(
    product: PosCatalogProduct,
    reserved: ReservedStockIndex,
    query?: string,
  ) {
    // Resolve main image and images array
    const mainImage =
      product.images.find((img) => img.isMain)?.url ??
      product.images[0]?.url ??
      null;
    const images = product.images.slice(0, 5).map((img) => img.url);

    // Resolve default price for product (if no variants)
    const price = product.hasVariants
      ? null
      : this.resolveDefaultPrice(product.priceLists);

    // bulk-selling / T1 (S6) — flags + `*Display` strings in every stock block.
    const bulk = bulkFields(product);
    const scale = bulk.quantityScale;

    // Resolve stock for product (if no variants)
    const stock = product.hasVariants
      ? null
      : product.useStock
        ? withQuantityDisplays(
            {
              quantity: product.quantity ?? 0,
              minQuantity: product.minQuantity ?? 0,
              location: product.location ?? null,
              ...backorderStockFields(
                product.quantity ?? 0,
                reservedBreakdown(reserved, product.id, null),
              ),
            },
            scale,
          )
        : null;

    // Map variants
    const variants = product.hasVariants
      ? product.variants.map((variant) => ({
          id: variant.id,
          name: variant.name,
          sku: variant.sku,
          barcode: variant.barcode,
          mainImage:
            variant.images.find((img) => img.isMain)?.url ??
            variant.images[0]?.url ??
            null,
          price: this.resolveVariantDefaultPrice(
            variant.variantPrices,
            product.priceLists,
          ),
          stock: product.useStock
            ? withQuantityDisplays(
                {
                  quantity: variant.quantity ?? 0,
                  minQuantity: variant.minQuantity ?? 0,
                  location: product.location ?? null,
                  ...backorderStockFields(
                    variant.quantity ?? 0,
                    reservedBreakdown(reserved, product.id, variant.id),
                  ),
                },
                scale,
              )
            : null,
        }))
      : [];

    return {
      id: product.id,
      name: product.name,
      description: product.description ?? null,
      sku: product.sku,
      barcode: product.barcode,
      unit: product.unit,
      ...bulk,
      hasVariants: product.hasVariants,
      useStock: product.useStock,
      enabledForPos: product.sellInPos ?? true,
      category: product.category,
      brand: product.brand,
      mainImage,
      images,
      price,
      stock,
      variants,
      ...this.posCatalogPresentations(product, bulk, query),
    };
  }

  /**
   * bulk-read-gaps (FE report 1, 3) — the product's ACTIVE presentations
   * (same shape as `GET /products/:id/presentations`; pack price = fixed, or
   * the PUBLICO price per kg / l of the product — of the presentation's
   * variant, D15 fallback to the product — × base quantity), and
   * `matchedPresentation`: the one whose barcode (UPC-A ↔ EAN-13 twin) or
   * SKU (trimmed, case-insensitive) equals the search query, else null.
   * A variant presentation is listed only while its variant is (`inStock`).
   */
  private posCatalogPresentations(
    product: PosCatalogProduct,
    bulk: BulkFields,
    query: string | undefined,
  ): {
    presentations: PresentationView[];
    matchedPresentation: PresentationView | null;
  } {
    const productPrice = product.priceLists[0]?.priceCents ?? 0;
    const presentations: PresentationView[] = [];
    for (const row of product.bulkPresentations ?? []) {
      const variant = row.variantId
        ? product.variants.find((v) => v.id === row.variantId)
        : undefined;
      // A variant pack follows its variant (hidden with it by `inStock`).
      if (row.variantId && !variant) continue;
      const own = variant?.variantPrices[0]?.priceCents;
      presentations.push(
        toPresentationView(row, {
          displayUnit: bulk.displayUnit,
          quantityScale: bulk.quantityScale,
          pricePerUnit: own !== undefined && own > 0 ? own : productPrice,
        }),
      );
    }
    const code = query?.trim() ?? '';
    let matchedPresentation: PresentationView | null = null;
    if (code.length > 0) {
      const twins = new Set(barcodeTwins(code));
      const lower = code.toLowerCase();
      matchedPresentation =
        presentations.find(
          (p) =>
            (p.barcode !== null && twins.has(p.barcode)) ||
            p.sku?.trim().toLowerCase() === lower,
        ) ?? null;
    }
    return { presentations, matchedPresentation };
  }

  /**
   * Resolve default (PUBLICO) price for a product.
   * Returns price object or fallback to 0.
   */
  private resolveDefaultPrice(priceLists: PosCatalogPriceList[]) {
    const defaultEntry = priceLists[0];
    const priceCents = defaultEntry?.priceCents ?? 0;

    return {
      priceCents,
      priceDecimal: priceCents / 100,
      priceListName: defaultEntry?.globalPriceList?.name ?? 'PUBLICO',
    };
  }

  /**
   * Resolve default (PUBLICO) price for a variant.
   * Returns price object or fallback to 0.
   */
  private resolveVariantDefaultPrice(
    variantPrices: PosCatalogVariantPrice[],
    productPriceLists: PosCatalogPriceList[],
  ) {
    const defaultEntry = variantPrices[0];
    // audit-fixes-backend / D15 — no own (positive) PUBLICO price: the
    // variant shows the parent product's PUBLICO price.
    if ((defaultEntry?.priceCents ?? 0) <= 0) {
      const productEntry = productPriceLists[0];
      if (productEntry && productEntry.priceCents > 0) {
        return this.resolveDefaultPrice(productPriceLists);
      }
    }
    const priceCents = defaultEntry?.priceCents ?? 0;

    return {
      priceCents,
      priceDecimal: priceCents / 100,
      priceListName:
        defaultEntry?.priceList?.globalPriceList?.name ?? 'PUBLICO',
    };
  }

  // ==================== POS Helpers ====================

  async getApplicablePrices(
    productId: string,
    variantId: string | null,
    quantity: number,
  ): Promise<
    Array<{ priceListId: string; priceListName: string; priceCents: number }>
  > {
    if (variantId) {
      const variantPrices = await this.tenantPrisma
        .getClient()
        .variantPrice.findMany({
          where: { variantId },
          include: {
            tierPrices: { orderBy: { minQuantity: 'asc' } },
            priceList: {
              include: {
                globalPriceList: { select: { name: true, isDefault: true } },
              },
            },
          },
        });

      const own = variantPrices.map((vp) => ({
        priceListId: vp.priceListId,
        priceListName: vp.priceList.globalPriceList.name,
        priceCents: this.selectEffectivePrice(
          vp.priceCents,
          vp.tierPrices,
          quantity,
        ),
      }));

      // audit-fixes-backend / D15 — a variant with its own (positive)
      // PUBLICO price keeps exactly its own rows.
      const hasOwnPrice = variantPrices.some(
        (vp) =>
          vp.priceList.globalPriceList.isDefault === true && vp.priceCents > 0,
      );
      if (hasOwnPrice) return own;

      // Otherwise it inherits the parent product's lists; a positive own
      // row in a list still wins over the product row of that list.
      const ownPositive = new Map(
        own.filter((p) => p.priceCents > 0).map((p) => [p.priceListId, p]),
      );
      const inherited = (
        await this.getApplicablePrices(productId, null, quantity)
      ).map((p) => ownPositive.get(p.priceListId) ?? p);
      const inheritedIds = new Set(inherited.map((p) => p.priceListId));
      return [
        ...inherited,
        ...[...ownPositive.values()].filter(
          (p) => !inheritedIds.has(p.priceListId),
        ),
      ];
    }

    const priceLists = await this.tenantPrisma.getClient().priceList.findMany({
      where: { productId },
      include: {
        tierPrices: { orderBy: { minQuantity: 'asc' } },
        globalPriceList: { select: { name: true } },
      },
    });

    return priceLists.map((pl) => ({
      priceListId: pl.id,
      priceListName: pl.globalPriceList.name,
      priceCents: this.selectEffectivePrice(
        pl.priceCents,
        pl.tierPrices,
        quantity,
      ),
    }));
  }

  /**
   * WU1 — Tier-aware batch price resolver. Maps each input tuple
   * `{ productId, variantId, priceListId, quantity }` to a tier-resolved
   * `priceCents`. Constant 2 Prisma queries (`variantPrice.findMany` +
   * `priceList.findMany`) regardless of line count — no N+1.
   *
   * Input partitioning:
   *   - `variantId !== null` → resolved via VariantTierPrice (variant
   *     tiers win over product tiers — spec scenario "Variant tiers beat
   *     product tiers").
   *   - `variantId === null` → resolved via TierPrice on `PriceList`.
   *
   * Resolution rules:
   *   - Tier whose `minQuantity <= quantity` and whose `priceCents > 0`
   *     is the candidate set. The tier with the highest `minQuantity`
   *     wins. Tier rows with `priceCents <= 0` are ignored (zero-price
   *     tier ignored — spec scenario).
   *   - With no qualifying tier, the row's `priceCents` (base) applies
   *     (below lowest tier uses list base price — spec scenario).
   *   - No matching row at all → the input is omitted from the map; the
   *     caller falls back to the default list (spec scenario "Missing
   *     list price falls back to default list").
   *   - pos-sale-ux-fixes / S3 — a resolved price ≤ 0 from a NON-default
   *     list is treated exactly like a missing row (omitted); see
   *     `isMissingListPrice`. Default-list (PUBLICO) values are returned
   *     as-is.
   *
   * Output structure: a `Map<key, Map<quantity, priceCents>>`. The outer
   * key is `${productId}::${variantId ?? ''}::${priceListId ??
   * '__default__'}`, derived fully from inputs (no object identity).
   * The inner map lets the caller O(1)-read the resolved price for the
   * exact quantity the resolver was asked — when inputs contain the
   * same key with multiple quantities (e.g. addItem qty=3 of an
   * existing line at qty=2 → cumulative qty=5 tier check), the
   * resolver preserves each quantity's result.
   *
   * No DB call when inputs is empty (defensive — saves the spec's
   * query-count budget on drafts with no resolvable items).
   */
  async batchResolvePriceMap(
    inputs: ReadonlyArray<{
      productId: string;
      variantId: string | null;
      priceListId: string | null;
      /** When set, `priceListId` is a GlobalPriceList UUID — the query
       *  resolves it to the per-product PriceList via the FK. */
      globalPriceListId?: string;
      quantity: number;
    }>,
  ): Promise<Map<string, Map<number, number>>> {
    const outer = new Map<string, Map<number, number>>();
    if (inputs.length === 0) return outer;

    const variantInputs = inputs.filter(
      (i) => i.variantId !== null && i.priceListId !== null,
    );
    const productInputs = inputs.filter(
      (i) => i.variantId === null && i.priceListId !== null,
    );

    // Defaults (`priceListId === null`) are the caller's fallback; the
    // resolver omits them from the DB roundtrip and lets the caller use
    // `getProductInfoForSale` for the PUBLICO price.

    // 1) Variant inputs — single VariantPrice.findMany on the
    //    DISTINCT (variantId, priceListId) tuples. The mapping is
    //    keyed on the row's (variantId, priceListId) so multiple
    //    quantities of the same line resolve from one DB row.
    //    audit-fixes-backend / D15 — the same query also reads each
    //    variant's default-list (PUBLICO) row: a variant without a positive
    //    PUBLICO price has no price of its own and inherits the product row.
    const variantKeys = new Map<
      string,
      { variantId: string; priceListId: string }
    >();
    for (const inp of variantInputs) {
      const k = `${inp.variantId as string}::${inp.priceListId as string}`;
      if (!variantKeys.has(k)) {
        variantKeys.set(k, {
          variantId: inp.variantId as string,
          priceListId: inp.priceListId as string,
        });
      }
    }
    const distinctVariantIds = [
      ...new Set(variantInputs.map((i) => i.variantId as string)),
    ];

    type VariantRow = {
      variantId: string;
      priceListId: string;
      priceCents: number;
      priceList: {
        globalPriceListId: string | null;
        globalPriceList?: { isDefault: boolean } | null;
      } | null;
      tierPrices: Array<{ minQuantity: number; priceCents: number }>;
    };

    const variantRows: VariantRow[] = variantKeys.size
      ? await this.tenantPrisma.getClient().variantPrice.findMany({
          where: {
            OR: [
              ...Array.from(variantKeys.values()).flatMap((k) => [
                { variantId: k.variantId, priceListId: k.priceListId },
                // Global-list fallback: priceListId is a GlobalPriceList UUID.
                {
                  variantId: k.variantId,
                  priceList: { globalPriceListId: k.priceListId },
                },
              ]),
              // D15 — the variant's own PUBLICO row (own-price detection).
              ...distinctVariantIds.map((variantId) => ({
                variantId,
                priceList: { globalPriceList: { isDefault: true } },
              })),
            ],
          },
          select: {
            variantId: true,
            priceListId: true,
            priceCents: true,
            priceList: {
              select: {
                globalPriceListId: true,
                globalPriceList: { select: { isDefault: true } },
              },
            },
            tierPrices: {
              orderBy: { minQuantity: 'asc' },
              select: { minQuantity: true, priceCents: true },
            },
          },
        })
      : [];

    const variantRowMap = new Map<string, VariantRow>();
    const variantsWithOwnPrice = new Set<string>();
    for (const row of variantRows) {
      variantRowMap.set(`${row.variantId}::${row.priceListId}`, row);
      if (row.priceList?.globalPriceListId) {
        variantRowMap.set(
          `${row.variantId}::${row.priceList.globalPriceListId}`,
          row,
        );
      }
      if (
        row.priceList?.globalPriceList?.isDefault === true &&
        row.priceCents > 0
      ) {
        variantsWithOwnPrice.add(row.variantId);
      }
    }

    // 2) Product rows — single PriceList.findMany on the DISTINCT
    //    (productId, priceListId) tuples of the product lines AND (D15) of
    //    the variant lines, whose parent row prices a variant without its
    //    own price.
    const productKeys = new Map<
      string,
      { productId: string; priceListId: string }
    >();
    for (const inp of [...productInputs, ...variantInputs]) {
      const k = `${inp.productId}::${inp.priceListId as string}`;
      if (!productKeys.has(k)) {
        productKeys.set(k, {
          productId: inp.productId,
          priceListId: inp.priceListId as string,
        });
      }
    }

    type ProductRow = {
      productId: string;
      id: string;
      globalPriceListId: string | null;
      priceCents: number;
      globalPriceList?: { isDefault: boolean } | null;
      tierPrices: Array<{ minQuantity: number; priceCents: number }>;
    };

    const productRows: ProductRow[] = productKeys.size
      ? await this.tenantPrisma.getClient().priceList.findMany({
          where: {
            OR: Array.from(productKeys.values()).flatMap((k) => [
              { productId: k.productId, id: k.priceListId },
              // Global-list fallback: priceListId is a GlobalPriceList UUID.
              { productId: k.productId, globalPriceListId: k.priceListId },
            ]),
          },
          select: {
            productId: true,
            id: true,
            globalPriceListId: true,
            priceCents: true,
            globalPriceList: { select: { isDefault: true } },
            tierPrices: {
              orderBy: { minQuantity: 'asc' },
              select: { minQuantity: true, priceCents: true },
            },
          },
        })
      : [];

    const productRowMap = new Map<string, ProductRow>();
    for (const row of productRows) {
      productRowMap.set(`${row.productId}::${row.id}`, row);
      if (row.globalPriceListId) {
        productRowMap.set(`${row.productId}::${row.globalPriceListId}`, row);
      }
    }

    for (const inp of variantInputs) {
      const variantId = inp.variantId as string;
      const priceListId = inp.priceListId as string;
      const ownRow = variantRowMap.get(`${variantId}::${priceListId}`);
      let cents = ownRow
        ? this.selectEffectivePrice(
            ownRow.priceCents,
            ownRow.tierPrices,
            inp.quantity,
          )
        : undefined;
      let isDefault = ownRow?.priceList?.globalPriceList?.isDefault;
      // D15 — no positive own price in this list and no own PUBLICO price:
      // the variant is priced like its parent product in this list.
      const inherits =
        !variantsWithOwnPrice.has(variantId) &&
        (cents === undefined || cents <= 0);
      if (inherits) {
        const parentRow = productRowMap.get(`${inp.productId}::${priceListId}`);
        if (parentRow) {
          const parentCents = this.selectEffectivePrice(
            parentRow.priceCents,
            parentRow.tierPrices,
            inp.quantity,
          );
          if (parentCents > 0 || cents === undefined) {
            cents = parentCents;
            isDefault = parentRow.globalPriceList?.isDefault;
          }
        }
      }
      if (cents === undefined || isMissingListPrice(cents, isDefault)) {
        continue;
      }
      const key = `${inp.productId}::${variantId}::${priceListId}`;
      const inner = outer.get(key) ?? new Map<number, number>();
      inner.set(inp.quantity, cents);
      outer.set(key, inner);
    }

    for (const inp of productInputs) {
      const row = productRowMap.get(
        `${inp.productId}::${inp.priceListId as string}`,
      );
      if (!row) continue;
      const tierCents = this.selectEffectivePrice(
        row.priceCents,
        row.tierPrices,
        inp.quantity,
      );
      if (isMissingListPrice(tierCents, row.globalPriceList?.isDefault)) {
        continue;
      }
      const key = `${inp.productId}::::${inp.priceListId as string}`;
      const inner = outer.get(key) ?? new Map<number, number>();
      inner.set(inp.quantity, tierCents);
      outer.set(key, inner);
    }

    return outer;
  }

  async resolveListPrice(
    priceListId: string,
    productId: string,
    variantId: string | null,
    quantity: number,
  ): Promise<number> {
    const candidates = await this.getApplicablePrices(
      productId,
      variantId,
      quantity,
    );
    const selected = candidates.find((c) => c.priceListId === priceListId);
    if (!selected) {
      throw new BusinessRuleViolationError(
        'INVALID_PRICE_LIST_FOR_ITEM',
        'INVALID_PRICE_LIST_FOR_ITEM',
      );
    }
    return selected.priceCents;
  }

  private selectEffectivePrice(
    basePriceCents: number,
    tiers: Array<{ minQuantity: number; priceCents: number }>,
    quantity: number,
  ): number {
    const tier = [...tiers]
      .filter((t) => quantity >= t.minQuantity && t.priceCents > 0)
      .sort((a, b) => b.minQuantity - a.minQuantity)[0];
    return tier?.priceCents ?? basePriceCents;
  }

  /**
   * Get product/variant info for POS sale (price, names)
   * Returns frozen price snapshot and display names.
   *
   * Validates:
   * - Product exists
   * - Product is enabled for POS
   * - Product/variant combination is valid
   * - Variant exists if required
   *
   * @param productId - Product ID
   * @param variantId - Variant ID (required if product has variants, forbidden otherwise)
   * @returns Product info with price snapshot
   * @throws EntityNotFoundError if product or variant doesn't exist
   * @throws BusinessRuleViolationError if product/variant combination is invalid or not enabled for POS
   */
  async getProductInfoForSale(
    productId: string,
    variantId: string | null,
  ): Promise<{
    productId: string;
    productName: string;
    variantId: string | null;
    variantName: string | null;
    unitPriceCents: number;
    imageUrl: string | null;
    /**
     * WU2 (T2.1) — parent-product IVA classification pair for the
     * quotation line snapshot pipeline. Variants inherit BOTH fields
     * from the already-loaded parent `product` row; the variant row is
     * never queried for tax metadata. `chargeProductTaxes=false`
     * forces the `NOT_TAXABLE` bucket regardless of `ivaRate`.
     */
    ivaRate: QuotationIvaRateClassification;
    chargeProductTaxes: boolean;
    /**
     * audit-fixes PRODUCTOS-08 — the product is archived. Read paths
     * (re-pricing, tax snapshot, validation of existing lines) keep working;
     * the add-item use cases refuse a NEW line with `PRODUCT_ARCHIVED`.
     */
    archived: boolean;
    /**
     * bulk-selling / T2 (S4) — bulk product: `unitPriceCents` is per kg / l,
     * quantities are in base units (`quantityScale` 1000) and `displayUnit`
     * is "kg" / "l". Ordinary products: false / 1 / null.
     */
    soldInBulk?: boolean;
    quantityScale?: number;
    displayUnit?: BulkDisplayUnit | null;
  }> {
    // Fetch product
    const tenantClient = this.tenantPrisma.getClient();

    const product = await tenantClient.product.findUnique({
      where: { id: productId },
    });

    if (!product) {
      throw new EntityNotFoundError('Product', productId);
    }
    const bulk = {
      soldInBulk: product.soldInBulk === true,
      quantityScale: product.quantityScale ?? 1,
      displayUnit: displayUnitFor(product.unit, product.soldInBulk === true),
    };

    // Validate POS enabled
    if (!product.sellInPos) {
      throw new BusinessRuleViolationError(
        `Product ${productId} is not enabled for POS sales`,
      );
    }

    // Validate variant requirement
    if (product.hasVariants && !variantId) {
      throw new BusinessRuleViolationError(
        `Product ${productId} has variants, you must specify a variant`,
      );
    }

    if (!product.hasVariants && variantId) {
      throw new BusinessRuleViolationError(
        `Product ${productId} does not have variants`,
      );
    }

    // If variant is required, fetch it
    if (variantId) {
      const variant = await tenantClient.variant.findFirst({
        where: { id: variantId, productId },
      });

      if (!variant) {
        throw new EntityNotFoundError('Variant', variantId);
      }

      // Fetch variant price from default price list
      const variantPrice = await tenantClient.variantPrice.findFirst({
        where: {
          variantId,
          priceList: {
            globalPriceList: { isDefault: true },
          },
        },
      });

      // audit-fixes-backend / D15 — a variant without its own (positive)
      // PUBLICO price takes the parent product's PUBLICO price.
      let unitPriceCents = variantPrice?.priceCents ?? 0;
      if (unitPriceCents <= 0) {
        const productPrice = await tenantClient.priceList.findFirst({
          where: { productId, globalPriceList: { isDefault: true } },
        });
        unitPriceCents = productPrice?.priceCents ?? unitPriceCents;
      }

      const image = await tenantClient.productImage.findFirst({
        where: { productId, variantId },
        orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
        select: { url: true },
      });

      return {
        productId,
        productName: product.name,
        variantId,
        variantName: variant.name,
        unitPriceCents,
        imageUrl: image?.url ?? null,
        // WU2 (T2.1) — the variant row is never queried for tax:
        // both fields come from the already-loaded parent product.
        ivaRate: product.ivaRate as QuotationIvaRateClassification,
        chargeProductTaxes: product.chargeProductTaxes,
        archived: product.archivedAt != null,
        ...bulk,
      };
    }

    // No variant - fetch product price from default price list
    const priceList = await tenantClient.priceList.findFirst({
      where: {
        productId,
        globalPriceList: { isDefault: true },
      },
    });

    const image = await tenantClient.productImage.findFirst({
      where: { productId, variantId: null },
      orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
      select: { url: true },
    });

    return {
      productId,
      productName: product.name,
      variantId: null,
      variantName: null,
      unitPriceCents: priceList?.priceCents ?? 0,
      imageUrl: image?.url ?? null,
      // WU2 (T2.1) — parent-product tax pair for the snapshot pipeline.
      ivaRate: product.ivaRate as QuotationIvaRateClassification,
      chargeProductTaxes: product.chargeProductTaxes,
      archived: product.archivedAt != null,
      ...bulk,
    };
  }

  /**
   * bulk-selling / T2 (S5) — the presentation a POS / quotation line sells:
   * it must belong to `productId` (and to `variantId` when given; omitted =
   * the presentation's own variant). Price per pack = `fixedPriceCents` ??
   * round(PUBLICO price per kg × baseQuantity / 1000) (doc 73 §4.2).
   * 404 PRESENTATION_NOT_FOUND / 422 PRESENTATION_ARCHIVED.
   */
  async getPresentationForSale(
    productId: string,
    variantId: string | null | undefined,
    presentationId: string,
    /**
     * bulk-selling L4 (9b-a) — the sale / quotation list (GlobalPriceList
     * id) a computed pack is priced with; null / omitted = PUBLICO.
     */
    globalPriceListId: string | null = null,
  ): Promise<{
    id: string;
    name: string;
    variantId: string | null;
    baseQuantity: number;
    priceCents: number;
  }> {
    const [view] = await loadPresentationViews(this.tenantPrisma, productId, {
      archived: 'include',
      ids: [presentationId],
      globalPriceListId,
    });
    if (
      !view ||
      (variantId !== undefined &&
        variantId !== null &&
        view.variantId !== variantId)
    ) {
      throw presentationNotFound();
    }
    if (view.archivedAt !== null) {
      throw unprocessable(
        'PRESENTATION_ARCHIVED',
        'Archived presentations cannot be sold',
      );
    }
    return {
      id: view.id,
      name: view.name,
      variantId: view.variantId,
      baseQuantity: view.baseQuantity,
      priceCents: view.priceCents,
    };
  }

  /**
   * bulk-selling / T2 (S5) — current price per pack of each presentation
   * (archived included: a line already in a draft keeps being priced).
   * Missing ids are omitted.
   *
   * bulk-selling L4 (owner 2026-12-09, 9b-a) — a computed pack is priced
   * with the BASE price per kg / l of `globalPriceListId` (the sale's /
   * quotation's list: the customer's or the one chosen on the draft; no
   * tiers), falling back to PUBLICO where the list has no positive price;
   * null / omitted = PUBLICO. Fixed packs stay fixed for every list.
   */
  async presentationPrices(
    presentations: ReadonlyArray<{ productId: string; presentationId: string }>,
    globalPriceListId: string | null = null,
  ): Promise<Map<string, number>> {
    const byProduct = new Map<string, Set<string>>();
    for (const entry of presentations) {
      const ids = byProduct.get(entry.productId) ?? new Set<string>();
      ids.add(entry.presentationId);
      byProduct.set(entry.productId, ids);
    }
    const prices = new Map<string, number>();
    for (const [productId, ids] of byProduct) {
      const views = await loadPresentationViews(this.tenantPrisma, productId, {
        archived: 'include',
        ids: [...ids],
        globalPriceListId,
      });
      for (const view of views) prices.set(view.id, view.priceCents);
    }
    return prices;
  }

  /**
   * Check stock availability for a product/variant
   * Returns availability status and the SELLABLE stock level (stock held in
   * expired lots excluded).
   *
   * Note: This is a READ-ONLY check, it does NOT reserve stock.
   *
   * @param productId - Product ID
   * @param variantId - Variant ID (null if product has no variants)
   * @param requestedQuantity - Quantity to check
   * @returns Availability status and current stock
   * @throws EntityNotFoundError if product doesn't exist
   */
  async checkStockAvailability(
    productId: string,
    variantId: string | null,
    requestedQuantity: number,
  ): Promise<{
    available: boolean;
    currentStock: number | null;
    /**
     * restock-backorder / T5b — units held for RESERVED backorders on this
     * line. Read ONLY when the quantity is not available (the add-item hot
     * path stays one query lighter); absent otherwise.
     */
    reservedForBackorders?: number;
    /**
     * reserved-stock / T2 (S6) — units deferred (AT_DELIVERY) sales hold on
     * this line. Same rule: read only when the quantity is not available.
     */
    reservedForDeferredSales?: number;
  }> {
    // Fetch product
    const tenantClient = this.tenantPrisma.getClient();

    const product = await tenantClient.product.findUnique({
      where: { id: productId },
    });

    if (!product) {
      throw new EntityNotFoundError('Product', productId);
    }

    // If product doesn't use stock, always available
    if (!product.useStock) {
      return {
        available: true,
        currentStock: null,
      };
    }

    // If product has variants, check variant stock
    if (product.hasVariants && variantId) {
      const variant = await tenantClient.variant.findFirst({
        where: { id: variantId, productId },
      });

      const currentStock = variant?.quantity ?? 0;
      return this.withReservedUnits(
        {
          available: currentStock >= requestedQuantity,
          currentStock,
        },
        productId,
        variantId,
      );
    }

    // No variants - check product stock. Units in expired lots are never
    // sellable (S6), matching the journal's charge guard.
    const currentStock = Math.max(
      (product.quantity ?? 0) -
        (await this.stockJournal.expiredLotQuantity(productId)),
      0,
    );
    return this.withReservedUnits(
      {
        available: currentStock >= requestedQuantity,
        currentStock,
      },
      productId,
      null,
    );
  }

  /**
   * Adds `reservedForBackorders` and (reserved-stock T2) `reservedForDeferredSales`
   * to an unavailable stock check (one batched read).
   */
  private async withReservedUnits(
    availability: { available: boolean; currentStock: number | null },
    productId: string,
    variantId: string | null,
  ) {
    if (availability.available) return availability;
    const reserved = await loadReservedStock(this.tenantPrisma, [productId]);
    return {
      ...availability,
      reservedForBackorders: reserved.forLine(productId, variantId),
      reservedForDeferredSales: reserved.deferredForLine(productId, variantId),
    };
  }

  /**
   * Batch-resolves a set of `PriceList.id` (per-product row keys) to
   * their underlying `GlobalPriceList.id`.
   *
   * Used by the POS promotion engine (Unit 4 wiring) once per
   * recompute to fix C1: promo price-list restrictions use
   * `GlobalPriceList.id`, while `SaleItem.appliedPriceListId` is a
   * `PriceList.id`. Membership against the raw id is always a miss.
   *
   * - Distinct ids → ONE tenant-scoped `findMany` call (N+1-safe).
   * - Empty input → no DB call.
   * - Missing ids → silently omitted from the result map.
   * - Tenant-scoped via `tenantPrisma.getClient()` (NOT the global
   *   prisma client).
   */
  async resolvePriceListGlobalIds(
    priceListIds: ReadonlyArray<string>,
  ): Promise<Map<string, string>> {
    const distinct = [...new Set(priceListIds)];
    const map = new Map<string, string>();

    if (distinct.length === 0) return map;

    const rows = await this.tenantPrisma.getClient().priceList.findMany({
      where: { id: { in: distinct } },
      select: { id: true, globalPriceListId: true },
    });

    for (const row of rows) {
      map.set(row.id, row.globalPriceListId);
    }
    return map;
  }

  /**
   * Batch-resolve a set of `Product.id` to their resolved
   * `categoryId` + `brandId` pair.
   *
   * Used by the POS promotion engine (W4 wiring) once per recompute
   * to stamp CATEGORIES/BRANDS matches onto each `PosEvalLine`.
   * The matcher (`matchTargetTier`) reads `line.categoryId` /
   * `line.brandId` to compare against DEFAULT-side
   * CATEGORIES/BRANDS targets.
   *
   * - Distinct ids → ONE tenant-scoped `product.findMany` call
   *   (N+1-safe).
   * - Empty input → no DB call.
   * - Missing ids → silently omitted from the result map (the
   *   caller falls back to `null` for those lines).
   * - `null` `categoryId` / `brandId` on the row are PRESERVED in
   *   the map — the engine's null-guard at `matchTargetTier` relies
   *   on the value being `null` (NOT omitted) to decide "no match
   *   for this line".
   * - Tenant-scoped via `tenantPrisma.getClient()` (NOT the global
   *   prisma client). `Product` has `tenantId` (schema.prisma:337).
   */
  async resolveProductCategoryBrandIds(
    productIds: ReadonlyArray<string>,
  ): Promise<
    Map<string, { categoryId: string | null; brandId: string | null }>
  > {
    const distinct = [...new Set(productIds)];
    const map = new Map<
      string,
      { categoryId: string | null; brandId: string | null }
    >();

    if (distinct.length === 0) return map;

    const rows = await this.tenantPrisma.getClient().product.findMany({
      where: { id: { in: distinct } },
      select: { id: true, categoryId: true, brandId: true },
    });

    for (const row of rows) {
      map.set(row.id, {
        categoryId: row.categoryId,
        brandId: row.brandId,
      });
    }
    return map;
  }
}
