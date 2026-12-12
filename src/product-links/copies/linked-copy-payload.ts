/**
 * linked-products / T3 (S2, S3, S10, doc 75 §4.1-§4.3, §10) — the pure rules
 * of a copy to other branches:
 *
 *   - `assertCopyTargets`: request-level 400s, raised before anything is
 *     written (before the source on POST /products);
 *   - `buildCopyPayload`: the source's current data as a CreateProductDto
 *     (SAME / CUSTOM, stock per branch: empty = 0);
 *   - `resolveBodyVariantIds` / `pairVariants`: which variant is which (body
 *     index → created source variant; source → created target variant);
 *   - `classifyCopyError`: what POST /products threw in the target → reason.
 */
import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import {
  DomainError,
  EntityAlreadyExistsError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type { CreateProductDto } from '../../products/dto/create-product.dto';
import { LinkedVariantOverridesDto } from '../../products/dto/also-create-in.dto';
import {
  legacyOptionInput,
  resolveVariantAxisValues,
  variantCombinationKey,
} from '../../products/domain/variant-axes';
import { LinkedProductOverridesDto } from './linked-overrides.dto';
import type {
  CopyTarget,
  CopyVariantOverrides,
  PriceSnapshot,
  SourceSnapshot,
  SourceVariantSnapshot,
} from './linked-copy.types';

export const LINKED_TARGET_IS_SOURCE = 'LINKED_TARGET_IS_SOURCE';
export const LINKED_TARGET_DUPLICATE = 'LINKED_TARGET_DUPLICATE';
export const LINKED_STOCK_NOT_PROPAGATED = 'LINKED_STOCK_NOT_PROPAGATED';

const STOCK_KEYS = ['quantity', 'lots'] as const;

// A defined value, not key presence: DTO class instances declare every field
// as an own property (`useDefineForClassFields`), even when it was not sent.
// `null` counts as sent.
const hasStockKey = (value: unknown): boolean =>
  !!value &&
  typeof value === 'object' &&
  STOCK_KEYS.some(
    (key) => (value as Record<string, unknown>)[key] !== undefined,
  );

function firstValidationMessage(errors: ValidationError[]): string {
  for (const error of errors) {
    const own = error.constraints ? Object.values(error.constraints)[0] : null;
    if (own) return own;
    const nested = error.children?.length
      ? firstValidationMessage(error.children)
      : null;
    if (nested) return `${error.property}.${nested}`;
  }
  return 'is invalid';
}

function assertValid(
  cls: new () => object,
  value: unknown,
  label: string,
): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidArgumentError(`${label}: must be an object`);
  }
  const errors = validateSync(plainToInstance(cls, value), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (errors.length) {
    throw new InvalidArgumentError(
      `${label}: ${firstValidationMessage(errors)}`,
    );
  }
}

/**
 * Doc 75 §10 — request-level errors of a list of targets, in this order per
 * target: the session branch as a target (LINKED_TARGET_IS_SOURCE), a branch
 * twice (LINKED_TARGET_DUPLICATE), `quantity` / `lots` inside product or
 * variant `overrides` (LINKED_STOCK_NOT_PROPAGATED — target-level `lots` is
 * the lot-tracked initial stock and is allowed), then the shape of
 * `overrides` and of each variant `ref` (INVALID_ARGUMENT). Throws
 * InvalidArgumentError (400 through DomainExceptionFilter); writes nothing.
 */
