import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';

/**
 * restock-backorder / T5b — units a RESERVED backorder holds (contract v1 §3).
 * reserved-stock / T1 (S1, S3, S10) — plus the units AT_DELIVERY sales hold
 * until delivery.
 *
 * Reserved units are journaled OUT of `quantity` (`BACKORDER_RESERVE`,
 * `SALE_RESERVE`), so `quantity` is what the counter can sell
 * (`availableToSell`) and `stockOnHand = quantity + reserved.total` (physical).
 * The backorder figure is read from the backorders themselves (Σ RESERVED
 * `quantity`); the deferred-sale figure is Σ of the open `SALE_RESERVE` /
 * `SALE_RELEASE` journal rows (partial index `stock_movements_sale_hold_idx`).
 * Tenant-scoped, at most two grouped queries for any number of products —
 * callers batch their whole response.
 */
export interface ReservedStockIndex {
  /** Backorder-reserved units of the whole product: product level plus every variant. */
  forProduct(productId: string): number;
  /** Backorder-reserved units of one line: `variantId` null is the product-level line. */
  forLine(productId: string, variantId: string | null): number;
  /** Units deferred sales hold for the whole product (product level + variants). */
  deferredForProduct(productId: string): number;
  /** Units deferred sales hold for one line (`variantId` null = product level). */
  deferredForLine(productId: string, variantId: string | null): number;
}

/** Breakdown of the reserved units (S3): `total = backorders + deferredSales`. */
export interface ReservedBreakdown {
  backorders: number;
  deferredSales: number;
}

const EMPTY_INDEX: ReservedStockIndex = {
  forProduct: () => 0,
  forLine: () => 0,
  deferredForProduct: () => 0,
  deferredForLine: () => 0,
};

const lineKey = (productId: string, variantId: string | null) =>
  `${productId}:${variantId ?? ''}`;

interface Sums {
  byLine: Map<string, number>;
  byProduct: Map<string, number>;
}

function emptySums(): Sums {
  return { byLine: new Map(), byProduct: new Map() };
}

function add(
  sums: Sums,
  productId: string,
  variantId: string | null,
  quantity: number,
): void {
  if (quantity === 0) return;
  const key = lineKey(productId, variantId);
  sums.byLine.set(key, (sums.byLine.get(key) ?? 0) + quantity);
  sums.byProduct.set(
    productId,
    (sums.byProduct.get(productId) ?? 0) + quantity,
  );
}

export async function loadReservedStock(
  tenantPrisma: TenantPrismaService,
  productIds: readonly string[],
  options: { deferredSales?: boolean } = {},
): Promise<ReservedStockIndex> {
  const distinct = [...new Set(productIds)];
  if (distinct.length === 0) return EMPTY_INDEX;
  const tenantId = tenantPrisma.getTenantId();
  const client = tenantPrisma.getClient();

  const backorderRows = await client.backorder.groupBy({
    by: ['productId', 'variantId'],
    where: {
      tenantId,
      status: 'RESERVED',
      productId: { in: distinct },
    },
    _sum: { quantity: true },
  });
  const backorders = emptySums();
  for (const row of backorderRows) {
    add(backorders, row.productId, row.variantId, row._sum.quantity ?? 0);
  }

  const deferred = emptySums();
  if (options.deferredSales !== false) {
    const holdRows = await client.stockMovement.groupBy({
      by: ['productId', 'variantId'],
      where: {
        tenantId,
        productId: { in: distinct },
        type: { in: ['SALE_RESERVE', 'SALE_RELEASE'] },
      },
      _sum: { delta: true },
    });
    for (const row of holdRows) {
      // Reserves are negative, releases positive: the open hold is −Σ.
      add(deferred, row.productId, row.variantId, -(row._sum.delta ?? 0));
    }
  }

  return {
    forProduct: (productId) => backorders.byProduct.get(productId) ?? 0,
    forLine: (productId, variantId) =>
      backorders.byLine.get(lineKey(productId, variantId)) ?? 0,
    deferredForProduct: (productId) => deferred.byProduct.get(productId) ?? 0,
    deferredForLine: (productId, variantId) =>
      deferred.byLine.get(lineKey(productId, variantId)) ?? 0,
  };
}

/** Breakdown of the whole product (`variantId` undefined) or of one line. */
export function reservedBreakdown(
  index: ReservedStockIndex,
  productId: string,
  variantId?: string | null,
): ReservedBreakdown {
  return variantId === undefined
    ? {
        backorders: index.forProduct(productId),
        deferredSales: index.deferredForProduct(productId),
      }
    : {
        backorders: index.forLine(productId, variantId),
        deferredSales: index.deferredForLine(productId, variantId),
      };
}

/**
 * The additive stock fields of the POS / product reads. `availableToSell` is
 * the sellable quantity (today's `quantity`), `reservedForBackorders` the
 * units held for backorders, `reserved` the full breakdown (reserved-stock
 * T1) and `stockOnHand` the physical units: available plus every reservation.
 * A plain number is the backorder figure alone (no deferred-sale holds).
 */
export function backorderStockFields(
  availableToSell: number,
  reserved: number | ReservedBreakdown,
) {
  const breakdown: ReservedBreakdown =
    typeof reserved === 'number'
      ? { backorders: reserved, deferredSales: 0 }
      : reserved;
  const total = breakdown.backorders + breakdown.deferredSales;
  return {
    stockOnHand: availableToSell + total,
    reservedForBackorders: breakdown.backorders,
    availableToSell,
    reserved: {
      total,
      backorders: breakdown.backorders,
      deferredSales: breakdown.deferredSales,
    },
  };
}
