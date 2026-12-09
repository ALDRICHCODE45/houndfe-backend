/**
 * bulk-selling / T3 (S8) — quantities of the bot sale path (chatbot
 * evaluate-cart, register sale, atomic checkout, shipping quotes).
 *
 * The bot speaks the customer's language: for a bulk («granel») product its
 * `quantity` is kg / l with up to 3 decimals («0.75» = 750 g); every other
 * product takes whole units only. Inside the sale path a bulk line is a
 * by-weight line in grams with `quantityScale` 1000, exactly like the POS
 * (doc 73 §9), so prices use the per-kg rounding (`scaledLineCents`) and the
 * stock checks compare grams.
 *
 * A backorder line (`backorderId`) keeps its quantity as sent: it confirms a
 * reservation whose quantity is already in base units.
 *
 * bulk-selling / T4 — internal callers that already hold base units (the
 * backorder reference price and the allocator price a stored backorder in
 * grams) pass `{ quantityUnit: 'BASE' }`, so grams are never rescaled.
 */
import { InvalidArgumentError } from '../shared/domain/domain-error';
import {
  BULK_SCALE,
  BulkQuantityError,
  displayUnitFor,
  parseKg,
  type BulkDisplayUnit,
} from '../products/domain/bulk-quantity';

export interface BotBulkProduct {
  id: string;
  soldInBulk: boolean;
  quantityScale: number;
  unit: string;
}

export interface BotBulkColumns {
  quantityScale: number;
  quantityUnit: BulkDisplayUnit | null;
}

export type BotBaseItem<T> = T & {
  /** Base units: grams / millilitres on a bulk line. */
  quantity: number;
  /** The quantity exactly as the bot sent it (kg / l on a bulk line). */
  requestedQuantity: number;
  /** Present on bulk lines only. */
  bulk?: BotBulkColumns;
};

/**
 * `REQUESTED` (default): the bot's own quantity (kg / l on a bulk line).
 * `BASE`: the caller already sends base units (grams / millilitres).
 */
export type BotQuantityUnit = 'REQUESTED' | 'BASE';

export interface BotBaseItemsOptions {
  quantityUnit?: BotQuantityUnit;
}

/**
 * Bot quantities → base units. 400 QUANTITY_INVALID: a fraction for a
 * product that is not bulk; 400 BULK_QUANTITY_INVALID: a bulk quantity that
 * is not a positive kg / l amount with at most 3 decimals.
 */
export function toBotBaseItems<
  T extends {
    productId: string;
    quantity: number;
    backorderId?: string | null;
  },
>(
  items: readonly T[],
  products: ReadonlyMap<string, BotBulkProduct>,
  options: BotBaseItemsOptions = {},
): Array<BotBaseItem<T>> {
  const base = options.quantityUnit === 'BASE';
  return items.map((item) => {
    const product = products.get(item.productId);
    const bulk = isBotBulk(product);
    return {
      ...item,
      quantity:
        bulk && !base && !item.backorderId
          ? kgToBase(item.quantity)
          : wholeQuantity(item.quantity),
      requestedQuantity: item.quantity,
      ...(bulk ? { bulk: columnsOf(product) } : {}),
    };
  });
}

/**
 * One quantity as the bot sends it → base units (bulk-selling / T4: a
 * backorder of a bulk product is scheduled in kg / l and stored in grams).
 * Same codes as `toBotBaseItems`.
 */
export function toBotBaseQuantity(
  quantity: number,
  product: BotBulkProduct | undefined,
): number {
  return isBotBulk(product) ? kgToBase(quantity) : wholeQuantity(quantity);
}

function isBotBulk(
  product: BotBulkProduct | undefined,
): product is BotBulkProduct {
  return (
    product !== undefined &&
    product.soldInBulk &&
    product.quantityScale === BULK_SCALE
  );
}

function wholeQuantity(quantity: number): number {
  if (!Number.isSafeInteger(quantity) || quantity < 1)
    throw new InvalidArgumentError(
      'quantity must be a whole number of at least 1 for this product',
      'QUANTITY_INVALID',
    );
  return quantity;
}

function kgToBase(quantity: number): number {
  let grams: number;
  try {
    grams = parseKg(String(quantity));
  } catch (error) {
    if (error instanceof BulkQuantityError)
      throw new InvalidArgumentError(error.message, 'BULK_QUANTITY_INVALID');
    throw error;
  }
  if (grams < 1)
    throw new InvalidArgumentError(
      'quantity must be greater than 0',
      'BULK_QUANTITY_INVALID',
    );
  return grams;
}

function columnsOf(product: BotBulkProduct): BotBulkColumns {
  return {
    quantityScale: BULK_SCALE,
    quantityUnit: displayUnitFor(product.unit, true),
  };
}
