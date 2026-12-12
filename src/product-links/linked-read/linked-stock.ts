/**
 * linked-products / T2 (S7, doc 75 §3.3) — the `stock` block of one linked
 * branch. Same semantics and helpers as the product reads:
 *   - doc 70: `availableToSell` = sellable `quantity`, `stockOnHand` =
 *     available + every reservation (`backorderStockFields`);
 *   - doc 73: `*Display` strings and `displayUnit` (`bulkFields`,
 *     `quantityDisplays`), integers stay in base units.
 * A variant product totals its variants; `variants[]` details each one with
 * its `variantLinkKey` (null when not linked).
 */
import {
  backorderStockFields,
  reservedBreakdown,
  type ReservedStockIndex,
} from '../../inventory/infrastructure/backorder-reserved-stock';
import { bulkFields, quantityDisplays } from '../../products/bulk/bulk-display';
import type { BulkDisplayUnit } from '../../products/domain/bulk-quantity';
import type { LinkedProductSnapshot } from './linked-snapshot';

export interface LinkedVariantStock {
  variantLinkKey: string | null;
  variantId: string;
  /** FE «Emparejar variantes»: how this branch names and codes the variant. */
  name: string | null;
  sku: string | null;
  barcode: string | null;
  stockOnHand: number;
  availableToSell: number;
  stockOnHandDisplay: string;
  availableToSellDisplay: string;
}

export interface LinkedStock {
  stockOnHand: number;
  availableToSell: number;
  stockOnHandDisplay: string;
  availableToSellDisplay: string;
  displayUnit: BulkDisplayUnit | null;
  variants: LinkedVariantStock[];
}

function displays(
  stockOnHand: number,
  availableToSell: number,
  scale: number,
): { stockOnHandDisplay: string; availableToSellDisplay: string } {
  const out = quantityDisplays({ stockOnHand, availableToSell }, scale);
  return {
    stockOnHandDisplay: out.stockOnHandDisplay ?? String(stockOnHand),
    availableToSellDisplay:
      out.availableToSellDisplay ?? String(availableToSell),
  };
}

export function linkedStock(
  snapshot: LinkedProductSnapshot,
  reserved: ReservedStockIndex,
): LinkedStock {
  const bulk = bulkFields(snapshot);
  const scale = bulk.quantityScale;

  if (!snapshot.hasVariants) {
    const { stockOnHand, availableToSell } = backorderStockFields(
      snapshot.quantity,
      reservedBreakdown(reserved, snapshot.productId),
    );
    return {
      stockOnHand,
      availableToSell,
      ...displays(stockOnHand, availableToSell, scale),
      displayUnit: bulk.displayUnit,
      variants: [],
    };
  }

  const variants = snapshot.variants.map((v): LinkedVariantStock => {
    const { stockOnHand, availableToSell } = backorderStockFields(
      v.quantity,
      reservedBreakdown(reserved, snapshot.productId, v.variantId),
    );
    return {
      variantLinkKey: v.variantLinkKey,
      variantId: v.variantId,
      name: textField(v.fields.name),
      sku: textField(v.fields.sku),
      barcode: textField(v.fields.barcode),
      stockOnHand,
      availableToSell,
      ...displays(stockOnHand, availableToSell, scale),
    };
  });
  const stockOnHand = variants.reduce((t, v) => t + v.stockOnHand, 0);
  const availableToSell = variants.reduce((t, v) => t + v.availableToSell, 0);
  return {
    stockOnHand,
    availableToSell,
    ...displays(stockOnHand, availableToSell, scale),
    displayUnit: bulk.displayUnit,
    variants,
  };
}

/** A variant text field from the snapshot, or null when absent or empty. */
function textField(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
