import type { StockMovement } from '@prisma/client';
import { isLotExpired } from '../domain/fefo-allocator';
import {
  reservedBreakdown,
  type ReservedBreakdown,
  type ReservedStockIndex,
} from '../infrastructure/backorder-reserved-stock';
import type { MovementView, StockSnapshot } from './inventory-contract';

const NO_RESERVATION: ReservedBreakdown = { backorders: 0, deferredSales: 0 };

/** reserved-stock / T1 (S10) — physical (`stockOnHand`) and the breakdown. */
function physical(quantity: number, breakdown: ReservedBreakdown) {
  const total = breakdown.backorders + breakdown.deferredSales;
  return {
    stockOnHand: quantity + total,
    reserved: {
      total,
      backorders: breakdown.backorders,
      deferredSales: breakdown.deferredSales,
    },
  };
}

export interface StockRows {
  product: {
    id: string;
    name: string;
    type: string;
    useStock: boolean;
    hasVariants: boolean;
    quantity: number;
    stockVersion: number;
  };
  lots: {
    id: string;
    lotNumber: string;
    quantity: number;
    stockVersion: number;
    expirationDate: Date;
  }[];
  variants: {
    id: string;
    name: string;
    quantity: number;
    stockVersion: number;
  }[];
}

/**
 * Pure projection of locked/read rows into the stock contract. `today` is the
 * business calendar date (`YYYY-MM-DD`); expired lots are never sellable.
 */
export function buildStockSnapshot(
  rows: StockRows,
  today: string,
  reserved?: ReservedStockIndex,
): StockSnapshot {
  const { product } = rows;
  const lots = [...rows.lots]
    .sort(
      (a, b) =>
        a.expirationDate.getTime() - b.expirationDate.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((lot) => ({
      id: lot.id,
      lotNumber: lot.lotNumber,
      expirationDate: lot.expirationDate.toISOString().slice(0, 10),
      quantity: lot.quantity,
      expired: isLotExpired(lot.expirationDate, today),
      version: lot.stockVersion,
    }));
  const variants = rows.variants.map((variant) => ({
    id: variant.id,
    label: variant.name,
    quantity: variant.quantity,
    version: variant.stockVersion,
    ...physical(
      variant.quantity,
      reserved
        ? reservedBreakdown(reserved, rows.product.id, variant.id)
        : NO_RESERVATION,
    ),
  }));
  const tracked = product.useStock && product.type !== 'SERVICE';
  let quantity = product.quantity;
  let untracked = product.quantity - lots.reduce((s, l) => s + l.quantity, 0);
  let sellable =
    quantity - lots.reduce((s, l) => s + (l.expired ? l.quantity : 0), 0);
  if (product.hasVariants) {
    quantity = variants.reduce((s, v) => s + v.quantity, 0);
    untracked = 0;
    sellable = quantity;
  }
  return {
    product: {
      id: product.id,
      name: product.name,
      useStock: product.useStock,
      quantity,
      untracked: { quantity: untracked, version: product.stockVersion },
      sellable: tracked ? sellable : null,
      ...physical(
        quantity,
        reserved ? reservedBreakdown(reserved, product.id) : NO_RESERVATION,
      ),
    },
    lots,
    variants,
  };
}

/**
 * `saleFolios` (PRODUCTOS-10): folios of the page's sales, batch-read by
 * `loadSaleFolios`; SALE-group rows (`groupId` = saleId) expose the sale.
 */
export function toMovementView(
  row: StockMovement,
  saleFolios: ReadonlyMap<string, string | null> = new Map(),
): MovementView {
  const saleId = row.groupType === 'SALE' ? row.groupId : null;
  return {
    id: row.id,
    type: row.type,
    bucket: row.bucketKind,
    productId: row.productId,
    variantId: row.variantId,
    lotId: row.lotId,
    labels: {
      product: row.productName,
      variant: row.variantLabel,
      lot: row.lotNumber,
    },
    delta: row.delta,
    balanceAfter: row.balanceAfter,
    productBalanceAfter: row.productBalanceAfter,
    reason: row.reason,
    note: row.note,
    removalCause: row.removalCause,
    group: { type: row.groupType, id: row.groupId },
    saleId,
    saleFolio: saleId === null ? null : (saleFolios.get(saleId) ?? null),
    actor: { displayName: row.actorDisplayName },
    createdAt: row.createdAt.toISOString(),
  };
}