export function assertCopyTargets(
  sourceTenantId: string,
  targets: readonly CopyTarget[],
): void {
  // `as unknown`: narrowing a readonly array with isArray yields any[].
  if (!Array.isArray(targets as unknown)) {
    throw new InvalidArgumentError('targets: must be a list');
  }
  const seen = new Set<string>();
  targets.forEach((target, i) => {
    const label = `targets[${i}]`;
    if (typeof target?.tenantId !== 'string' || !target.tenantId.trim()) {
      throw new InvalidArgumentError(`${label}.tenantId: is required`);
    }
    if (target.tenantId === sourceTenantId) {
      throw new InvalidArgumentError(
        `${label}.tenantId: the current branch cannot be a target`,
        LINKED_TARGET_IS_SOURCE,
      );
    }
    if (seen.has(target.tenantId)) {
      throw new InvalidArgumentError(
        `${label}.tenantId: the branch "${target.tenantId}" is listed twice`,
        LINKED_TARGET_DUPLICATE,
      );
    }
    seen.add(target.tenantId);
    if (
      hasStockKey(target.overrides) ||
      (target.variants ?? []).some((v) => hasStockKey(v?.overrides))
    ) {
      throw new InvalidArgumentError(
        `${label}: stock is never copied through overrides; use initialStock, variants[].initialStock or lots`,
        LINKED_STOCK_NOT_PROPAGATED,
      );
    }
    if (target.mode !== 'SAME' && target.mode !== 'CUSTOM') {
      throw new InvalidArgumentError(`${label}.mode: must be SAME or CUSTOM`);
    }
    assertValid(
      LinkedProductOverridesDto,
      target.overrides,
      `${label}.overrides`,
    );
    (target.variants ?? []).forEach((entry, j) => {
      const vLabel = `${label}.variants[${j}]`;
      const ref = entry?.ref;
      const byIndex = ref?.index !== undefined && ref?.index !== null;
      const byId =
        ref?.sourceVariantId !== undefined && ref?.sourceVariantId !== null;
      if (byIndex === byId) {
        throw new InvalidArgumentError(
          `${vLabel}.ref: give exactly one of index or sourceVariantId`,
        );
      }
      if (byIndex && (!Number.isInteger(ref.index) || ref.index! < 0)) {
        throw new InvalidArgumentError(
          `${vLabel}.ref.index: must be an integer >= 0`,
        );
      }
      assertValid(
        LinkedVariantOverridesDto,
        entry.overrides,
        `${vLabel}.overrides`,
      );
    });
  });
}

// ── Variant identity ────────────────────────────────────────────────────────

/** Name-only variants: the name create stores, plus the unique codes. */
function nameSignature(
  name: string | null | undefined,
  sku: string | null | undefined,
  barcode: string | null | undefined,
): string {
  return `n:${(name ?? '').trim()}|s:${(sku ?? '').trim().toUpperCase()}|b:${(barcode ?? '').trim()}`;
}

/** The name ProductsService.create stores for a name-only inline variant. */
function createdVariantName(v: {
  name?: string | null;
  option?: string | null;
  value?: string | null;
}): string {
  return v.option?.trim() && v.value?.trim()
    ? v.value.trim()
    : (v.name ?? '').trim();
}

function sourceSignature(
  source: SourceSnapshot,
  v: SourceVariantSnapshot,
): string {
  if (source.axes.length) {
    const byAxis = new Map(v.optionValues.map((o) => [o.axisId, o.value]));
    return `c:${variantCombinationKey(source.axes.map((a) => byAxis.get(a.id) ?? ''))}`;
  }
  return nameSignature(v.name, v.sku, v.barcode);
}

/** Greedy pairing by signature; equal signatures pair in order. */
function pairBy<L, R>(
  left: readonly L[],
  leftKey: (item: L) => string | null,
  right: readonly R[],
  rightKey: (item: R) => string,
): Array<R | undefined> {
  const pool = new Map<string, R[]>();
  for (const item of right) {
    const key = rightKey(item);
    pool.set(key, [...(pool.get(key) ?? []), item]);
  }
  return left.map((item) => {
    const key = leftKey(item);
    return key === null ? undefined : pool.get(key)?.shift();
  });
}

type BodyVariant = NonNullable<CreateProductDto['variants']>[number];

/**
 * alsoCreateIn `ref.index` — the created source variant of each position of
 * the POST /products body `variants`. Matched by combination (products with
 * axes) or by name + SKU + barcode, never by read order: variants created in
 * one transaction share `createdAt`. `undefined` when a position matches no
 * variant.
 */
