import type {
  ProcurementGoodsReceipt,
  ProcurementGoodsReceiptLine,
  ProcurementGoodsReceiptLot,
  ProcurementReceivingSettings,
} from '@prisma/client';
import {
  displayUnitFor,
  quantityDisplay,
} from '../../products/domain/bulk-quantity';
import type { GoodsReceipt, ReceivingSettings } from './receiving-contract';

export type StoredReceipt = ProcurementGoodsReceipt & {
  lines: Array<
    ProcurementGoodsReceiptLine & { lots: ProcurementGoodsReceiptLot[] }
  >;
};

const day = (value: Date): string => value.toISOString().slice(0, 10);

/**
 * The only GoodsReceipt wire builder: POST, PATCH and GET return identical
 * shapes from the stored rows (doc 69 §3.1).
 */
export function buildGoodsReceipt(row: StoredReceipt): GoodsReceipt {
  // SAFETY: written by the receiving commands as `{ id, displayName }`.
  const supplier = row.supplierDisplaySnapshot as unknown as {
    id: string;
    displayName: string;
  };
  return {
    id: row.id,
    folio: row.folio,
    status: row.status,
    version: row.version,
    orderId: row.orderId,
    supplierId: row.supplierId,
    supplierDisplaySnapshot: supplier.displayName,
    supplierInvoiceNumber: row.supplierInvoiceNumber,
    receivedAt: row.receivedAt.toISOString(),
    note: row.note,
    costPolicy: row.costPolicy,
    payment: {
      status: row.paymentStatus,
      dueDate: row.paymentDueDate ? day(row.paymentDueDate) : null,
      amountCents: row.totalCents,
    },
    refundDue: row.status === 'REVERSED' && row.paymentStatus === 'PAID',
    totals: {
      subtotalCents: row.subtotalCents,
      taxCents: row.taxCents,
      totalCents: row.totalCents,
    },
    lines: [...row.lines]
      .sort((a, b) => a.position - b.position)
      .map((line) => ({
        id: line.id,
        position: line.position,
        orderLineId: line.orderLineId,
        outsideOrder: line.outsideOrder,
        productId: line.productId,
        variantId: line.variantId,
        productName: line.productName,
        variantName: line.variantName,
        unit: line.unitSnapshot,
        receivedQuantity: line.quantity,
        quantityScale: line.quantityScale,
        displayUnit: displayUnitFor(
          line.unitSnapshot,
          line.quantityScale !== 1,
        ),
        receivedQuantityDisplay: quantityDisplay(
          line.quantity,
          line.quantityScale,
        ),
        unitCost: {
          amount: line.unitCostAmount,
          taxBasis: line.unitCostTaxBasis,
        },
        unitCostNetCents: line.unitCostNetCents,
        costPolicyApplied: line.costPolicyApplied,
        previousCostNetCents: line.previousCostNetCents,
        newCostNetCents: line.newCostNetCents,
        subtotalCents: line.subtotalCents,
        taxCents: line.taxCents,
        overReceiptQuantity: line.overReceiptQuantity,
        overReceiptQuantityDisplay: quantityDisplay(
          line.overReceiptQuantity,
          line.quantityScale,
        ),
        overReceiptNote: line.overReceiptNote,
        stockApplied: line.stockApplied,
        lots: [...line.lots]
          .sort((a, b) => a.position - b.position)
          .map((lot) => ({
            lotId: lot.lotId,
            lotNumber: lot.lotNumber,
            expirationDate: day(lot.expirationDate),
            manufactureDate: lot.manufactureDate
              ? day(lot.manufactureDate)
              : null,
            quantity: lot.quantity,
            quantityDisplay: quantityDisplay(lot.quantity, line.quantityScale),
            lotCreated: lot.lotCreated,
          })),
      })),
    createdBy: { displayName: row.createdByDisplayName },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    reversedAt: row.reversedAt?.toISOString() ?? null,
    reversedBy:
      row.reversedByDisplayName === null
        ? null
        : { displayName: row.reversedByDisplayName },
    reverseReason: row.reverseReason,
  };
}

/** Defaults of doc 69 §3.4 when the sucursal has no row yet (virtual v1). */
export const DEFAULT_RECEIVING_SETTINGS: ReceivingSettings = {
  folioPrefix: 'C',
  nextFolioNumber: 1,
  overReceiptPolicy: 'ALLOW_WITH_NOTE',
  overReceiptTolerancePercent: 0,
  defaultCostPolicy: 'LAST_COST',
  version: 1,
};

export function buildReceivingSettings(
  row: ProcurementReceivingSettings | null,
): ReceivingSettings {
  if (!row) return { ...DEFAULT_RECEIVING_SETTINGS };
  return {
    folioPrefix: row.folioPrefix,
    nextFolioNumber: row.nextFolioNumber,
    overReceiptPolicy: row.overReceiptPolicy,
    overReceiptTolerancePercent: row.overReceiptTolerancePercent,
    defaultCostPolicy: row.defaultCostPolicy,
    version: row.version,
  };
}

/** Prisma include that loads a receipt with its lines and lots. */
export const RECEIPT_INCLUDE = {
  lines: { include: { lots: true } },
} as const;
