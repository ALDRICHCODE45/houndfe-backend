/**
 * bulk-selling / T1 (S3, S5) — read model of bulk presentations, shared by
 * GET /products/:id/presentations and the product detail (`presentations`).
 *
 * Price shown = `fixedPriceCents` ?? lineTotal(price per kg / l, baseQuantity)
 * (half-up, S3). The price per kg / l is the PUBLICO (default list) price of
 * the product, or of the presentation's variant with the D15 fallback to the
 * product price when the variant has no positive own price.
 *
 * bulk-selling L4 (owner 2026-12-09, 9b-a) — with a `globalPriceListId` (the
 * sale's / quotation's list) the price per kg / l is that list's BASE price
 * (no tiers: a pack's price never depends on how many packs are bought),
 * resolved like an ordinary line (`pricePerUnitInList`); fixed packs stay
 * fixed for every list.
 *
 * Plain functions over TenantPrismaService (no Nest provider), so the product
 * detail can use them without a dependency cycle. Every query carries an
 * explicit `tenantId`.
 */
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  displayUnitFor,
  lineTotal,
  quantityDisplay,
  type BulkDisplayUnit,
} from '../domain/bulk-quantity';

export type PresentationArchivedFilter = 'exclude' | 'include' | 'only';

export interface PresentationView {
  id: string;
  productId: string;
  variantId: string | null;
  name: string;
  /** Integer base units (grams / millilitres). */
  baseQuantity: number;
  baseQuantityDisplay: string;
  displayUnit: BulkDisplayUnit | null;
  fixedPriceCents: number | null;
  /** Price the POS would charge (fixed, or computed from the list price). */
  priceCents: number;
  priceSource: 'FIXED' | 'COMPUTED';
  sku: string | null;
  barcode: string | null;
  position: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PresentationRow {
  id: string;
  productId: string;
  variantId: string | null;
  name: string;
  baseQuantity: number;
  fixedPriceCents: number | null;
  sku: string | null;
  barcode: string | null;
  position: number;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const archivedWhere = (filter: PresentationArchivedFilter) =>
  filter === 'include'
    ? {}
    : filter === 'only'
      ? { archivedAt: { not: null } }
      : { archivedAt: null };

/** Presentations of one product (position, then creation order). */
export async function loadPresentationViews(
  tenantPrisma: TenantPrismaService,
  productId: string,
  options: {
    archived?: PresentationArchivedFilter;
    ids?: string[];
    /** L4 — the sale / quotation list (GlobalPriceList id); null = PUBLICO. */
    globalPriceListId?: string | null;
  } = {},
): Promise<PresentationView[]> {
  const db = tenantPrisma.getClient();
  const tenantId = tenantPrisma.getTenantId();
  const listId = options.globalPriceListId ?? null;
  const [product, rows] = await Promise.all([
    db.product.findFirst({
      where: { id: productId, tenantId },
      select: {
        unit: true,
        soldInBulk: true,
        quantityScale: true,
        priceLists: {
          where: {
            OR: [
              { globalPriceList: { isDefault: true } },
              ...(listId ? [{ globalPriceListId: listId }] : []),
            ],
          },
          select: {
            priceCents: true,
            globalPriceListId: true,
            globalPriceList: { select: { isDefault: true } },
          },
        },
      },
    }),
    db.bulkPresentation.findMany({
      where: {
        tenantId,
        productId,
        ...archivedWhere(options.archived ?? 'exclude'),
        ...(options.ids ? { id: { in: options.ids } } : {}),
      },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  if (!product || rows.length === 0) return [];

  const productPublic = product.priceLists.find(
    (row) => row.globalPriceList?.isDefault === true,
  )?.priceCents;
  const productInList = listId
    ? product.priceLists.find((row) => row.globalPriceListId === listId)
        ?.priceCents
    : undefined;
  const variantIds = [
    ...new Set(rows.map((row) => row.variantId).filter(isString)),
  ];
  const variantPublic = new Map<string, number>();
  const variantInList = new Map<string, number>();
  if (variantIds.length > 0) {
    const prices = await db.variantPrice.findMany({
      where: {
        tenantId,
        variantId: { in: variantIds },
        priceList: {
          OR: [
            { globalPriceList: { isDefault: true } },
            ...(listId ? [{ globalPriceListId: listId }] : []),
          ],
        },
      },
      select: {
        variantId: true,
        priceCents: true,
        priceList: {
          select: {
            globalPriceListId: true,
            globalPriceList: { select: { isDefault: true } },
          },
        },
      },
    });
    for (const price of prices) {
      if (price.priceList?.globalPriceList?.isDefault === true) {
        variantPublic.set(price.variantId, price.priceCents);
      }
      if (listId && price.priceList?.globalPriceListId === listId) {
        variantInList.set(price.variantId, price.priceCents);
      }
    }
  }
  const displayUnit = displayUnitFor(product.unit, product.soldInBulk);
  return rows.map((row) => {
    const pricePerUnit = pricePerUnitInList({
      productPublic,
      productInList,
      variantPublic: row.variantId
        ? variantPublic.get(row.variantId)
        : undefined,
      variantInList: row.variantId
        ? variantInList.get(row.variantId)
        : undefined,
    });
    return toPresentationView(row, {
      displayUnit,
      quantityScale: product.quantityScale,
      pricePerUnit,
    });
  });
}

/**
 * bulk-selling L4 (9b-a) — price per kg / l a computed pack uses, mirroring
 * an ordinary line in that list (`batchResolvePriceMap`, base price only):
 *  1. the variant's own row in the list, when positive;
 *  2. else a variant with a positive own PUBLICO price uses it (default-list
 *     fallback);
 *  3. else (D15 variant without own price, or a product pack) the product
 *     row in the list, when positive;
 *  4. else the product PUBLICO price.
 * Without a list (`*InList` undefined) this is the PUBLICO rule of T1.
 */
export function pricePerUnitInList(prices: {
  productPublic: number | undefined;
  productInList: number | undefined;
  variantPublic: number | undefined;
  variantInList: number | undefined;
}): number {
  const positive = (cents: number | undefined): cents is number =>
    cents !== undefined && cents > 0;
  if (positive(prices.variantInList)) return prices.variantInList;
  if (positive(prices.variantPublic)) return prices.variantPublic;
  if (positive(prices.productInList)) return prices.productInList;
  return prices.productPublic ?? 0;
}

/**
 * Price of one pack: `fixedPriceCents` (FIXED), else the price per kg / l ×
 * base quantity, half-up (COMPUTED).
 */
export function presentationPrice(
  fixedPriceCents: number | null,
  pricePerUnit: number,
  baseQuantity: number,
): { priceCents: number; priceSource: 'FIXED' | 'COMPUTED' } {
  return fixedPriceCents === null
    ? {
        priceCents: lineTotal(Math.max(pricePerUnit, 0), baseQuantity),
        priceSource: 'COMPUTED',
      }
    : { priceCents: fixedPriceCents, priceSource: 'FIXED' };
}

export function toPresentationView(
  row: PresentationRow,
  context: {
    displayUnit: BulkDisplayUnit | null;
    quantityScale: number;
    pricePerUnit: number;
  },
): PresentationView {
  const fixed = row.fixedPriceCents;
  const price = presentationPrice(
    fixed,
    context.pricePerUnit,
    row.baseQuantity,
  );
  return {
    id: row.id,
    productId: row.productId,
    variantId: row.variantId,
    name: row.name,
    baseQuantity: row.baseQuantity,
    baseQuantityDisplay: quantityDisplay(
      row.baseQuantity,
      context.quantityScale,
    ),
    displayUnit: context.displayUnit,
    fixedPriceCents: fixed,
    priceCents: price.priceCents,
    priceSource: price.priceSource,
    sku: row.sku,
    barcode: row.barcode,
    position: row.position,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isString(value: string | null): value is string {
  return typeof value === 'string';
}