export function resolveBodyVariantIds(
  source: SourceSnapshot,
  bodyVariants: readonly BodyVariant[],
): Array<string | undefined> {
  const bodyKey = (v: BodyVariant): string | null => {
    if (!source.axes.length) {
      return nameSignature(createdVariantName(v), v.sku, v.barcode);
    }
    try {
      const values = resolveVariantAxisValues(
        source.axes,
        v.options ?? legacyOptionInput(source.axes, v.option, v.value),
      );
      return `c:${variantCombinationKey(values.map((x) => x.value))}`;
    } catch {
      return null;
    }
  };
  return pairBy(bodyVariants, bodyKey, source.variants, (v) =>
    sourceSignature(source, v),
  ).map((v) => v?.id);
}

// ── Payload ─────────────────────────────────────────────────────────────────

/** One source variant as planned in the target. */
export interface VariantPlan {
  source: SourceVariantSnapshot;
  /** Identity of the variant create will store in the target. */
  signature: string;
  /** Its prices in the target (source prices, CUSTOM PUBLICO override). */
  prices: PriceSnapshot[];
  /** Its final minimum (CUSTOM override or the source's). */
  minQuantity: number;
  /** Its initial stock in the target (empty = 0). */
  initialStock: number;
}

/**
 * T3b — a bulk («granel») source: every quantity is an integer in base units
 * (grams / millilitres, doc 73 §1). The copy is created at scale 1 with no
 * quantities (`quantity`, `minQuantity`, custom online quantity and tier
 * thresholds at 0 / empty), converted with ProductBulkService.convert (which
 * then has nothing to rescale) and only THEN given these exact values, so no
 * value is multiplied twice nor rounded.
 */
export interface BulkCopyPlan {
  minQuantity: number;
  onlineStockPresentationCustomQty: number | null;
  /** Tier thresholds per global price list, in base units. */
  priceListTiers: Array<{
    globalPriceListId: string;
    tiers: Array<{ minQuantity: number; priceCents: number }>;
  }>;
  /** Untracked initial stock (product without variants nor lots). */
  initialStock: number;
  /** Initial stock of each target lot, by lot number. */
  lots: Array<{ lotNumber: string; quantity: number }>;
}

export interface CopyPayload {
  dto: CreateProductDto;
  variants: VariantPlan[];
  /** Override keys applied (CUSTOM), for the audit row. */
  fields: string[];
  /** Set only for a bulk source (see BulkCopyPlan). */
  bulk: BulkCopyPlan | null;
  /**
   * Copy the source images as new files: false when CUSTOM `overrides.images`
   * gives the branch its own (create writes those, like an alta).
   */
  copySourceImages: boolean;
  /**
   * T7 (S9) — built without `copyCost` and the source had a cost (product
   * or variant, non-zero) that was left out (not replaced by a CUSTOM
   * override): the copy reports `warnings: ["COST_NOT_COPIED"]`.
   */
  costNotCopied: boolean;
}

/** T7 — how the copy is built for the person asking. */
export interface CopyPayloadOptions {
  /**
   * The person reads cost (`read:ProductCost`) in the SESSION branch.
   * Without it no source cost is copied (product or variant): copying a cost
   * they cannot read to a branch where they can would reveal it. Costs sent
   * explicitly in CUSTOM overrides are kept. Default true.
   */
  copyCost?: boolean;
}

const BASE_UNITS_MESSAGE =
  'a product sold in bulk takes its quantities in base units (grams / millilitres): an integer';

function assertBaseUnits(value: number | null | undefined, label: string) {
  if (value !== null && value !== undefined && !Number.isInteger(value)) {
    throw new InvalidArgumentError(`${label}: ${BASE_UNITS_MESSAGE}`);
  }
}

const definedOnly = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined && v !== null),
  ) as T;

const tiersOf = (p: PriceSnapshot) =>
  p.tiers.map((t) => ({
    minQuantity: t.minQuantity,
    priceCents: t.priceCents,
  }));

