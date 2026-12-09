import type { BranchTransferSettings } from '@prisma/client';
import type {
  ReceiveWarning,
  Transfer,
  TransferAvailability,
  TransferLotInput,
  TransferSentLot,
  TransferSettings,
} from './transfer-contract';
import { sideOf, type StoredTransfer } from './transfer-scope';
import {
  displayUnitFor,
  quantityDisplay,
} from '../products/domain/bulk-quantity';
import { lineUnits } from './transfer-bulk';

/**
 * Line snapshot frozen at send (doc 71 §4.3). Server-built JSON; T2 reads it
 * to match / copy the product in the destination.
 */
export interface TransferLineSnapshot {
  product: {
    id: string;
    name: string;
    description: string | null;
    type: string;
    sku: string | null;
    barcode: string | null;
    unit: string;
    satKey: string | null;
    categoryId: string | null;
    brandId: string | null;
    chargeProductTaxes: boolean;
    ivaRate: string;
    iepsRate: string;
    purchaseCostMode: string;
    purchaseNetCostCents: number;
    purchaseGrossCostCents: number;
    useStock: boolean;
    useLotsAndExpirations: boolean;
    hasVariants: boolean;
    minQuantity: number;
    /**
     * bulk-selling / T3 (S7) — absent on snapshots frozen before T3 (read as
     * not bulk). A bulk copy keeps the flag, the scale and the ACTIVE
     * presentations (quantities already in base units).
     */
    soldInBulk?: boolean;
    quantityScale?: number;
    presentations?: Array<{
      variantId: string | null;
      name: string;
      baseQuantity: number;
      fixedPriceCents: number | null;
      sku: string | null;
      barcode: string | null;
      position: number;
    }>;
    visibility: {
      sellInPos: boolean;
      includeInOnlineCatalog: boolean;
      requiresPrescription: boolean;
      hidePriceInOnlineCatalog: boolean;
    };
    axes: Array<{ name: string; position: number }>;
    variants: Array<{
      id: string;
      name: string;
      sku: string | null;
      barcode: string | null;
      purchaseNetCostCents: number | null;
      values: Array<{ axis: string; value: string }>;
      prices: Array<{
        globalPriceListId: string;
        priceCents: number;
        tiers: Array<{ minQuantity: number; priceCents: number }>;
      }>;
    }>;
    priceLists: Array<{
      globalPriceListId: string;
      priceCents: number;
      tiers: Array<{ minQuantity: number; priceCents: number }>;
    }>;
    images: Array<{
      url: string;
      isMain: boolean;
      sortOrder: number;
      variantId: string | null;
    }>;
  };
  /** The line's variant (an entry of `product.variants`), or null. */
  variant: TransferLineSnapshot['product']['variants'][number] | null;
  /** Source net cost per unit used by the destination cost policy (S7). */
  netCostCents: number;
  lots: Array<{
    lotId: string;
    lotNumber: string;
    expirationDate: string;
    manufactureDate: string | null;
    quantity: number;
  }>;
  /** Units from the untracked portion or from the variant. */
  untrackedQuantity: number;
}

const iso = (value: Date | null): string | null => value?.toISOString() ?? null;
const actor = (name: string | null) =>
  name === null ? null : { displayName: name };

/**
 * The only Transfer wire builder: every command and GET return identical
 * shapes from the stored rows. `direction` and `stale` are relative to the
 * viewer (doc 71 §3).
 */
