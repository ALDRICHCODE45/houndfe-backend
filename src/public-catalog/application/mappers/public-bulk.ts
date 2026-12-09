/**
 * bulk-selling / T3 (S8) — bulk («granel») fields of the public catalog.
 *
 * A bulk product keeps its stock in grams / millilitres (`quantityScale`
 * 1000); the public catalog shows it in kg / l. Ordinary products keep their
 * exact public shape: every field below is added ONLY for a bulk product.
 */
import {
  BULK_SCALE,
  displayUnitFor,
  quantityDisplay,
  type BulkDisplayUnit,
} from '../../../products/domain/bulk-quantity';
import type { PublicStockPresentationDto } from '../dto/public-stock-presentation.dto';
import type { StockPresentationDefaults } from '../../domain/value-objects/stock-presentation.vo';

/** Product columns the public mappers read (optional on partial rows). */
export interface PublicBulkSource {
  soldInBulk?: boolean | null;
  quantityScale?: number | null;
  unit?: string | null;
}

export interface PublicBulkProductFields {
  soldInBulk: true;
  quantityScale: number;
  displayUnit: BulkDisplayUnit | null;
}

export function isPublicBulk(product: PublicBulkSource): boolean {
  return product.soldInBulk === true && product.quantityScale === BULK_SCALE;
}

/** `{ soldInBulk, quantityScale, displayUnit }` for bulk, `{}` otherwise. */
export function publicBulkProductFields(
  product: PublicBulkSource,
): PublicBulkProductFields | Record<string, never> {
  if (!isPublicBulk(product)) return {};
  return {
    soldInBulk: true,
    quantityScale: BULK_SCALE,
    displayUnit: displayUnitFor(product.unit ?? '', true),
  };
}

/**
 * The stock presentation of a bulk product with its quantities in kg / l
 * (`customQuantityDisplay`, `exactQuantityDisplay` when exactQuantity is
 * present) plus `quantityScale` and `displayUnit`; unchanged otherwise.
 */
export function withPublicBulkStock(
  stock: PublicStockPresentationDto,
  product: PublicBulkSource,
): PublicStockPresentationDto {
  if (!isPublicBulk(product)) return stock;
  const show = (value: number | null) =>
    value === null ? null : quantityDisplay(value, BULK_SCALE);
  return {
    ...stock,
    quantityScale: BULK_SCALE,
    displayUnit: displayUnitFor(product.unit ?? '', true),
    customQuantityDisplay: show(stock.customQuantity),
    ...(stock.exactQuantity !== undefined
      ? { exactQuantityDisplay: show(stock.exactQuantity) }
      : {}),
  };
}

/**
 * bulk-selling / T4 — the tenant default custom quantity
 * (`catalogStockPresentationDefaultCustomQty`) is one number for the whole
 * catalog; a bulk product that inherits it reads it in kg / l, i.e. × 1000
 * in base units. The product's / variant's own custom quantity is already in
 * base units (converted with the stock, doc 73 §3.1) and is not touched.
 * Ordinary products get the defaults unchanged.
 */
export function publicBulkStockDefaults(
  defaults: StockPresentationDefaults,
  product: PublicBulkSource,
): StockPresentationDefaults {
  const qty = defaults.catalogStockPresentationDefaultCustomQty;
  if (!isPublicBulk(product) || qty === null) return defaults;
  return {
    ...defaults,
    catalogStockPresentationDefaultCustomQty: qty * BULK_SCALE,
  };
}