/**
 * The CreateProductDto of the copy in one target branch: every field of the
 * source as stored (catalog fields, cost, taxes, category / brand / global
 * price list ids — install-wide —, axes and variants with their option
 * values, price lists and tiers, service detail), never its stock; CUSTOM
 * applies `overrides` (and per-variant overrides) on top. Initial stock:
 * `initialStock` (null / empty = 0) for a plain product, per variant through
 * `variants[]`, `lots` for a lot-tracked product. Variant prices are not part
 * of CreateProductDto: they travel in `variants[].prices` and are written
 * after the create, in the same transaction. A bulk source creates the copy
 * without quantities and returns them in `bulk` (BulkCopyPlan); its stock is
 * in base units, integers only. Throws InvalidArgumentError for a target
 * that does not fit the source (reported as VALIDATION). T7 — without
 * `options.copyCost` (no `read:ProductCost` in the session branch) neither
 * the product nor the variant costs of the source are copied.
 */
export function buildCopyPayload(
  source: SourceSnapshot,
  target: CopyTarget,
  bodyVariantIds?: ReadonlyArray<string | undefined>,
  options: CopyPayloadOptions = {},
): CopyPayload {
  const copyCost = options.copyCost ?? true;
  let costNotCopied = false;
  const custom = target.mode === 'CUSTOM';
  const lotTracked = source.useLotsAndExpirations && !source.hasVariants;
  const entries = target.variants ?? [];
  const bulkSource = source.soldInBulk;

  if (entries.length && !source.hasVariants) {
    throw new InvalidArgumentError(
      'variants: the product has no variants; use initialStock',
    );
  }
  if ((target.initialStock ?? 0) > 0 && source.hasVariants) {
    throw new InvalidArgumentError(
      'initialStock: a product with variants takes its initial stock per variant (variants[].initialStock)',
    );
  }
  if ((target.initialStock ?? 0) > 0 && lotTracked) {
    throw new InvalidArgumentError(
      'initialStock: a product with lots takes its initial stock in lots',
    );
  }
  if (bulkSource) {
    assertBaseUnits(target.initialStock, 'initialStock');
    entries.forEach((entry, i) =>
      assertBaseUnits(entry?.initialStock, `variants[${i}].initialStock`),
    );
    (target.lots ?? []).forEach((lot, i) =>
      assertBaseUnits(lot?.quantity, `lots[${i}].quantity`),
    );
  }

  // Per-variant entries keyed by source variant id.
  const known = new Set(source.variants.map((v) => v.id));
  const byVariant = new Map<string, (typeof entries)[number]>();
  entries.forEach((entry, i) => {
    let id: string | undefined;
    if (entry.ref.sourceVariantId != null) {
      id = entry.ref.sourceVariantId;
      if (!known.has(id)) {
        throw new InvalidArgumentError(
          `variants[${i}].ref.sourceVariantId: "${id}" is not a variant of the product`,
        );
      }
    } else {
      if (!bodyVariantIds) {
        throw new InvalidArgumentError(
          `variants[${i}].ref.index: only valid in alsoCreateIn; use ref.sourceVariantId`,
        );
      }
      id = bodyVariantIds[entry.ref.index!];
      if (!id) {
        throw new InvalidArgumentError(
          `variants[${i}].ref.index: no variant at position ${entry.ref.index}`,
        );
      }
    }
    if (byVariant.has(id)) {
      throw new InvalidArgumentError(
        `variants[${i}].ref: the variant is listed twice`,
      );
    }
    byVariant.set(id, entry);
  });

  const defaultList = source.priceLists.find((l) => l.isDefault);
  const base = definedOnly({
    name: source.name,
    location: source.location,
    description: source.description,
    type: source.type,
    sku: source.sku,
    barcode: source.barcode,
    unit: source.unit,
    satKey: source.satKey,
    categoryId: source.categoryId,
    brandId: source.brandId,
    sellInPos: source.sellInPos,
    includeInOnlineCatalog: source.includeInOnlineCatalog,
    hidePriceInOnlineCatalog: source.hidePriceInOnlineCatalog,
    supportedCatalogPriceListIds: source.catalogPriceListIds.length
      ? [...source.catalogPriceListIds]
      : undefined,
    onlineStockPresentation: source.onlineStockPresentation,
    onlineStockPresentationCustomQty: source.onlineStockPresentationCustomQty,
    requiresPrescription: source.requiresPrescription,
    chargeProductTaxes: source.chargeProductTaxes,
    ivaRate: source.ivaRate,
    iepsRate: source.iepsRate,
    purchaseCost: copyCost
      ? {
          mode: source.purchaseCostMode,
          valueCents:
            source.purchaseCostMode === 'GROSS'
              ? source.purchaseGrossCostCents
              : source.purchaseNetCostCents,
        }
      : undefined,
    useStock: source.useStock,
    useLotsAndExpirations: source.useLotsAndExpirations,
    minQuantity: source.minQuantity,
    hasVariants: source.hasVariants,
    priceCents: defaultList?.priceCents,
    serviceDetail:
      source.type === 'SERVICE' && source.serviceDetail
        ? definedOnly({ ...source.serviceDetail })
        : undefined,
  }) as Record<string, unknown>;

  const overrides = custom ? (target.overrides ?? {}) : {};
  const dto = { ...base, ...overrides } as Record<string, unknown>;
  if (
    !copyCost &&
    (source.purchaseNetCostCents !== 0 ||
      source.purchaseGrossCostCents !== 0) &&
    dto.purchaseCost === undefined
  ) {
    costNotCopied = true;
  }

  // Price lists after the overrides: a PUBLICO entry would win over
  // `priceCents` (create applies `priceLists` last), so PUBLICO travels only
  // when it has tiers, with the final PUBLICO price.
  // T7 — create already writes every non-default list at 0 without tiers
  // (one row per global list): only the lists that differ travel, so the
  // copy's create does not update every global list one by one (it held its
  // transaction past Prisma's 5 s limit on a database with many lists).
  if (overrides.priceLists === undefined) {
    const priceLists = source.priceLists
      .filter((l) =>
        l.isDefault ? l.tiers.length > 0 : l.priceCents !== 0 || l.tiers.length,
      )
      .map((l) => ({
        priceListId: l.globalPriceListId,
        priceCents: l.isDefault
          ? ((dto.priceCents as number | undefined) ?? l.priceCents)
          : l.priceCents,
        tierPrices: tiersOf(l),
      }));
    if (priceLists.length) dto.priceLists = priceLists;
  }

  // Stock (S3): never the source's.
  if (!source.hasVariants && !lotTracked) {
    dto.quantity = target.initialStock ?? 0;
  }
  if (target.lots?.length) dto.lots = target.lots.map((lot) => ({ ...lot }));

  // Bulk (T3b): the exact base-unit values wait for the conversion.
  let bulk: BulkCopyPlan | null = null;
  if (bulkSource) {
    const lists = (dto.priceLists ?? []) as Array<{
      priceListId: string;
      priceCents: number;
      tierPrices?: Array<{ minQuantity: number; priceCents: number }>;
    }>;
    bulk = {
      minQuantity: (dto.minQuantity as number | undefined) ?? 0,
      onlineStockPresentationCustomQty:
        (dto.onlineStockPresentationCustomQty as number | null | undefined) ??
        null,
      priceListTiers: lists
        .filter((l) => l.tierPrices?.length)
        .map((l) => ({
          globalPriceListId: l.priceListId,
          tiers: l.tierPrices!.map((t) => ({
            minQuantity: t.minQuantity,
            priceCents: t.priceCents,
          })),
        })),
      initialStock: (dto.quantity as number | undefined) ?? 0,
      lots: (target.lots ?? [])
        .filter((lot) => (lot.quantity ?? 0) > 0)
        .map((lot) => ({
          lotNumber: lot.lotNumber.trim(),
          quantity: lot.quantity!,
        })),
    };
    if (dto.minQuantity !== undefined) dto.minQuantity = 0;
    if (bulk.onlineStockPresentationCustomQty !== null)
      dto.onlineStockPresentationCustomQty = 0;
    if (lists.length)
      dto.priceLists = lists.map((l) => ({ ...l, tierPrices: [] }));
    if (dto.quantity !== undefined) dto.quantity = 0;
    if (target.lots?.length)
      dto.lots = target.lots.map((lot) => ({ ...lot, quantity: 0 }));
  }

  const plans: VariantPlan[] = [];
  if (source.hasVariants) {
    const axisName = new Map(source.axes.map((a) => [a.id, a.name]));
    if (source.axes.length)
      dto.axes = source.axes.map((a) => ({ name: a.name }));
    const variants = source.variants.map((v) => {
      const entry = byVariant.get(v.id);
      const identity: Record<string, unknown> = source.axes.length
        ? {
            options: source.axes.map((axis) => ({
              axis: axisName.get(axis.id)!,
              value:
                v.optionValues.find((o) => o.axisId === axis.id)?.value ?? '',
            })),
          }
        : v.option && v.value && v.value.trim() === v.name.trim()
          ? { name: v.name, option: v.option, value: v.value }
          : { name: v.name };
      const vo: CopyVariantOverrides = custom ? (entry?.overrides ?? {}) : {};
      const minQuantity = vo.minQuantity ?? v.minQuantity;
      const initialStock = entry?.initialStock ?? 0;
      const planned: Record<string, unknown> = {
        ...identity,
        ...definedOnly({
          sku: v.sku,
          barcode: v.barcode,
          minQuantity: v.minQuantity,
          purchaseNetCostCents: copyCost ? v.purchaseNetCostCents : undefined,
        }),
        ...definedOnly({
          sku: vo.sku,
          barcode: vo.barcode,
          minQuantity: vo.minQuantity,
          purchaseNetCostCents: vo.purchaseNetCostCents,
        }),
        quantity: initialStock,
      };
      if (
        !copyCost &&
        v.purchaseNetCostCents !== null &&
        v.purchaseNetCostCents !== 0 &&
        planned.purchaseNetCostCents === undefined
      ) {
        costNotCopied = true;
      }
      if (bulkSource) {
        // Base units: written after the conversion (BulkCopyPlan).
        if (planned.minQuantity !== undefined) planned.minQuantity = 0;
        planned.quantity = 0;
      }
      let prices = v.prices.map((p) => ({ ...p, tiers: tiersOf(p) }));
      if (vo.priceCents !== undefined && defaultList) {
        const others = prices.filter(
          (p) => p.globalPriceListId !== defaultList.globalPriceListId,
        );
        const current = prices.find(
          (p) => p.globalPriceListId === defaultList.globalPriceListId,
        );
        prices = [
          {
            globalPriceListId: defaultList.globalPriceListId,
            priceCents: vo.priceCents,
            tiers: current?.tiers ?? [],
          },
          ...others,
        ];
      }
      const signature = source.axes.length
        ? `c:${variantCombinationKey(
            (planned.options as Array<{ value: string }>).map((o) => o.value),
          )}`
        : nameSignature(
            createdVariantName(planned as BodyVariant),
            planned.sku as string | undefined,
            planned.barcode as string | undefined,
          );
      plans.push({ source: v, signature, prices, minQuantity, initialStock });
      return planned;
    });
    dto.variants = variants;
  }

  return {
    dto: dto as unknown as CreateProductDto,
    variants: plans,
    fields: Object.keys(overrides).filter(
      (key) => overrides[key] !== undefined,
    ),
    bulk,
    copySourceImages: overrides.images === undefined,
    costNotCopied,
  };
}

