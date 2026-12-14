/**
 * linked-products / T5 — LinkedProductSnapshot builders for the offline
 * preview / apply specs.
 */
import type {
  LinkedProductSnapshot,
  LinkedVariantSnapshot,
} from '../../linked-read/linked-snapshot';

export const LIST_DEFAULT = '11111111-1111-4111-8111-111111111111';
export const LIST_MAYOREO = '22222222-2222-4222-8222-222222222222';
export const KEY_1 = '5b0f6f43-3f1e-4b8e-9d55-2f5b6c1d7a10';
export const KEY_2 = '6c1f7f54-4f2e-4c9e-8e66-3f6c7d2e8b21';

export function variant(
  variantId: string,
  variantLinkKey: string | null,
  over: Partial<LinkedVariantSnapshot['fields']> = {},
  prices: LinkedVariantSnapshot['prices'] = {},
): LinkedVariantSnapshot {
  return {
    variantId,
    variantLinkKey,
    quantity: 4,
    fields: {
      name: 'Res',
      sku: null,
      barcode: null,
      priceCents: null,
      purchaseCost: null,
      minQuantity: 0,
      ...over,
    },
    prices,
  };
}

export function snapshot(
  tenantId: string,
  productId: string,
  over: Partial<LinkedProductSnapshot['fields']> = {},
  extra: Partial<LinkedProductSnapshot> = {},
): LinkedProductSnapshot {
  return {
    tenantId,
    productId,
    name: (over.name as string | undefined) ?? 'Croquetas 2kg',
    archived: false,
    hasVariants: false,
    quantity: 7,
    unit: 'UNIDAD',
    soldInBulk: false,
    quantityScale: 1,
    fields: {
      name: 'Croquetas 2kg',
      description: null,
      location: null,
      type: 'PRODUCT',
      sku: 'CRO-2',
      barcode: '7501234567890',
      unit: 'UNIDAD',
      satKey: null,
      categoryId: null,
      brandId: null,
      sellInPos: true,
      includeInOnlineCatalog: false,
      hidePriceInOnlineCatalog: false,
      supportedCatalogPriceListIds: [],
      onlineStockPresentation: null,
      onlineStockPresentationCustomQty: null,
      requiresPrescription: false,
      chargeProductTaxes: true,
      ivaRate: 'IVA_16',
      iepsRate: 'NO_APLICA',
      purchaseCost: { mode: 'NET', netCents: 5000, grossCents: 5800 },
      useStock: true,
      useLotsAndExpirations: false,
      minQuantity: 0,
      hasVariants: false,
      priceCents: 10000,
      serviceDetail: null,
      ...over,
    },
    priceLists: {
      [LIST_DEFAULT]: {
        priceCents: (over.priceCents as number | undefined) ?? 10000,
        tiers: [],
      },
    },
    priceListRowIds: { [LIST_DEFAULT]: `pl-default-${tenantId}` },
    defaultPriceListId: LIST_DEFAULT,
    variants: [],
    ...extra,
  };
}
