import { EntityAlreadyExistsError } from '../../shared/domain/domain-error';

/**
 * PRODUCTOS-08 — `DELETE /products/:id` of a product that history still
 * references. Answers 409 with a specific `error` code (and a Spanish
 * `message`) instead of the generic Prisma 400 «Invalid relation reference».
 *
 * Extends `EntityAlreadyExistsError` so the shared `DomainExceptionFilter`
 * answers 409 with its standard body without a filter change — the same
 * technique as `ProductHasActiveBackordersError`.
 *
 * Until an archive flag exists, «Retirar de la venta» = turn off `sellInPos`
 * and `includeInOnlineCatalog` (PATCH /products/:id).
 */
export const PRODUCT_IN_USE_CODES = {
  PRODUCT_HAS_SALES:
    'El producto tiene ventas registradas y no se puede eliminar. Puedes retirarlo de la venta.',
  PRODUCT_HAS_QUOTATIONS:
    'El producto aparece en cotizaciones y no se puede eliminar. Puedes retirarlo de la venta.',
  PRODUCT_HAS_ORDERS:
    'El producto aparece en pedidos y no se puede eliminar. Puedes retirarlo de la venta.',
  PRODUCT_HAS_BACKORDERS:
    'El producto tiene pedidos por reposición registrados y no se puede eliminar. Puedes retirarlo de la venta.',
  PRODUCT_HAS_EDITORIAL_CONTENT:
    'El producto tiene una ficha del catálogo en línea y no se puede eliminar. Puedes retirarlo de la venta.',
  PRODUCT_IN_USE:
    'El producto tiene registros relacionados y no se puede eliminar. Puedes retirarlo de la venta.',
} as const;

export type ProductInUseCode = keyof typeof PRODUCT_IN_USE_CODES;

export class ProductInUseError extends EntityAlreadyExistsError {
  constructor(code: ProductInUseCode) {
    super('Product', code);
    // `code` is readonly on the base class; narrow it to this error's code.
    Object.assign(this, { code, message: PRODUCT_IN_USE_CODES[code] });
  }
}

/** FK constraint table prefix → code, for a delete that races a new reference. */
const FK_TABLE_CODES: ReadonlyArray<[string, ProductInUseCode]> = [
  ['sale_items_', 'PRODUCT_HAS_SALES'],
  ['quotation_items_', 'PRODUCT_HAS_QUOTATIONS'],
  ['order_items_', 'PRODUCT_HAS_ORDERS'],
  ['backorders_', 'PRODUCT_HAS_BACKORDERS'],
  ['catalog_editorial_states_', 'PRODUCT_HAS_EDITORIAL_CONTENT'],
];

/** Code for a Prisma P2003 raised while deleting a product. */
export function productInUseCodeFromFkMeta(meta: unknown): ProductInUseCode {
  const text = JSON.stringify(meta ?? {});
  const hit = FK_TABLE_CODES.find(([table]) => text.includes(table));
  return hit ? hit[1] : 'PRODUCT_IN_USE';
}
