import type { StockMovement } from '@prisma/client';
import {
  displayUnitFor,
  quantityDisplay,
} from '../../products/domain/bulk-quantity';
import { isLotExpired } from '../domain/fefo-allocator';
import {
  reservedBreakdown,
  type ReservedBreakdown,
  type ReservedStockIndex,
} from '../infrastructure/backorder-reserved-stock';
import type { MovementView, StockSnapshot } from './inventory-contract';
import type { SaleMoveRef } from './inventory-sale-refs';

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
    // bulk-selling / T1 (S6) — missing = integer product (scale 1).
    unit?: string;
    soldInBulk?: boolean;
    quantityScale?: number;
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
  const scale = product.quantityScale ?? 1;
  const soldInBulk = product.soldInBulk === true;
  const show = (qty: number) => quantityDisplay(qty, scale);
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
      quantityDisplay: show(lot.quantity),
    }));
  const variants = rows.variants.map((variant) => {
    const stock = physical(
      variant.quantity,
      reserved
        ? reservedBreakdown(reserved, rows.product.id, variant.id)
        : NO_RESERVATION,
    );
    return {
      id: variant.id,
      label: variant.name,
      quantity: variant.quantity,
      version: variant.stockVersion,
      ...stock,
      quantityDisplay: show(variant.quantity),
      stockOnHandDisplay: show(stock.stockOnHand),
      reservedTotalDisplay: show(stock.reserved.total),
    };
  });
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
  const stock = physical(
    quantity,
    reserved ? reservedBreakdown(reserved, product.id) : NO_RESERVATION,
  );
  return {
    product: {
      id: product.id,
      name: product.name,
      useStock: product.useStock,
      soldInBulk,
      quantityScale: scale,
      displayUnit: displayUnitFor(product.unit ?? '', soldInBulk),
      quantity,
      untracked: {
        quantity: untracked,
        version: product.stockVersion,
        quantityDisplay: show(untracked),
      },
      sellable: tracked ? sellable : null,
      ...stock,
      quantityDisplay: show(quantity),
      ...(tracked ? { sellableDisplay: show(sellable) } : {}),
      stockOnHandDisplay: show(stock.stockOnHand),
      reservedTotalDisplay: show(stock.reserved.total),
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
  saleMoves: ReadonlyMap<string, SaleMoveRef> = new Map(),
): MovementView {
  const saleId = row.groupType === 'SALE' ? row.groupId : null;
  const scale = row.quantityScale ?? 1;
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
    // move-sale / T2 (doc 79 §5) — only on the rows of a moved sale
    // (keyed by the row: a re-moved sale has one move per side, verify H2).
    ...(saleId !== null &&
    (row.type === 'SALE_MOVE_RETURN' || row.type === 'SALE_MOVE_SALE') &&
    saleMoves.has(row.id)
      ? { move: saleMoves.get(row.id) }
      : {}),
    actor: { displayName: row.actorDisplayName },
    quantityScale: scale,
    balanceAfterDisplay: quantityDisplay(row.balanceAfter, scale),
    productBalanceAfterDisplay: quantityDisplay(row.productBalanceAfter, scale),
    createdAt: row.createdAt.toISOString(),
  };
}