/** A variant row created in the target. */
export interface TargetVariantRow {
  id: string;
  tenantId: string;
  name: string;
  combinationKey: string | null;
  sku: string | null;
  barcode: string | null;
}

/**
 * Source ↔ created target variants: each plan with the created row of the
 * same identity (combination, or name + SKU + barcode). Plans without a row
 * are left unpaired (not linked).
 */
export function pairVariants(
  plans: readonly VariantPlan[],
  rows: readonly TargetVariantRow[],
): Array<{ plan: VariantPlan; target: TargetVariantRow }> {
  const matched = pairBy(
    plans,
    (p) => p.signature,
    rows,
    (r) =>
      r.combinationKey
        ? `c:${r.combinationKey}`
        : nameSignature(r.name, r.sku, r.barcode),
  );
  return plans.flatMap((plan, i) =>
    matched[i] ? [{ plan, target: matched[i] }] : [],
  );
}

// ── Errors ──────────────────────────────────────────────────────────────────

export type CopyErrorKind =
  | { kind: 'SKU_TAKEN'; sku: string | null }
  | {
      kind: 'BARCODE_TAKEN';
      barcode: string | null;
      /** Known holder (a bulk presentation's 409 names it). */
      ownerProductId?: string | null;
    }
  | { kind: 'VALIDATION'; code: string; message: string }
  | { kind: 'UNEXPECTED' };