export function buildTransfer(
  row: StoredTransfer,
  view: {
    tenantId: string;
    names: ReadonlyMap<string, string>;
    staleBefore: Date;
    staleDays: number;
    /** Line id → live source availability (source DRAFT views only). */
    available?: ReadonlyMap<string, TransferAvailability>;
  },
): Transfer {
  return {
    id: row.id,
    folio: row.folio,
    status: row.status,
    version: row.version,
    direction:
      sideOf(row, view.tenantId) === 'SOURCE' ? 'OUTGOING' : 'INCOMING',
    source: {
      tenantId: row.sourceTenantId,
      name: view.names.get(row.sourceTenantId) ?? '',
    },
    destination: {
      tenantId: row.destTenantId,
      name: view.names.get(row.destTenantId) ?? '',
    },
    notes: row.notes,
    stale:
      row.status === 'SENT' &&
      row.sentAt !== null &&
      row.sentAt.getTime() < view.staleBefore.getTime(),
    staleDays: view.staleDays,
    totalQuantity: row.lines.reduce(
      (sum, line) => sum + lineUnits(line.quantity, line.quantityScale),
      0,
    ),
    lines: row.lines.map((line) => {
      const scale = line.quantityScale;
      const show = (value: number | null) =>
        value === null ? null : quantityDisplay(value, scale);
      const shortage =
        line.receivedQuantity === null
          ? null
          : Math.max(line.quantity - line.receivedQuantity, 0);
      const surplus =
        line.receivedQuantity === null
          ? null
          : Math.max(line.receivedQuantity - line.quantity, 0);
      // SAFETY: written by the transfer commands only (shapes above).
      const snapshot = line.snapshot as unknown as TransferLineSnapshot | null;
      const requested = line.requestedLots as unknown as
        | TransferLotInput[]
        | null;
      return {
        id: line.id,
        position: line.position,
        sourceProductId: line.sourceProductId,
        sourceVariantId: line.sourceVariantId,
        productName: line.productName,
        variantName: line.variantName,
        sku: line.sku,
        unit: line.unitSnapshot,
        quantity: line.quantity,
        quantityScale: scale,
        displayUnit: displayUnitFor(line.unitSnapshot, scale !== 1),
        quantityDisplay: quantityDisplay(line.quantity, scale),
        requestedLots: requested
          ? requested.map((lot) => ({
              lotId: lot.lotId,
              quantity: lot.quantity,
              quantityDisplay: quantityDisplay(lot.quantity, scale),
            }))
          : null,
        sentLots: snapshot
          ? snapshot.lots.map(
              (lot): TransferSentLot => ({
                lotId: lot.lotId,
                lotNumber: lot.lotNumber,
                expirationDate: lot.expirationDate,
                quantity: lot.quantity,
                quantityDisplay: quantityDisplay(lot.quantity, scale),
              }),
            )
          : null,
        untrackedQuantity: snapshot ? snapshot.untrackedQuantity : null,
        untrackedQuantityDisplay: show(
          snapshot ? snapshot.untrackedQuantity : null,
        ),
        receivedQuantity: line.receivedQuantity,
        shortageQuantity: shortage,
        surplusQuantity: surplus,
        receivedQuantityDisplay: show(line.receivedQuantity),
        shortageQuantityDisplay: show(shortage),
        surplusQuantityDisplay: show(surplus),
        surplusNote: line.surplusNote,
        destinationProductId: line.destinationProductId,
        destinationVariantId: line.destinationVariantId,
        destinationProductName: line.destinationProductName,
        destinationVariantName: line.destinationVariantName,
        shortageResolution:
          line.shortageResolution === null
            ? null
            : {
                action: line.shortageResolution,
                reason: line.shortageReason ?? '',
                resolvedAt: line.shortageResolvedAt?.toISOString() ?? '',
                resolvedBy: {
                  displayName: line.shortageResolvedByDisplayName ?? '',
                },
              },
        // SAFETY: written by the receive command from ReceiveWarning values.
        warnings: (line.receiveWarnings ?? []) as ReceiveWarning[],
        availableAtSource: view.available?.get(line.id) ?? null,
      };
    }),
    createdBy: { displayName: row.createdByDisplayName },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    sentAt: iso(row.sentAt),
    sentBy: actor(row.sentByDisplayName),
    cancelledAt: iso(row.cancelledAt),
    cancelledBy: actor(row.cancelledByDisplayName),
    cancelReason: row.cancelReason,
    receivedAt: iso(row.receivedAt),
    receivedBy: actor(row.receivedByDisplayName),
  };
}

/** Defaults of doc 71 §6 when the sucursal has no row yet (virtual v1). */
export const DEFAULT_TRANSFER_SETTINGS: TransferSettings = {
  folioPrefix: 'T',
  nextFolioNumber: 1,
  staleDays: 3,
  copyPolicy: 'ASK',
  copyPrices: true,
  costPolicy: 'LAST_COST',
  version: 1,
};

export function buildTransferSettings(
  row: BranchTransferSettings | null,
): TransferSettings {
  if (!row) return { ...DEFAULT_TRANSFER_SETTINGS };
  return {
    folioPrefix: row.folioPrefix,
    nextFolioNumber: row.nextFolioNumber,
    staleDays: row.staleDays,
    copyPolicy: row.copyPolicy,
    copyPrices: row.copyPrices,
    costPolicy: row.costPolicy,
    version: row.version,
  };
}

/** Start of the stale window: SENT before this instant is stale. */
export function staleBefore(now: Date, staleDays: number): Date {
  return new Date(now.getTime() - staleDays * 24 * 60 * 60 * 1000);
}