const SKU_TAKEN = /^(?:variants\[\d+\]\.sku: )?SKU "(.*)" already exists$/s;
const BARCODE_TAKEN =
  /^(?:variants\[\d+\]\.barcode: )?Barcode "(.*)" already exists$/s;

/**
 * Doc 75 §4.3 — what the copy threw in the target branch (ProductsService
 * .create, and after it the bulk conversion / presentations): SKU / barcode
 * conflicts (409 product, 400 `variants[i]…` inline variant, the 409
 * SKU_IN_USE / BARCODE_IN_USE of a bulk presentation, or the unique-index
 * race) → SKU_TAKEN / BARCODE_TAKEN; any other domain error or 4xx →
 * VALIDATION with the code and message the route would answer there;
 * anything else → UNEXPECTED.
 */
export function classifyCopyError(error: unknown): CopyErrorKind {
  if (
    error instanceof EntityAlreadyExistsError ||
    error instanceof InvalidArgumentError
  ) {
    const sku = SKU_TAKEN.exec(error.message);
    if (sku && error.code !== 'VARIANT_COMBINATION_DUPLICATE')
      return { kind: 'SKU_TAKEN', sku: sku[1] };
    const barcode = BARCODE_TAKEN.exec(error.message);
    if (barcode) return { kind: 'BARCODE_TAKEN', barcode: barcode[1] };
  }
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    const target = JSON.stringify(error.meta?.target ?? '');
    if (target.includes('barcode'))
      return { kind: 'BARCODE_TAKEN', barcode: null };
    if (target.includes('sku')) return { kind: 'SKU_TAKEN', sku: null };
    return { kind: 'UNEXPECTED' };
  }
  if (error instanceof DomainError) {
    return { kind: 'VALIDATION', code: error.code, message: error.message };
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    if (status >= 400 && status < 500) {
      const body = error.getResponse();
      const record =
        body && typeof body === 'object'
          ? (body as Record<string, unknown>)
          : {};
      if (record.code === 'SKU_IN_USE') {
        return {
          kind: 'SKU_TAKEN',
          sku: typeof record.sku === 'string' ? record.sku : null,
        };
      }
      if (record.code === 'BARCODE_IN_USE') {
        const owner = record.owner as { productId?: unknown } | null;
        return {
          kind: 'BARCODE_TAKEN',
          barcode: null,
          ownerProductId:
            typeof owner?.productId === 'string' ? owner.productId : null,
        };
      }
      const code =
        (typeof record.error === 'string' && record.error) ||
        (typeof record.code === 'string' && record.code) ||
        'VALIDATION';
      const message = Array.isArray(record.message)
        ? record.message.join('; ')
        : typeof record.message === 'string'
          ? record.message
          : error.message;
      return { kind: 'VALIDATION', code, message };
    }
  }
  return { kind: 'UNEXPECTED' };
}
